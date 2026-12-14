"""The only way the engine calls DataForSEO. Every call checks this website's
monthly limit first and writes the real charge (the response's own `cost`) to
ve_cost_ledger (caps) and ve_cost_events (REF-06 ledger, with the task id) afterwards. Credentials stay on the VPS."""
from __future__ import annotations

import httpx

from . import budget, config, cost_events

API = "https://api.dataforseo.com/v3"


class DfsError(Exception):
    pass


def configured() -> bool:
    return bool(config.DATAFORSEO_LOGIN and config.DATAFORSEO_PASSWORD)


def _units(task: dict) -> dict:
    """What one task asked for (kept on the cost event so a charge can be explained)."""
    u = {"tasks": 1}
    if isinstance(task.get("keywords"), list):
        u["keywords"] = len(task["keywords"])
    for k in ("limit", "depth"):
        if isinstance(task.get(k), int):
            u[k] = task[k]
    if isinstance(task.get("target"), (str, list)):
        u["targets"] = len(task["target"]) if isinstance(task["target"], list) else 1
    if task.get("keyword"):
        u["keywords"] = 1
    return u


def post(endpoint: str, task: dict, *, host: str, site_id: str, job_id, estimate: float, part: str | None = None,
         units: dict | None = None) -> dict:
    """One task, one POST. The real charge (the task's own cost, else the response's) goes to ve_cost_ledger for the
    caps and to ve_cost_events (REF-06) with the DataForSEO task id and the units asked for. A call with no JSON
    answer is still recorded, with an unknown cost (never a guessed one)."""
    if not configured():
        raise DfsError("DataForSEO credentials are not set on the engine.")
    budget.reserve(host, estimate)  # the monthly check, counting calls still in flight
    part = part or cost_events.dfs_part(endpoint)
    u = {**_units(task), **(units or {})}
    try:
        try:
            r = httpx.post(f"{API}/{endpoint}", json=[task], auth=(config.DATAFORSEO_LOGIN, config.DATAFORSEO_PASSWORD), timeout=120)
        except httpx.HTTPError as e:
            cost_events.record_event(part=part, provider="dataforseo", endpoint=endpoint, units=u, real_cost_usd=None,
                                     cost_source="unmetered", ok=False, error=f"no_answer:{type(e).__name__}", host=host, site_id=site_id)
            raise DfsError(f"DataForSEO did not answer ({type(e).__name__}).") from e
        try:
            data = r.json()
        except ValueError as e:
            cost_events.record_event(part=part, provider="dataforseo", endpoint=endpoint, units=u, real_cost_usd=None,
                                     cost_source="unmetered", ok=False, http_status=r.status_code, error="no_json",
                                     host=host, site_id=site_id)
            raise DfsError(f"DataForSEO returned HTTP {r.status_code} with no JSON.") from e
        budget.record(host, site_id, float(data.get("cost") or 0), endpoint, job_id)
        t0 = (data.get("tasks") or [{}])[0] or {}
        cost = t0.get("cost") if isinstance(t0.get("cost"), (int, float)) else data.get("cost")
        ok = r.status_code == 200 and data.get("status_code") == 20000 and t0.get("status_code") == 20000
        if isinstance(t0.get("result_count"), int):
            u["items_returned"] = t0["result_count"]
        cost_events.record_event(part=part, provider="dataforseo", endpoint=endpoint, units=u,
                                 provider_request_id=t0.get("id"), real_cost_usd=cost,
                                 cost_source="provider_reported" if isinstance(cost, (int, float)) else "unmetered",
                                 ok=ok, http_status=r.status_code,
                                 error=None if ok else f"{t0.get('status_code') or data.get('status_code')}", host=host, site_id=site_id)
    finally:
        budget.release(host, estimate)
    if r.status_code != 200 or data.get("status_code") != 20000:
        raise DfsError(f"DataForSEO error {data.get('status_code')}: {data.get('status_message')}")
    t = (data.get("tasks") or [{}])[0]
    if t.get("status_code") != 20000:
        raise DfsError(f"DataForSEO task error {t.get('status_code')}: {t.get('status_message')}")
    return t


def ranked_keywords(domain: str, location_name: str, language_code: str, *, host: str, site_id: str, job_id, limit: int = 300) -> dict:
    """Keywords this domain ranks for in Google (DataForSEO Labs), with volume,
    difficulty, intent and the ranking URL and position."""
    estimate = round(0.011 + 0.00011 * limit, 4)
    t = post("dataforseo_labs/google/ranked_keywords/live",
             {"target": domain, "location_name": location_name, "language_code": language_code,
              "limit": limit, "order_by": ["keyword_data.keyword_info.search_volume,desc"]},
             host=host, site_id=site_id, job_id=job_id, estimate=estimate)
    res = (t.get("result") or [{}])[0] or {}
    items = []
    for it in res.get("items") or []:
        kd = it.get("keyword_data") or {}
        serp = (it.get("ranked_serp_element") or {}).get("serp_item") or {}
        items.append({
            **_kw_data(kd),
            # Position among organic results (rank_group); rank_absolute also counts ads and SERP features (ENG-10).
            "position": serp.get("rank_group") if serp.get("rank_group") is not None else serp.get("rank_absolute"),
            "rank_absolute": serp.get("rank_absolute"),
            "url": serp.get("url"),
            "serp_type": serp.get("type"),
        })
    return {"total_count": res.get("total_count"), "items": [i for i in items if i["keyword"]], "cost_usd": t.get("cost")}


def _kw_data(d: dict) -> dict:
    """One DataForSEO Labs keyword_data block as our flat keyword metrics. A field
    DataForSEO does not give stays None."""
    info = d.get("keyword_info") or {}
    serp = d.get("serp_info") or {}
    feats = serp.get("serp_item_types")
    return {
        "keyword": (d.get("keyword") or "").strip() or None,
        "volume": info.get("search_volume"),
        "cpc": info.get("cpc"),
        "difficulty": (d.get("keyword_properties") or {}).get("keyword_difficulty"),
        "intent": (d.get("search_intent_info") or {}).get("main_intent"),
        "serp_features": list(feats) if isinstance(feats, list) else None,
    }


OVERVIEW_BATCH = 700  # DataForSEO Labs keyword_overview takes up to 700 keywords per task


def keyword_overview(keywords: list[str], location_name: str, language_code: str, *, host: str, site_id: str, job_id) -> dict:
    """Volume, difficulty, intent and SERP features for given keywords in one
    location (DataForSEO Labs keyword overview), batched up to 700 per call."""
    kws = list(dict.fromkeys(k.strip().lower() for k in keywords if k and k.strip()))
    items, cost = [], 0.0
    for i in range(0, len(kws), OVERVIEW_BATCH):
        chunk = kws[i:i + OVERVIEW_BATCH]
        t = post("dataforseo_labs/google/keyword_overview/live",
                 {"keywords": chunk, "location_name": location_name, "language_code": language_code, "include_serp_info": True},
                 host=host, site_id=site_id, job_id=job_id, estimate=round(0.01 + 0.0001 * len(chunk), 4))
        cost += float(t.get("cost") or 0)
        for res in t.get("result") or []:
            for it in (res or {}).get("items") or []:
                row = _kw_data(it)
                if row["keyword"]:
                    items.append({**row, "keyword": row["keyword"].lower()})
    return {"items": items, "cost_usd": round(cost, 4)}


def keyword_ideas(seeds: list[str], location_name: str, language_code: str, *, host: str, site_id: str, job_id, limit: int = 200) -> dict:
    """Keyword ideas around seed keywords (DataForSEO Labs keyword ideas), with the
    same metrics as keyword_overview, highest volume first."""
    seeds = list(dict.fromkeys(s.strip().lower() for s in seeds if s and s.strip()))[:200]
    if not seeds:
        return {"items": [], "cost_usd": 0.0}
    t = post("dataforseo_labs/google/keyword_ideas/live",
             {"keywords": seeds, "location_name": location_name, "language_code": language_code, "limit": limit,
              "include_serp_info": True, "order_by": ["keyword_info.search_volume,desc"]},
             host=host, site_id=site_id, job_id=job_id, estimate=round(0.01 + 0.0001 * limit, 4))
    res = (t.get("result") or [{}])[0] or {}
    items = [{**r, "keyword": r["keyword"].lower()} for r in (_kw_data(it) for it in res.get("items") or []) if r["keyword"]]
    return {"items": items, "cost_usd": t.get("cost")}


LLM_MENTIONS_ESTIMATE = 0.13  # USD 0.10 per task plus USD 0.001 per row (DataForSEO pricing, Dec 2026)


def llm_mentions(target: dict, location_name: str, language_code: str, *, platform: str | None, host: str, site_id: str, job_id) -> dict:
    """How often AI answers mention one target (DataForSEO AI Optimization, LLM Mentions
    target metrics). `target` is one documented entity: {"domain": ...} or {"keyword": ...}.
    `platform` is "google" (AI Overviews) or "chat_gpt"; None asks for both. Returns the
    task's aggregated_metrics as given; anything DataForSEO leaves out stays None."""
    body = {"target": [target], "location_name": location_name, "language_code": language_code, "internal_list_limit": 10}
    if platform:
        body["platform"] = platform
    t = post("ai_optimization/llm_mentions/target_metrics/live", body,
             host=host, site_id=site_id, job_id=job_id, estimate=LLM_MENTIONS_ESTIMATE)
    res = (t.get("result") or [{}])[0] or {}
    return {"aggregated_metrics": res.get("aggregated_metrics"), "cost_usd": t.get("cost")}


BING_SERP_DEPTH = 30           # results asked for per keyword (3 SERP pages of 10)
# DataForSEO SERP API pricing (Dec 2026): Bing organic, live mode, USD 0.002 per SERP of 10 results.
# Billing is per 10 results, so the estimate counts every page asked for; the real charge is the response's cost.
BING_SERP_ESTIMATE = round(0.002 * (BING_SERP_DEPTH // 10), 4)


def bing_organic(keyword: str, location_name: str, language_code: str, *, host: str, site_id: str, job_id,
                 depth: int = BING_SERP_DEPTH) -> dict:
    """The Bing organic results for one keyword in one location (DataForSEO SERP API,
    serp/bing/organic/live/regular). Returns the organic items only, in order, with
    rank_group (position among organic results), rank_absolute, url and domain."""
    t = post("serp/bing/organic/live/regular",
             {"keyword": keyword[:700], "location_name": location_name, "language_code": language_code, "depth": depth},
             host=host, site_id=site_id, job_id=job_id, estimate=round(0.002 * max(1, -(-depth // 10)), 4))
    res = (t.get("result") or [{}])[0] or {}
    items = [{"rank_group": it.get("rank_group"), "rank_absolute": it.get("rank_absolute"), "url": it.get("url"),
              "domain": it.get("domain"), "title": (it.get("title") or "")[:200] or None}
             for it in res.get("items") or [] if isinstance(it, dict) and it.get("type") == "organic"]
    return {"items": items, "se_results_count": res.get("se_results_count"), "check_url": res.get("check_url"), "cost_usd": t.get("cost")}
