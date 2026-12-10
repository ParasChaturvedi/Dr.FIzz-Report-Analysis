"""Group G2 (engine measure and scoring): ENG-09 shared prompt AI deltas, RUNS-COUNT-OFF-BY-ONE, UNMAPPED-RULES-NOT-SAVED,
GOAL-11 plan to 100, GOAL-12 score evidence, GOAL-04 fix_by, PDF-14 ranks per location, PDF-18 AI report CSVs, PDF-04 GA4 key
events per target, REF-01 refresh passes, GOAL-14 narrative against the plan, GOAL-05 score backfill.
Mongo is the per session test database (drfizz_paritytest_<pid>); Claude is mocked; no external calls."""
import json
import logging
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from bson import ObjectId

from dfve import backfill_scores, config, copywriter, llm_runs, measure, measure_targets as mt, narrative, ruleset, scoring
from dfve.db import col

SID = "engine-test-g2-goal"
HOST = "g2.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {"site_name": "Acme"}}
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles", "ve_dfs_snapshots",
        "ve_weekly_reports", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots",
        "ve_llm_month_plans", "ve_targets", "ve_baselines", "ve_rank_checks", "ve_bing_ranks", "ve_target_metrics", "ve_changes",
        "ve_shortlist_suggestions", "ve_site_settings", "ve_shortlist_overrides", "ve_recommendations", "ve_gsc_ai_snapshots",
        "ve_bing_ai_snapshots", "ve_paid_cache", "ve_page_narratives")
UTC = timezone.utc
NOW = datetime(2027, 3, 17, 12, tzinfo=UTC)
DASH = re.compile("[–—]")
FRESH = {"gsc", "bing", "ga4"}


@pytest.fixture
def db(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(llm_runs, "_now", lambda: NOW)
    yield SID
    wipe()


def full_crawl(pages=10, **kw):
    c = {"page_count": pages, "fetched": pages, "discovery": {"ai_bots": {"GPTBot": True}, "llms_txt": "found"},
         "families": {n: {"status": "ok"} for n in (ruleset.load().get("families") or {})},
         "scoring_inputs": {"sources": ["bing", "dataforseo", "ga4", "gsc", "wordpress"], "unchecked_rules": [], "family_checked": {},
                            "denominators": {"geo.faq_schema_missing": 4, "gsc.question_gap": 5}}}
    c.update(kw)
    return c


def F(rule_id, url, metrics=None, family=None):
    return {"rule_id": rule_id, "family": family or scoring.all_rules()[rule_id]["family"], "url": url, "evidence": {"metrics": metrics or {}}}


def page(i):
    return f"https://{HOST}/p{i}/"


def seed(runs=None, crawl_kw=None, findings=()):
    cid = ObjectId()
    col("plugin_sites").insert_one(dict(SITE))
    col("ve_crawls").insert_one({"_id": cid, "site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=2), **full_crawl(**(crawl_kw or {}))})
    col("ve_crawl_pages").insert_many([{"site_id": SID, "crawl_id": cid, "url": page(i)} for i in range(10)])
    for f in findings:
        col("ve_findings").insert_one({"site_id": SID, "crawl_id": cid, **f})
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1),
                                        "top_queries": [{"query": "widgets", "position": 4.0, "clicks": 1, "impressions": 50}]})
    col("ve_bing_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1)})
    col("ve_ga4_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1)})
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"],
                                       "items": [{"keyword": "widgets", "location": "India"}, {"keyword": "gadgets", "location": "India"}]})
    if runs is not None:
        col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
        col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best widgets"})
        col("ve_platform_runs").insert_many([{"site_id": SID, "prompt_set_version": 1, "prompt": "best widgets", "brands_named": [],
                                              "month_start": datetime(2027, 3, 1, tzinfo=UTC), "captured_at": NOW - timedelta(days=1), **r}
                                             for r in runs])
    return cid


def run(engine, n, answer=True, **kw):
    return {"engine": engine, "run_number": n, "has_answer": answer, "cited": False, "mentioned": False, **kw}


# ---------------- ENG-09: carried baseline, current side on the shared prompts ----------------

def test_carried_baseline_ai_delta_uses_shared_prompts_on_both_sides(db):
    p1, p2, p3 = ObjectId(), ObjectId(), ObjectId()
    col("ve_prompts").insert_many([{"_id": p1, "site_id": SID, "prompt_set_version": 2, "prompt": "shared one", "prompt_id": "P-A"},
                                   {"_id": p2, "site_id": SID, "prompt_set_version": 2, "prompt": "shared two"},
                                   {"_id": p3, "site_id": SID, "prompt_set_version": 2, "prompt": "brand new"}])
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "month_start": datetime(2027, 1, 1, tzinfo=UTC), "period": "2027-01",
                                    "created_at": datetime(2027, 2, 1, tzinfo=UTC), "prompt_set_version": 1,
                                    "per_engine": {"chatgpt": {"answered": 30, "cited": 3, "mentioned": 3}},
                                    "per_prompt": [{"prompt_id": "P-A", "answered": 3, "cited_runs": 1, "mentioned_runs": 1},
                                                   {"prompt_id": str(p2), "answered": 3, "cited_runs": 0, "mentioned_runs": 2},
                                                   {"prompt_id": "P-GONE", "answered": 3, "cited_runs": 0, "mentioned_runs": 0}],
                                    "carried": {"prompt_ids": ["P-A", str(p2)], "prompts_common": 2, "prompts_baseline": 3,
                                                "keyword_set_version": 2, "prompt_set_version": 2, "keywords_common": 1, "keywords_baseline": 1}})
    # Shared prompts: 1 cited of 6 answered. The new prompt has 3 of 3 cited, which would lift the all prompt rate to 4 of 9.
    doc = {"site_id": SID, "week_start": datetime(2027, 3, 15, tzinfo=UTC), "runs": 9, "prompt_set_version": 2,
           "citation_rate": round(4 / 9, 4), "mention_rate": round(6 / 9, 4),
           "ai_period": {"month_start": datetime(2027, 3, 1, tzinfo=UTC), "period": "2027-03"},
           "per_prompt": [{"prompt_id": str(p1), "prompt": "shared one", "engine": "chatgpt", "runs": 3, "cited_runs": 1, "mentioned_runs": 1},
                          {"prompt_id": str(p2), "prompt": "shared two", "engine": "chatgpt", "runs": 3, "cited_runs": 0, "mentioned_runs": 2},
                          {"prompt_id": str(p3), "prompt": "brand new", "engine": "chatgpt", "runs": 3, "cited_runs": 3, "mentioned_runs": 3}]}
    out = mt.headline_deltas(SID, doc)
    c = next(x for x in out["vs_baseline"] if x["metric"] == "citation_rate")
    m = next(x for x in out["vs_baseline"] if x["metric"] == "mention_rate")
    assert c["previous"] == round(1 / 6, 4) and c["current"] == round(1 / 6, 4) and c["change"] == 0
    assert c["basis"] == "shared_prompts" and c["prompts_shared"] == 2 and c["all_prompts_value"] == round(4 / 9, 4)
    assert m["current"] == 0.5 and m["previous"] == 0.5 and m["basis"] == "shared_prompts"
    assert out["baseline"]["version_note"] and "2 of 3" in out["baseline"]["version_note"]
    # Share of voice has no per prompt basis and is not marked shared.
    assert "basis" not in next(x for x in out["vs_baseline"] if x["metric"] == "share_of_voice")
    # Not carried: the current side stays the report's own rate.
    col("ve_baselines").update_many({"site_id": SID}, {"$unset": {"carried": ""}})
    c2 = next(x for x in mt.headline_deltas(SID, doc)["vs_baseline"] if x["metric"] == "citation_rate")
    assert c2["current"] == round(4 / 9, 4) and "basis" not in c2


# ---------------- RUNS-COUNT-OFF-BY-ONE ----------------

def test_runs_answered_no_answer_and_failed_add_up(db):
    seed(runs=[run("chatgpt", 1), run("claude", 1), run("gemini", 1, answer=False),
               run("google_aio", 1, answer=False, status="failed")])
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["runs"] == w["runs_answered"] == 2 and w["runs_no_answer"] == 2 and w["runs_failed"] == 1
    assert w["runs_checked"] == w["runs_answered"] + w["runs_no_answer"] == 4
    assert w["results"]["runs_checked"] == 4 and w["results"]["runs_no_answer"] == 2 and w["results"]["runs"] == 2
    assert "runs_no_answer" in w["runs_note"] and not DASH.search(w["runs_note"])
    f = narrative.weekly_facts(SID, w)
    assert f["this_week"]["runs"] == 2 and f["this_week"]["runs_checked"] == 4 and f["this_week"]["runs_no_answer"] == 2 and f["runs_note"]


# ---------------- UNMAPPED-RULES-NOT-SAVED ----------------

def test_unmapped_rules_are_stored_and_logged(db, caplog):
    seed(findings=[F("made.up_rule", page(1), family="Nowhere")])
    with caplog.at_level(logging.WARNING, logger="dfve"):
        measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["unmapped_rules"] == ["made.up_rule"]
    assert any("made.up_rule" in r.getMessage() for r in caplog.records)


def test_no_unmapped_rules_is_an_empty_list(db):
    seed()
    measure.build(SITE)
    assert col("ve_weekly_reports").find_one({"site_id": SID})["unmapped_rules"] == []


# ---------------- GOAL-11 plan to 100, GOAL-12 evidence, GOAL-04 fix_by ----------------

def _many_failing():
    # More than 40 failing rules would be cut from blockers; the plan keeps them all.
    return ([F("site.sitemap_missing", f"https://{HOST}/"), F("site.lang_missing", f"https://{HOST}/"), F("title.missing", page(1)),
             F("title.missing", page(2)), F("geo.llms_txt_missing", f"https://{HOST}/"), F("answer_first.no_direct_answer", page(2)),
             F("gsc.question_gap", page(3), {"keyword": "how do widgets work", "position": 14}),
             F("gsc.question_gap", page(4), {"keyword": "what is a widget", "position": 22})])


def test_plan_to_100_lists_every_failing_check_with_cumulative_expected_scores():
    sc = scoring.compute(full_crawl(), _many_failing(), fresh=FRESH, recs={"title.missing": {"open": 2, "apply": True}})
    plan = scoring.plan_to_100(sc)
    for s in ("seo", "geo"):
        p = plan[s]
        assert p["current"] == sc[s]["value"] and p["reachable"] == 100 and p["complete"] is True and p["not_checked"] == []
        pts = [x["points"] for x in p["steps"]]
        assert pts == sorted(pts, reverse=True) and len(p["steps"]) == len(sc[s]["blockers"])
        exp = [x["expected_score"] for x in p["steps"]]
        assert exp == sorted(exp) and exp[-1] == 100 and all(e < 100 for e in exp[:-1])
        assert all(set(x) >= {"part", "rule_id", "name", "points", "failing", "denominator", "scope", "fix_by", "open_recs", "expected_score"}
                   for x in p["steps"])
    t = next(x for x in plan["seo"]["steps"] if x["rule_id"] == "title.missing")
    assert t["open_recs"] == 2 and t["fix_by"] == "approve_apply" and t["failing"] == 2
    assert next(x for x in plan["seo"]["steps"] if x["rule_id"] == "site.lang_missing")["fix_by"] == "theme"
    assert next(x for x in plan["seo"]["steps"] if x["rule_id"] == "site.sitemap_missing")["fix_by"] == "manual"


def test_plan_lists_checks_that_did_not_run_and_caps_at_99():
    crawl = full_crawl(scoring_inputs={**full_crawl()["scoring_inputs"], "sources": ["wordpress", "dataforseo"]})
    sc = scoring.compute(crawl, [F("title.missing", page(1))], fresh=FRESH)
    p = scoring.plan_to_100(sc)["seo"]
    assert p["complete"] is False and p["reachable"] == 99
    assert p["steps"][-1]["expected_score"] == 99, "100 only when every check ran"
    nc = {x["rule_id"]: x for x in p["not_checked"]}
    assert "gsc.not_indexed" in nc and "Search Console" in nc["gsc.not_indexed"]["reason"]
    empty = scoring.plan_to_100(scoring.compute(None, []))
    assert empty["seo"]["current"] is None and empty["seo"]["reachable"] is None and empty["seo"]["steps"] == [] and empty["seo"]["reason"]


def test_every_check_row_and_blocker_has_evidence_and_fix_by():
    many = [F("title.missing", page(i)) for i in range(8)] + _many_failing()[6:]
    sc = scoring.compute(full_crawl(), many, fresh=FRESH, crawled_urls={scoring.norm_url(page(i)) for i in range(10)})
    for s in ("seo", "geo"):
        for d in sc[s]["detail"].values():
            for r in d["checks"]:
                assert set(r["evidence"]) == {"finding_count", "urls", "queries"} and r["fix_by"] in ("theme", "plugin_auto", "approve_apply", "manual")
                assert len(r["evidence"]["urls"]) <= 5 and len(r["evidence"]["queries"]) <= 5
        for b in sc[s]["blockers"]:
            assert b["evidence"] and b["fix_by"]
    t = next(b for b in sc["seo"]["blockers"] if b["rule_id"] == "title.missing")
    assert t["evidence"]["finding_count"] == 8 and t["evidence"]["urls"] == [page(i) for i in range(5)]
    q = next(r for r in sc["geo"]["detail"]["readiness"]["checks"] if r["rule_id"] == "gsc.question_gap")
    assert q["evidence"]["queries"] == ["how do widgets work", "what is a widget"] and q["evidence"]["finding_count"] == 2
    ok = next(r for r in sc["seo"]["detail"]["on_page"]["checks"] if r["rule_id"] == "h1.missing")
    assert ok["evidence"] == {"finding_count": 0, "urls": [], "queries": []}


def test_theme_rules_are_marked_and_still_scored():
    for rid in ("site.lang_missing", "site.viewport_missing", "page.needs_js", "clarity.js_errors"):
        assert scoring.all_rules()[rid]["fix_by"] == "theme" and scoring.fix_by(rid, has_apply=True) == "theme"
        assert scoring.part_of(rid, scoring.all_rules()[rid]["family"]) == "seo.technical", rid
    assert scoring.fix_by("title.missing") == "manual" and scoring.fix_by("title.missing", True) == "approve_apply"
    sc = scoring.compute(full_crawl(), [F("site.viewport_missing", f"https://{HOST}/")], fresh=FRESH)
    assert sc["seo"]["score"] < 100 and sc["seo"]["blockers"][0]["fix_by"] == "theme"


def test_weekly_report_stores_plan_with_open_recs(db):
    seed(findings=_many_failing())
    col("ve_recommendations").insert_many([
        {"site_id": SID, "rule_id": "title.missing", "status": "proposed", "apply": {"field": "seo_title", "value": "x"}},
        {"site_id": SID, "rule_id": "title.missing", "status": "resolved", "apply": None},
        {"site_id": SID, "rule_id": "site.sitemap_missing", "status": "approved"}])
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    plan = w["plan_to_100"]
    steps = {x["rule_id"]: x for x in plan["seo"]["steps"]}
    assert steps["title.missing"]["open_recs"] == 1 and steps["title.missing"]["fix_by"] == "approve_apply"
    assert steps["site.sitemap_missing"]["open_recs"] == 1 and steps["site.sitemap_missing"]["fix_by"] == "manual"
    assert plan["seo"]["current"] == w["seo_score_value"] and plan["geo"]["steps"]
    assert w["seo_blockers"][0]["evidence"]["urls"] and not DASH.search(plan["note"])


# ---------------- PDF-14 ranks per location ----------------

def test_rankings_by_location(db):
    kw = {"locations": ["India", "Pune"], "items": [{"keyword": k, "location": "India"} for k in ("a", "b")]
          + [{"keyword": k, "location": "Pune"} for k in ("a", "c", "d")] + [{"keyword": "e", "location": "Delhi"}]}
    col("ve_rank_checks").insert_many([
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "a", "location": "India", "rank": 4, "checked_at": NOW - timedelta(days=1)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "a", "location": "Pune", "rank": 12, "checked_at": NOW - timedelta(days=1)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "c", "location": "Pune", "rank": 3, "checked_at": NOW - timedelta(days=1)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "d", "location": "Pune", "rank": 5, "checked_at": NOW - timedelta(days=30)}])
    gsc = {"top_queries": [{"query": "b", "position": 7.0}, {"query": "d", "position": 2.0}]}
    r = measure.rankings_result(SID, kw, gsc, NOW)
    assert r["total"] == 2 and r["measured"] == 2 and r["sources"] == {"rank_checker": 1, "gsc": 1} and r["top10_share"] == 1.0
    by = {x["location"]: x for x in r["by_location"]}
    assert list(by) == ["India", "Pune", "Delhi"] and by["India"]["main"] is True and "ranks" not in by["India"]
    assert {k: by["India"][k] for k in ("total", "measured", "top10")} == {k: r[k] for k in ("total", "measured", "top10")}
    # Pune: a (12) and c (3) from the rank checker; d has only an old check and Search Console is not used outside the main location.
    p = by["Pune"]
    assert p["total"] == 3 and p["measured"] == 2 and p["not_measured"] == 1 and p["sources"] == {"rank_checker": 2, "gsc": 0}
    assert p["top10"] == 1 and p["top10_share"] == 0.5 and p["main"] is False
    assert by["Delhi"]["measured"] == 0 and by["Delhi"]["top10_share"] is None and "main location" in by["Delhi"]["note"]
    assert measure.rankings_result(SID, None, gsc, NOW)["by_location"] == []


# ---------------- PDF-18 AI report CSVs ----------------

def test_ai_search_reports_fresh_stale_and_missing(db):
    col("ve_gsc_ai_snapshots").insert_many([
        {"site_id": SID, "kind": "features", "rows": [{"feature": "ai_overview"}] * 3, "row_count": 3, "totals": {"rows": 3, "impressions": 900},
         "by_feature": {"ai_overview": {"rows": 3, "impressions": 900, "clicks": None}}, "created_at": NOW - timedelta(days=50)},
        {"site_id": SID, "kind": "queries", "rows": [{"query": "x"}] * 2, "row_count": 2, "totals": {"rows": 2, "impressions": 40, "clicks": 3},
         "by_feature": None, "created_at": NOW - timedelta(days=10)}])
    col("ve_bing_ai_snapshots").insert_one({"site_id": SID, "kind": "queries", "row_count": 5, "totals": {"rows": 5, "citations": 12},
                                            "created_at": NOW - timedelta(days=40)})
    r = measure.ai_search_reports(SID, NOW)
    g = r["google_ai"]
    assert g["rows_count"] == 2 and g["totals"]["impressions"] == 40 and g["kind"] == "queries" and "rows" not in g
    assert r["bing_ai"] is None and "older than 35 days" in r["note"] and not DASH.search(r["note"])
    col("ve_bing_ai_snapshots").delete_many({"site_id": SID})
    assert measure.ai_search_reports(SID, NOW)["bing_ai"] is None and "No Bing AI Performance report" in measure.ai_search_reports(SID, NOW)["note"]
    assert scoring.cfg()["freshness_days"]["ai_csv"] == 35


def test_ai_search_reports_stored_in_results_not_scores(db):
    seed()
    col("ve_gsc_ai_snapshots").insert_one({"site_id": SID, "kind": "queries", "row_count": 1, "totals": {"rows": 1, "impressions": 9},
                                           "created_at": NOW - timedelta(days=1)})
    out = measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["results"]["ai_search_reports"]["google_ai"]["totals"]["impressions"] == 9
    assert out["seo_score"] == 100 and out["geo_score"] == 100
    assert w["results"]["rankings"]["by_location"][0]["location"] == "India"


# ---------------- PDF-04 GA4 key events per target ----------------

def test_target_key_events_from_ga4_landing_pages(db):
    rid = ObjectId()
    col("ve_targets").insert_many([
        {"site_id": SID, "run_id": rid, "created_at": NOW, "kind": "keyword", "key": "widgets", "location": None, "target_url": f"https://{HOST}/widgets/"},
        {"site_id": SID, "run_id": rid, "created_at": NOW, "kind": "keyword", "key": "gizmos", "location": None, "target_url": f"https://{HOST}/gizmos/"},
        {"site_id": SID, "run_id": rid, "created_at": NOW, "kind": "keyword", "key": "nopage", "location": None, "target_url": None}])
    ga4 = {"landing_pages": [{"page": "/widgets/?utm_source=x", "sessions": 5, "key_events": 2}, {"page": "/widgets/", "sessions": 9, "key_events": 1}]}
    doc = {"site_id": SID, "week_start": llm_runs.week_start(NOW), "ai_period": {}, "prompt_set_version": None}
    mt.target_metrics(SITE, doc, [], None, ga4)
    rows = {d["key"]: d for d in col("ve_target_metrics").find({"site_id": SID})}
    assert rows["widgets"]["key_events"] == 3 and "key_events" not in rows["widgets"]["reasons_if_null"]
    assert rows["gizmos"]["key_events"] is None and "no landing page row" in rows["gizmos"]["reasons_if_null"]["key_events"]
    assert rows["nopage"]["key_events"] is None and "no page" in rows["nopage"]["reasons_if_null"]["key_events"]
    mt.target_metrics(SITE, doc, [], None, None)
    assert col("ve_target_metrics").find_one({"site_id": SID, "key": "widgets"})["reasons_if_null"]["key_events"].startswith("GA4 is not connected")


# ---------------- REF-01 refresh passes ----------------

def test_refresh_pass_not_counted_in_passes_done_but_kept_in_rates(db):
    seed(runs=[run("chatgpt", 1), run("chatgpt", 2), run("chatgpt", 3, cited=True, refresh_pass=True),
               run("claude", 3, cited=True, refresh_pass=True)])
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["ai_period"]["passes_done"] == 2 and w["ai_period"]["refresh_passes"] == 1 and w["ai_period"]["runs_complete"].startswith("2 of")
    assert w["runs"] == 4 and w["citation_rate"] == 0.5


# ---------------- GOAL-14 narrative written against the plan ----------------

class FakeClient:
    def __init__(self, answer):
        self.calls, self.answer = [], answer
        self.messages = SimpleNamespace(create=self._create)

    def _create(self, model, max_tokens, messages, system=None):
        self.calls.append(messages[0]["content"])
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(self.answer(messages[0]["content"])))])


def test_weekly_facts_and_prompt_carry_the_plan(db, monkeypatch):
    seed(findings=_many_failing())
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    # Last week's plan had a failing check that passes now.
    prev_plan = json.loads(json.dumps(w["plan_to_100"], default=str))
    prev_plan["seo"]["steps"].append({"rule_id": "meta.missing", "name": "Missing meta description", "points": 1})
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": w["week_start"] - timedelta(days=7), "created_at": NOW - timedelta(days=7),
                                         "seo_score": w["seo_score"], "score_method": "opt-2", "plan_to_100": prev_plan})
    f = narrative.weekly_facts(SID, w)
    p = f["plan_to_100"]["seo"]
    assert p["current"] == w["seo_score_value"] and p["reachable"] == 100 and p["steps_left"] == len(w["plan_to_100"]["seo"]["steps"])
    assert len(p["top_steps"]) <= narrative.PLAN_STEPS and "expected_score" in p["top_steps"][0]
    assert p["moved"]["fixed_since_last_week"] == ["Missing meta description"]
    seen = {}

    def answer(prompt):
        seen["prompt"] = prompt
        top = p["top_steps"][0]
        return {"summary": f"Your SEO score is {p['current']} and it can reach {p['reachable']}.",
                "left": f"Fix {top['name']} first to reach {top['expected_score']}.",
                "changed": "Missing meta description now passes.", "actions": []}
    fc = FakeClient(answer)
    nar, note = narrative.write_weekly(fc, f)
    assert note is None and nar["left"] and str(p["top_steps"][0]["expected_score"]) in nar["text"]
    assert "plan_to_100" in seen["prompt"] and "not_checked" in seen["prompt"] and "runs_no_answer" in seen["prompt"]
    # A number not in the stored facts is still rejected.
    bad, why = narrative.write_weekly(FakeClient(lambda _: {"summary": "Your SEO score can reach 87654.", "actions": []}), f)
    assert bad is None and "87654" in why


def test_weekly_facts_without_plan_is_honest(db):
    doc = {"site_id": SID, "week_start": llm_runs.week_start(NOW), "created_at": NOW, "seo_score": None}
    f = narrative.weekly_facts(SID, doc)
    assert f["plan_to_100"] is None and f["runs_note"] is None


# ---------------- GOAL-05 backfill ----------------

def test_backfill_refuses_non_test_databases():
    for name in ("drfizz", "drfizz_prod", "", "paritytest_drfizz"):
        with pytest.raises(backfill_scores.RefusedDatabase):
            backfill_scores.guard(name)
    assert backfill_scores.guard("drfizz_paritytest") == "drfizz_paritytest"
    assert backfill_scores.guard("drfizz_paritytest_123").endswith("_123")
    assert config.MONGODB_DB.startswith("drfizz_paritytest_") and backfill_scores.guard() == config.MONGODB_DB


def test_backfill_dry_run_then_write(db, monkeypatch):
    cid = seed(findings=[F("title.missing", page(1))])
    ws = llm_runs.week_start(NOW)
    col("ve_weekly_reports").insert_many([
        {"site_id": SID, "week_start": ws - timedelta(days=7), "seo_score": 41, "geo_score": 12, "crawl_id": cid,
         "gsc_snapshot_id": ObjectId(), "bing_snapshot_at": NOW, "ga4_snapshot_id": ObjectId()},
        {"site_id": SID, "week_start": ws - timedelta(days=14), "seo_score": 30, "geo_score": 10}])
    dry = backfill_scores.run(SID)
    assert [r["status"] for r in dry["reports"]] == ["skipped", "dry_run"] and dry["reports"][0]["reason"] == "the report names no crawl"
    d = dry["reports"][1]
    assert d["before"]["seo_score"] == 41 and d["after"]["score_method"] == "opt-2" and 90 <= d["after"]["seo_score"] < 100
    assert col("ve_weekly_reports").find_one({"site_id": SID, "crawl_id": cid}).get("score_method") is None, "dry run writes nothing"
    out = backfill_scores.run(SID, write=True, now=NOW)
    w = col("ve_weekly_reports").find_one({"site_id": SID, "crawl_id": cid})
    assert out["reports"][1]["status"] == "written" and w["score_method"] == "opt-2" and w["seo_score"] == d["after"]["seo_score"]
    assert w["score_backfill"]["previous"]["seo_score"] == 41 and w["plan_to_100"]["seo"]["steps"][0]["rule_id"] == "title.missing"
    assert w["seo_coverage"] == 1.0, "the sources the report read count as fresh"
    assert col("ve_weekly_reports").find_one({"site_id": SID, "crawl_id": None})["seo_score"] == 30
    assert backfill_scores.main(["--site", SID]) == 0
    monkeypatch.setattr(config, "MONGODB_DB", "drfizz")
    assert backfill_scores.main(["--site", SID]) == 2
    with pytest.raises(backfill_scores.RefusedDatabase):
        backfill_scores.run(SID, write=True)


def test_plan_moved_counts_fixed_only_when_the_check_ran_and_passes():
    """A check that failed last week is fixed only when this week's check ran and passes (not when the crawl is
    missing, the check did not run, or it was marked not applicable)."""
    prev = {"plan_to_100": {"seo": {"steps": [{"rule_id": r, "name": r} for r in ("a.fixed", "b.not_run", "c.na", "d.gone")]}}}
    doc = {"plan_to_100": {"seo": {"steps": [], "not_checked": []}, "geo": {}},
           "seo_checks": {"onpage": {"checks": [
               {"rule_id": "a.fixed", "checked": True, "pass_share": 1.0},
               {"rule_id": "b.not_run", "checked": False, "pass_share": None},
               {"rule_id": "c.na", "checked": False, "not_applicable": True}]}}}
    assert narrative.plan_facts(doc, prev)["seo"]["moved"]["fixed_since_last_week"] == ["a.fixed"]
    # No crawl this week: no check ran, so nothing is reported as fixed.
    assert narrative.plan_facts({"plan_to_100": doc["plan_to_100"]}, prev)["seo"]["moved"]["fixed_since_last_week"] == []
