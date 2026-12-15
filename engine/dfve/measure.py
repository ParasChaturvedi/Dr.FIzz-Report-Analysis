"""F: the weekly report and the two scores (SEO and GEO, 0 to 100).

Score method opt-2 (owner decision 2026-12-09): both scores are optimisation
scores. They count only what DoctorFizz and the plugin can check and fix, so a
site that passes every check scores 100 (dfve/scoring.py; weights, the family
to part mapping and the site checks are in engine/rules/v1.yaml, "scoring"):

SEO score (how close the site is to fully optimised for search):
  technical 50%   technical, indexing and link checks (crawl, plus Search
                  Console index verdicts, Bing crawl issues and the WordPress
                  inventory when that data was checked)
  on_page   50%   titles, descriptions, headings, content, schema, image alt
GEO score (how ready the site is to be read, trusted and quoted by AI answers):
  readiness 50%   AI crawlers allowed, llms.txt, Organization schema, FAQ markup
                  on pages that ask questions (for AI extraction only: FAQ rich
                  results left Google for most sites on 7 May 2026), question
                  searches answered
  content   50%   answer first intros, evidence, fresh facts, one brand name

Every part is a weighted checklist; a check whose data was not read this run
(or is stale) leaves the checklist and lowers coverage, never counts as a pass.
A score with coverage under 70% is stored as partial (seo_score_value,
seo_score_status "partial") and not published as seo_score. Findings marked not
applicable (or rejected with a reason) leave the score until the evidence
changes. Each check stores the points the site gains when it passes (the path
to 100).

Results, reported beside the scores and never inside them (results block):
rankings of the keyword shortlist (this week's rank checker, else Search Console
from the last 8 days, else not measured), AI citation and mention rates, share
of voice. Reports made before opt-2 have no score_method: their scores mixed in
rankings and AI citations, so they are not compared with opt-2 scores.

Freshness: Search Console, GA4 and Bing snapshots older than 8 days and crawls
older than 14 days are not used; they are named in missing with their date.

AI answer runs (spec decision 2, per month since the owner decision of 2026-12-08):
every prompt runs up to 3 times per engine per calendar month (one pass a week), and
every run counts. The AI parts of the report read the current month's runs cached
in the database; when the current month has none yet, the previous month's runs are
used and labelled with that period. ai_period says which month, how many of its
passes are done ("runs_complete", k of 3) and whether no new run came in this week
("cached"). Citation and mention rates are run rates: cited runs divided by answered
runs, over all runs of the month. Per prompt and engine the
report stores "k of n" (cited_runs, mentioned_runs, runs) and labels the prompt
cited or mentioned only by majority (more than half of its answered runs, so 2
of 3). Both read the same runs, so a prompt cited in 2 of 3 runs adds 2/3 to the
rate and counts as cited in the per prompt view.

Share of voice per engine: this site's mentions divided by all tracked brand
mentions (this site plus the competitors in the business profile) over that
engine's answered runs of the month. A run counts once per brand it names. The
headline share_of_voice is the same definition summed over all engines; the
share against every brand AI answers name is share_of_voice_all_brands.

Run counts (RUNS-COUNT-OFF-BY-ONE): runs (= runs_answered) counts answered runs;
runs_checked = runs + runs_no_answer (runs with no AI answer: none shown, or the run
failed, runs_failed being a part of them). results carries runs_checked and
runs_no_answer too, so a reader never sees 132 vs 133 without the reason.

Also stored: unmapped_rules (findings of rules mapped to no score part, logged as
a warning), plan_to_100 (scoring.plan_to_100: every failing check by points with
the expected score after each step, and the checks that did not run),
results.rankings.by_location (every location of the keyword set; Search Console
only for the main one) and results.ai_search_reports (the uploaded Search Console
AI and Bing AI Performance CSVs inside freshness_days.ai_csv; results only).
ai_period.refresh_passes counts extra refresh passes (refresh_pass runs), which
stay in the rates but not in passes_done.

Stage 07 comparisons are added to the same row after it is saved: deltas (vs last
week and vs baseline), ctr_buckets, change_verdicts and timeline (measure_targets),
ve_target_metrics per target, and the month's shortlist suggestions
(measure_feedback). A failed comparison is named in measure_errors and never stops
the report."""
from __future__ import annotations

import logging
import re
import traceback
from collections import Counter
from datetime import datetime, timedelta, timezone

from . import measure_feedback, measure_targets, recheck, ruleset, scoring, signals
from .db import col
from . import llm_runs
from .llm_runs import week_start

def _fresh_days(kind: str) -> int:
    return int((scoring.cfg().get("freshness_days") or {}).get(kind) or (14 if kind == "crawl" else 8))


def _aware(d):
    return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)


def _latest_fresh(name: str, q: dict, kind: str, now, missing: list, label: str):
    """The newest snapshot inside its freshness window, else None (named in missing with the date of the stale one)."""
    doc = col(name).find_one(q, sort=[("created_at", -1)])
    if not doc:
        return None
    at = _aware(doc.get("created_at"))
    if at is None or at < now - timedelta(days=_fresh_days(kind)):
        missing.append(f"{label} (latest is from {at.date().isoformat() if at else 'an unknown date'}, older than {_fresh_days(kind)} days)")
        return None
    return doc


def build(site: dict) -> dict:
    site_id = site["site_id"]
    ws = week_start()
    now = datetime.now(timezone.utc)
    missing = []

    # AI answers of the current month (current prompt set), else of the previous month.
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    texts = [p["prompt"] for p in col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps["version"]}, {"prompt": 1})] if ps else []
    ai_period = ai_month(site_id, texts, ps["version"] if ps else None, ws)
    runs, seen = [], set()
    for r in ai_period.pop("_runs"):
        # Every run number counts; only a repeat of the same run number (a retried job) is dropped. Older runs have no number: run 1.
        k = (r["prompt"].lower(), r["engine"], r.get("run_number") or 1)
        if k not in seen:
            seen.add(k)
            runs.append(r)
    per_engine, per_prompt = {}, {}
    for r in runs:
        e = per_engine.setdefault(r["engine"], {"runs": 0, "cited": 0, "mentioned": 0, "no_answer": 0, "failed": 0})
        pp = per_prompt.setdefault((r["prompt"].lower(), r["engine"]), {
            "prompt_id": str(r["prompt_id"]) if r.get("prompt_id") is not None else None, "prompt_code": r.get("prompt_code"),
            "prompt": r["prompt"], "engine": r["engine"], "runs": 0, "no_answer": 0, "failed": 0, "cited_runs": 0, "mentioned_runs": 0,
            "run_numbers": []})
        pp["run_numbers"].append(r.get("run_number") or 1)
        if r.get("has_answer") is False:  # no AI answer (Google showed none, or the run failed): not a miss, not counted
            e["no_answer"] += 1
            pp["no_answer"] += 1
            if r.get("status") == "failed":  # blocked, timeout, lock busy...: measured nothing (a subset of no_answer)
                e["failed"] += 1
                pp["failed"] += 1
            continue
        e["runs"] += 1
        e["cited"] += bool(r.get("cited"))
        e["mentioned"] += bool(r.get("mentioned"))
        pp["runs"] += 1
        pp["cited_runs"] += bool(r.get("cited"))
        pp["mentioned_runs"] += bool(r.get("mentioned"))
    for e in per_engine.values():
        e["citation_rate"] = round(e["cited"] / e["runs"], 4) if e["runs"] else None
        e["mention_rate"] = round(e["mentioned"] / e["runs"], 4) if e["runs"] else None
    pp_list = []
    for pp in per_prompt.values():
        pp["run_numbers"] = sorted(pp["run_numbers"])
        pp["cited"] = majority(pp["cited_runs"], pp["runs"])
        pp["mentioned"] = majority(pp["mentioned_runs"], pp["runs"])
        pp["cited_label"] = f"{pp['cited_runs']} of {pp['runs']}" if pp["runs"] else None
        pp["mentioned_label"] = f"{pp['mentioned_runs']} of {pp['runs']}" if pp["runs"] else None
        pp_list.append(pp)
    pp_list.sort(key=lambda x: (x["prompt_code"] or "", x["prompt"].lower(), x["engine"]))
    checked = len(runs)
    # runs = answered runs; runs_checked also holds the runs with no AI answer (failed runs are a part of those).
    no_answer = sum(e["no_answer"] for e in per_engine.values())
    failed = sum(e["failed"] for e in per_engine.values())
    month_runs = list(runs)  # every deduped run of the month, unanswered ones included (per target counts skip those)
    runs = [r for r in runs if r.get("has_answer") is not False]
    n = len(runs)
    cit = sum(bool(r.get("cited")) for r in runs) / n if n else None
    men = sum(bool(r.get("mentioned")) for r in runs) / n if n else None
    brands = Counter(b.lower() for r in runs for b in set(r.get("brands_named") or []))
    ours = sum(1 for r in runs if r.get("mentioned"))
    # Share against every brand the answers name (ENG-13: its own metric, not the headline).
    sov_all = ours / (ours + sum(c for b, c in brands.items() if not _is_us(b, site))) if (ours or brands) else None
    from . import profile
    comp = profile.competitors(profile.latest(site.get("site_id") or ""))
    comp_terms = [(c.get("name") or c.get("domain") or "", [t.lower() for t in (c.get("name"), (c.get("domain") or "").split(".")[0]) if t and len(t) >= 3]) for c in comp]
    def _comp(b):
        return next((n for n, ts in comp_terms if any(t in b for t in ts)), None)
    top_brands = [{"brand": b, "answers": c, "competitor": _comp(b)} for b, c in brands.most_common(15)]
    tracked = [{"competitor": n, "answers": sum(c for b, c in brands.items() if any(t in b for t in ts))} for n, ts in comp_terms]
    sov_by_engine = engine_sov(runs, [n for n, _ in comp_terms], comp_terms)
    # Headline share of voice: tracked competitors only, summed over engines (the same definition as per engine).
    tot = sum(e["total_mentions"] for e in sov_by_engine.values()) if comp_terms else 0
    sov = sum(e["brand_mentions"] for e in sov_by_engine.values()) / tot if tot else None
    brand_failed = sum(1 for r in runs if r.get("brands_status") == "failed")
    if not n:
        missing.append("AI answers (no runs this month or last month)")

    # Latest crawl inside its freshness window, its findings and the scores (dfve/scoring.py).
    tnow = llm_runs._now()
    crawl = _latest_fresh("ve_crawls", {"site_id": site_id, "status": "ok"}, "crawl", tnow, missing, "site crawl")
    gsc = _latest_fresh("ve_gsc_snapshots", {"site_id": site_id, "status": "ok"}, "gsc", tnow, missing, "Search Console")
    bing = _latest_fresh("ve_bing_snapshots", {"site_id": site_id, "status": "ok"}, "bing", tnow, missing, "Bing Webmaster")
    ga4 = _latest_fresh("ve_ga4_snapshots", {"site_id": site_id, "status": "ok"}, "ga4", tnow, missing, "GA4")
    fresh = {k for k, v in (("gsc", gsc), ("bing", bing), ("ga4", ga4)) if v}
    findings, crawled = [], set()
    if crawl:
        findings = list(col("ve_findings").find({"crawl_id": crawl["_id"]}, {"rule_id": 1, "family": 1, "url": 1, "evidence": 1}))
        for p in col("ve_crawl_pages").find({"crawl_id": crawl["_id"]}, {"url": 1, "final_url": 1}):
            crawled |= {scoring.norm_url(u) for u in (p.get("url"), p.get("final_url")) if u}
    elif not any(m.startswith("site crawl") for m in missing):
        missing.append("site crawl")
    exceptions = scoring.exceptions_of(col("ve_recommendations").find(
        scoring.exception_filter(site_id), scoring.EXCEPTION_PROJECTION))
    open_recs = scoring.open_recs_by_rule(col("ve_recommendations").find(
        {"site_id": site_id, "status": {"$in": list(scoring.OPEN_REC_STATUSES)}}, {"rule_id": 1, "rule_ids": 1, "members.rule_id": 1, "members.exception": 1, "status": 1, "apply": 1}))
    sc = scoring.compute(crawl, findings, exceptions=exceptions, fresh=fresh, crawled_urls=crawled, recs=open_recs)
    if sc["unmapped_rules"]:
        # A finding whose rule is in no score part and not in the not scored list: a ruleset error, kept on the report.
        logging.getLogger("dfve").warning("measure %s: findings of unmapped rules left out of the scores: %s", site_id,
                                          ", ".join(sorted(sc["unmapped_rules"])))
    disc = (crawl or {}).get("discovery") or {}

    # Rankings of the shortlist: a result, never part of a score (ENG-01, ENG-10).
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    rank_res = rankings_result(site_id, kw, gsc, tnow)
    if not kw or not kw.get("items"):
        missing.append("keyword shortlist")
    ranked = rank_res["ranks"]
    avg_rank = round(sum(ranked) / len(ranked), 1) if ranked else None

    doc = {
        "site_id": site_id, "week_start": ws, "created_at": now, "prompt_set_version": ps["version"] if ps else None,
        "runs": n, "runs_checked": checked, "runs_answered": n, "runs_no_answer": no_answer, "runs_failed": failed,
        "runs_note": RUNS_NOTE, "citation_rate": round(cit, 4) if cit is not None else None, "mention_rate": round(men, 4) if men is not None else None,
        "share_of_voice": round(sov, 4) if sov is not None else None,
        "share_of_voice_all_brands": round(sov_all, 4) if sov_all is not None else None, "engines": per_engine, "top_brands": top_brands, "tracked_competitors": tracked,
        "sov_by_engine": sov_by_engine, "per_prompt": pp_list, "rate_method": RATE_METHOD, "ai_period": ai_period,
        "runs_per_prompt_max": max((r.get("run_number") or 1 for r in runs), default=None), "brand_extraction_failed_runs": brand_failed,
        "avg_rank": avg_rank, "keywords_ranked": len(ranked), "keywords_total": rank_res["total"],
        "gsc_clicks": ((gsc or {}).get("totals") or {}).get("clicks"), "gsc_impressions": ((gsc or {}).get("totals") or {}).get("impressions"),
        "ai_referral_sessions": sum(a.get("sessions") or 0 for a in (ga4 or {}).get("ai_referrals") or []) if ga4 else None,
        "bing_clicks": ((bing or {}).get("totals") or {}).get("clicks"), "bing_impressions": ((bing or {}).get("totals") or {}).get("impressions"),
        "ga4_sessions": ((ga4 or {}).get("totals") or {}).get("sessions") if ga4 else None,
        # Snapshots this report read, so later weeks compare against exactly the same data (8.1, 8.2).
        "gsc_snapshot_id": (gsc or {}).get("_id"), "ga4_snapshot_id": (ga4 or {}).get("_id"),
        "gsc_snapshot_at": (gsc or {}).get("created_at"), "ga4_snapshot_at": (ga4 or {}).get("created_at"),
        "bing_snapshot_at": (bing or {}).get("created_at"), "crawl_at": (crawl or {}).get("created_at"), "crawl_id": (crawl or {}).get("_id"),
        **measure_targets.gsc_extras(gsc), "rank_summary": measure_targets.rank_summary(site_id, kw, llm_runs._now()),
        # Optimisation scores (method opt-2). seo_score / geo_score are published only with enough coverage;
        # *_score_value always holds the worked out number, *_score_status says complete, published, partial or no_data.
        "score_method": sc["method"], "score_weights": {"seo": sc["seo"]["weights"], "geo": sc["geo"]["weights"]},
        **{f"{k}_{f}": sc[k][src] for k in ("seo", "geo") for f, src in (
            ("score", "score"), ("score_value", "value"), ("score_status", "status"), ("coverage", "coverage"),
            ("score_complete", "complete"), ("score_partial_label", "partial_label"), ("score_reason", "reason"),
            ("parts", "parts"), ("checks", "detail"), ("blockers", "blockers"))},
        "readiness_checks": ((sc["geo"]["detail"] or {}).get("readiness") or {}).get("checks") or [],
        "unmapped_rules": sc["unmapped_rules"], "plan_to_100": scoring.plan_to_100(sc),
        "accepted_exceptions": sc["accepted_exceptions"], "reraised_exceptions": sc["reraised"],
        "not_scored": dict(scoring.cfg().get("not_scored") or {}),
        # Pages the scores were worked out on (ENG-20): the crawl reads at most the page cap, a moving slice each week.
        "pages_scored": (crawl or {}).get("page_count"), "pages_discovered": disc.get("discovered_urls"),
        "pages_sampled": bool(disc.get("sampled")),
        # AI crawlers by purpose (G10): training blocks are information only, never scored. None = robots.txt not read.
        "ai_crawlers": signals.ai_crawler_summary(disc),
        # Results: shown beside the scores as trends, never inside them (ENG-01).
        "results": {"rankings": {k: v for k, v in rank_res.items() if k != "ranks"},
                    "citation_rate": round(cit, 4) if cit is not None else None, "mention_rate": round(men, 4) if men is not None else None,
                    "share_of_voice": round(sov, 4) if sov is not None else None, "runs": n,
                    "runs_checked": checked, "runs_no_answer": no_answer,
                    "ai_period": ai_period.get("period"),
                    # Uploaded AI report CSVs (Search Console AI and Bing AI Performance): results only (PDF-18).
                    "ai_search_reports": ai_search_reports(site_id, tnow)},
        "missing": missing, "source": "engine",
        # Paid data is pulled once a month and reused (owner decision 2026-12-08): the report says when it was fetched.
        "paid_data": paid_data_stamps(site_id, kw),
        # Ruleset in force when these scores were worked out; crawl_ruleset_version is the stamp on the findings they count.
        "ruleset_version": ruleset.version(), "crawl_ruleset_version": (crawl or {}).get("ruleset_version"),
        # Scores after applied fixes were confirmed live, worked out on this crawl (ENG-16); labelled provisional, never the score.
        "provisional": recheck.latest_for(site_id, (crawl or {}).get("_id")),
    }
    col("ve_weekly_reports").update_one({"site_id": site_id, "week_start": ws}, {"$set": doc}, upsert=True)
    # Stage 07 comparisons (measure_targets) and shortlist feedback (measure_feedback), worked out once this week's row exists.
    extra, errors = {}, []
    steps = (("deltas", lambda: measure_targets.headline_deltas(site_id, doc)),
             ("ctr_buckets", lambda: measure_targets.ctr_buckets(site_id, doc, gsc)),
             ("target_metrics", lambda: measure_targets.target_metrics(site, doc, month_runs, gsc, ga4)),
             ("change_verdicts", lambda: measure_targets.change_verdicts(site_id, ws)),
             ("timeline", lambda: measure_targets.timeline(site_id, ws)),
             ("ghost_queries", lambda: measure_targets.ghost_tracks(site_id, gsc, tnow)),
             ("shortlist_suggestions", lambda: measure_feedback.suggest(site, doc, month_runs, gsc)))
    for name, fn in steps:
        try:
            extra[name] = fn()
        except Exception as e:  # noqa: BLE001 - a comparison must not stop the weekly report
            logging.getLogger("dfve").error("measure %s failed: %s", name, traceback.format_exc())
            extra[name] = None
            errors.append(f"{name}: {type(e).__name__}")
    extra["verdict_note"] = measure_targets.CORRELATION_NOTE
    extra["measure_errors"] = errors
    col("ve_weekly_reports").update_one({"site_id": site_id, "week_start": ws}, {"$set": extra})
    # GOAL-13: open recs carry the score part and the points from this report's check rows.
    try:
        scoring.stamp_recs(site_id, {"seo_checks": doc.get("seo_checks"), "geo_checks": doc.get("geo_checks"), "week_start": ws}, now=tnow)
    except Exception:  # noqa: BLE001 - the weekly report is stored; rec points catch up on the next analysis
        logging.getLogger("dfve").error("score impact stamp failed: %s", traceback.format_exc())
    # Written summary (5.14): words only, every number checked against these stored facts; skipped with a note without Claude.
    from . import narrative
    stored = col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": ws}) or doc
    nar = narrative.build(site, stored)
    out = {k: doc[k] for k in ("seo_score", "geo_score", "score_method", "seo_score_status", "geo_score_status", "runs", "citation_rate",
                                "mention_rate", "share_of_voice", "missing", "ruleset_version")}
    out["narrative"] = nar
    return out


def paid_data_stamps(site_id: str, kw: dict | None) -> dict:
    """When the paid inputs of this report were fetched: the newest ranked keywords pull and the keyword
    metrics of the shortlist. Each is {fetched_at, month, monthly: True} or None when there is none."""
    def one(at):
        if not at:
            return None
        at = at if at.tzinfo else at.replace(tzinfo=timezone.utc)
        return {"fetched_at": at, "month": llm_runs.month_label(llm_runs.month_start(at)), "monthly": True}
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "kind": "ranked_keywords"},
                                           {"created_at": 1}, sort=[("created_at", -1)])
    return {"ranked_keywords": one((dfs or {}).get("created_at")), "keyword_metrics": one((kw or {}).get("metrics_fetched_at"))}


RUNS_NOTE = ("runs counts answered AI runs; runs_checked also counts runs_no_answer runs that gave no AI answer (no AI answer "
             "shown, or the run failed: runs_failed), so runs_checked = runs + runs_no_answer")

RATE_METHOD = ("citation_rate and mention_rate are cited (or mentioned) runs divided by answered runs, all runs of the month (up to 3 per prompt and engine); "
               "per prompt and engine, cited or mentioned means more than half of its answered runs (2 of 3)")


def ai_month(site_id: str, texts: list[str], prompt_set_version, ws) -> dict:
    """The month whose AI runs the report uses: the current month, else the previous one when the
    current month has no runs yet. {month_start, period, passes_done, runs_planned, runs_complete,
    cached, fallback_previous_month, refresh_passes, _runs (newest first)}. Refresh runs (refresh_pass) count in the
    rates but not in passes_done; refresh_passes is the number of refresh passes in the month."""
    cur = llm_runs.month_start()
    m, rows = cur, []
    for m in (cur, llm_runs.month_start(cur - timedelta(days=1))):
        rows = list(col("ve_platform_runs").find({"site_id": site_id, "prompt": {"$in": texts}, **llm_runs.month_query(m)},
                                                 {"answer": 0}).sort("captured_at", -1)) if texts else []
        if rows:
            break
    if not rows:
        m = cur
    plan = col(llm_runs.MONTH_PLANS).find_one({"site_id": site_id, "month_start": m, "prompt_set_version": prompt_set_version}) \
        if prompt_set_version is not None else None
    planned = int(plan["runs_planned"]) if plan and plan.get("runs_planned") else llm_runs.RUNS_PER_MONTH
    # A refresh pass (refresh_pass: True, an extra pass the owner asked for) is not one of the month's planned passes:
    # it is left out of passes_done but its runs stay in the rates (REF-01).
    done = max((r.get("run_number") or 1 for r in rows if r.get("engine") in llm_runs.ALL_ENGINES and not r.get("refresh_pass")), default=0)
    refresh = len({r.get("run_number") or 1 for r in rows if r.get("refresh_pass")})

    def aware(d):
        return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)
    # Per engine coverage of the month (llm_runs.coverage: "48 of 50 prompts measured on Gemini (VPS browser)").
    return {"month_start": m, "period": llm_runs.month_label(m), "passes_done": done, "runs_planned": planned,
            "coverage": (plan or {}).get("coverage"), "coverage_note": (plan or {}).get("coverage_note"),
            "runs_complete": f"{done} of {planned}", "refresh_passes": refresh, "fallback_previous_month": bool(rows) and m != cur,
            # cached: no AI run came in this week, so the numbers are the month's runs stored earlier
            "cached": bool(rows) and not any(aware(r.get("captured_at")) and aware(r["captured_at"]) >= ws for r in rows),
            "_runs": rows}


def majority(k: int, n: int) -> bool | None:
    """More than half of n runs (2 of 3, 2 of 2, 1 of 1). None when no run answered."""
    return k * 2 > n if n else None


def _competitors_in(r: dict, comp_terms: list) -> set[str]:
    """Tracked competitors a run names: the stored text match, else (older runs) the extracted brands."""
    if isinstance(r.get("competitors_mentioned"), list):
        return set(r["competitors_mentioned"])
    named = [b.lower() for b in r.get("brands_named") or []]
    return {n for n, ts in comp_terms if any(t in b for b in named for t in ts)}


def engine_sov(runs: list[dict], competitors: list[str], comp_terms: list) -> dict:
    """{engine: {sov, brand_mentions, total_mentions, competitor_mentions, runs, note}} over answered runs.
    sov is None when there is nothing to divide (no tracked brand named) or no competitor is tracked."""
    out: dict = {}
    for r in runs:
        e = out.setdefault(r["engine"], {"sov": None, "brand_mentions": 0, "total_mentions": 0,
                                         "competitor_mentions": {c: 0 for c in competitors}, "runs": 0, "note": None})
        e["runs"] += 1
        e["brand_mentions"] += bool(r.get("mentioned"))
        for c in _competitors_in(r, comp_terms):
            if c in e["competitor_mentions"]:
                e["competitor_mentions"][c] += 1
    for e in out.values():
        e["total_mentions"] = e["brand_mentions"] + sum(e["competitor_mentions"].values())
        if not competitors:
            e["note"] = "no competitors in the business profile, so there is nothing to share voice with"
        elif not e["total_mentions"]:
            e["note"] = "neither this site nor a tracked competitor was named in this engine's answers"
        else:
            e["sov"] = round(e["brand_mentions"] / e["total_mentions"], 4)
    return out


def _is_us(brand: str, site: dict) -> bool:
    """Whole word match of one of the site's brand terms (ENG-13): "acme" is us in "Acme Ltd", not in "Acmeworks"."""
    from .llm_runs import brand_terms
    b = (brand or "").lower()
    return any(re.search(r"(?<![a-z0-9])" + re.escape(t.lower()) + r"(?![a-z0-9])", b) for t in brand_terms(site) if t)


def _rank_side(keys: list[str], checks: dict, gpos: dict) -> dict:
    out = {"top10_share": None, "top10": 0, "ranked": 0, "measured": 0, "not_measured": 0, "total": len(keys),
           "sources": {"rank_checker": 0, "gsc": 0}, "ranks": [], "note": None}
    for k in keys:
        if k in checks:
            r = checks[k].get("rank")
            out["sources"]["rank_checker"] += 1
        elif isinstance(gpos.get(k), (int, float)):
            r = gpos[k]
            out["sources"]["gsc"] += 1
        else:
            out["not_measured"] += 1
            continue
        out["measured"] += 1
        if isinstance(r, (int, float)) and r >= 1:
            out["ranks"].append(r)
            out["top10"] += r <= 10
    out["ranked"] = len(out["ranks"])
    out["top10_share"] = round(out["top10"] / out["measured"], 4) if out["measured"] else None
    return out


def rankings_result(site_id: str, kw: dict | None, gsc: dict | None, now) -> dict:
    """The shortlist's Google ranks for the main location, per keyword: this week's rank checker result (last
    rank_checks days), else the Search Console position (gsc is already inside its freshness window), else not
    measured (left out of the share). The build time position of the shortlist is never used (ENG-10).
    {top10_share, top10, ranked, measured, not_measured, total, sources {rank_checker, gsc}, ranks [..], note,
    by_location}. by_location (PDF-14): the same counts for every location of the keyword set,
    [{location, main, top10_share, top10, ranked, measured, not_measured, total, sources, note}]; Search Console is
    site wide, so only the main location may use it, the other locations count rank checker results only."""
    out = {"top10_share": None, "top10": 0, "ranked": 0, "measured": 0, "not_measured": 0, "total": 0,
           "sources": {"rank_checker": 0, "gsc": 0}, "ranks": [], "note": None, "by_location": []}
    if not kw or not kw.get("items"):
        out["note"] = "no keyword shortlist yet"
        return out
    main = (kw.get("locations") or [None])[0]
    locs = list(dict.fromkeys([l for l in kw.get("locations") or [] if l] + [it.get("location") for it in kw["items"] if it.get("location")]))
    if main not in locs:
        locs.insert(0, main)

    def keys_of(loc):
        ok = (None, main) if loc == main else (loc,)
        return list(dict.fromkeys((it.get("keyword") or "").strip().lower() for it in kw["items"]
                                  if it.get("location") in ok and it.get("keyword")))
    keys = {loc: keys_of(loc) for loc in locs}
    checks = {loc: {} for loc in locs}
    for c in col("ve_rank_checks").find({"site_id": site_id, "source": "itzfizz_rank_checker",
                                        "checked_at": {"$gte": now - timedelta(days=_fresh_days("rank_checks"))}}).sort("checked_at", 1):
        k = (c.get("keyword") or "").strip().lower()
        if c.get("error"):
            continue
        loc = main if c.get("location") in (None, main) else c.get("location")
        if loc in checks and k in keys[loc]:
            checks[loc][k] = c
    gpos = {(q.get("query") or "").strip().lower(): q.get("position") for q in (gsc or {}).get("top_queries") or []}
    for loc in locs:
        r = _rank_side(keys[loc], checks[loc], gpos if loc == main else {})
        if not r["measured"]:
            r["note"] = ("no rank checker result this week and no Search Console position from the last 8 days" if loc == main else
                         "no rank checker result this week for this location (Search Console is site wide, so only the main location uses it)")
        if loc == main:
            out.update(r)
        out["by_location"].append({"location": loc, "main": loc == main, **{k: v for k, v in r.items() if k != "ranks"}})
    return out


def ai_search_reports(site_id: str, now) -> dict:
    """The newest uploaded AI report CSVs (app: src/lib/plugin/bingSite.js importAiCsv) inside freshness_days.ai_csv:
    {google_ai: {uploaded_at, kind, totals, by_feature, rows_count} | None, bing_ai: {...} | None, note}. Results
    only, never in a score; a missing or stale upload is None with the reason in note."""
    days = int((scoring.cfg().get("freshness_days") or {}).get("ai_csv") or 35)
    out, reasons = {}, []
    for key, name, label in (("google_ai", "ve_gsc_ai_snapshots", "Search Console AI report"),
                             ("bing_ai", "ve_bing_ai_snapshots", "Bing AI Performance report")):
        d = col(name).find_one({"site_id": site_id}, {"rows": 0}, sort=[("created_at", -1)])
        at = _aware((d or {}).get("created_at"))
        if not d:
            out[key] = None
            reasons.append(f"No {label} CSV has been uploaded.")
        elif at is None or at < now - timedelta(days=days):
            out[key] = None
            reasons.append(f"The {label} CSV is from {at.date().isoformat() if at else 'an unknown date'}, older than {days} days, so it is not used.")
        else:
            totals = d.get("totals") or {}
            out[key] = {"uploaded_at": at, "kind": d.get("kind"), "totals": totals, "by_feature": d.get("by_feature"),
                        "rows_count": d.get("row_count") if d.get("row_count") is not None else totals.get("rows")}
    out["note"] = " ".join(["From the AI report CSV files uploaded in the app; shown as results, never part of a score."] + reasons)
    return out
