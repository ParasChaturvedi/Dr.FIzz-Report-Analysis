"""The only way the engine calls DataForSEO. Every call checks this website's
monthly limit first and writes the real charge (the response's own `cost`) to
ve_cost_ledger afterwards. Credentials stay on the VPS."""
from __future__ import annotations

import httpx

from . import budget, config

API = "https://api.dataforseo.com/v3"


class DfsError(Exception):
    pass


def configured() -> bool:
    return bool(config.DATAFORSEO_LOGIN and config.DATAFORSEO_PASSWORD)


def post(endpoint: str, task: dict, *, host: str, site_id: str, job_id, estimate: float) -> dict:
    if not configured():
        raise DfsError("DataForSEO credentials are not set on the engine.")
    budget.check(host, estimate)
    try:
        r = httpx.post(f"{API}/{endpoint}", json=[task], auth=(config.DATAFORSEO_LOGIN, config.DATAFORSEO_PASSWORD), timeout=120)
    except httpx.HTTPError as e:
        raise DfsError(f"DataForSEO did not answer ({type(e).__name__}).") from e
    try:
        data = r.json()
    except ValueError as e:
        raise DfsError(f"DataForSEO returned HTTP {r.status_code} with no JSON.") from e
    budget.record(host, site_id, float(data.get("cost") or 0), endpoint, job_id)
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
        info = kd.get("keyword_info") or {}
        serp = (it.get("ranked_serp_element") or {}).get("serp_item") or {}
        items.append({
            "keyword": kd.get("keyword"),
            "volume": info.get("search_volume"),
            "cpc": info.get("cpc"),
            "difficulty": (kd.get("keyword_properties") or {}).get("keyword_difficulty"),
            "intent": (kd.get("search_intent_info") or {}).get("main_intent"),
            "position": serp.get("rank_absolute"),
            "url": serp.get("url"),
            "serp_type": serp.get("type"),
        })
    return {"total_count": res.get("total_count"), "items": [i for i in items if i["keyword"]], "cost_usd": t.get("cost")}
