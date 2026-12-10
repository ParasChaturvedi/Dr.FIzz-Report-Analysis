"""Fix batch E1: score definition and honesty (QA-ISSUES ENG-01, ENG-03, ENG-04, ENG-05, ENG-10, ENG-11, ENG-13,
ENG-19, ENG-20, G14, G17). Owner decision 2026-12-09: the SEO and GEO scores are optimisation scores that reach 100
when every check the tool and plugin can fix passes; rankings, citations and mentions are results beside them.
Mongo is the test database; no external calls."""
import re
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import config, crawl as crawl_mod, llm_runs, measure, measure_targets as mt, narrative, ruleset, rules, scoring, signals
from dfve.db import col

SID = "engine-test-scoring-e1"
HOST = "e1.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {"site_name": "Acme"}}
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles", "ve_dfs_snapshots",
        "ve_weekly_reports", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots",
        "ve_llm_month_plans", "ve_targets", "ve_baselines", "ve_rank_checks", "ve_bing_ranks", "ve_target_metrics", "ve_changes",
        "ve_shortlist_suggestions", "ve_site_settings", "ve_shortlist_overrides", "ve_recommendations")
UTC = timezone.utc
NOW = datetime(2027, 3, 17, 12, tzinfo=UTC)
DASH = re.compile("[–—]")


@pytest.fixture
def db(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(llm_runs, "_now", lambda: NOW)
    yield
    wipe()


def all_families_ok():
    return {n: {"status": "ok"} for n in (ruleset.load().get("families") or {})}


def full_crawl(pages=10, **kw):
    """A crawl where every data source and rule family was checked."""
    c = {"page_count": pages, "fetched": pages, "discovery": {"ai_bots": {"GPTBot": True}, "llms_txt": "found"},
         "families": all_families_ok(),
         "scoring_inputs": {"sources": ["bing", "dataforseo", "ga4", "gsc", "wordpress"], "unchecked_rules": [], "family_checked": {},
                            "denominators": {"geo.faq_schema_missing": 4, "gsc.question_gap": 5}}}
    c.update(kw)
    return c


FRESH = {"gsc", "bing", "ga4"}


def F(rule_id, url, family=None, metrics=None):
    fam = family or scoring.all_rules()[rule_id]["family"]
    return {"rule_id": rule_id, "family": fam, "url": url, "evidence": {"metrics": metrics or {}}}


def page(i):
    return f"https://{HOST}/p{i}/"


# ---------------- ENG-04: every family maps to a part or to the not scored set ----------------

def test_every_ruleset_family_and_rule_maps_to_a_part_or_not_scored():
    c = scoring.cfg()
    families = {r["family"] for r in scoring.all_rules().values()} | {"Target"}  # Target: findings written by target.py
    parts = {f"{s}.{p}" for s, ps in c["scores"].items() for p in ps}
    for fam in families:
        mapped, excluded = fam in c["families"], fam in c["not_scored"]
        assert mapped != excluded, f"family {fam} must map to exactly one part or be not scored"
        if mapped:
            assert c["families"][fam] in parts
        else:
            assert c["not_scored"][fam] and not DASH.search(c["not_scored"][fam])
    for rid, part in scoring.mapping_report().items():
        assert part in parts or part == "not_scored", rid
    # The families the old score left out now count.
    assert scoring.part_of("h1.missing", "Headings") == "seo.on_page"
    assert scoring.part_of("gsc.not_indexed", "Indexing") == "seo.technical"
    assert scoring.part_of("gsc.canonical_mismatch", "Indexing") == "seo.technical"
    assert scoring.part_of("wp.not_crawlable", "Indexing") == "seo.technical"
    assert scoring.part_of("bing.crawl_issue", "Bing") == "seo.technical"
    assert scoring.part_of("kw.striking_distance_title", "Keywords") == "seo.on_page"
    # Results never feed a score.
    for rid in ("citation_gap.prompt_not_cited", "ga4.no_ai_referrals", "gsc.no_impressions", "bing.striking_distance", "gsc.low_ctr"):
        assert scoring.part_of(rid, scoring.all_rules()[rid]["family"]) == "not_scored", rid
    # Weights of each score add up to 1.
    for s, ps in c["scores"].items():
        assert abs(sum(ps.values()) - 1) < 1e-9, s


def test_indexing_findings_count_when_the_source_was_checked_this_run():
    f = [F("gsc.not_indexed", page(1)), F("h1.missing", page(2))]
    on = scoring.compute(full_crawl(), f, fresh=FRESH)
    tech = {r["rule_id"]: r for r in on["seo"]["detail"]["technical"]["checks"]}
    onp = {r["rule_id"]: r for r in on["seo"]["detail"]["on_page"]["checks"]}
    assert tech["gsc.not_indexed"]["checked"] and tech["gsc.not_indexed"]["failing"] == 1
    assert onp["h1.missing"]["failing"] == 1
    assert on["seo"]["score"] < 100
    # Search Console not read in that analysis: the rule leaves the checklist (never a pass) and coverage drops.
    off = scoring.compute(full_crawl(scoring_inputs={**full_crawl()["scoring_inputs"], "sources": ["wordpress"]}), f, fresh=FRESH)
    t2 = {r["rule_id"]: r for r in off["seo"]["detail"]["technical"]["checks"]}
    assert t2["gsc.not_indexed"]["checked"] is False and "Search Console" in t2["gsc.not_indexed"]["reason"]
    assert off["seo"]["coverage"] < on["seo"]["coverage"] == 1.0


# ---------------- ENG-01: 100 is reachable; results stay out of the scores ----------------

def test_a_site_passing_every_check_scores_100_with_no_citations_or_rankings():
    out = scoring.compute(full_crawl(), [], fresh=FRESH)
    assert out["seo"]["score"] == 100 and out["geo"]["score"] == 100
    assert out["seo"]["status"] == "complete" and out["geo"]["coverage"] == 1.0
    assert set(out["seo"]["parts"]) == {"technical", "on_page"} and set(out["geo"]["parts"]) == {"readiness", "content"}
    assert out["method"] == "opt-2" and out["seo"]["blockers"] == []
    # Outcome findings (AI citations, Search Console CTR) do not lower either score.
    out2 = scoring.compute(full_crawl(), [F("citation_gap.prompt_not_cited", page(1)), F("gsc.low_ctr", page(2)),
                                          F("ga4.no_ai_referrals", f"https://{HOST}/")], fresh=FRESH)
    assert out2["seo"]["score"] == 100 and out2["geo"]["score"] == 100


def _seed_full_measure(with_runs=True):
    cid = ObjectId()
    col("plugin_sites").insert_one(SITE)
    col("ve_crawls").insert_one({"_id": cid, "site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=2), **full_crawl(),
                                 "discovery": {"ai_bots": {"GPTBot": True}, "llms_txt": "found", "discovered_urls": 900, "sampled": True}})
    col("ve_crawl_pages").insert_many([{"site_id": SID, "crawl_id": cid, "url": page(i)} for i in range(10)])
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1),
                                        "top_queries": [{"query": "widgets", "position": 4.0, "clicks": 1, "impressions": 50}]})
    col("ve_bing_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1)})
    col("ve_ga4_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": NOW - timedelta(days=1)})
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"],
                                       "items": [{"keyword": "widgets", "location": "India", "position": 1},
                                                 {"keyword": "gadgets", "location": "India", "position": 2},
                                                 {"keyword": "gizmos", "location": "India", "position": 3}]})
    if with_runs:
        col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
        col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best widgets"})
        col("ve_platform_runs").insert_many([
            {"site_id": SID, "prompt_set_version": 1, "prompt": "best widgets", "engine": e, "run_number": 1, "has_answer": True,
             "cited": False, "mentioned": False, "brands_named": [], "month_start": datetime(2027, 3, 1, tzinfo=UTC),
             "captured_at": NOW - timedelta(days=1)} for e in ("chatgpt", "claude")])
    return cid


def test_weekly_report_stores_scores_results_and_method_separately(db):
    _seed_full_measure()
    out = measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert out["seo_score"] == 100 and out["geo_score"] == 100, "no AI citation and no top 10 rank: the scores still reach 100"
    assert w["score_method"] == "opt-2" and w["seo_score_status"] == "complete" and w["geo_coverage"] == 1.0
    assert "rankings" not in w["seo_parts"] and "citations" not in w["geo_parts"] and "mentions" not in w["geo_parts"]
    r = w["results"]
    assert r["citation_rate"] == 0.0 and r["mention_rate"] == 0.0 and r["runs"] == 2
    # Rankings: Search Console position for "widgets"; the shortlist build time positions are never used (ENG-10).
    assert r["rankings"]["measured"] == 1 and r["rankings"]["not_measured"] == 2 and r["rankings"]["sources"] == {"rank_checker": 0, "gsc": 1}
    assert r["rankings"]["top10_share"] == 1.0 and w["avg_rank"] == 4.0 and w["keywords_ranked"] == 1
    assert w["score_weights"]["seo"] == {"technical": 0.5, "on_page": 0.5}
    assert w["pages_scored"] == 10 and w["pages_discovered"] == 900 and w["pages_sampled"] is True
    assert set(w["not_scored"]) >= {"Search Console", "Engagement", "Tracking"}


def test_old_outcome_scores_are_not_compared_with_opt2_scores(db):
    ws = llm_runs.week_start(NOW)
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": ws - timedelta(weeks=1), "seo_score": 40, "geo_score": 10,
                                         "gsc_clicks": 5})
    doc = {"site_id": SID, "week_start": ws, "seo_score": 90, "geo_score": 80, "gsc_clicks": 8, "score_method": "opt-2", "runs": 0, "ai_period": {}}
    lw = {x["metric"]: x for x in mt.headline_deltas(SID, doc)["vs_last_week"]}
    assert lw["seo_score"]["change"] is None and "score method changed" in lw["seo_score"]["reason_if_null"]
    assert lw["geo_score"]["change"] is None and not DASH.search(lw["geo_score"]["reason_if_null"])
    assert lw["gsc_clicks"]["change"] == 3, "other metrics still compare"
    col("ve_weekly_reports").insert_one(doc)
    tl = mt.timeline(SID, ws)
    assert any(e["type"] == "score_method_changed" and e["from"] == "outcome-1" and e["to"] == "opt-2" for e in tl)
    f = narrative.weekly_facts(SID, doc)
    assert f["change"]["seo_score"] is None and f["change"]["gsc_clicks"] == "+3" and f["score_method"] == "opt-2"


# ---------------- ENG-03: partial data is never a full score; missing GSC is not a pass ----------------

def test_question_check_is_not_a_pass_without_fresh_search_console():
    out = scoring.compute(full_crawl(), [], fresh={"bing", "ga4"})
    rd = {r["rule_id"]: r for r in out["geo"]["detail"]["readiness"]["checks"]}
    assert rd["gsc.question_gap"]["checked"] is False and "Search Console" in rd["gsc.question_gap"]["reason"]
    assert out["geo"]["coverage"] < 1 and out["geo"]["complete"] is False


def test_score_under_the_coverage_floor_is_partial_not_published():
    # Only the readiness checks could run: every content rule family was skipped.
    c = full_crawl(families={n: {"status": "skipped"} for n in ruleset.load()["families"]})
    out = scoring.compute(c, [], fresh=FRESH)
    g = out["geo"]
    assert g["score"] is None and g["value"] == 99 and g["status"] == "partial"  # every check that ran passed, but not all ran
    assert g["partial_label"] == "partial: AI readiness only" and g["parts"]["content"] is None
    assert "70%" in g["reason"] and not DASH.search(g["reason"])
    no = scoring.compute(None, [])
    assert no["seo"]["score"] is None and no["seo"]["status"] == "no_data"


# ---------------- ENG-05: accepted exceptions leave the score until the evidence changes ----------------

def test_not_applicable_findings_leave_the_score_and_come_back_when_the_evidence_changes():
    f = [F("content.thin", page(i), metrics={"word_count": 120}) for i in range(5)]
    base = scoring.compute(full_crawl(), f, fresh=FRESH)
    row = next(r for r in base["seo"]["detail"]["on_page"]["checks"] if r["rule_id"] == "content.thin")
    assert row["failing"] == 5 and row["denominator"] == 10
    recs = [{"rule_id": "content.thin", "url": page(i), "status": "not_applicable", "evidence": {"metrics": {"word_count": 120}},
             "exception": {"reason": "Contact page, short on purpose", "evidence": {"metrics": {"word_count": 120}}}} for i in range(5)]
    recs.append({"rule_id": "content.thin", "url": page(9), "status": "rejected", "exception": None, "evidence": {}})  # no reason: still counts
    ex = scoring.exceptions_of(recs)
    assert len(ex) == 5
    out = scoring.compute(full_crawl(), f, exceptions=ex, fresh=FRESH)
    row = next(r for r in out["seo"]["detail"]["on_page"]["checks"] if r["rule_id"] == "content.thin")
    assert row["failing"] == 0 and row["denominator"] == 5 and row["excepted"] == 5 and row["pass_share"] == 1.0
    assert len(out["accepted_exceptions"]) == 5 and out["accepted_exceptions"][0]["reason"] == "Contact page, short on purpose"
    assert out["seo"]["score"] == 100
    # The page changed (new word count): the exception no longer holds.
    f2 = [F("content.thin", page(0), metrics={"word_count": 90})] + f[1:]
    out2 = scoring.compute(full_crawl(), f2, exceptions=ex, fresh=FRESH)
    assert len(out2["reraised"]) == 1 and out2["seo"]["score"] < 100
    # A rejection with a reason is an accepted exception too.
    assert scoring.exception_hash({"status": "rejected", "exception": {"reason": "We keep this title"}, "evidence": {"metrics": {}}})
    assert scoring.exception_hash({"status": "rejected", "exception": {"reason": "  "}}) is None


def test_site_check_marked_not_applicable_leaves_the_checklist():
    f = [F("geo.llms_txt_missing", f"https://{HOST}/")]
    ex = scoring.exceptions_of([{"rule_id": "geo.llms_txt_missing", "url": f"https://{HOST}", "status": "not_applicable",
                                 "exception": {"reason": "We decided against llms.txt"}, "evidence": {"metrics": {}}}])
    out = scoring.compute(full_crawl(), f, exceptions=ex, fresh=FRESH)
    row = next(r for r in out["geo"]["detail"]["readiness"]["checks"] if r["rule_id"] == "geo.llms_txt_missing")
    assert row.get("accepted") and out["geo"]["score"] == 100 and out["geo"]["coverage"] == 1.0


def test_measure_reads_exceptions_from_recommendations(db):
    cid = _seed_full_measure(with_runs=False)
    col("ve_findings").insert_one({"site_id": SID, "crawl_id": cid, **F("h1.missing", page(3), metrics={"h1_count": 0})})
    measure.build(SITE)
    assert col("ve_weekly_reports").find_one({"site_id": SID})["seo_score"] < 100
    col("ve_recommendations").insert_one({"site_id": SID, "rule_id": "h1.missing", "url": page(3), "status": "not_applicable",
                                          "evidence": {"metrics": {"h1_count": 0}}, "decided_at": NOW,
                                          "exception": {"reason": "Landing page uses a logo heading", "evidence": {"metrics": {"h1_count": 0}}}})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["seo_score"] == 100 and w["accepted_exceptions"][0]["rule_id"] == "h1.missing"


def test_utility_pages_are_not_thin_or_short_titled():
    pages = [{"url": f"https://{HOST}/", "status": 200, "content_type": "text/html", "word_count": 900, "title": "A" * 55,
              "meta_description": "d" * 140, "h1": ["x"], "lang": "en", "viewport": True, "schema_types": ["Organization"]}]
    for path in ("cart/", "privacy-policy/", "blog/post/"):
        pages.append({"url": f"https://{HOST}/{path}", "status": 200, "content_type": "text/html", "word_count": 50, "title": "Short",
                      "meta_description": "d" * 140, "h1": ["x"], "schema_types": ["WebPage"]})
    out = rules.evaluate({"pages": pages, "discovery": {"sitemaps": ["x"]}, "base": f"https://{HOST}/"})
    got = {(f["rule_id"], f["url"].split(HOST)[1]) for f in out}
    assert ("content.thin", "/blog/post/") in got and ("title.too_short", "/blog/post/") in got
    assert not any(p in ("/cart/", "/privacy-policy/") for r, p in got if r in ("content.thin", "title.too_short"))


# ---------------- ENG-10: rankings source per keyword ----------------

def test_rankings_use_this_weeks_rank_checker_then_fresh_search_console(db):
    kw = {"locations": ["India"], "items": [{"keyword": k, "location": "India", "position": 1} for k in ("a", "b", "c", "d")]
          + [{"keyword": "a", "location": "Pune", "position": 1}]}
    col("ve_rank_checks").insert_many([
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "a", "location": "India", "rank": 14, "checked_at": NOW - timedelta(days=2)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "b", "location": "India", "rank": None, "checked_at": NOW - timedelta(days=1)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "c", "location": "India", "rank": 2, "checked_at": NOW - timedelta(days=20)},
        {"site_id": SID, "source": "itzfizz_rank_checker", "keyword": "d", "location": "India", "rank": 3, "error": "google_blocked",
         "checked_at": NOW - timedelta(days=1)}])
    gsc = {"top_queries": [{"query": "a", "position": 1.0}, {"query": "c", "position": 6.0}]}
    r = measure.rankings_result(SID, kw, gsc, NOW)
    # a: rank checker 14 (beats Search Console 1); b: checked, not found; c: old check, Search Console 6; d: error, no GSC row
    assert r["total"] == 4 and r["measured"] == 3 and r["not_measured"] == 1
    assert r["sources"] == {"rank_checker": 2, "gsc": 1} and sorted(r["ranks"]) == [6.0, 14]
    assert r["top10"] == 1 and r["top10_share"] == round(1 / 3, 4)
    none = measure.rankings_result(SID, kw, None, NOW + timedelta(days=30))
    assert none["measured"] == 0 and none["top10_share"] is None and none["note"]


def test_ranked_keywords_position_is_the_organic_rank_group(monkeypatch):
    from dfve import dataforseo
    monkeypatch.setattr(dataforseo, "post", lambda *a, **k: {"cost": 0, "result": [{"total_count": 1, "items": [
        {"keyword_data": {"keyword": "widgets"}, "ranked_serp_element": {"serp_item": {"rank_group": 3, "rank_absolute": 7, "url": "u"}}}]}]})
    it = dataforseo.ranked_keywords("x.com", "India", "en", host="x.com", site_id=SID, job_id=None)["items"][0]
    assert it["position"] == 3 and it["rank_absolute"] == 7


# ---------------- ENG-11: stale snapshots are not used ----------------

def test_stale_search_console_and_crawl_are_named_not_used(db):
    cid = _seed_full_measure(with_runs=False)
    col("ve_gsc_snapshots").update_many({"site_id": SID}, {"$set": {"created_at": NOW - timedelta(days=9)}})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["gsc_snapshot_id"] is None and w["gsc_clicks"] is None
    assert any(m.startswith("Search Console (latest is from") for m in w["missing"])
    assert w["results"]["rankings"]["measured"] == 0, "a stale Search Console position is not a rank"
    rd = {r["rule_id"]: r for r in w["readiness_checks"]}
    assert rd["gsc.question_gap"]["checked"] is False
    assert w["crawl_id"] == cid and w["crawl_at"] is not None and w["bing_snapshot_at"] is not None
    col("ve_crawls").update_one({"_id": cid}, {"$set": {"created_at": NOW - timedelta(days=15)}})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["seo_score"] is None and w["seo_score_status"] == "no_data" and any(m.startswith("site crawl (latest is from") for m in w["missing"])


# ---------------- ENG-13: share of voice ----------------

def test_headline_share_of_voice_uses_tracked_competitors_and_word_boundaries(db):
    col("plugin_sites").insert_one(SITE)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best widgets"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "competitors": [{"name": "Rival Co", "domain": "rival.com"}]})
    m = datetime(2027, 3, 1, tzinfo=UTC)
    runs = [("chatgpt", 1, True, ["Acme", "Rival Co", "Other Brand"]), ("chatgpt", 2, False, ["Rival Co", "Acmeworks"]),
            ("claude", 1, True, ["Acme", "Third Brand"])]
    col("ve_platform_runs").insert_many([{"site_id": SID, "prompt_set_version": 1, "prompt": "best widgets", "engine": e, "run_number": k,
                                          "has_answer": True, "cited": False, "mentioned": men, "brands_named": b, "month_start": m,
                                          "captured_at": NOW - timedelta(days=1)} for e, k, men, b in runs])
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    # tracked: us 2 (chatgpt 1, claude 1) vs Rival 2 (chatgpt runs 1 and 2) = 0.5
    assert w["share_of_voice"] == 0.5 and w["results"]["share_of_voice"] == 0.5
    # all brands: us 2 vs rival 2 + other 1 + acmeworks 1 + third 1 = 2 / 7; "acmeworks" is not us
    assert w["share_of_voice_all_brands"] == round(2 / 7, 4)
    assert measure._is_us("acme ltd", SITE) and not measure._is_us("acmeworks", SITE)


# ---------------- ENG-19: readiness denominators ----------------

def test_readiness_denominators_are_eligible_pages_and_question_searches():
    pages = [{"url": f"https://{HOST}/{i}/", "status": 200, "word_count": 400, "h2": ["How do widgets work?", "What do they cost?"] if i < 3 else ["Our story"]}
             for i in range(20)]
    gsc = {"status": "ok", "top_queries": [{"query": "how to fix a widget", "position": 12, "impressions": 100, "page": "p1"},
                                           {"query": "what is a widget", "position": 3, "impressions": 100, "page": "p2"},
                                           {"query": "widget shop", "position": 9, "impressions": 100, "page": "p3"}]}
    d = signals.denominators({"pages": pages}, gsc)
    assert d == {"geo.faq_schema_missing": 3, "gsc.question_gap": 2}
    assert signals.denominators({"pages": pages}, None)["gsc.question_gap"] is None
    # 2 of 3 eligible pages lack FAQ markup: pass share 1/3, not 1 - 2/20.
    f = [F("geo.faq_schema_missing", f"https://{HOST}/{i}/") for i in range(2)]
    c = full_crawl(pages=20, scoring_inputs={**full_crawl()["scoring_inputs"], "denominators": d})
    row = next(r for r in scoring.compute(c, f, fresh=FRESH)["geo"]["detail"]["readiness"]["checks"] if r["rule_id"] == "geo.faq_schema_missing")
    assert row["denominator"] == 3 and row["pass_share"] == round(1 - 2 / 3, 4)
    # No page asks questions: the FAQ check does not apply (not a pass, not a fail).
    c0 = full_crawl(scoring_inputs={**full_crawl()["scoring_inputs"], "denominators": {"geo.faq_schema_missing": 0, "gsc.question_gap": 5}})
    row0 = next(r for r in scoring.compute(c0, [], fresh=FRESH)["geo"]["detail"]["readiness"]["checks"] if r["rule_id"] == "geo.faq_schema_missing")
    assert row0["checked"] is False and row0.get("not_applicable")


# ---------------- ENG-20: page cap rotation ----------------

def test_crawl_samples_a_moving_slice_above_the_page_cap():
    base = "https://x.com/"
    q = [base] + [f"https://x.com/{i}/" for i in range(25)]
    same, n, sampled, _ = crawl_mod.sample_pages(q, base, 50)
    assert same == q and n == 26 and sampled is False
    w1, n, sampled, o1 = crawl_mod.sample_pages(q, base, 10, datetime(2027, 3, 1, tzinfo=UTC))
    w2, _, _, o2 = crawl_mod.sample_pages(q, base, 10, datetime(2027, 3, 8, tzinfo=UTC))
    assert n == 26 and sampled and len(w1) == len(w2) == 10 and w1[0] == w2[0] == base
    assert o1 != o2 and set(w1[1:]) != set(w2[1:])
    seen = set()
    for k in range(3):
        seen |= set(crawl_mod.sample_pages(q, base, 10, datetime(2027, 3, 1, tzinfo=UTC) + timedelta(weeks=k))[0])
    assert seen == set(q), "three weeks cover every page"


# ---------------- G14: weighted checklist, not per URL binary ----------------

def test_site_blocker_counts_and_one_template_defect_does_not_zero_a_part():
    pages = 200
    one = scoring.compute(full_crawl(pages=pages), [F("site.sitemap_missing", f"https://{HOST}/")], fresh=FRESH)
    tech = one["seo"]["detail"]["technical"]
    sm = next(r for r in tech["checks"] if r["rule_id"] == "site.sitemap_missing")
    assert sm["scope"] == "site" and sm["pass_share"] == 0.0
    assert tech["score"] < 95, "a missing sitemap costs its full weight, not 1 of 200 pages"
    # A template defect on every page: one rule fails everywhere, the other on page checks still pass.
    every = scoring.compute(full_crawl(pages=pages), [F("meta.missing", f"https://{HOST}/p{i}/") for i in range(pages)], fresh=FRESH)
    assert every["seo"]["detail"]["on_page"]["score"] > 80
    # URLs are normalised and only crawled URLs count.
    crawled = {scoring.norm_url(page(i)) for i in range(10)}
    f = [F("h1.missing", page(1)), F("h1.missing", page(1).replace("https://", "http://www.").rstrip("/")),
         F("h1.missing", f"https://{HOST}/not-crawled/")]
    row = next(r for r in scoring.compute(full_crawl(), f, fresh=FRESH, crawled_urls=crawled)["seo"]["detail"]["on_page"]["checks"]
               if r["rule_id"] == "h1.missing")
    assert row["failing"] == 1 and row["denominator"] == 10


# ---------------- G17: path to 100 ----------------

def test_blockers_carry_points_that_add_up_to_the_gap():
    f = [F("site.sitemap_missing", f"https://{HOST}/"), F("title.missing", page(1)), F("geo.llms_txt_missing", f"https://{HOST}/"),
         F("answer_first.no_direct_answer", page(2))]
    out = scoring.compute(full_crawl(), f, fresh=FRESH)
    for s in ("seo", "geo"):
        b = out[s]["blockers"]
        assert b == sorted(b, key=lambda x: -x["points"]) and all(x["points"] > 0 for x in b)
        assert abs(sum(x["points"] for x in b) - (100 - out[s]["value"])) <= 1.0
    assert {x["rule_id"] for x in out["geo"]["blockers"]} == {"geo.llms_txt_missing", "answer_first.no_direct_answer"}
    assert out["seo"]["blockers"][0]["rule_id"] == "site.sitemap_missing"
    t = next(x for x in out["seo"]["blockers"] if x["rule_id"] == "title.missing")
    assert t["points_per_fix"] == t["points"] and t["failing"] == 1


def test_weekly_report_stores_readiness_checks_and_blockers(db):
    cid = _seed_full_measure(with_runs=False)
    col("ve_findings").insert_one({"site_id": SID, "crawl_id": cid, **F("geo.llms_txt_missing", f"https://{HOST}/")})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    ids = {r["rule_id"] for r in w["readiness_checks"]}
    assert {"geo.ai_bots_blocked", "geo.llms_txt_missing", "geo.org_schema_missing", "geo.faq_schema_missing", "gsc.question_gap"} <= ids
    assert w["geo_blockers"][0]["rule_id"] == "geo.llms_txt_missing" and w["geo_score"] < 100
    assert w["geo_checks"]["readiness"]["checks"] and w["seo_blockers"] == []


# ---------------- analyze: scoring inputs on the crawl, exceptions kept and re-raised ----------------

class _Lease:
    def progress(self, step, detail=""):
        pass


def test_analyze_stores_scoring_inputs_and_reraises_changed_exceptions(fake_site, monkeypatch, tmp_path):
    from dfve import analyze, copywriter
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(copywriter, "write", lambda items: ({}, None))
    sid = "engine-test-e1-analyze"
    cols = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots", "ve_paid_cache")
    for c in cols:
        col(c).delete_many({"site_id": sid})
    col("plugin_sites").insert_one({"site_id": sid, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "UTC", "locale": "en"}})
    try:
        job = {"_id": ObjectId(), "site_id": sid, "payload": {}}
        analyze.run(job, _Lease())
        cd = col("ve_crawls").find_one({"site_id": sid})
        si = cd["scoring_inputs"]
        assert si["sources"] == [] and si["denominators"]["gsc.question_gap"] is None
        assert isinstance(si["denominators"]["geo.faq_schema_missing"], int) and isinstance(si["family_checked"], dict)
        assert cd["discovery"]["discovered_urls"] >= 4 and cd["discovery"]["sampled"] is False
        rec = col("ve_recommendations").find_one({"site_id": sid, "rule_id": "h1.missing"})
        col("ve_recommendations").update_one({"_id": rec["_id"]}, {"$set": {"status": "not_applicable", "exception": {
            "reason": "Heading comes from the theme logo", "evidence": rec["evidence"]}}})
        r2 = analyze.run({**job, "_id": ObjectId()}, _Lease())
        assert r2["reraised"] == 0 and col("ve_recommendations").count_documents({"site_id": sid, "rule_id": "h1.missing"}) == 1
        assert col("ve_recommendations").find_one({"_id": rec["_id"]})["status"] == "not_applicable"
        # The evidence the exception was decided on no longer matches: it is open again.
        col("ve_recommendations").update_one({"_id": rec["_id"]}, {"$set": {"exception.evidence": {"metrics": {"h1_count": 7}}}})
        r3 = analyze.run({**job, "_id": ObjectId()}, _Lease())
        back = col("ve_recommendations").find_one({"_id": rec["_id"]})
        assert r3["reraised"] == 1 and back["status"] == "proposed" and back["reraised_from"] == "not_applicable" and back["exception"] is None
    finally:
        for c in cols:
            col(c).delete_many({"site_id": sid})


def test_score_never_shows_100_while_a_check_could_not_run():
    # Search Console data is stale: its checks leave the checklist, everything else passes.
    out = scoring.compute(full_crawl(), [], fresh=set())
    for s in ("seo", "geo"):
        if out[s]["coverage"] < 1 and out[s]["value"] is not None:
            assert out[s]["value"] <= 99 and out[s]["complete"] is False
    assert out["seo"]["coverage"] < 1 and out["seo"]["value"] == 99
