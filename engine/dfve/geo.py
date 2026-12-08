"""The "geo" job, queued automatically after every analysis (so on connect and
every week): B9 keyword shortlist, B10 prompt set (made once, then kept fixed
so weeks compare like with like), C3 AI answer runs on ChatGPT, Claude, Gemini
and Perplexity, and F the weekly report with the SEO and GEO scores."""
from __future__ import annotations

from . import budget, llm_runs, measure, shortlist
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
        prompts, why = shortlist.build_prompts(site, kw, gsc, brand)
        if len(prompts) >= shortlist.MIN_PROMPTS and shortlist.save_prompt_set(site_id, prompts, kw["version"]):
            ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
        else:
            notes.append(why or "The prompt set could not be written.")

    # C3: this week's AI answers.
    runs = None
    if ps:
        lease.progress("ai_answers", "asking ChatGPT, Claude, Gemini, Perplexity and Google AI")
        runs = llm_runs.run(site, ps["version"], job["_id"], progress=lease.progress)
        if runs.get("note"):
            notes.append(runs["note"])

    # F: weekly report and scores.
    lease.progress("measure", "weekly report")
    report = measure.build(site)
    return {"keyword_set": kw and {"version": kw["version"], "items": len(kw["items"]), "keywords": kw.get("keyword_count")}, "prompt_set": ps and {"version": ps["version"], "count": ps.get("count")},
            "ai_runs": runs, "report": report, "notes": notes, "budget": budget.get_budget(site.get("host") or "")}
