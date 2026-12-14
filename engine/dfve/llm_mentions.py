"""6.5: how often AI answers mention this brand and each tracked competitor,
from DataForSEO's AI Optimization LLM Mentions data (target metrics endpoint),
for the site's main location. Runs at most once per site per calendar month
(UTC, owner decision 2026-12-08), before the AI answer runs so their monthly
plan is sized on the money left after it, and writes one ve_llm_mentions doc per
target with month_start (and week_start, kept for history). Later geo jobs of the
month reuse the stored docs.

A target counts as done for the month only when its stored doc has status "ok" or
"empty" (ENG-17). A target whose call errored is asked again by a later geo job of the
same month, inside the limit; its doc is replaced (one doc per target per month).

Every call goes through dataforseo.post(), so the site's monthly limit is checked
first and the real charge is written to the ledger. When the money left this
month does not cover a target, that target is skipped with a note. Nothing is
estimated: a number DataForSEO does not give stays None with the reason."""
from __future__ import annotations

import logging
from datetime import datetime, timezone

from . import budget, cost_events, dataforseo, profile
from .db import col
from .llm_runs import month_start, next_month_start, week_start

log = logging.getLogger("dfve")

MAX_TARGETS = 8          # brand domain + brand name + up to 6 competitors, about USD 1 a month
MAX_COMPETITORS = 6
IMPRESSIONS_NOTE = "DataForSEO LLM Mentions does not return impressions (the field is deprecated)."


def _tkey(t: dict | None) -> tuple:
    t = t or {}
    return (t.get("type"), str(t.get("value") or "").lower())


def _domain(v: str | None) -> str | None:
    d = budget.bare_host(v or "")
    return d[:63] if d and "." in d else None


def targets(site: dict, prof: dict | None) -> list[dict]:
    """Brand first (domain, then the first typed brand name), then one target per
    tracked competitor (its domain, else its name), in the order the person typed them."""
    out, seen = [], set()

    def add(kind, value, is_brand, name=None):
        key = (kind, value.lower())
        if value and key not in seen and len(out) < MAX_TARGETS:
            seen.add(key)
            out.append({"type": kind, "value": value, "is_brand": is_brand, "name": name})

    d = _domain(site.get("host"))
    if d:
        add("domain", d, True)
    names = profile.names(prof)
    if names:
        add("keyword", names[0][:250], True, names[0])
    for c in profile.competitors(prof)[:MAX_COMPETITORS]:
        cd = _domain(c.get("domain"))
        cn = (c.get("name") or "").strip()
        if cd:
            add("domain", cd, False, cn or None)
        elif len(cn) >= 2:
            add("keyword", cn[:250], False, cn)
    return out


def main_location(site_id: str, prof: dict | None) -> tuple[str | None, str]:
    """The profile's main country, else the location DataForSEO ranks were pulled for."""
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "location_name": {"$ne": None}}, sort=[("created_at", -1)])
    loc = profile.main_country(prof) or (dfs or {}).get("location_name")
    lang = profile.language(prof) or (dfs or {}).get("language_code") or "en"
    return loc, lang


def _groups(rows) -> list[dict]:
    return [{"key": r.get("key"), "mentions": r.get("mentions"), "ai_search_volume": r.get("ai_search_volume")}
            for r in rows or [] if isinstance(r, dict)]


def parse(agg: dict | None) -> dict:
    """Our fields from one aggregated_metrics block (documented shape: groupings are
    arrays of {key, mentions, ai_search_volume}; total is one {mentions, ai_search_volume})."""
    agg = agg if isinstance(agg, dict) else {}
    total = agg.get("total") if isinstance(agg.get("total"), dict) else None
    return {
        "mentions": total.get("mentions") if total else None,
        "ai_search_volume": total.get("ai_search_volume") if total else None,
        "by_platform": _groups(agg.get("platform")),
        "top_sources": [{"domain": g["key"], "mentions": g["mentions"], "ai_search_volume": g["ai_search_volume"]}
                        for g in _groups(agg.get("sources_domain")) if g["key"]][:10],
        "raw_summary": {k: (_groups(agg.get(k)) if k != "total" else total) for k in
                        ("total", "platform", "location", "language", "sources_domain", "search_results_domain",
                         "brand_entities_title", "brand_entities_category") if agg.get(k) is not None},
        "note": None if total else "DataForSEO returned no mention totals for this target.",
    }


def run(site: dict, job_id, refresh_since: datetime | None = None) -> dict:
    """refresh_since (REF-01, a re-pull refresh started then): the month's done gate is bypassed once. Docs stored
    before the refresh started do not count, so every target is asked again inside the limit and its month doc is
    replaced; docs this refresh already wrote do count, so a retried job does not pay for them twice."""
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    if not dataforseo.configured():
        return {"status": "skipped", "note": "LLM mentions skipped: DataForSEO is not set up on the engine."}
    ws, ms = week_start(), month_start()
    # Once a month per target: only an ok or empty answer counts; docs stored before month_start existed count by created_at.
    month_q = {"site_id": site_id, "$or": [{"month_start": ms},
                                            {"month_start": {"$exists": False}, "created_at": {"$gte": ms, "$lt": next_month_start(ms)}}]}
    stored = list(col("ve_llm_mentions").find(month_q, {"target": 1, "status": 1, "created_at": 1}))
    if refresh_since is not None:
        cut = refresh_since if refresh_since.tzinfo else refresh_since.replace(tzinfo=timezone.utc)
        stored = [d for d in stored if d.get("created_at") and
                  (d["created_at"] if d["created_at"].tzinfo else d["created_at"].replace(tzinfo=timezone.utc)) >= cut]
    done = {_tkey(d.get("target")) for d in stored if d.get("status") in ("ok", "empty")}
    if stored and all(d.get("status") in ("ok", "empty") for d in stored):
        cost_events.mark_cached("llm_mentions", max((d.get("created_at") for d in stored if d.get("created_at")), default=None))
        return {"status": "ok", "written": 0, "cached": True, "note": None}
    prof = profile.latest(site_id)
    loc, lang = main_location(site_id, prof)
    if not loc:
        return {"status": "skipped", "note": "LLM mentions skipped: no main location in the business profile and no search location known yet."}
    retry = bool(stored)
    # A month already started asks again only the targets whose call errored (not ones left out by the limit).
    errored = {_tkey(d.get("target")) for d in stored if d.get("status") not in ("ok", "empty")} - done
    todo = [t for t in targets(site, prof) if (_tkey(t) in errored if retry else _tkey(t) not in done)]
    if not todo:
        if stored:
            cost_events.mark_cached("llm_mentions", max((d.get("created_at") for d in stored if d.get("created_at")), default=None))
            return {"status": "ok", "written": 0, "cached": True, "note": None}
        return {"status": "skipped", "note": "LLM mentions skipped: no brand domain, brand name or competitor to look up."}
    left = float(budget.get_budget(host)["left"])
    n = min(len(todo), int(left // dataforseo.LLM_MENTIONS_ESTIMATE))
    if n <= 0:
        return {"status": "skipped", "note": f"LLM mentions skipped: not enough of this month's DataForSEO limit left (USD {max(left, 0):.2f} left, "
                                             f"about USD {dataforseo.LLM_MENTIONS_ESTIMATE:.2f} per brand or competitor)."}
    note = None if n == len(todo) else f"LLM mentions ran for {n} of {len(todo)} brand and competitor targets to stay inside the monthly limit."
    if retry:
        note = " ".join(x for x in [f"LLM mentions asked again for {n} target{'s' if n != 1 else ''} whose earlier call this month failed.", note] if x)
    # ChatGPT mention data exists for the United States in English only; elsewhere Google AI Overviews only.
    both = loc.strip().lower() == "united states" and lang == "en"
    platform = None if both else "google"
    docs, errors = [], []
    for t in todo[:n]:
        entity = {"domain": t["value"], "search_scope": ["any"]} if t["type"] == "domain" else \
                 {"keyword": t["value"], "search_scope": ["answer"], "match_type": "word_match"}
        base = {"site_id": site_id, "week_start": ws, "month_start": ms, "target": {"type": t["type"], "value": t["value"]}, "is_brand": t["is_brand"],
                "competitor_name": None if t["is_brand"] else t["name"], "platform": "google+chat_gpt" if both else "google",
                "location": loc, "language_code": lang, "impressions": None, "impressions_note": IMPRESSIONS_NOTE,
                "source": "dataforseo_llm_mentions", "created_at": datetime.now(timezone.utc)}
        try:
            r = dataforseo.llm_mentions(entity, loc, lang, platform=platform, host=host, site_id=site_id, job_id=job_id)
        except budget.CapReached as e:
            errors.append(str(e))
            break
        except dataforseo.DfsError as e:
            errors.append(f"{t['value']}: {e}")
            docs.append({**base, "status": "error", "mentions": None, "ai_search_volume": None, "by_platform": [], "top_sources": [],
                         "raw_summary": None, "cost": None, "note": f"DataForSEO did not return mention data: {e}"})
            continue
        p = parse(r["aggregated_metrics"])
        docs.append({**base, "status": "ok" if p["mentions"] is not None else "empty", **p, "cost": r["cost_usd"]})
    for d in docs:  # one doc per target per month: a retried target replaces its error doc
        col("ve_llm_mentions").delete_many({**month_q, "target": d["target"]})
        col("ve_llm_mentions").insert_one(d)
    if errors and not note:
        note = "Some LLM mention lookups failed: " + errors[0]
    return {"status": "ok" if any(d["status"] != "error" for d in docs) else "error", "written": len(docs), "note": note,
            "errors": errors[:5], "brand_mentions": next((d["mentions"] for d in docs if d["is_brand"] and d["mentions"] is not None), None)}
