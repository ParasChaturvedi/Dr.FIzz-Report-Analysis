"""The "geo" job, queued automatically after every analysis (so on connect and
every week): B9 keyword shortlist, B10 prompt set (made once, then kept fixed
so weeks compare like with like), 6.5 LLM Mentions (once a month), C3 AI answer
runs on ChatGPT, Claude, Gemini, Perplexity and Google AI (3 runs per prompt per
engine per month, one pass per weekly job), and F the weekly report with the SEO
and GEO scores (AI parts from the current month's runs)."""
from __future__ import annotations

import logging
import traceback

from . import bing_ranks, budget, llm_mentions, llm_runs, measure, shortlist, target
from .db import col


def run(job: dict, lease) -> dict:
    site = col("plugin_sites").find_one({"site_id": job["site_id"]})
    if not site or site.get("status") != "connected":
        return {"skipped": "The site is not connected."}
    site_id = site["site_id"]
    brand = llm_runs.brand_terms(site)
    notes = []

    # B9: shortlist from real data (DataForSEO ranked keywords, keyword ideas and
    # overview per profile location, Search Console), scored with the site's weights.
    lease.progress("shortlist", "scoring keywords")
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    sl = shortlist.build_shortlist(site, dfs, gsc, brand, job["_id"])
    notes += sl["notes"]
    kw = shortlist.save_keyword_set(site_id, sl["items"], sl["locations"], sl["weights"], sl["weights_version"],
                                    sl["shortlist_note"], sl["notes"]) if sl["items"] else None
    if sl["shortlist_note"]:
        notes.append(sl["shortlist_note"])
    if not kw:
        notes.append("No keyword shortlist: there is no ranking data yet (DataForSEO found no keywords and Search Console is not connected or empty).")

    # B10: prompt set, made once and then kept fixed.
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if not ps and kw:
        lease.progress("prompts", "writing the prompt set")
        prompts, why = shortlist.build_prompts_monthly(site, kw, gsc, brand, job["_id"])
        if len(prompts) >= shortlist.MIN_PROMPTS and shortlist.save_prompt_set(site_id, prompts, kw["version"]):
            ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
        else:
            notes.append(why or "The prompt set could not be written.")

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
        mentions = llm_mentions.run(site, job["_id"])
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
        runs = llm_runs.run(site, ps["version"], job["_id"], progress=lease.progress)
        if runs.get("note"):
            notes.append(runs["note"])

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
    return {"keyword_set": kw and {"version": kw["version"], "items": len(kw["items"]), "keywords": kw.get("keyword_count")}, "prompt_set": ps and {"version": ps["version"], "count": ps.get("count")},
            "targets": targets, "baseline": baseline, "ai_runs": runs, "llm_mentions": mentions, "bing_ranks": bing, "report": report, "notes": notes, "budget": budget.get_budget(site.get("host") or "")}
