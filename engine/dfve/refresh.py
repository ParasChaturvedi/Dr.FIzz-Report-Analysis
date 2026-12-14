"""Refresh jobs (REF-01, REF-02).

The app's requestRefresh (src/lib/plugin/refreshCore.js) queues an "analyze" job with payload
{refresh: true, refresh_role, reuse_prompt_set: true, prompt_set_version, estimate_usd} and, only when Vercel
DFVE_REFRESH_REPULL=1, repull: true. A refresh re-pulls paid data only when payload.refresh AND payload.repull
AND config.REFRESH_REPULL; otherwise it runs exactly like a weekly analysis (this month's paid data is reused) and
its result says why: result.refresh = {repull: false, reason}.

A re-pull refresh is checked against the monthly limits again at run time, before any paid call (REF-02): the
app checked them when the job was queued, but other jobs may have spent since. The estimate uses the engine's own
prices (the same ones the calls reserve):

    AI answer runs      llm_runs ENGINES / SERP_ENGINES price x the month plan's prompts, DataForSEO engines only
                        (VPS engines cost nothing from the DataForSEO limit)
    keyword pull        llm_runs.OTHER_MONTHLY_FLOOR_USD (ranked keywords, keyword ideas and overview)
    LLM mentions        dataforseo.LLM_MENTIONS_ESTIMATE x targets, at most llm_mentions.MAX_TARGETS
    Bing ranks          dataforseo.BING_SERP_ESTIMATE x shortlisted keywords, at most bing_ranks.MAX_KEYWORDS
    brand extraction    Claude (EXTRACT_MODEL) for the extra pass's answers, priced by paid_cache.claude_estimate

and is compared with budget.get_budget(host, "dataforseo"), get_budget(host, "anthropic") and
get_global_budget("anthropic"), counting money held by calls in flight (budget.held_usd). When any limit would
be passed the WHOLE refresh is refused: no paid call at all, the job result carries {refresh: {refused: true,
message, skipped}} and one ve_refresh_audit doc is written in the shape refreshCore.js uses.

Owner decision D3 (2026-12-11): a re-pull refresh re-pulls ALL paid data (ranked keywords, keyword ideas and overview,
LLM mentions, Bing ranks, one extra AI answer pass, and the suggested text); only the prompt set is reused, so the AI
answers stay comparable. Each refresh's real spend is in ve_cost_pulls (cost_events.py), pull id refresh:<job id>
unless the app gave one. Messages with amounts are admin only: clients get client_message (REF-05)."""
from __future__ import annotations

import math
from datetime import datetime, timezone

from . import budget, config, dataforseo, paid_cache
from .db import col

AUDIT = "ve_refresh_audit"
# Answer length assumed for the brand extraction estimate when the site has no stored answer to measure yet
# (used only to size the cost check, never shown as data).
DEFAULT_ANSWER_CHARS = 6000
EXTRACT_PROMPT_CHARS = 600  # the extraction instruction around the answers
EXTRACT_MAX_TOKENS = 8000   # llm_runs.extract_brands_status max_tokens
CLIENT_REFUSED = "Refresh not started: it is temporarily unavailable. Nothing paid was pulled and the current data stays."


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(d):
    return d.replace(tzinfo=timezone.utc) if isinstance(d, datetime) and d.tzinfo is None else d


def _usd(n: float) -> str:
    return f"${round(float(n) + 1e-9, 2):.2f}"


def _day(d: datetime) -> str:
    return f"{d.day} {d.strftime('%b %Y')}"


def mode(job: dict) -> dict:
    """{refresh, repull, reason, reuse_prompt_set, role}: whether this job is a refresh and whether it re-pulls."""
    p = job.get("payload") or {}
    if not p.get("refresh"):
        return {"refresh": False, "repull": False, "reason": None, "reuse_prompt_set": False, "role": None}
    out = {"refresh": True, "reuse_prompt_set": bool(p.get("reuse_prompt_set")), "role": p.get("refresh_role")}
    if not p.get("repull"):
        return {**out, "repull": False, "reason": "The refresh job did not ask for a re-pull (the app's DFVE_REFRESH_REPULL is off), "
                                                  "so this month's paid data was reused."}
    if not config.REFRESH_REPULL:
        return {**out, "repull": False, "reason": "Re-pulls are switched off on the engine (DFVE_REFRESH_REPULL), "
                                                  "so this month's paid data was reused."}
    return {**out, "repull": True, "reason": None}


def _prompt_set_version(site_id: str, payload: dict):
    if payload.get("prompt_set_version") is not None:
        return payload["prompt_set_version"]
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    return (ps or {}).get("version")


def _avg_answer_chars(site_id: str) -> int:
    rows = list(col("ve_platform_runs").aggregate([
        {"$match": {"site_id": site_id, "status": {"$ne": "failed"}, "answer_chars": {"$gt": 0}}},
        {"$sort": {"captured_at": -1}}, {"$limit": 500},
        {"$group": {"_id": None, "avg": {"$avg": "$answer_chars"}}},
    ]))
    return int(rows[0]["avg"]) if rows and rows[0].get("avg") else DEFAULT_ANSWER_CHARS


def ai_plan(site: dict, prompt_set_version, now: datetime | None = None) -> dict:
    """{dataforseo_calls: {engine: prompts}, answers: total runs in one extra pass} from this month's stored plan,
    else (no plan yet) every prompt of the set on every engine, routed as month_plan would route it."""
    from . import llm_runs
    now = now or _now()
    site_id = site["site_id"]
    if prompt_set_version is None:
        return {"dataforseo_calls": {}, "answers": 0, "source": "no prompt set"}
    plan = col(llm_runs.MONTH_PLANS).find_one({"site_id": site_id, "month_start": llm_runs.month_start(now),
                                               "prompt_set_version": prompt_set_version})
    if plan and (plan.get("prompt_ids") or plan.get("passes")):
        eplan = llm_runs.plan_engines(plan, list(plan.get("engines") or []))
        source = "this month's plan"
    else:
        n = col("ve_prompts").count_documents({"site_id": site_id, "prompt_set_version": prompt_set_version})
        engines = list(llm_runs.ENGINES) + (list(llm_runs.SERP_ENGINES) if llm_runs.target_location(site)["location_name"] else [])
        routes = llm_runs.engine_routes(engines)
        eplan = {e: {"via": routes[e], "prompt_ids": [None] * n, "runs_planned": 1} for e in engines}
        source = "the whole prompt set (no plan yet this month)"
    calls, answers = {}, 0
    for e, ep in eplan.items():
        if not int(ep.get("runs_planned") or 0):
            continue
        k = len(ep.get("prompt_ids") or [])
        answers += k
        if ep.get("via") != "vps":
            calls[e] = k
    return {"dataforseo_calls": calls, "answers": answers, "source": source}


def estimate(site: dict, prompt_set_version=None, now: datetime | None = None) -> dict:
    """{parts: [{key, label, provider, usd, count}], dataforseo, anthropic, total} for one re-pull refresh."""
    from . import bing_ranks, llm_mentions, llm_runs, profile
    site_id = site["site_id"]
    parts = []
    ai = ai_plan(site, prompt_set_version, now)
    if dataforseo.configured():
        usd = sum(llm_runs.ALL_ENGINES[e][2] * k for e, k in ai["dataforseo_calls"].items())
        parts.append({"key": "keywords", "label": "Keyword data pull", "provider": "dataforseo",
                      "usd": round(llm_runs.OTHER_MONTHLY_FLOOR_USD, 4), "count": 1})
        prof = profile.latest(site_id)
        loc, _ = llm_mentions.main_location(site_id, prof)
        n_t = min(len(llm_mentions.targets(site, prof)), llm_mentions.MAX_TARGETS) if loc else 0
        if n_t:
            parts.append({"key": "llm_mentions", "label": "LLM mentions", "provider": "dataforseo",
                          "usd": round(n_t * dataforseo.LLM_MENTIONS_ESTIMATE, 4), "count": n_t})
        kws, bloc, _ = bing_ranks.keywords_for(site_id)
        n_k = min(len(kws), bing_ranks.MAX_KEYWORDS) if bloc else 0
        if n_k:
            parts.append({"key": "bing_ranks", "label": "Bing ranks", "provider": "dataforseo",
                          "usd": round(n_k * dataforseo.BING_SERP_ESTIMATE, 4), "count": n_k})
        if usd:
            parts.append({"key": "ai_runs", "label": "AI answer pass (DataForSEO engines)", "provider": "dataforseo",
                          "usd": round(usd, 4), "count": sum(ai["dataforseo_calls"].values())})
    if config.ANTHROPIC_API_KEY and ai["answers"]:
        batches = math.ceil(ai["answers"] / llm_runs.BATCH_ANSWERS)
        chars = min(llm_runs.BATCH_CHARS, _avg_answer_chars(site_id) * llm_runs.BATCH_ANSWERS) + EXTRACT_PROMPT_CHARS
        one = paid_cache.claude_estimate(config.EXTRACT_MODEL, {"messages": [{"role": "user", "content": "x" * chars}],
                                                               "max_tokens": EXTRACT_MAX_TOKENS})
        parts.append({"key": "brand_extraction", "label": "Brand names in the AI answers (Claude)", "provider": "anthropic",
                      "usd": round(one * batches, 4), "count": batches})
    dfs = round(sum(p["usd"] for p in parts if p["provider"] == "dataforseo"), 4)
    ant = round(sum(p["usd"] for p in parts if p["provider"] == "anthropic"), 4)
    return {"parts": parts, "dataforseo": dfs, "anthropic": ant, "total": round(dfs + ant, 4), "ai_plan_source": ai["source"]}


def check(host: str, est: dict, now: datetime | None = None) -> dict:
    """{ok, message, skipped, lines}: would this refresh pass a monthly limit (money held by calls in flight
    included)? Never partial: ok False refuses the whole refresh. skipped lists, in engine order, the parts that
    would not fit in what is left."""
    now = now or _now()
    h = budget.bare_host(host)
    lines, skipped = [], []

    def over(provider: str, b: dict, held: float, who: str):
        need = est.get(provider) or 0.0
        left = round(float(b["cap"]) - float(b["spent"]) - held, 4)
        if need <= left + 1e-9:
            return
        room = left
        for p in est["parts"]:
            if p["provider"] != provider:
                continue
            if p["usd"] <= room + 1e-9:
                room = round(room - p["usd"], 4)
            elif not any(s["key"] == p["key"] for s in skipped):
                skipped.append({"key": p["key"], "label": p["label"], "provider": provider, "usd": p["usd"]})
        name = budget.PROVIDER_LABEL.get(provider, provider)
        lines.append(f"It needs about {_usd(need)} of {name} spend and {_usd(max(left, 0))} is left of this month's "
                     f"{_usd(b['cap'])} limit for {who}.")

    if est.get("dataforseo"):
        over("dataforseo", budget.get_budget(h, "dataforseo"), budget.held_usd({"host": h, "provider": "dataforseo"}), h)
    if est.get("anthropic"):
        over("anthropic", budget.get_budget(h, "anthropic"), budget.held_usd({"host": h, "provider": "anthropic"}), h)
        over("anthropic", budget.get_global_budget("anthropic"), budget.held_usd({"provider": "anthropic"}), "all websites")
    if not lines:
        return {"ok": True, "message": None, "client_message": None, "skipped": [], "lines": []}
    listed = ", ".join(f"{s['label']} (about {_usd(s['usd'])})" for s in skipped) or "all paid parts"
    reset = paid_cache.next_month_start(now)
    msg = (f"Refresh not started. {' '.join(lines)} If it ran now these parts would be skipped: {listed}. "
           f"Nothing paid was pulled and the current data stays. The limit resets on {_day(reset)}, or the admin can raise it.")
    # Two messages (REF-05): message (amounts, limits, skipped parts) is for the admin and the audit only; clients get
    # client_message, which names no amount, no limit and no cadence.
    return {"ok": False, "message": msg, "client_message": CLIENT_REFUSED, "skipped": skipped, "lines": lines}


def gate(site: dict, job: dict, now: datetime | None = None) -> dict:
    """Run-time cost check of a re-pull refresh. Returns {ok, estimate, message, skipped}; on a refusal one
    ve_refresh_audit doc (event refresh_refused, by and role "engine") is written."""
    now = now or _now()
    payload = job.get("payload") or {}
    host = budget.bare_host(site.get("host") or site.get("site_url") or "")
    est = estimate(site, _prompt_set_version(site["site_id"], payload), now)
    res = check(host, est, now)
    out = {"ok": res["ok"], "estimate": est, "message": res["message"], "client_message": res["client_message"],
           "skipped": res["skipped"]}
    if not res["ok"]:
        col(AUDIT).insert_one({"site_id": site["site_id"], "host": host, "event": "refresh_refused", "at": now, "by": "engine",
                               "role": "engine", "job_id": str(job.get("_id")) if job.get("_id") is not None else None,
                               "estimate": {"total": est["total"], "dataforseo": est["dataforseo"], "anthropic": est["anthropic"]},
                               "refused": res["message"], "skipped": res["skipped"]})
    return out


def since(job: dict) -> datetime:
    """The refresh cut-off: paid data fetched before the refresh job was created is pulled again."""
    p = job.get("payload") or {}
    return _aware(p.get("refresh_since")) or _aware(job.get("created_at")) or _now()
