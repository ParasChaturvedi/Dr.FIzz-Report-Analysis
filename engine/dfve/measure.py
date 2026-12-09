"""F: the weekly report and the two scores (SEO and GEO, 0 to 100).

Every number comes from stored data: the current month's AI answer runs, the latest
crawl findings, Search Console, GA4 and the keyword shortlist. A part of a
score with no data is left out (and named in `missing`), never guessed; the
other parts are re-weighted so the score stays on 0 to 100.

SEO score (how close the site is to fully optimised for Google):
  technical 35%   share of crawled pages with no technical or indexing issue
  on_page   35%   share of pages with no title, meta, heading or content issue
  rankings  30%   share of shortlisted keywords ranking in Google's top 10

GEO score (how close the site is to being cited by AI answers):
  citations 35%   share of AI answers (ChatGPT, Claude, Gemini, Perplexity,
                  Google AI Overviews, AI Mode) that cite the site
  mentions  25%   share of AI answers that name the business
  readiness 40%   AI crawlers allowed, llms.txt, Organization schema, FAQ markup
                  where pages ask questions (for AI extraction only: FAQ rich results
                  left Google for most sites on 7 May 2026), question searches answered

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
engine's answered runs of the month. A run counts once per brand it names.

Stage 07 comparisons are added to the same row after it is saved: deltas (vs last
week and vs baseline), ctr_buckets, change_verdicts and timeline (measure_targets),
ve_target_metrics per target, and the month's shortlist suggestions
(measure_feedback). A failed comparison is named in measure_errors and never stops
the report."""
from __future__ import annotations

import logging
import traceback
from collections import Counter
from datetime import datetime, timedelta, timezone

from . import measure_feedback, measure_targets, ruleset
from .db import col
from . import llm_runs
from .llm_runs import week_start

TECH = {"Technical", "Indexing", "Links"}
ONPAGE = {"Titles", "Meta descriptions", "Content", "Structured data", "Accessibility"}
SEO_W = {"technical": 0.35, "on_page": 0.35, "rankings": 0.30}
GEO_W = {"citations": 0.35, "mentions": 0.25, "readiness": 0.40}


def _score(parts: dict, weights: dict) -> int | None:
    have = {k: v for k, v in parts.items() if v is not None}
    if not have:
        return None
    w = sum(weights[k] for k in have)
    return round(sum(have[k] * weights[k] for k in have) / w)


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
        e = per_engine.setdefault(r["engine"], {"runs": 0, "cited": 0, "mentioned": 0, "no_answer": 0})
        pp = per_prompt.setdefault((r["prompt"].lower(), r["engine"]), {
            "prompt_id": str(r["prompt_id"]) if r.get("prompt_id") is not None else None, "prompt_code": r.get("prompt_code"),
            "prompt": r["prompt"], "engine": r["engine"], "runs": 0, "no_answer": 0, "cited_runs": 0, "mentioned_runs": 0, "run_numbers": []})
        pp["run_numbers"].append(r.get("run_number") or 1)
        if r.get("has_answer") is False:  # Google showed no AI answer for this query: not a miss, not counted
            e["no_answer"] += 1
            pp["no_answer"] += 1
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
    month_runs = list(runs)  # every deduped run of the month, unanswered ones included (per target counts skip those)
    runs = [r for r in runs if r.get("has_answer") is not False]
    n = len(runs)
    cit = sum(bool(r.get("cited")) for r in runs) / n if n else None
    men = sum(bool(r.get("mentioned")) for r in runs) / n if n else None
    brands = Counter(b.lower() for r in runs for b in set(r.get("brands_named") or []))
    ours = sum(1 for r in runs if r.get("mentioned"))
    sov = ours / (ours + sum(c for b, c in brands.items() if not _is_us(b, site))) if (ours or brands) else None
    from . import profile
    comp = profile.competitors(profile.latest(site.get("site_id") or ""))
    comp_terms = [(c.get("name") or c.get("domain") or "", [t.lower() for t in (c.get("name"), (c.get("domain") or "").split(".")[0]) if t and len(t) >= 3]) for c in comp]
    def _comp(b):
        return next((n for n, ts in comp_terms if any(t in b for t in ts)), None)
    top_brands = [{"brand": b, "answers": c, "competitor": _comp(b)} for b, c in brands.most_common(15)]
    tracked = [{"competitor": n, "answers": sum(c for b, c in brands.items() if any(t in b for t in ts))} for n, ts in comp_terms]
    sov_by_engine = engine_sov(runs, [n for n, _ in comp_terms], comp_terms)
    brand_failed = sum(1 for r in runs if r.get("brands_status") == "failed")
    if not n:
        missing.append("AI answers (no runs this month or last month)")

    # Latest crawl findings.
    crawl = col("ve_crawls").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    tech = onpage = readiness = None
    if crawl:
        f = list(col("ve_findings").find({"crawl_id": crawl["_id"]}, {"rule_id": 1, "family": 1, "url": 1}))
        pages = max(1, crawl.get("page_count") or 1)
        fetched = max(pages, crawl.get("fetched") or pages)  # pages that error count against the site
        bad_tech = {x["url"] for x in f if x["family"] in TECH and not x["rule_id"].startswith(("gsc.", "wp."))}
        bad_on = {x["url"] for x in f if x["family"] in ONPAGE}
        tech = max(0.0, 1 - len(bad_tech) / fetched) * 100
        onpage = max(0.0, 1 - len(bad_on) / pages) * 100
        ids = Counter(x["rule_id"] for x in f)
        disc = crawl.get("discovery") or {}
        checks = [
            not ids.get("geo.ai_bots_blocked") if "ai_bots" in disc else None,
            not ids.get("geo.llms_txt_missing") if "llms_txt" in disc else None,
            not ids.get("geo.org_schema_missing"),
            1 - min(1.0, ids.get("geo.faq_schema_missing", 0) / pages),
            1 - min(1.0, ids.get("gsc.question_gap", 0) / 10),
        ]
        vals = [float(c) for c in checks if c is not None]
        readiness = sum(vals) / len(vals) * 100 if vals else None
    else:
        missing.append("site crawl")

    # Rankings of the shortlist (Search Console first, DataForSEO otherwise).
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    bing = col("ve_bing_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    ga4 = col("ve_ga4_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    rankings, avg_rank, ranked = None, None, []
    if kw and kw.get("items"):
        gpos = {q["query"].lower(): q.get("position") for q in (gsc or {}).get("top_queries") or []}
        # Items are per location; ranks are measured for the main (first) location only.
        main = (kw.get("locations") or [None])[0]
        kitems = [it for it in kw["items"] if it.get("location") in (None, main)] or kw["items"]
        for it in kitems:
            p = gpos.get(it["keyword"]) or it.get("position")
            if p:
                ranked.append(p)
        rankings = sum(1 for p in ranked if p <= 10) / len(kitems) * 100
        avg_rank = round(sum(ranked) / len(ranked), 1) if ranked else None
    else:
        missing.append("keyword shortlist")

    seo_parts = {"technical": tech, "on_page": onpage, "rankings": rankings}
    geo_parts = {"citations": cit * 100 if cit is not None else None, "mentions": men * 100 if men is not None else None, "readiness": readiness}
    doc = {
        "site_id": site_id, "week_start": ws, "created_at": now, "prompt_set_version": ps["version"] if ps else None,
        "runs": n, "runs_checked": checked, "citation_rate": round(cit, 4) if cit is not None else None, "mention_rate": round(men, 4) if men is not None else None,
        "share_of_voice": round(sov, 4) if sov is not None else None, "engines": per_engine, "top_brands": top_brands, "tracked_competitors": tracked,
        "sov_by_engine": sov_by_engine, "per_prompt": pp_list, "rate_method": RATE_METHOD, "ai_period": ai_period,
        "runs_per_prompt_max": max((r.get("run_number") or 1 for r in runs), default=None), "brand_extraction_failed_runs": brand_failed,
        "avg_rank": avg_rank, "keywords_ranked": len(ranked), "keywords_total": len((kw or {}).get("items") or []),
        "gsc_clicks": ((gsc or {}).get("totals") or {}).get("clicks"), "gsc_impressions": ((gsc or {}).get("totals") or {}).get("impressions"),
        "ai_referral_sessions": sum(a.get("sessions") or 0 for a in (ga4 or {}).get("ai_referrals") or []) if ga4 else None,
        "bing_clicks": ((bing or {}).get("totals") or {}).get("clicks"), "bing_impressions": ((bing or {}).get("totals") or {}).get("impressions"),
        "ga4_sessions": ((ga4 or {}).get("totals") or {}).get("sessions") if ga4 else None,
        # Snapshots this report read, so later weeks compare against exactly the same data (8.1, 8.2).
        "gsc_snapshot_id": (gsc or {}).get("_id"), "ga4_snapshot_id": (ga4 or {}).get("_id"),
        **measure_targets.gsc_extras(gsc), "rank_summary": measure_targets.rank_summary(site_id, kw, llm_runs._now()),
        "seo_score": _score(seo_parts, SEO_W), "geo_score": _score(geo_parts, GEO_W),
        "seo_parts": {k: round(v) if v is not None else None for k, v in seo_parts.items()},
        "geo_parts": {k: round(v) if v is not None else None for k, v in geo_parts.items()},
        "missing": missing, "source": "engine",
        # Paid data is pulled once a month and reused (owner decision 2026-12-08): the report says when it was fetched.
        "paid_data": paid_data_stamps(site_id, kw),
        # Ruleset in force when these scores were worked out; crawl_ruleset_version is the stamp on the findings they count.
        "ruleset_version": ruleset.version(), "crawl_ruleset_version": (crawl or {}).get("ruleset_version"),
    }
    col("ve_weekly_reports").update_one({"site_id": site_id, "week_start": ws}, {"$set": doc}, upsert=True)
    # Stage 07 comparisons (measure_targets) and shortlist feedback (measure_feedback), worked out once this week's row exists.
    extra, errors = {}, []
    steps = (("deltas", lambda: measure_targets.headline_deltas(site_id, doc)),
             ("ctr_buckets", lambda: measure_targets.ctr_buckets(site_id, doc, gsc)),
             ("target_metrics", lambda: measure_targets.target_metrics(site, doc, month_runs, gsc, ga4)),
             ("change_verdicts", lambda: measure_targets.change_verdicts(site_id, ws)),
             ("timeline", lambda: measure_targets.timeline(site_id, ws)),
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
    # Written summary (5.14): words only, every number checked against these stored facts; skipped with a note without Claude.
    from . import narrative
    stored = col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": ws}) or doc
    nar = narrative.build(site, stored)
    out = {k: doc[k] for k in ("seo_score", "geo_score", "runs", "citation_rate", "mention_rate", "share_of_voice", "missing", "ruleset_version")}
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


RATE_METHOD = ("citation_rate and mention_rate are cited (or mentioned) runs divided by answered runs, all runs of the month (up to 3 per prompt and engine); "
               "per prompt and engine, cited or mentioned means more than half of its answered runs (2 of 3)")


def ai_month(site_id: str, texts: list[str], prompt_set_version, ws) -> dict:
    """The month whose AI runs the report uses: the current month, else the previous one when the
    current month has no runs yet. {month_start, period, passes_done, runs_planned, runs_complete,
    cached, fallback_previous_month, _runs (newest first)}."""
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
    done = max((r.get("run_number") or 1 for r in rows if r.get("engine") in llm_runs.ALL_ENGINES), default=0)

    def aware(d):
        return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)
    return {"month_start": m, "period": llm_runs.month_label(m), "passes_done": done, "runs_planned": planned,
            "runs_complete": f"{done} of {planned}", "fallback_previous_month": bool(rows) and m != cur,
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
    from .llm_runs import brand_terms
    return any(t.lower() in brand for t in brand_terms(site))
