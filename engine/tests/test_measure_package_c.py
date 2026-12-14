"""Package C, Stage 5 Measure and the plan to 100 (spec p.4 and p.7, GOAL-11, GOAL-12):
per target judgement only after 4 weekly runs after the baseline month ("too early" before), the AI side after a
full month of AI passes, change annotations per target, the correlation note on every comparison, the headline
baseline judgement, and the plan to 100 with evidence per step and who fixes how much. Test database only."""
import re
from datetime import timedelta

from bson import ObjectId

from dfve import measure_targets as mt, scoring
from dfve.db import col

from test_measure_stage07 import DASH, PAGE, SID, SITE, _gsc, _targets_setup, d, db, q  # noqa: F401  (db is a fixture)
from test_measure_goal import FRESH, _many_failing, full_crawl

NOTE = "This is correlation, not proof that the change caused it."


def _week(ws, rank, clicks, pos=4.2, ai=None, runs=None):
    gsc = _gsc(ws + timedelta(days=1), [q("bookkeeping software", pos, clicks, 200, PAGE)],
               [{"page": PAGE, "position": pos, "clicks": clicks, "impressions": 200}])
    col("ve_rank_checks").insert_one({"site_id": SID, "keyword": "bookkeeping software", "location": "India", "rank": rank, "url": PAGE,
                                      "checked_at": ws, "source": "itzfizz_rank_checker", "error": None})
    doc = {"week_start": ws, "prompt_set_version": 1,
           "ai_period": ai or {"month_start": d(2027, 1, 1), "period": "2027-01", "passes_done": 1, "runs_planned": 3}}
    mt.target_metrics(SITE, doc, runs or [], gsc, None)
    return col("ve_target_metrics").find_one({"site_id": SID, "kind": "keyword", "week_start": ws})


def test_target_judged_only_after_4_weekly_runs_after_the_baseline_month(db):
    runs = _targets_setup()  # baseline: 2027-01, rank 12 (rank checker), Search Console position 9, 4 clicks, CTR 0.02
    col("ve_changes").insert_one({"site_id": SID, "action": "applied", "url": PAGE, "field": "seo_title", "recommendation_id": "r1",
                                  "at": d(2027, 2, 3), "before": "old", "after": "new"})
    weeks = [d(2027, 2, 1) + timedelta(weeks=i) for i in range(4)]
    first = _week(weeks[0], 5, 20, runs=runs)
    j = first["judgement"]
    assert j["search"]["verdict"] == "too early (1 of 4 weeks)" and j["search"]["weeks_after"] == 1 and j["search"]["metrics"] == []
    assert j["note"] == NOTE and first["note"] == NOTE and not DASH.search(j["method"])
    # the change on the target page is annotated, newest first, with how long ago it was
    assert first["changes_count"] == 1 and first["changes"][0]["field"] == "seo_title" and first["changes"][0]["action"] == "applied"
    assert j["weeks_since_last_change"] == 0
    for w in weeks[1:3]:
        assert _week(w, 5, 20, runs=runs)["judgement"]["search"]["verdict"].startswith("too early")
    last = _week(weeks[3], 5, 20, runs=runs)
    s = last["judgement"]["search"]
    assert s["weeks_after"] == 4 and s["verdict"] == "improved"
    m = {x["metric"]: x for x in s["metrics"]}
    assert m["rank"]["before"] == 12 and m["rank"]["after"] == 5 and m["rank"]["direction"] == "better"
    assert m["gsc_clicks"]["direction"] == "better" and m["gsc_position"]["direction"] == "better"
    # position 9 (6-10) against 4.2 (4-5): CTR is never judged across buckets
    assert m["gsc_ctr"]["direction"] is None and m["gsc_ctr"]["reason_if_null"] == "moved from 6-10 to 4-5"
    assert last["judgement"]["weeks_since_last_change"] == 3


def test_target_judgement_ai_side_needs_a_full_month_after_the_baseline(db):
    runs = _targets_setup()
    partial = {"month_start": d(2027, 3, 1), "period": "2027-03", "passes_done": 2, "runs_planned": 3}
    p = None
    _week(d(2027, 3, 1), 5, 20, ai=partial, runs=runs)
    p = col("ve_target_metrics").find_one({"site_id": SID, "kind": "prompt", "week_start": d(2027, 3, 1)})
    assert p["judgement"]["ai"]["verdict"] == "too early (0 of 1 full month)"
    assert p["judgement"]["search"]["verdict"] is None and "AI answers" in p["judgement"]["search"]["reason_if_null"]
    full = {**partial, "passes_done": 3}
    _week(d(2027, 3, 8), 5, 20, ai=full, runs=runs)
    p = col("ve_target_metrics").find_one({"site_id": SID, "kind": "prompt", "week_start": d(2027, 3, 8)})
    a = p["judgement"]["ai"]
    # baseline 0 of 3 cited, 1 of 3 named; this month 2 of 3 cited, 3 of 3 named
    m = {x["metric"]: x for x in a["metrics"]}
    assert a["months_after"] == 1 and a["verdict"] == "improved" and m["citation_rate"]["direction"] == "better"
    assert m["citation_rate"]["before"] == 0.0 and m["citation_rate"]["after"] == round(2 / 3, 4)


def test_target_without_baseline_is_not_judged_and_says_why(db):
    runs = _targets_setup()
    col("ve_baselines").delete_many({"site_id": SID})
    k = _week(d(2027, 3, 15), 5, 20, runs=runs)
    assert k["judgement"]["search"]["verdict"] is None and k["judgement"]["search"]["reason_if_null"] == "no baseline has been frozen yet"
    assert k["judgement"]["ai"]["reason_if_null"] == "no baseline has been frozen yet"


def test_rank_from_another_source_is_never_judged(db):
    runs = _targets_setup(rank_source="gsc")
    for i in range(4):
        k = _week(d(2027, 2, 1) + timedelta(weeks=i), 5, 20, runs=runs)
    r = next(x for x in k["judgement"]["search"]["metrics"] if x["metric"] == "rank")
    assert r["direction"] is None and "not the rank checker" in r["reason_if_null"]


def test_headline_deltas_carry_the_baseline_judgement_and_correlation_note(db):
    col("ve_baselines").insert_one({"site_id": SID, "complete": True, "month_start": d(2027, 1, 1), "period": "2027-01", "created_at": d(2027, 2, 1),
                                    "per_engine": {}})
    for w in (d(2027, 1, 4), d(2027, 2, 1), d(2027, 2, 8)):
        col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": w, "seo_score": 50})
    doc = {"site_id": SID, "week_start": d(2027, 2, 15), "seo_score": 55, "ai_period": {}}
    out = mt.headline_deltas(SID, doc)
    j = out["baseline_judgement"]
    assert j["weeks_after_baseline"] == 3 and j["too_early"] is True and j["label"] == "too early (3 of 4 weeks)"
    assert out["note"] == NOTE
    col("ve_weekly_reports").insert_one({"site_id": SID, **doc})
    out2 = mt.headline_deltas(SID, {**doc, "week_start": d(2027, 2, 22)})
    assert out2["baseline_judgement"]["too_early"] is False and not DASH.search(out2["baseline_judgement"]["label"])
    assert mt.headline_deltas("engine-test-none", doc)["baseline_judgement"]["label"] is None


def test_plan_steps_carry_evidence_and_who_fixes_how_much():
    sc = scoring.compute(full_crawl(), _many_failing(), fresh=FRESH, recs={"title.missing": {"open": 2, "apply": True}})
    plan = scoring.plan_to_100(sc)
    for s in ("seo", "geo"):
        p = plan[s]
        assert all(set(x["evidence"]) == {"finding_count", "urls", "queries"} for x in p["steps"])
        g = p["by_fix_by"]
        assert sum(v["steps"] for v in g.values()) == len(p["steps"])
        assert round(sum(v["points"] for v in g.values()), 1) == round(sum(x["points"] for x in p["steps"]), 1) or len(p["steps"]) == 0
        for f, v in g.items():
            assert f in scoring.FIX_BY_LABELS and v["label"] == scoring.FIX_BY_LABELS[f] and p["current"] <= v["expected_score"] <= 100
            assert not DASH.search(v["label"])
        assert p["current"] <= p["automatic_expected_score"] <= 100
    seo = plan["seo"]
    assert seo["by_fix_by"]["approve_apply"]["steps"] == 1 and "theme" in seo["by_fix_by"] and "manual" in seo["by_fix_by"]
    t = next(x for x in seo["steps"] if x["rule_id"] == "title.missing")
    assert t["evidence"]["finding_count"] == 2 and t["evidence"]["urls"]
    # only the approve_apply step counts as automatic here, so the automatic score sits under 100
    assert seo["automatic_expected_score"] == seo["by_fix_by"]["approve_apply"]["expected_score"] < 100
    empty = scoring.plan_to_100(scoring.compute(None, []))
    assert empty["seo"]["by_fix_by"] == {} and empty["seo"]["automatic_expected_score"] is None
