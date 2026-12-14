"""The "geo" job, queued automatically after every analysis (so on connect and
every week): B9 keyword shortlist, B10 prompt set (made once, then kept fixed
so weeks compare like with like), 6.5 LLM Mentions (once a month), C3 AI answer
runs on ChatGPT, Claude, Gemini, Perplexity and Google AI (3 runs per prompt per
engine per month, one pass per weekly job), and F the weekly report with the SEO
and GEO scores (AI parts from the current month's runs).

The keyword shortlist is rebuilt only by the month's first geo job, or when a person
edited the shortlist or its weights since the last build (ENG-09): a new keyword set
version every week would reset the baseline. Every step is guarded so the weekly
report (measure.build) always runs, even when a paid step fails (ENG-14)."""
from __future__ import annotations

import logging
import traceback
from contextlib import nullcontext

from datetime import datetime, timezone

from . import bing_ranks, budget, config, cost_events, llm_mentions, llm_runs, measure, paid_cache, refresh, shortlist, target
from .db import col

BUILDS = "ve_shortlist_builds"  # {site_id, built_at, month_start, reason}: when the engine last rebuilt the shortlist
log = logging.getLogger("dfve")


def _aware(d):
    return d.replace(tzinfo=timezone.utc) if isinstance(d, datetime) and d.tzinfo is None else d


def shortlist_due(site_id: str, now: datetime | None = None) -> tuple[bool, str]:
    """(rebuild now, why). Rebuilt when there is no keyword set yet, by the month's first geo job, or
    after a hand edit of the shortlist (ve_shortlist_overrides) or of its weights (ve_shortlist_weights)."""
    now = now or llm_runs._now()
    if not col("ve_keyword_sets").find_one({"site_id": site_id}, {"_id": 1}):
        return True, "no keyword set yet"
    mark = col(BUILDS).find_one({"site_id": site_id})
    built = _aware((mark or {}).get("built_at"))
    if not built or built < llm_runs.month_start(now):
        return True, "first geo job of the month"
    ov = col("ve_shortlist_overrides").find_one({"site_id": site_id}, {"updated_at": 1}) or {}
    if _aware(ov.get("updated_at")) and _aware(ov["updated_at"]) > built:
        return True, "the shortlist was edited by hand"
    w = col("ve_shortlist_weights").find_one({"site_id": site_id}, {"created_at": 1}, sort=[("version", -1)]) or {}
    if _aware(w.get("created_at")) and _aware(w["created_at"]) > built:
        return True, "the scoring weights were changed"
    return False, f"kept from {built.date().isoformat()}"


def active_prompt_set(site_id: str) -> tuple[dict | None, str | None]:
    """The newest active prompt set that really has prompts (ENG-18). An active set with no prompts
    (a crash between writing the set and its prompts) is marked invalid and treated as missing."""
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if ps and not col("ve_prompts").find_one({"site_id": site_id, "prompt_set_version": ps["version"]}, {"_id": 1}):
        col("ve_prompt_sets").update_one({"_id": ps["_id"]}, {"$set": {"status": "invalid", "invalid_reason": "no prompts were stored for this set"}})
        return None, f"Prompt set version {ps['version']} had no prompts stored (an earlier job stopped part way), so it was set aside and a new one is written."
    return ps, None


def run(job: dict, lease) -> dict:
    site = col("plugin_sites").find_one({"site_id": job["site_id"]})
    if not site or site.get("status") != "connected":
        return {"skipped": "The site is not connected."}
    site_id = site["site_id"]
    brand = llm_runs.brand_terms(site)
    notes = []
    # REF-01: a geo job queued by a refresh analysis. It re-pulls only when the analysis did (payload.repull) and the
    # engine switch is still on; with reuse_prompt_set the keyword and prompt sets are never rebuilt.
    p = job.get("payload") or {}
    is_refresh = bool(p.get("refresh"))
    repull = is_refresh and bool(p.get("repull")) and config.REFRESH_REPULL
    reuse = is_refresh and bool(p.get("reuse_prompt_set"))
    since = refresh.since(job) if repull else None
    refresh_job_id = p.get("refresh_job_id") or str(job["_id"])

    # B9: shortlist from real data (DataForSEO ranked keywords, keyword ideas and
    # overview per profile location, Search Console), scored with the site's weights.
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    kw, ps = None, None
    try:
        due, why_due = shortlist_due(site_id)
        if repull:
            # D3 (owner decision 2026-12-11): a re-pull refresh pulls keyword ideas and keyword overview again too, so
            # the shortlist is rebuilt on fresh metrics; only the prompt set is reused (it is never rebuilt here).
            due, why_due = True, "rebuilt for the refresh (fresh keyword ideas and overview; the prompt set is reused)"
            notes.append("Refresh: keyword ideas, keyword overview, LLM mentions, Bing ranks and one extra AI answer pass "
                         "are pulled again; the prompt set is kept so the AI answers stay comparable.")
        elif reuse:
            due, why_due = False, "kept for the refresh (the keyword and prompt sets are reused)"
        if due:
            lease.progress("shortlist", "scoring keywords")
            with paid_cache.refresh_scope(since) if repull else nullcontext():
                sl = shortlist.build_shortlist(site, dfs, gsc, brand, job["_id"])
            notes += sl["notes"]
            kw = shortlist.save_keyword_set(site_id, sl["items"], sl["locations"], sl["weights"], sl["weights_version"],
                                            sl["shortlist_note"], sl["notes"], refresh_metrics=repull) if sl["items"] else None
            if sl["shortlist_note"]:
                notes.append(sl["shortlist_note"])
            if kw:
                col(BUILDS).update_one({"site_id": site_id}, {"$set": {"built_at": llm_runs._now(), "month_start": llm_runs.month_start(),
                                                                       "reason": why_due, "keyword_set_version": kw["version"]}}, upsert=True)
        else:
            kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
            if kw:
                notes.append(f"Keyword shortlist {why_due} (version {kw['version']}): it is rebuilt with the month's first geo job or after a hand edit.")
        if not kw:
            notes.append("No keyword shortlist: there is no ranking data yet (DataForSEO found no keywords and Search Console is not connected or empty).")

        # B10: prompt set, made once and then kept fixed.
        ps, bad = active_prompt_set(site_id)
        if bad:
            notes.append(bad)
        if not ps and reuse:
            notes.append("No active prompt set to reuse for the refresh; it is written by the next weekly geo job.")
        elif not ps and kw:
            lease.progress("prompts", "writing the prompt set")
            prompts, why = shortlist.build_prompts_monthly(site, kw, gsc, brand, job["_id"])
            if len(prompts) >= shortlist.MIN_PROMPTS and shortlist.save_prompt_set(site_id, prompts, kw["version"]):
                ps, _ = active_prompt_set(site_id)
            else:
                notes.append(why or "The prompt set could not be written.")
    except Exception as e:  # noqa: BLE001 - the weekly report still runs on the last stored sets
        log.error("shortlist or prompt set failed: %s", traceback.format_exc())
        notes.append(f"The keyword shortlist or prompt set step failed ({type(e).__name__}); the last stored versions are used.")
        kw = kw or col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
        ps = ps or active_prompt_set(site_id)[0]

    # Stage 3 Target: one page per keyword and prompt (optimise or create), cannibalisation.
    targets = None
    if kw or ps:
        lease.progress("targets", "matching keywords and prompts to pages")
        try:
            targets = target.run(site, job["_id"])
            if targets.get("note"):
                notes.append(targets["note"])
        except Exception as e:  # noqa: BLE001 - targets must not stop the AI runs and the weekly report
            logging.getLogger("dfve").error("targets failed: %s", traceback.format_exc())
            notes.append(f"Targets were not built: {type(e).__name__}.")

    # 6.5: LLM Mentions for the brand and tracked competitors, once a month, inside the monthly limit.
    # Run before the AI answers so the month's AI run plan is sized on the money left after it.
    mentions = None
    lease.progress("llm_mentions", "counting AI mentions of the brand and competitors")
    try:
        mentions = llm_mentions.run(site, job["_id"], refresh_since=since)
        if mentions.get("note"):
            notes.append(mentions["note"])
    except Exception as e:  # noqa: BLE001 - mentions must not stop the weekly report
        logging.getLogger("dfve").error("llm mentions failed: %s", traceback.format_exc())
        notes.append(f"LLM mentions were not checked: {type(e).__name__}.")

    # Bing ranks for the main location's shortlisted keywords, once a month (paid_cache), also before the AI answers.
    bing = None
    if kw:
        lease.progress("bing_ranks", "checking Bing ranks for the shortlisted keywords")
        try:
            with paid_cache.refresh_scope(since) if repull else nullcontext():
                bing = bing_ranks.run(site, job["_id"])
            if bing.get("note"):
                notes.append(bing["note"])
        except Exception as e:  # noqa: BLE001 - Bing ranks must not stop the AI runs and the weekly report
            logging.getLogger("dfve").error("bing ranks failed: %s", traceback.format_exc())
            notes.append(f"Bing ranks were not checked: {type(e).__name__}.")

    # C3: AI answers, 3 runs per prompt per engine per month, at most one pass per weekly job;
    # once the month's runs are done the stored runs are used and no engine is asked.
    runs = None
    if ps:
        lease.progress("ai_answers", "asking ChatGPT, Claude, Gemini, Perplexity and Google AI")
        try:
            runs = llm_runs.run(site, ps["version"], job["_id"], progress=lease.progress,
                                refresh_job_id=refresh_job_id if repull else None)
            if runs.get("note"):
                notes.append(runs["note"])
        except Exception as e:  # noqa: BLE001 - answers already paid for are stored one by one; the report still runs
            log.error("ai runs failed: %s", traceback.format_exc())
            runs = {"status": "error", "error": f"{type(e).__name__}: {str(e)[:200]}"}
            notes.append(f"The AI answer runs stopped part way ({type(e).__name__}); answers already returned are stored and are not paid for again.")

    # F: weekly report and scores.
    lease.progress("measure", "weekly report")
    report = measure.build(site)
    # Baseline: frozen once per keyword and prompt set version, from the first complete month of AI runs.
    baseline = None
    try:
        baseline = target.freeze_baseline(site_id)
    except Exception as e:  # noqa: BLE001
        logging.getLogger("dfve").error("baseline failed: %s", traceback.format_exc())
        notes.append(f"The baseline was not saved: {type(e).__name__}.")
    try:
        # The target map shows the baseline in force per target (frozen, carried, incomplete or provisional).
        tb = target.attach_baselines(site_id)
        if isinstance(baseline, dict):
            baseline["targets"] = tb
    except Exception as e:  # noqa: BLE001 - the per target baseline is a view of stored data; the job still finishes
        logging.getLogger("dfve").error("target baselines failed: %s", traceback.format_exc())
        notes.append(f"The baseline was not copied onto the targets: {type(e).__name__}.")
    return cost_events.client_safe({"keyword_set": kw and {"version": kw["version"], "items": len(kw["items"]), "keywords": kw.get("keyword_count")}, "prompt_set": ps and {"version": ps["version"], "count": ps.get("count")},
            "targets": targets, "baseline": baseline, "ai_runs": runs, "llm_mentions": mentions, "bing_ranks": bing, "report": report, "notes": notes, "budget": budget.get_budget(site.get("host") or ""),
            "claude_budget": budget.get_budget(site.get("host") or "", "anthropic"),
            **({"refresh": {"repull": repull, "refresh_job_id": refresh_job_id, "reuse_prompt_set": reuse,
                            "keyword_set_version": kw and kw["version"], "prompt_set_version": ps and ps["version"],
                            **({} if repull else {"reason": "This refresh reused this month's paid data (no re-pull)."})}}
               if is_refresh else {})})
