"""GOAL-13: every recommendation carries the score part it feeds and the points one fix gains (from the newest
weekly report's check rows, never estimated); recs that move no score part are flagged with the reason."""
from bson import ObjectId

from dfve import measure, scoring
from dfve.db import col
from test_scoring_e1 import SID, SITE, F, _seed_full_measure, db, page  # noqa: F401 - db is the fixture


def test_every_ruleset_rule_has_an_impact_with_a_part_or_a_reason():
    for rid, spec in scoring.all_rules().items():
        imp = scoring.rule_impact(rid, spec["family"])
        if imp["moves_score"]:
            assert imp["score"] in ("seo", "geo") and imp["part"] and imp["part_name"], rid
            assert imp["points_per_fix"] is None and imp["points_note"], f"{rid}: no report, so no points are claimed"
        else:
            assert imp["part"] is None and imp["reason"], rid


def test_stage4_rules_feed_the_expected_parts():
    want = {"meta_rules.keyword_first": ("seo", "on_page"), "meta_rules.dash_separator": ("seo", "on_page"),
            "meta_rules.stale_year_title": ("seo", "on_page"), "meta_rules.unsourced_claim": ("seo", "on_page"),
            "freshness.old_year": ("geo", "content"), "freshness.fact_superseded": ("geo", "content"),
            "brand.old_name": ("geo", "content"), "brand.schema_name": ("geo", "content"),
            "intent.page_type_mismatch": ("seo", "on_page"), "answer_first.no_direct_answer": ("geo", "content"),
            "evidence.unsourced_claims": ("geo", "content"), "internal_links.orphan_money_page": ("seo", "technical"),
            "internal_links.cluster_post_isolated": ("seo", "technical"), "internal_links.via_redirect": ("seo", "technical")}
    rules = scoring.all_rules()
    for rid, (score, part) in want.items():
        imp = scoring.rule_impact(rid, rules[rid]["family"])
        assert (imp["score"], imp["part"], imp["moves_score"]) == (score, part, True), rid
    res = scoring.rule_impact("citation_gap.prompt_not_cited", rules["citation_gap.prompt_not_cited"]["family"])
    assert res["moves_score"] is False and "result" in res["reason"]


def test_points_come_from_the_report_check_row_shared_over_failing_pages():
    rows = {"h1.missing": ("seo", "on_page", {"rule_id": "h1.missing", "checked": True, "points": 3.0, "failing": 2}),
            "img.alt_missing": ("seo", "on_page", {"rule_id": "img.alt_missing", "checked": False, "reason": "not crawled"})}
    a = scoring.rule_impact("h1.missing", "Headings", rows, "w1")
    assert a["points_total"] == 3.0 and a["points_per_fix"] == 1.5 and a["points_week"] == "w1"
    b = scoring.rule_impact("img.alt_missing", "Accessibility", rows, "w1")
    assert b["points_per_fix"] is None and b["points_note"] == "not crawled"
    merged = scoring.rec_impact({"rule_id": "h1.missing", "members": [{"rule_id": "h1.missing"}, {"rule_id": "gsc.no_impressions"}]},
                                rows, "w1")
    assert merged["moves_score"] is True and merged["points_per_fix"] == 1.5 and merged["parts"] == [{"score": "seo", "part": "on_page"}]
    gone = scoring.rec_impact({"rule_id": "gsc.no_impressions"}, rows, "w1")
    assert gone["moves_score"] is False and gone["points_per_fix"] is None and gone["reason"]


def test_measure_stamps_open_recs_and_flags_those_that_move_no_score(db):
    cid = _seed_full_measure(with_runs=False)
    col("ve_findings").insert_many([{"site_id": SID, "crawl_id": cid, **F("h1.missing", page(i), metrics={"h1_count": 0})} for i in (3, 4)])
    a, b, c = ObjectId(), ObjectId(), ObjectId()
    col("ve_recommendations").insert_many([
        {"_id": a, "site_id": SID, "rule_id": "h1.missing", "family": "Headings", "url": page(3), "status": "proposed"},
        {"_id": b, "site_id": SID, "rule_id": "citation_gap.prompt_not_cited", "family": "GEO", "url": page(5), "status": "proposed"},
        {"_id": c, "site_id": SID, "rule_id": "h1.missing", "family": "Headings", "url": page(9), "status": "resolved"}])
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    row = next(x for x in w["seo_checks"]["on_page"]["checks"] if x["rule_id"] == "h1.missing")
    ra = col("ve_recommendations").find_one({"_id": a})["score_impact"]
    assert ra["moves_score"] and (ra["score"], ra["part"]) == ("seo", "on_page")
    assert ra["points_per_fix"] == round(row["points"] / row["failing"], 2) > 0 and ra["points_week"] == w["week_start"]
    rb = col("ve_recommendations").find_one({"_id": b})["score_impact"]
    assert rb["moves_score"] is False and rb["points_per_fix"] is None and rb["reason"]
    assert "score_impact" not in col("ve_recommendations").find_one({"_id": c}), "closed recs are left alone"
    # A second stamp with the same report writes nothing.
    assert scoring.stamp_recs(SID)["updated"] == 0
