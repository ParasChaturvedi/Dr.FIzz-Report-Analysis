"""Block 8 Stage 07 Measure: deltas (8.1), CTR in the same position bucket (8.2), per target output (8.3),
timeline (8.4), per change verdicts (8.5) and shortlist feedback (8.6). Mongo is the test database; no external calls."""
import re
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import config, llm_runs, measure, measure_feedback as mf, measure_targets as mt
from dfve.db import col

SID = "engine-test-measure07"
HOST = "m07.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {}}
PAGE = f"https://{HOST}/accounting/"
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles", "ve_dfs_snapshots",
        "ve_weekly_reports", "ve_crawls", "ve_findings", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots", "ve_llm_month_plans",
        "ve_targets", "ve_baselines", "ve_rank_checks", "ve_bing_ranks", "ve_target_metrics", "ve_changes", "ve_shortlist_suggestions",
        "ve_site_settings", "ve_shortlist_overrides")
DASH = re.compile("[\u2013\u2014]")
UTC = timezone.utc


def d(y, m, day):
    return datetime(y, m, day, tzinfo=UTC)


@pytest.fixture
def db(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    yield
    wipe()


def clock(monkeypatch, when):
    monkeypatch.setattr(llm_runs, "_now", lambda: when)


def by(rows, metric):
    return next(x for x in rows if x["metric"] == metric)


# ---------------- 8.1 deltas ----------------

def test_delta_is_null_with_a_reason_when_a_side_is_missing():
    x = mt.delta("gsc_clicks", 10, None, "week of 2027-03-15", "week of 2027-03-08")
    assert x["change"] is None and x["change_pct"] is None and "2027-03-08" in x["reason_if_null"]
    y = mt.delta("gsc_clicks", 12, 10, "a", "b")
    assert y["change"] == 2 and y["change_pct"] == 20.0 and y["reason_if_null"] is None
    z = mt.delta("gsc_clicks", 3, 0, "a", "b")
    assert z["change"] == 3 and z["change_pct"] is None
    assert set(y) >= {"metric", "current", "previous", "change", "change_pct", "period_current", "period_previous", "reason_if_null"}


def test_headline_deltas_weekly_vs_last_week_and_ai_month_vs_month(db):
    def rep(ws, month, **kw):
        col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": ws, "ai_period": {"month_start": month, "period": llm_runs.month_label(month)}, **kw})
    rep(d(2027, 1, 4), d(2027, 1, 1), runs=10, seo_score=40, gsc_clicks=100, share_of_voice=0.2, sov_by_engine={"chatgpt": {"sov": 0.2}})
    rep(d(2027, 2, 22), d(2027, 2, 1), runs=10, seo_score=45, citation_rate=0.3, mention_rate=0.4, share_of_voice=0.25,
        sov_by_engine={"chatgpt": {"sov": 0.25}})
    rep(d(2027, 3, 8), d(2027, 3, 1), runs=5, seo_score=50, gsc_clicks=120, citation_rate=0.9, mention_rate=0.9)
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "month_start": d(2027, 1, 1), "period": "2027-01", "created_at": d(2027, 2, 1),
                                    "per_engine": {"chatgpt": {"answered": 10, "cited": 2, "mentioned": 3}}})
    doc = {"site_id": SID, "week_start": d(2027, 3, 15), "runs": 6, "seo_score": 55, "gsc_clicks": 150, "citation_rate": 0.5, "mention_rate": 0.5,
           "share_of_voice": 0.3, "sov_by_engine": {"chatgpt": {"sov": 0.3}}, "ai_period": {"month_start": d(2027, 3, 1), "period": "2027-03"},
           "rank_summary": {"avg_rank": 8.0, "top3": 1, "top10": 3}}
    out = mt.headline_deltas(SID, doc)
    lw, bl = out["vs_last_week"], out["vs_baseline"]
    s = by(lw, "seo_score")
    assert s["change"] == 5 and s["period_previous"] == "week of 2027-03-08" and s["cadence"] == "weekly"
    # AI metrics compare months, never weeks: last week's March value (0.9) is not the comparison
    c = by(lw, "citation_rate")
    assert c["previous"] == 0.3 and c["change"] == 0.2 and c["period_current"] == "2027-03" and c["period_previous"] == "2027-02"
    assert c["cadence"] == "monthly"
    assert by(lw, "sov.chatgpt")["change"] == 0.05 and by(lw, "share_of_voice")["previous"] == 0.25
    r = by(lw, "rank_avg")
    assert r["current"] == 8.0 and r["change"] is None and r["reason_if_null"]
    assert by(lw, "gsc_ctr")["reason_if_null"]
    # vs baseline: search side from the first weekly report of the baseline month, AI rates from the frozen counts
    b = by(bl, "seo_score")
    assert b["previous"] == 40 and "2027-01-04" in b["period_previous"]
    assert by(bl, "gsc_clicks")["change"] == 50
    assert by(bl, "citation_rate")["previous"] == 0.2 and by(bl, "mention_rate")["previous"] == 0.3
    assert by(bl, "sov.chatgpt")["previous"] == 0.2 and by(bl, "citation_rate")["period_previous"] == "baseline, 2027-01"
    assert out["baseline"]["complete"] is True


def test_headline_deltas_without_history_are_null_with_reasons(db):
    doc = {"site_id": SID, "week_start": d(2027, 3, 15), "runs": 0, "seo_score": 55, "ai_period": {"period": "2027-03"}}
    out = mt.headline_deltas(SID, doc)
    for row in out["vs_last_week"] + out["vs_baseline"]:
        assert row["change"] is None and row["reason_if_null"] and not DASH.search(row["reason_if_null"])
    assert out["baseline"] is None


# ---------------- 8.2 CTR in the same position bucket ----------------

def test_buckets():
    assert [mt.bucket(p) for p in (1, 1.49, 1.5, 2.4, 3.2, 4, 5.4, 6, 10.4, 11, 20.4, 21, 80)] == \
        ["1", "1", "2", "2", "3", "4-5", "4-5", "6-10", "6-10", "11-20", "11-20", "21+", "21+"]
    assert mt.bucket(None) is None and mt.bucket(0) is None


def _gsc(created, queries, pages=()):
    _id = ObjectId()
    col("ve_gsc_snapshots").insert_one({"_id": _id, "site_id": SID, "status": "ok", "created_at": created, "top_queries": list(queries),
                                        "top_pages": list(pages), "totals": {"clicks": sum(q["clicks"] for q in queries),
                                                                             "impressions": sum(q["impressions"] for q in queries)}})
    return col("ve_gsc_snapshots").find_one({"_id": _id})


def q(query, pos, clicks, imp=100, page=None):
    return {"query": query, "position": pos, "clicks": clicks, "impressions": imp, "page": page}


def test_ctr_compared_only_within_the_same_bucket(db):
    prev = _gsc(d(2027, 3, 9), [q("a", 1.2, 30), q("b", 4, 5), q("c", 8, 2), q("gone", 30, 0)])
    cur = _gsc(d(2027, 3, 16), [q("a", 1.4, 40), q("b", 2.0, 20), q("c", 8, 4), q("new", 15, 1)])
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": d(2027, 3, 8), "gsc_snapshot_id": prev["_id"]})
    out = mt.ctr_buckets(SID, {"week_start": d(2027, 3, 15)}, cur)
    lw = out["queries"]["vs_last_week"]
    bk = {b["bucket"]: b for b in lw["buckets"]}
    assert bk["1"]["ctr_current"] == 0.4 and bk["1"]["ctr_previous"] == 0.3 and bk["1"]["change"] == 0.1
    assert bk["6-10"]["change"] == 0.02
    # b moved from 4-5 to 2: reported as moved, never as a CTR change
    assert "4-5" not in bk and "2" not in bk
    assert lw["moved"][0]["label"] == "moved from 4-5 to 2" and lw["moved_count"] == 1
    assert lw["new_rows"] == 1 and lw["gone_rows"] == 1
    assert out["queries"]["vs_baseline"]["reason_if_null"] == "no baseline has been frozen yet"
    assert "same bucket" in out["method"]


# ---------------- 8.3 per target ----------------

def _targets_setup(rank_source="rank_checker"):
    p = col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "prompt_id": "pid-1", "code": "P01",
                                      "prompt": "which bookkeeping software suits a small firm", "source_query": "bookkeeping software"}).inserted_id
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"],
                                       "items": [{"keyword": "bookkeeping software", "location": "India"}]})
    run_id = ObjectId()
    col("ve_targets").insert_many([
        {"site_id": SID, "run_id": run_id, "created_at": d(2027, 3, 15), "kind": "keyword", "key": "bookkeeping software", "location": "India",
         "text": "bookkeeping software", "target_url": PAGE, "action": "optimise"},
        {"site_id": SID, "run_id": run_id, "created_at": d(2027, 3, 15), "kind": "prompt", "key": "pid-1", "location": "India",
         "text": "which bookkeeping software suits a small firm", "target_url": PAGE, "action": "optimise", "prompt_set_version": 1}])
    col("ve_rank_checks").insert_one({"site_id": SID, "keyword": "bookkeeping software", "location": "India", "rank": 5, "url": PAGE,
                                      "checked_at": d(2027, 3, 14), "source": "itzfizz_rank_checker", "error": None})
    col("ve_bing_ranks").insert_one({"site_id": SID, "keyword": "bookkeeping software", "location": "India", "rank": 7, "url": PAGE,
                                     "month_start": d(2027, 3, 1)})
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "month_start": d(2027, 1, 1), "period": "2027-01", "created_at": d(2027, 2, 1),
                                    "per_engine": {}, "per_prompt": [{"prompt_id": "pid-1", "engine": "chatgpt", "answered": 3, "cited_runs": 0, "mentioned_runs": 1}],
                                    "per_keyword": [{"keyword": "bookkeeping software", "location": "India", "rank": 12, "rank_source": rank_source,
                                                     "gsc_position": 9, "gsc_ctr": 0.02, "gsc_clicks": 4, "gsc_impressions": 200}]})
    runs = [{"prompt_id": p, "prompt": "which bookkeeping software suits a small firm", "engine": "chatgpt", "run_number": k,
             "has_answer": True, "cited": k < 3, "mentioned": True} for k in (1, 2, 3)]
    runs.append({"prompt_id": p, "prompt": "x", "engine": "google_ai_overview", "run_number": 1, "has_answer": False, "cited": False})
    return runs


def test_target_metrics_per_keyword_and_prompt(db):
    runs = _targets_setup()
    gsc = _gsc(d(2027, 3, 16), [q("bookkeeping software", 4.2, 10, 200, PAGE)], [{"page": PAGE, "position": 4.2, "clicks": 10, "impressions": 200}])
    ga4 = {"_id": ObjectId(), "totals": {"sessions": 50}, "ai_referrals": [{"source": "chatgpt.com", "sessions": 3}]}
    doc = {"week_start": d(2027, 3, 15), "prompt_set_version": 1, "ai_period": {"month_start": d(2027, 3, 1), "period": "2027-03", "runs_complete": "3 of 3"}}
    res = mt.target_metrics(SITE, doc, runs, gsc, ga4)
    assert res["targets"] == 2
    k = col("ve_target_metrics").find_one({"site_id": SID, "kind": "keyword"})
    assert k["gsc"]["clicks"] == 10 and k["gsc"]["ctr"] == 0.05 and k["gsc"]["bucket"] == "4-5"
    assert k["rank"]["rank"] == 5 and k["rank"]["source"] == "rank_checker"
    assert k["bing_rank"]["rank"] == 7 and k["bing_rank"]["month"] == "2027-03" and k["bing_rank"]["monthly"] is True
    # the keyword's prompt (source_query) gives its AI counts, k of n; the unanswered AIO run is not counted
    assert k["citations"]["cited_label"] == "2 of 3" and k["citations"]["per_engine"]["chatgpt"]["cited_label"] == "2 of 3"
    assert k["mentions"]["mentioned_label"] == "3 of 3"
    # GA4 stores no landing page by source yet: null with a reason, never a guess
    assert k["ai_referral_sessions"] is None and "ai_landing_pages" in k["reasons_if_null"]["ai_referral_sessions"]
    dl = {x["metric"]: x for x in k["deltas_vs_baseline"]}
    assert dl["rank"]["change"] == -7 and dl["gsc_clicks"]["change"] == 6
    assert dl["gsc_ctr"]["change"] is None and dl["gsc_ctr"]["reason_if_null"] == "moved from 6-10 to 4-5" and dl["gsc_ctr"]["moved"] is True
    assert dl["citation_rate"]["previous"] == 0.0 and dl["citation_rate"]["cadence"] == "monthly"
    assert k["ctr_vs_last_week"]["reason_if_null"] == "no target metrics for last week"
    p = col("ve_target_metrics").find_one({"site_id": SID, "kind": "prompt"})
    assert p["gsc"]["scope"] == "page" and p["rank"] is None and p["reasons_if_null"]["rank"]
    assert p["citations"]["runs"] == 3 and p["prompt_ids"] == ["pid-1"]
    # next week: CTR against last week in the same bucket
    gsc2 = _gsc(d(2027, 3, 23), [q("bookkeeping software", 4.6, 16, 200, PAGE)], [])
    mt.target_metrics(SITE, {**doc, "week_start": d(2027, 3, 22)}, runs, gsc2, None)
    k2 = col("ve_target_metrics").find_one({"site_id": SID, "kind": "keyword", "week_start": d(2027, 3, 22)})
    assert k2["ctr_vs_last_week"]["change"] == 0.03 and k2["ctr_vs_last_week"]["bucket"] == "4-5"
    assert k2["ai_referral_sessions"] is None and "GA4" in k2["reasons_if_null"]["ai_referral_sessions"]


def test_target_rank_delta_needs_the_same_source(db):
    runs = _targets_setup(rank_source="gsc")
    mt.target_metrics(SITE, {"week_start": d(2027, 3, 15), "prompt_set_version": 1, "ai_period": {}}, runs, None, None)
    k = col("ve_target_metrics").find_one({"site_id": SID, "kind": "keyword"})
    r = next(x for x in k["deltas_vs_baseline"] if x["metric"] == "rank")
    assert r["change"] is None and "not the rank checker" in r["reason_if_null"]
    assert k["reasons_if_null"]["gsc"] == "no Search Console data this week"


# ---------------- 8.4 timeline and 8.5 verdicts ----------------

def _history(post_weeks):
    """Weekly reports from 4 Jan 2027, one Search Console snapshot each; the page gets 10 clicks a week
    before the change (applied 3 Feb 2027, week of 1 Feb) and 30 after."""
    change_at = d(2027, 2, 3)
    weeks = [d(2027, 1, 4) + timedelta(weeks=i) for i in range(5 + post_weeks)]
    for w in weeks:
        clicks = 30 if w > d(2027, 2, 1) else 10
        s = _gsc(w + timedelta(days=1), [q("x", 6, 1)], [{"page": PAGE, "position": 6.0, "clicks": clicks, "impressions": 100}])
        col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": w, "gsc_snapshot_id": s["_id"], "seo_score": 50, "gsc_clicks": clicks,
                                             "ruleset_version": "r1" if w < d(2027, 2, 15) else "r2",
                                             "ai_period": {"month_start": llm_runs.month_start(w), "period": llm_runs.month_label(llm_runs.month_start(w)),
                                                           "passes_done": 1, "runs_planned": 3}})
    col("ve_changes").insert_one({"site_id": SID, "action": "applied", "url": PAGE, "field": "seo_title", "recommendation_id": "r1",
                                  "at": change_at, "before": "old", "after": "new"})
    return weeks


def test_verdict_too_early_then_improved_with_correlation_note(db):
    weeks = _history(4)
    early = mt.change_verdicts(SID, d(2027, 2, 15))
    assert early[0]["search"]["verdict"] == "too early (2 of 4 weeks)"
    assert early[0]["ai"]["verdict"] == "too early (0 of 1 full month)"
    assert early[0]["note"] == "This is correlation, not proof that the change caused it."
    v = mt.change_verdicts(SID, weeks[-1])[0]
    s = v["search"]
    assert s["verdict"] == "improved" and s["weeks_after"] == 4
    m = {x["metric"]: x for x in s["metrics"]}
    assert m["gsc_clicks"]["before"] == 10 and m["gsc_clicks"]["after"] == 30 and m["gsc_clicks"]["direction"] == "better"
    assert m["gsc_position"]["direction"] == "flat" and m["gsc_ctr"]["direction"] == "better"
    assert m["rank"]["direction"] is None and m["rank"]["reason_if_null"]
    assert len(s["window_before"]) == 4 and len(s["window_after"]) == 4
    assert v["ai"]["verdict"].startswith("too early") and "noise threshold" in v["method"]
    assert not DASH.search(v["method"]) and not DASH.search(v["note"])


def test_verdict_judge_and_combine():
    assert mt.judge("gsc_clicks", 10, 12)["direction"] == "flat"  # under 5 clicks
    assert mt.judge("gsc_clicks", 100, 115)["direction"] == "flat"  # under 20 percent
    assert mt.judge("gsc_clicks", 100, 70)["direction"] == "worse"
    assert mt.judge("rank", 10, 7, "lower")["direction"] == "better"
    assert mt.combine([{"direction": "better"}, {"direction": "worse"}]) == "no clear change"
    assert mt.combine([{"direction": "flat"}]) == "no clear change"
    assert mt.combine([{"direction": "worse"}, {"direction": "flat"}]) == "worse"
    assert mt.combine([{"direction": None}]) is None


def test_rolled_back_change_stops_the_after_window(db):
    weeks = _history(6)
    col("ve_changes").insert_one({"site_id": SID, "action": "rolled_back", "url": PAGE, "field": "seo_title", "recommendation_id": "r1",
                                  "at": d(2027, 2, 16)})
    v = mt.change_verdicts(SID, weeks[-1])[0]
    assert v["search"]["verdict"] == "too early (2 of 4 weeks)" and "rolled back" in v["search"]["reason_if_null"]


def test_timeline_orders_reports_changes_baselines_and_ruleset(db):
    weeks = _history(2)
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "created_at": d(2027, 2, 2), "period": "2027-01"})
    col("ve_platform_runs").insert_many([{"site_id": SID, "month_start": d(2027, 2, 1), "run_number": 1, "engine": "chatgpt",
                                          "captured_at": d(2027, 2, 2) + timedelta(hours=h)} for h in (1, 2)])
    col("ve_changes").insert_one({"site_id": SID, "action": "rolled_back", "url": PAGE, "field": "seo_title", "at": d(2027, 2, 10)})
    ev = mt.timeline(SID, weeks[-1])
    types = [e["type"] for e in ev]
    assert {"weekly_report", "change_applied", "change_rolled_back", "baseline_frozen", "ai_pass", "ruleset_changed"} <= set(types)
    assert [e["at"] for e in ev] == sorted(e["at"] for e in ev)
    ap = next(e for e in ev if e["type"] == "ai_pass")
    assert ap["period"] == "2027-02" and ap["pass"] == 1 and ap["runs"] == 2
    ca = next(e for e in ev if e["type"] == "change_applied")
    assert ca["url"] == PAGE and ca["field"] == "seo_title"
    rc = next(e for e in ev if e["type"] == "ruleset_changed")
    assert rc["from"] == "r1" and rc["to"] == "r2"
    assert next(e for e in ev if e["type"] == "weekly_report" and e["week_start"] == d(2027, 2, 1))["changes_in_week"] == 1
    assert len(mt.timeline(SID, weeks[-1], weeks=2)) < len(ev)


# ---------------- 8.6 feedback into the shortlist ----------------

def _prompts(n=32, version=1):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": version, "status": "active", "created_at": d(2027, 2, 1)})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": version, "prompt_id": f"pid-{i}", "code": f"P{i:02d}",
                                    "prompt": f"prompt {i}"} for i in range(1, n + 1)])
    return {p["prompt_id"]: p["_id"] for p in col("ve_prompts").find({"site_id": SID})}


def test_dead_prompts_and_keyword_candidates(db):
    ids = _prompts(4)
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"], "items": [{"keyword": "have it", "location": "India"}]})
    run = lambda pid, **kw: {"prompt_id": ids[pid], "prompt": pid, "engine": "chatgpt", "has_answer": True, "brands_named": [], "cited": False,
                             "mentioned": False, "cited_domains": [], **kw}
    runs = [run("pid-1"), run("pid-1"),  # answered, nothing named or cited
            run("pid-2", brands_named=["Rival"]),  # alive
            run("pid-3", cited_domains=["foo.co.uk", "bar.de"], cited_urls=["https://foo.co.uk/"]),  # only foreign sources
            run("pid-4", cited_domains=["foo.co.uk", "acme.com"], cited_urls=["x"])]  # a .com counts as possible market
    dead = {x["prompt_id"]: x for x in mf.dead_prompts(SID, runs)}
    assert set(dead) == {"pid-1", "pid-3"}
    assert "no engine named any brand" in dead["pid-1"]["reason"] and ".in" in dead["pid-3"]["reason"]
    col("ve_shortlist_overrides").insert_one({"site_id": SID, "removed": ["removed one"]})
    gsc = {"top_queries": [q("new query", 5, 3, 80), q("have it", 5, 3, 500), q("tiny", 5, 0, 10), q("removed one", 5, 0, 900),
                           q("acme jobs", 5, 0, 900), q("m07 login", 5, 0, 900)]}
    cand = mf.keyword_candidates({**SITE, "host": "m07.example"}, gsc, col("ve_keyword_sets").find_one({"site_id": SID}))
    assert [c["keyword"] for c in cand] == ["new query"]


def test_suggest_needs_a_full_month_and_never_applies(db, monkeypatch):
    clock(monkeypatch, d(2027, 3, 20))
    ids = _prompts(4)
    runs = [{"prompt_id": ids["pid-1"], "prompt": "prompt 1", "engine": "chatgpt", "has_answer": True, "brands_named": []}]
    gsc = {"top_queries": [q("new query", 5, 3, 80)]}
    part = {"week_start": d(2027, 3, 15), "ai_period": {"period": "2027-03", "passes_done": 2, "runs_planned": 3, "runs_complete": "2 of 3"}}
    mf.suggest(SITE, part, runs, gsc)
    s = col("ve_shortlist_suggestions").find_one({"site_id": SID})
    assert s["drop_prompts"] == [] and "full month" in s["notes"][0] and s["add_keywords"][0]["keyword"] == "new query"
    assert s["status"] == "suggested" and s["period"] == "2027-03"
    full = {**part, "ai_period": {"period": "2027-03", "passes_done": 3, "runs_planned": 3, "runs_complete": "3 of 3"}}
    mf.suggest(SITE, full, runs, gsc)
    s = col("ve_shortlist_suggestions").find_one({"site_id": SID})
    assert [x["prompt_id"] for x in s["drop_prompts"]] == ["pid-1"] and "auto feedback" in s["reason"]
    assert not DASH.search(s["reason"])
    # nothing changed in the prompt set or the hand edits
    assert col("ve_prompt_sets").count_documents({"site_id": SID}) == 1 and not col("ve_shortlist_overrides").find_one({"site_id": SID})
    # a fallback to last month's runs does not judge prompts again
    mf.suggest(SITE, {**full, "ai_period": {**full["ai_period"], "fallback_previous_month": True}}, runs, gsc)
    assert col("ve_shortlist_suggestions").find_one({"site_id": SID})["drop_prompts"] == []


def test_apply_due_only_next_month_with_auto_feedback_on(db, monkeypatch):
    ids = _prompts(32)
    col("ve_shortlist_suggestions").insert_one({"site_id": SID, "month_start": d(2027, 2, 1), "status": "suggested",
                                                "drop_prompts": [{"prompt_id": "pid-1"}], "add_keywords": [{"keyword": "new query"}]})
    # same month as the suggestion: nothing is due
    clock(monkeypatch, d(2027, 2, 20))
    assert mf.apply_due(SITE)["status"] == "none"
    col("ve_shortlist_suggestions").insert_one({"site_id": SID, "month_start": d(2027, 1, 1), "status": "suggested", "drop_prompts": [], "add_keywords": []})
    clock(monkeypatch, d(2027, 3, 1))
    # auto feedback is off by default: stays a suggestion
    assert mf.apply_due(SITE)["status"] == "off"
    assert col("ve_shortlist_suggestions").find_one({"site_id": SID, "month_start": d(2027, 2, 1)})["status"] == "suggested"
    col("ve_site_settings").insert_one({"site_id": SID, "auto_feedback": True})
    # AI runs of March already started: the month's prompt set stays fixed
    rid = col("ve_platform_runs").insert_one({"site_id": SID, "month_start": d(2027, 3, 1), "engine": "chatgpt", "captured_at": d(2027, 3, 1)}).inserted_id
    assert mf.apply_due(SITE)["status"] == "waiting"
    col("ve_platform_runs").delete_one({"_id": rid})
    r = mf.apply_due(SITE)
    assert r["status"] == "applied" and r["keywords_added"] == ["new query"] and r["prompts_dropped"] == ["pid-1"] and r["prompt_set_version"] == 2
    assert "new query" in col("ve_shortlist_overrides").find_one({"site_id": SID})["added"]
    active = col("ve_prompt_sets").find_one({"site_id": SID, "status": "active"})
    assert active["version"] == 2 and active["source"] == "feedback"
    assert col("ve_prompts").count_documents({"site_id": SID, "prompt_set_version": 2}) == 31
    assert not col("ve_prompts").find_one({"site_id": SID, "prompt_set_version": 2, "prompt_id": "pid-1"})
    assert col("ve_shortlist_suggestions").find_one({"site_id": SID, "month_start": d(2027, 1, 1)})["status"] == "superseded"
    assert mf.apply_due(SITE)["status"] == "none"


def test_apply_due_keeps_prompts_when_too_few_would_remain(db, monkeypatch):
    _prompts(30)
    col("ve_site_settings").insert_one({"site_id": SID, "auto_feedback": True})
    col("ve_shortlist_suggestions").insert_one({"site_id": SID, "month_start": d(2027, 2, 1), "status": "suggested",
                                                "drop_prompts": [{"prompt_id": "pid-1"}], "add_keywords": []})
    clock(monkeypatch, d(2027, 3, 1))
    r = mf.apply_due(SITE)
    assert r["status"] == "applied" and r["prompts_dropped"] == [] and "fewer than 30" in r["note"]
    assert col("ve_prompt_sets").count_documents({"site_id": SID}) == 1


def test_accepted_suggestion_applies_next_month_without_auto_feedback(db, monkeypatch):
    _prompts(32)
    col("ve_shortlist_suggestions").insert_one({"site_id": SID, "month_start": d(2027, 2, 1), "status": "accepted",
                                                "drop_prompts": [{"prompt_id": "pid-2"}], "add_keywords": [{"keyword": "picked query"}]})
    # a weekly report later in the accepted month does not rewrite the accepted lists
    clock(monkeypatch, d(2027, 2, 20))
    part = {"week_start": d(2027, 2, 15), "ai_period": {"period": "2027-02", "passes_done": 3, "runs_planned": 3}}
    assert mf.suggest(SITE, part, [], {"top_queries": [q("other query", 5, 3, 80)]})["status"] == "accepted"
    assert col("ve_shortlist_suggestions").find_one({"site_id": SID})["add_keywords"] == [{"keyword": "picked query"}]
    assert mf.apply_due(SITE)["status"] == "none"  # same month: queued for the next one
    clock(monkeypatch, d(2027, 3, 1))
    r = mf.apply_due(SITE)
    assert r["status"] == "applied" and r["keywords_added"] == ["picked query"] and r["prompts_dropped"] == ["pid-2"]
    assert col("ve_shortlist_suggestions").find_one({"site_id": SID})["status"] == "applied"


# ---------------- the weekly report carries it all ----------------

def test_measure_build_stores_stage07_fields(db, monkeypatch):
    clock(monkeypatch, d(2027, 3, 17))
    col("plugin_sites").insert_one(SITE)
    runs = _targets_setup()
    col("ve_platform_runs").insert_many([{**r, "site_id": SID, "prompt_set_version": 1, "month_start": d(2027, 3, 1), "week_start": d(2027, 3, 15),
                                          "captured_at": d(2027, 3, 16), "brands_named": [], "prompt_code": "P01"} for r in runs])
    _gsc(d(2027, 3, 16), [q("bookkeeping software", 4.2, 10, 200, PAGE), q("fresh idea", 9, 1, 120)],
         [{"page": PAGE, "position": 4.2, "clicks": 10, "impressions": 200}])
    prev = _gsc(d(2027, 3, 9), [q("bookkeeping software", 4.0, 6, 200, PAGE)])
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": d(2027, 3, 8), "gsc_snapshot_id": prev["_id"], "seo_score": 10,
                                         "gsc_clicks": 6, "ruleset_version": "r0"})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID, "week_start": d(2027, 3, 15)})
    assert w["measure_errors"] == []
    assert w["deltas"]["vs_last_week"] and by(w["deltas"]["vs_last_week"], "gsc_clicks")["change"] == 5
    assert w["gsc_ctr"] == round(11 / 320, 4) and w["gsc_avg_position"] is not None
    assert w["rank_summary"]["avg_rank"] == 5 and w["rank_summary"]["source"] == "rank_checker"
    assert w["ctr_buckets"]["queries"]["vs_last_week"]["buckets"][0]["bucket"] == "4-5"
    assert w["target_metrics"]["targets"] == 2 and col("ve_target_metrics").count_documents({"site_id": SID}) == 2
    assert any(e["type"] == "weekly_report" for e in w["timeline"])
    assert w["change_verdicts"] == [] and w["verdict_note"] == mt.CORRELATION_NOTE
    assert w["shortlist_suggestions"]["status"] == "suggested"
    s = col("ve_shortlist_suggestions").find_one({"site_id": SID})
    assert [k["keyword"] for k in s["add_keywords"]] == ["fresh idea"]


def test_verdict_uses_the_4th_report_window_for_search_console(db):
    """Search Console snapshots are rolling 28 day windows: the after side is the 4th report's window, not a mean
    that is half made of days before the change. 100 clicks before; 100, 105, 110, then 130 after."""
    for i, w in enumerate([d(2027, 1, 4) + timedelta(weeks=i) for i in range(9)]):
        clicks = [100, 100, 100, 100, 100, 100, 105, 110, 130][i]
        s = _gsc(w + timedelta(days=1), [q("x", 6, 1)], [{"page": PAGE, "position": 6.0, "clicks": clicks, "impressions": 1000}])
        col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": w, "gsc_snapshot_id": s["_id"]})
    col("ve_changes").insert_one({"site_id": SID, "action": "applied", "url": PAGE, "field": "seo_title", "at": d(2027, 2, 3)})
    s = mt.change_verdicts(SID, d(2027, 3, 1))[0]["search"]
    m = {x["metric"]: x for x in s["metrics"]}
    assert m["gsc_clicks"]["before"] == 100 and m["gsc_clicks"]["after"] == 130 and m["gsc_clicks"]["direction"] == "better"
    assert s["verdict"] == "improved" and s["search_console_after"] == "2027-03-01" and len(s["window_after"]) == 4


def test_baseline_search_side_only_from_the_baseline_month(db):
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": d(2027, 3, 8), "seo_score": 50})
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "month_start": d(2027, 1, 1), "period": "2027-01", "created_at": d(2027, 2, 1),
                                    "per_engine": {}})
    doc = {"site_id": SID, "week_start": d(2027, 3, 15), "runs": 0, "seo_score": 55, "ai_period": {}}
    b = by(mt.headline_deltas(SID, doc)["vs_baseline"], "seo_score")
    # the March report is not the January baseline: no delta, with a reason
    assert b["change"] is None and b["reason_if_null"] == "no weekly report in the baseline month"
