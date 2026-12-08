"""B9 keyword shortlist (30 to 50) and B10 prompt set (30 to 50), PDF p.3.

Shortlist: deterministic score from real data only: DataForSEO ranked keywords
(volume, difficulty, position, intent) and Search Console queries (impressions,
position). Default weights (editable later): relevance 0.35, volume 0.25,
winnability 0.25 (position 4 to 20 scores highest), intent 0.15.

Prompt set: Claude turns the shortlist and real Search Console question queries
into neutral, non-branded prompts in three campaigns. Each prompt keeps its
source query and the target URL. Without Claude no prompt set is made (no
template filler)."""
from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone

from . import config
from .db import col

WEIGHTS = {"relevance": 0.35, "volume": 0.25, "winnability": 0.25, "intent": 0.15}
INTENT = {"transactional": 1.0, "commercial": 0.9, "navigational": 0.4, "informational": 0.6}
CAMPAIGNS = ["Citation Commercial", "Mentions", "Citation Information"]


def _now():
    return datetime.now(timezone.utc)


def _win(pos):
    if not pos:
        return 0.3
    if 4 <= pos <= 20:
        return 1.0
    if pos <= 3:
        return 0.5
    return max(0.1, 1 - (pos - 20) / 80)


def build_keywords(site: dict, dfs_items: list, gsc: dict | None, brand: list[str]) -> list[dict]:
    pool = {}
    for k in dfs_items or []:
        kw = (k.get("keyword") or "").strip().lower()
        if kw:
            pool[kw] = {"keyword": kw, "volume": k.get("volume"), "difficulty": k.get("difficulty"), "intent": k.get("intent"),
                        "position": k.get("position"), "url": k.get("url"), "impressions": None, "sources": ["dataforseo"]}
    for q in (gsc or {}).get("top_queries") or []:
        kw = (q.get("query") or "").strip().lower()
        if not kw:
            continue
        p = pool.setdefault(kw, {"keyword": kw, "volume": None, "difficulty": None, "intent": None, "position": q.get("position"),
                                 "url": q.get("page"), "impressions": None, "sources": []})
        p["impressions"] = q.get("impressions")
        p["position"] = p["position"] or q.get("position")
        p["url"] = p["url"] or q.get("page")
        p["sources"].append("search_console")
    if not pool:
        return []
    brand_re = re.compile("|".join(re.escape(b) for b in brand), re.I) if brand else None
    max_v = max([math.log1p(p["volume"] or 0) for p in pool.values()] + [math.log1p(p["impressions"] or 0) for p in pool.values()] + [1])
    out = []
    for p in pool.values():
        if brand_re and brand_re.search(p["keyword"]):
            continue  # branded queries are measured, not targeted
        demand = max(math.log1p(p["volume"] or 0), math.log1p(p["impressions"] or 0)) / max_v
        relevance = 1.0 if p["url"] else 0.5  # the site already has a page for it
        s = (WEIGHTS["relevance"] * relevance + WEIGHTS["volume"] * demand + WEIGHTS["winnability"] * _win(p["position"])
             + WEIGHTS["intent"] * INTENT.get(p["intent"] or "", 0.6))
        reasons = [f"position {p['position']}" if p["position"] else "not ranking yet",
                   f"{p['volume']}/month" if p["volume"] else (f"{p['impressions']} impressions" if p["impressions"] else "no volume data")]
        out.append({**p, "score": round(s, 4), "reasons": reasons})
    out.sort(key=lambda x: (-x["score"], x["keyword"]))
    return out[:50]


def apply_overrides(site_id: str, items: list, gsc: dict | None) -> list:
    """Hand edits from DoctorFizz: removed keywords stay out, added ones stay in."""
    ov = col("ve_shortlist_overrides").find_one({"site_id": site_id}) or {}
    removed = set(ov.get("removed") or [])
    out = [i for i in items if i["keyword"].lower() not in removed]
    have = {i["keyword"].lower() for i in out}
    gq = {(q.get("query") or "").lower(): q for q in (gsc or {}).get("top_queries") or []}
    for k in ov.get("added") or []:
        if k not in have:
            q = gq.get(k) or {}
            out.append({"keyword": k, "source": "manual", "position": q.get("position"), "impressions": q.get("impressions"),
                        "clicks": q.get("clicks"), "url": q.get("page"), "score": None})
    return out


def save_keyword_set(site_id: str, items: list, location: str | None) -> dict | None:
    if len(items) < 1:
        return None
    c = col("ve_keyword_sets")
    last = c.find_one({"site_id": site_id}, sort=[("version", -1)])
    if last and [i["keyword"] for i in last.get("items", [])] == [i["keyword"] for i in items]:
        return last
    doc = {"site_id": site_id, "version": (last["version"] + 1) if last else 1, "created_at": _now(), "weights": WEIGHTS,
           "locations": [location] if location else [], "items": items, "source": "engine"}
    doc["_id"] = c.insert_one(doc).inserted_id
    return doc


def build_prompts(site: dict, kw_set: dict, gsc: dict | None, brand: list[str]) -> tuple[list[dict], str | None]:
    if not config.ANTHROPIC_API_KEY:
        return [], "No prompt set: Claude is not available on the engine."
    import anthropic
    questions = [q for q in (gsc or {}).get("top_queries") or [] if re.match(r"^(how|what|why|when|which|who|where|can|do|does|is|are|should)\b", q.get("query") or "", re.I)][:40]
    kws = [{"keyword": k["keyword"], "url": k.get("url")} for k in kw_set["items"][:50]]
    n = max(30, min(50, len(kws) + len(questions)))
    from . import profile
    prof = profile.latest(site.get("site_id") or "")
    svc, locs = profile.services(prof), profile.locations(prof)
    market = "; ".join(l["country"] + (f" ({', '.join(l.get('cities') or [])})" if l.get("cities") else "") for l in locs)
    prompt = (
        f"Website: {site.get('site_url')} ({(site.get('meta') or {}).get('site_name') or ''}).\n"
        + (f"Services the business sells (from its business profile): {', '.join(svc)}.\n" if svc else "")
        + (f"Target market: {market}. Phrase prompts as someone in that market would.\n" if market else "")
        + f"Write {n} prompts a real buyer or researcher would type into ChatGPT, Gemini, Claude or Perplexity, used to measure whether AI answers cite or name this business.\n"
        "Rules: neutral and non-branded (never name this business or any competitor); natural, specific; no em dashes; "
        f"split across three campaigns: {', '.join(CAMPAIGNS)} (commercial buying questions; 'who are the best' questions where brands get named; informational how/what questions). "
        "Base every prompt on one of the given keywords or questions and return it as source_query, plus target_url = the url given with it (or null).\n"
        'Answer with JSON only: [{"campaign":"...","prompt":"...","source_query":"...","target_url":"..."}]\n\n'
        f"Keywords: {json.dumps(kws, ensure_ascii=False)}\nSearch Console questions: {json.dumps([{'query': q['query'], 'impressions': q.get('impressions'), 'url': q.get('page')} for q in questions], ensure_ascii=False)}"
    )
    try:
        msg = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY).messages.create(model=config.COPY_MODEL, max_tokens=8000, messages=[{"role": "user", "content": prompt}])
        text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
        data = json.loads(re.search(r"\[.*\]", text, re.S).group(0))
    except Exception as e:  # noqa: BLE001
        return [], f"No prompt set: Claude could not write it ({type(e).__name__})."
    brand_re = re.compile("|".join(re.escape(b) for b in brand), re.I) if brand else None
    imp = {q["query"].lower(): q.get("impressions") for q in (gsc or {}).get("top_queries") or []}
    out, seen = [], set()
    for d in data:
        p = re.sub(r"\s*[–—]\s*", ", ", str(d.get("prompt") or "")).strip()
        if not p or p.lower() in seen or (brand_re and brand_re.search(p)) or d.get("campaign") not in CAMPAIGNS:
            continue
        seen.add(p.lower())
        sq = str(d.get("source_query") or "").strip() or None
        out.append({"campaign": d["campaign"], "prompt": p, "source_query": sq, "impressions": imp.get((sq or "").lower()),
                    "target_url": d.get("target_url") or None})
    return out[:50], None if len(out) >= 10 else "Claude returned too few usable prompts."


def save_prompt_set(site_id: str, prompts: list, kw_version: int) -> dict | None:
    if not prompts:
        return None
    ps = col("ve_prompt_sets")
    last = ps.find_one({"site_id": site_id}, sort=[("version", -1)])
    v = (last["version"] + 1) if last else 1
    t = _now()
    ps.insert_one({"site_id": site_id, "version": v, "created_at": t, "keyword_set_version": kw_version, "count": len(prompts),
                   "status": "active", "source": "engine"})
    col("ve_prompts").insert_many([{**p, "site_id": site_id, "prompt_set_version": v, "code": f"P{i + 1:02d}", "created_at": t}
                                   for i, p in enumerate(prompts)])
    return {"version": v, "count": len(prompts)}
