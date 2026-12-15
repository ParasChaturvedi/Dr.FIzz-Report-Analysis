"""B9 keyword shortlist (30 to 50) and B10 prompt set (30 to 50), PDF p.3.

Shortlist: deterministic score from real data only: DataForSEO ranked keywords,
DataForSEO keyword overview and keyword ideas (volume, difficulty, intent, SERP
features) and Search Console queries (impressions, position). Weights are per
site and editable (ve_shortlist_weights, newest version wins); defaults:
relevance 0.35, volume 0.25, winnability 0.25 (position 4 to 20 scores
highest), intent 0.15. Relevance is matched to the services in the business
profile. A missing metric stays None and its score part counts 0.
Every keyword gets one item per profile location (item.location).

Prompt set: Claude turns the shortlist and real Search Console question queries
into neutral, non-branded prompts in three campaigns, plus fan-out follow-ups.
Each prompt keeps its source query, the target URL and a stable prompt_id.
Without Claude no prompt set is made (no template filler)."""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
from datetime import datetime, timezone

from . import budget, config, cost_events, dataforseo, paid_cache
from .db import col

DEFAULT_WEIGHTS = {"relevance": 0.35, "volume": 0.25, "winnability": 0.25, "intent": 0.15}
WEIGHTS = DEFAULT_WEIGHTS  # kept for older imports
INTENT = {"transactional": 1.0, "commercial": 0.9, "navigational": 0.4, "informational": 0.6}
CAMPAIGNS = ["Citation Commercial", "Mentions", "Citation Information"]
MIN_KEYWORDS, MAX_KEYWORDS = 30, 50
MIN_PROMPTS, MAX_PROMPTS = 30, 50
# Queries the prompt-set-architect method keeps out of the focus set (jobs, "free", logins, downloads).
EXCLUDE_RE = re.compile(r"\b(free|jobs?|careers?|salary|salaries|vacanc(y|ies)|internships?|login|log in|sign in|download|pdf|torrent)\b", re.I)
_STOP = {"a", "an", "and", "the", "of", "to", "for", "in", "on", "at", "by", "with", "from", "or", "is", "are", "my", "your", "our",
         "how", "what", "why", "when", "which", "who", "where", "can", "do", "does", "should", "best", "top", "near", "me", "vs",
         "service", "services", "company", "companies", "agency", "agencies", "online", "professional", "provider", "providers", "solution", "solutions"}


def _now():
    return datetime.now(timezone.utc)


# ---------------- weights ----------------

def _norm_weights(w) -> dict | None:
    if not isinstance(w, dict):
        return None
    try:
        raw = {k: float(w.get(k)) for k in DEFAULT_WEIGHTS}
    except (TypeError, ValueError):
        return None
    if any(not math.isfinite(v) or v < 0 for v in raw.values()):
        return None
    total = sum(raw.values())
    if total <= 0:
        return None
    return {k: round(v / total, 4) for k, v in raw.items()}


def load_weights(site_id: str) -> tuple[dict, int | None]:
    """The site's newest saved weights (ve_shortlist_weights) and their version,
    or the defaults with version None when none are saved or the newest is broken."""
    doc = col("ve_shortlist_weights").find_one({"site_id": site_id}, sort=[("version", -1)])
    w = _norm_weights((doc or {}).get("weights"))
    if not doc or not w:
        return dict(DEFAULT_WEIGHTS), None
    return w, doc.get("version")


# ---------------- score parts ----------------

def _stem(w: str) -> str:
    for suf, rep in (("ies", "y"), ("ing", ""), ("ers", ""), ("es", ""), ("er", ""), ("ed", ""), ("s", "")):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            w = w[: -len(suf)] + rep
            break
    return w[:-1] if w.endswith("e") and len(w) > 3 else w


def _tokens(text: str, keep_stop: bool = False) -> set[str]:
    words = re.findall(r"[a-z0-9]+", (text or "").lower())
    return {_stem(w) for w in words if keep_stop or w not in _STOP}


def relevance(keyword: str, services: list[str]) -> float | None:
    """How well a keyword matches the services the business sells: 1.0 strong
    (every content word of a service, or two or more shared), 0.5 weak (one
    shared), 0.2 none. None when the profile lists no services."""
    if not services:
        return None
    kw = _tokens(keyword) or _tokens(keyword, keep_stop=True)
    best = 0.2
    for s in services:
        st = _tokens(s) or _tokens(s, keep_stop=True)
        hit = len(kw & st)
        if st and (hit == len(st) or hit >= 2):
            return 1.0
        if hit >= 1:
            best = 0.5
    return best


def _pos_part(pos) -> float | None:
    if not isinstance(pos, (int, float)) or pos <= 0:
        return None
    if 4 <= pos <= 20:
        return 1.0
    if pos <= 3:
        return 0.5  # already on top: less to win
    return max(0.1, 1 - (pos - 20) / 80)


def winnability(pos, difficulty) -> float | None:
    """Position 4 to 20 is the best place to win from (PDF p.3); keyword
    difficulty (0 to 100) lowers it when known. None when neither is known."""
    p = _pos_part(pos)
    d = (1 - min(100.0, max(0.0, float(difficulty))) / 100) if isinstance(difficulty, (int, float)) else None
    if p is not None and d is not None:
        return round(0.6 * p + 0.4 * d, 4)
    return p if p is not None else (round(d, 4) if d is not None else None)


def score_items(items: list[dict], weights: dict, services: list[str]) -> list[dict]:
    """score = sum(weight * part). Volume is log scaled within each location's set."""
    by_loc: dict = {}
    for it in items:
        by_loc.setdefault(it.get("location"), []).append(it)
    for group in by_loc.values():
        max_v = max([math.log1p(i["volume"]) for i in group if isinstance(i.get("volume"), (int, float)) and i["volume"] > 0] + [0])
        for it in group:
            v = it.get("volume")
            parts = {
                "relevance": relevance(it["keyword"], services),
                "volume": (round(math.log1p(v) / max_v, 4) if max_v and v > 0 else 0.0) if isinstance(v, (int, float)) else None,
                "winnability": winnability(it.get("position"), it.get("difficulty")),
                "intent": INTENT.get(it.get("intent") or ""),
            }
            it["score_parts"] = parts
            it["score"] = round(sum(weights[k] * (parts[k] or 0) for k in weights), 4)
            reasons = [f"position {it['position']}" if it.get("position") else "not ranking or rank unknown"]
            reasons.append(f"{v}/month" if isinstance(v, (int, float)) else (f"{it['impressions']} impressions, no volume data" if it.get("impressions") else "no volume data"))
            if it.get("difficulty") is not None:
                reasons.append(f"difficulty {it['difficulty']}")
            if parts["relevance"] is None:
                reasons.append("relevance unknown: no services in the business profile")
            elif parts["relevance"] < 0.5:
                reasons.append("no match to the business services")
            if parts["intent"] is None:
                reasons.append("intent unknown")
            it["reasons"] = reasons
    return items


# ---------------- keyword pool ----------------

def _brand_re(brand: list[str]):
    return re.compile("|".join(re.escape(b) for b in brand), re.I) if brand else None


def build_keywords(site: dict, dfs_items: list, gsc: dict | None, brand: list[str], services: list[str] | None = None,
                   weights: dict | None = None) -> list[dict]:
    """One item per keyword from DataForSEO ranked keywords and Search Console, scored, best 50."""
    pool = {}
    for k in dfs_items or []:
        kw = (k.get("keyword") or "").strip().lower()
        if kw:
            pool[kw] = {"keyword": kw, "volume": k.get("volume"), "difficulty": k.get("difficulty"), "intent": k.get("intent"),
                        "serp_features": k.get("serp_features"), "position": k.get("position"), "url": k.get("url"),
                        "impressions": None, "clicks": None, "sources": ["dataforseo"], "metrics_source": "dataforseo_ranked"}
    for q in (gsc or {}).get("top_queries") or []:
        kw = (q.get("query") or "").strip().lower()
        if not kw:
            continue
        p = pool.setdefault(kw, {"keyword": kw, "volume": None, "difficulty": None, "intent": None, "serp_features": None,
                                 "position": q.get("position"), "url": q.get("page"), "impressions": None, "clicks": None,
                                 "sources": [], "metrics_source": "gsc_only"})
        p["impressions"] = q.get("impressions")
        p["clicks"] = q.get("clicks")
        p["position"] = p["position"] or q.get("position")
        p["url"] = p["url"] or q.get("page")
        p["sources"].append("search_console")
    if not pool:
        return []
    brand_re = _brand_re(brand)
    out = [p for p in pool.values() if not (brand_re and brand_re.search(p["keyword"]))]  # branded queries are measured, not targeted
    score_items(out, weights or DEFAULT_WEIGHTS, services or [])
    out.sort(key=lambda x: (-x["score"], x["keyword"]))
    return out[:MAX_KEYWORDS]


def _overrides(site_id: str) -> dict:
    return col("ve_shortlist_overrides").find_one({"site_id": site_id}) or {}


def apply_overrides(site_id: str, items: list, gsc: dict | None) -> list:
    """Hand edits from DoctorFizz: removed keywords stay out, renamed ones take
    their new text (metrics are looked up again for it), added ones stay in."""
    ov = _overrides(site_id)
    removed = {str(k).strip().lower() for k in ov.get("removed") or []}
    edits = {str(a).strip().lower(): str(b).strip().lower() for a, b in (ov.get("edits") or {}).items() if str(b or "").strip()}
    gq = {(q.get("query") or "").strip().lower(): q for q in (gsc or {}).get("top_queries") or []}
    out, have = [], set()
    for it in items:
        k = it["keyword"].lower()
        new = edits.get(k)
        if new and new != k:
            q = gq.get(new) or {}
            # Same field names as the app's in-place rename (edited_from, source "edited"),
            # so the UI labels engine and app renames the same way.
            it = {**it, "keyword": new, "renamed_from": k, "edited_from": it.get("edited_from") or k, "volume": None, "difficulty": None,
                  "intent": None, "serp_features": None, "cpc": None, "position": q.get("position"), "impressions": q.get("impressions"),
                  "clicks": q.get("clicks"), "url": it.get("url") or q.get("page"), "metrics_source": "gsc_only" if q else "manual",
                  "source": "manual" if it.get("source") == "manual" else "edited", "metrics_location": None}
            k = new
        if k in removed or k in have:
            continue
        have.add(k)
        out.append(it)
    for k in ov.get("added") or []:
        k = str(k).strip().lower()
        k = edits.get(k, k)
        if k and k not in have and k not in removed:
            have.add(k)
            q = gq.get(k) or {}
            out.append({"keyword": k, "source": "manual", "sources": ["manual"], "volume": None, "difficulty": None, "intent": None,
                        "serp_features": None, "position": q.get("position"), "impressions": q.get("impressions"),
                        "clicks": q.get("clicks"), "url": q.get("page"), "metrics_source": "gsc_only" if q else "manual", "score": None})
    return out


def ideas_key(location: str, language: str) -> str:
    return paid_cache.key_hash({"kind": "dfs_keyword_ideas", "location": location, "language": language})


def overview_key(location: str, language: str) -> str:
    return paid_cache.key_hash({"kind": "dfs_keyword_overview", "location": location, "language": language})


def top_up(site: dict, items: list, services: list[str], brand: list[str], location: str | None, language: str,
           job_id, removed: set | None = None) -> tuple[list, str | None]:
    """Under 30 keywords: add DataForSEO keyword ideas that match the business
    services, are not branded and have real search volume, up to 30. Never pads
    with junk: if there are not enough good ideas the list stays short."""
    if len(items) >= MIN_KEYWORDS:
        return items, None
    need = MIN_KEYWORDS - len(items)
    if not services:
        return items, "No services in the business profile, so keyword ideas could not be matched to the business. Add services in the Business tab."
    if not location:
        return items, "No target country in the business profile, so keyword ideas could not be pulled."
    if not dataforseo.configured():
        return items, "DataForSEO is not set up on the engine, so keyword ideas could not be pulled."
    have = {i["keyword"].lower() for i in items} | (removed or set())
    seeds = list(services[:10]) + [i["keyword"] for i in sorted(items, key=lambda x: -(x.get("score") or 0))[:10]]
    host = site.get("host") or ""
    # Paid, so pulled once a month per location and language (owner decision 2026-12-08). The seeds are left
    # out of the key on purpose: they drift with the shortlist every week, and the filters below are free.
    hit = paid_cache.get(site.get("site_id") or "", "dfs_keyword_ideas", ideas_key(location, language))
    if hit:
        r = {"items": (hit.get("data") or {}).get("items") or []}
        fetched_at = hit["fetched_at"]
        cost_events.mark_cached("keyword_ideas", fetched_at)
    else:
        try:
            r = dataforseo.keyword_ideas(seeds, location, language, host=host, site_id=site.get("site_id") or "", job_id=job_id)
        except budget.CapReached as e:
            return items, f"Keyword ideas were not pulled: {e}"
        except dataforseo.DfsError as e:
            return items, f"Keyword ideas were not pulled: {e}"
        fetched_at = paid_cache.put(site.get("site_id") or "", host, "dfs_keyword_ideas", ideas_key(location, language),
                                    inputs={"location": location, "language": language, "seeds": seeds[:20]},
                                    status="ok" if r["items"] else "empty", data={"items": r["items"]}, cost_usd=r.get("cost_usd"),
                                    job_id=job_id)["fetched_at"]
    brand_re = _brand_re(brand)
    picks = []
    for c in r["items"]:
        k = c["keyword"]
        if k in have or (brand_re and brand_re.search(k)) or EXCLUDE_RE.search(k):
            continue
        if not isinstance(c.get("volume"), (int, float)) or c["volume"] <= 0:
            continue
        rel = relevance(k, services) or 0
        if rel < 0.5:
            continue
        have.add(k)
        picks.append((rel, c))
    picks.sort(key=lambda x: (-x[0], -(x[1].get("volume") or 0), x[1]["keyword"]))
    added = [{"keyword": c["keyword"], "volume": c.get("volume"), "difficulty": c.get("difficulty"), "intent": c.get("intent"),
              "serp_features": c.get("serp_features"), "position": None, "url": None, "impressions": None, "clicks": None,
              "sources": ["keyword_ideas"], "metrics_source": "dataforseo_overview", "metrics_location": location,
              "metrics_fetched_at": fetched_at}
             for _, c in picks[:need]]
    out = items + added
    if len(out) < MIN_KEYWORDS:
        return out, (f"Only {len(out)} keywords: DataForSEO keyword ideas gave {len(added)} more that match the business services, "
                     "are not branded and have search volume. The list is kept short rather than padded.")
    return out, None


def enrich_metrics(site: dict, items: list, locations: list[str], ranked_location: str | None, language: str,
                   job_id) -> tuple[list, list[str]]:
    """One item per keyword per location. Ranked-keyword metrics count only for
    the location they were pulled for; everything still missing volume,
    difficulty or intent gets one batched DataForSEO keyword overview call per
    location. A capped or failed call leaves the metrics None with a note."""
    notes = []
    if not locations:
        out = [{**i, "location": None, "metrics_note": None if i.get("volume") is not None else "No target country in the business profile."}
               for i in items]
        notes.append("No target country in the business profile, so keyword metrics were not looked up.")
        return out, notes
    main = locations[0]
    host, site_id = site.get("host") or "", site.get("site_id") or ""
    out = []
    for loc in locations:
        rows = []
        for i in items:
            row = {**i, "location": loc, "metrics_note": None}
            from_here = i.get("metrics_location", ranked_location) == loc
            if not from_here and i.get("metrics_source") in ("dataforseo_ranked", "dataforseo_overview"):
                row.update(volume=None, difficulty=None, intent=None, serp_features=None, cpc=None, metrics_fetched_at=None,
                           metrics_source="gsc_only" if "search_console" in (i.get("sources") or []) else ("manual" if i.get("source") == "manual" else None))
            if loc != main:
                row["position"] = None  # ranks are measured for the main location only
            row.pop("metrics_location", None)
            rows.append(row)
        need = [r for r in rows if r.get("volume") is None or r.get("difficulty") is None or r.get("intent") is None]
        if need:
            # Paid, so each keyword is asked once a month per location (owner decision 2026-12-08): the month's
            # answers, including "no data" ones, are kept in ve_paid_cache and only keywords not asked yet are sent.
            ok_ = overview_key(loc, language)
            hit = paid_cache.get(site_id, "dfs_keyword_overview", ok_)
            known = {m["keyword"]: m for m in ((hit or {}).get("data") or {}).get("keywords") or []}
            ask = [r["keyword"] for r in need if r["keyword"] not in known]
            if hit and not ask:
                cost_events.mark_cached("keyword_overview", hit.get("fetched_at"))
            why = None
            if ask and not dataforseo.configured():
                why = "DataForSEO is not set up on the engine."
            elif ask:
                try:
                    res = dataforseo.keyword_overview(ask, loc, language, host=host, site_id=site_id, job_id=job_id)
                    now = paid_cache._now()
                    got = {m["keyword"]: m for m in res["items"]}
                    for k in dict.fromkeys(a.strip().lower() for a in ask):
                        known[k] = {**(got.get(k) or {"keyword": k}), "keyword": k, "no_data": k not in got, "fetched_at": now}
                    data = {"keywords": list(known.values())}
                    if hit:
                        paid_cache.update_data(site_id, "dfs_keyword_overview", ok_, data,
                                               add_cost_usd=res.get("cost_usd"))
                    else:
                        paid_cache.put(site_id, host, "dfs_keyword_overview", ok_, inputs={"location": loc, "language": language},
                                       status="ok", data=data, cost_usd=res.get("cost_usd"), job_id=job_id, now=now)
                except budget.CapReached as e:
                    why = str(e)
                except dataforseo.DfsError as e:
                    why = str(e)
            for r in need:
                m = known.get(r["keyword"])
                if not m:
                    if why:
                        r["metrics_note"] = f"Metrics not looked up for {loc}: {why}"
                    continue
                at = paid_cache._aware(m.get("fetched_at"))
                if m.get("no_data"):
                    r["metrics_note"] = (f"DataForSEO has no keyword data for this keyword in {loc} "
                                         f"(checked {at.date().isoformat() if at else 'this month'}, monthly).")
                    continue
                filled = False
                for f in ("volume", "difficulty", "intent", "serp_features"):
                    if r.get(f) is None and m.get(f) is not None:
                        r[f] = m[f]
                        filled = True
                if filled:
                    r["metrics_fetched_at"] = at
                    if r.get("metrics_source") != "dataforseo_ranked":
                        r["metrics_source"] = "dataforseo_overview"
            if why:
                notes.append(f"Keyword metrics for {loc} were not looked up: {why}")
        out.extend(rows)
    return out, notes


def build_shortlist(site: dict, dfs: dict | None, gsc: dict | None, brand: list[str], job_id) -> dict:
    """The whole B9 step: pool, hand edits, top-up to 30, per-location metrics,
    weighted score. Returns items plus what the keyword set stores with them."""
    from . import profile
    site_id = site["site_id"]
    prof = profile.latest(site_id)
    services = profile.services(prof)
    language = profile.language(prof) or (dfs or {}).get("language_code") or "en"
    ranked_loc = (dfs or {}).get("location_name")
    locations = [l["country"] for l in profile.locations(prof)]
    if ranked_loc and ranked_loc not in locations:
        locations.insert(0, ranked_loc)
    weights, wver = load_weights(site_id)
    notes = []
    # 8.6: last month's Measure suggestions (dead prompts, new keywords) are applied here, at the start of
    # a month, only when the admin turned auto feedback on; otherwise they stay suggestions.
    try:
        from . import measure_feedback
        fb = measure_feedback.apply_due(site)
        if fb.get("note"):
            notes.append(fb["note"])
    except Exception as e:  # noqa: BLE001 - feedback must never stop the shortlist
        notes.append(f"Shortlist feedback was not applied: {type(e).__name__}.")

    items = build_keywords(site, (dfs or {}).get("items") or [], gsc, brand, services, weights)
    items = apply_overrides(site_id, items, gsc)
    ov = _overrides(site_id)
    removed = {str(k).strip().lower() for k in ov.get("removed") or []}
    items, note = top_up(site, items, services, brand, locations[0] if locations else None, language, job_id, removed)
    if not items:
        return {"items": [], "locations": locations, "weights": weights, "weights_version": wver, "shortlist_note": note, "notes": notes}

    # Cut to 50 keywords before paying for metrics: hand-added and renamed ones always stay.
    score_items(items, weights, services)
    manual = [i for i in items if i.get("source") in ("manual", "edited")]
    rest = sorted((i for i in items if i.get("source") not in ("manual", "edited")), key=lambda x: (-(x.get("score") or 0), x["keyword"]))
    items = manual + rest[: max(0, MAX_KEYWORDS - len(manual))]

    rows, mnotes = enrich_metrics(site, items, locations, ranked_loc, language, job_id)
    notes += mnotes
    # Ranked keyword metrics carry the date of the monthly DataForSEO pull they came from.
    dfs_at = paid_cache._aware((dfs or {}).get("created_at"))
    for r in rows:
        if r.get("metrics_source") == "dataforseo_ranked" and not r.get("metrics_fetched_at"):
            r["metrics_fetched_at"] = dfs_at
    score_items(rows, weights, services)
    order = {l: n for n, l in enumerate(locations)}
    rows.sort(key=lambda x: (order.get(x.get("location"), 0), -x["score"], x["keyword"]))
    if note is None and len(items) < MIN_KEYWORDS:
        note = f"Only {len(items)} keywords: there is not enough real keyword data yet."
    return {"items": rows, "locations": locations, "weights": weights, "weights_version": wver, "shortlist_note": note, "notes": notes}


def save_keyword_set(site_id: str, items: list, locations=None, weights: dict | None = None, weights_version: int | None = None,
                     note: str | None = None, metrics_notes: list | None = None, refresh_metrics: bool = False) -> dict | None:
    """A new version when the keywords, their locations or the weights changed. With refresh_metrics (a re-pull
    refresh, D3) an unchanged set keeps its version but takes the freshly pulled metrics and their fetch date."""
    if len(items) < 1:
        return None
    if isinstance(locations, str):
        locations = [locations]
    c = col("ve_keyword_sets")
    last = c.find_one({"site_id": site_id}, sort=[("version", -1)])
    sig = [(i["keyword"], i.get("location")) for i in items]
    if last and [(i["keyword"], i.get("location")) for i in last.get("items", [])] == sig and last.get("weights_version") == weights_version:
        if refresh_metrics:
            stamps = [paid_cache._aware(i.get("metrics_fetched_at")) for i in items if i.get("metrics_fetched_at")]
            upd = {"items": items, "metrics_notes": metrics_notes or [], "metrics_refreshed_at": _now(),
                   "metrics_fetched_at": max(stamps) if stamps else last.get("metrics_fetched_at"),
                   "metrics_month": paid_cache.month_label(budget.month_start(max(stamps))) if stamps else last.get("metrics_month")}
            c.update_one({"_id": last["_id"]}, {"$set": upd})
            return {**last, **upd}
        return last
    doc = {"site_id": site_id, "version": (last["version"] + 1) if last else 1, "created_at": _now(), "weights": weights or DEFAULT_WEIGHTS,
           "weights_version": weights_version, "locations": [l for l in (locations or []) if l], "items": items,
           "keyword_count": len({i["keyword"] for i in items}), "shortlist_note": note, "metrics_notes": metrics_notes or [],
           "source": "engine"}
    # Paid metrics are pulled monthly and reused: the set says when the newest of them was fetched.
    stamps = [paid_cache._aware(i.get("metrics_fetched_at")) for i in items if i.get("metrics_fetched_at")]
    doc["metrics_fetched_at"] = max(stamps) if stamps else None
    doc["metrics_month"] = paid_cache.month_label(budget.month_start(doc["metrics_fetched_at"])) if stamps else None
    doc["_id"] = c.insert_one(doc).inserted_id
    return doc


# Key rules of the seo-geo-prompt-set-architect method, condensed from the pinned
# bundle the app uses (src/lib/seo/geo/promptSetArchitect.bundle.js). Keep in step
# with that bundle if the skill changes.
ARCHITECT_RULES = """Method (seo-geo-prompt-set-architect):
- A tracked prompt is not a keyword. Reshape each keyword into the full conversational question a buyer types into a chatbot. The longer the original query, the less you change it; short head terms need more expansion, long tail terms often already read like prompts.
- Topics: derive 8 to 12 fixed topics from the services the business sells and spread the prompts across them.
- Campaigns (every prompt belongs to exactly one):
  1. Citation Commercial: commercial prompts the business can win with its own page (comparison, use case, segment fit, selection criteria, pricing, local or transactional). Out create.
  2. Mentions: broad commercial category prompts ("best X", "top X in [place]") where answers are built from third party listicles, directories, Reddit and reviews. Pitch.
  3. Citation Information: informational prompts (definitions, differences between concepts, how and why) won with owned explainers.
  Starting distribution: about 40 percent Citation Commercial, 25 percent Mentions, 35 percent Citation Information.
- Personas and qualifier density: informational prompts carry little more than a persona; broad category prompts add market and segment; specific commercial prompts add company size, constraints (budget, compliance, timeline) and tool stack. Use realistic buyer personas (role, industry, company size) from the market.
- Intent verbs class commercial prompts: best, top, compare, vs, alternatives to, reviews of, how much does, is X worth it, should I. Add a recency cue (the current year) only where cited pages matter.
- Exclusions: no branded prompts, no competitor names, no jobs or careers prompts, no "free" modifier prompts.
- Deduplicate: one canonical prompt per campaign x topic x intent bucket x qualifier depth. Two prompts that would return the same sources and brands are duplicates; keep one.
- Quality check before answering: every prompt sounds like a real person, is specific to this market, is answerable by an AI engine with named sources or brands, and has no em dash or en dash."""


_BUNDLE_PATH = os.path.join(os.path.dirname(__file__), "skills", "seo-geo-prompt-set-architect.bundle.md")
_BUNDLE: list = []


def architect_bundle() -> str:
    """The FULL pinned seo-geo-prompt-set-architect bundle (SKILL.md + references + template), byte-identical to
    src/lib/seo/geo/promptSetArchitect.bundle.js (scripts/test-architect-bundle.mjs). Empty when the file is missing."""
    if not _BUNDLE:
        try:
            with open(_BUNDLE_PATH, encoding="utf-8") as f:
                _BUNDLE.append(f.read())
        except OSError:
            _BUNDLE.append("")
    return _BUNDLE[0]


def architect_system() -> list | None:
    """System blocks for the prompt-set call: the full bundle, cached (one write, then cheap reads on the follow-up)."""
    b = architect_bundle()
    if not b:
        return None
    return [{"type": "text", "text": "You run the seo-geo-prompt-set-architect skill below. Follow its method exactly, "
             "then answer in the JSON shape the user message asks for (it overrides the skill's own output format).\n\n" + b,
             "cache_control": {"type": "ephemeral"}}]


def prompt_id_for(text: str) -> str:
    """Stable id: "p_" + 10 hex chars of sha1(prompt text lowercased). Same as promptIdFor in shortlistEdit.js."""
    return "p_" + hashlib.sha1(str(text or "").lower().encode("utf-8")).hexdigest()[:10]


def unique_prompt(text: str) -> str:
    """Normalised prompt text used to spot duplicates."""
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]", " ", str(text or "").lower())).strip()


_CLAUDE_CALLS = [0]  # Claude calls that returned (and so were paid), for the monthly prompt set gate


def build_prompts_monthly(site: dict, kw_set: dict, gsc: dict | None, brand: list[str], job_id=None) -> tuple[list[dict], str | None]:
    """build_prompts behind the monthly gate (owner decision 2026-12-08): at most one paid attempt
    (1 to 2 Claude calls) per site per month. A short or rejected result is stored with its note and the
    next attempt waits for next month; an attempt that made no paid call (no key, API error) does not count."""
    site_id = site.get("site_id") or ""
    hit = paid_cache.get(site_id, "claude_prompt_set", "month")
    if hit:
        return [], (f"No prompt set yet: this month's attempt on {hit['fetched_at'].date().isoformat()} did not give a usable set "
                    f"({(hit.get('data') or {}).get('note') or 'too few prompts'}). The next attempt is with the monthly update on "
                    f"{paid_cache.next_month_start().date().isoformat()}.")
    before = _CLAUDE_CALLS[0]
    prompts, why = build_prompts(site, kw_set, gsc, brand)
    if _CLAUDE_CALLS[0] > before:
        paid_cache.put(site_id, site.get("host") or "", "claude_prompt_set", "month",
                       inputs={"keyword_set_version": kw_set.get("version")}, status="ok" if len(prompts) >= MIN_PROMPTS else "empty",
                       data={"prompts": len(prompts), "note": why}, job_id=job_id)
    return prompts, why


def _claude(messages: list[dict]) -> str:
    import anthropic
    from . import paid_cache
    kw = {"model": config.COPY_MODEL, "max_tokens": 12000, "messages": messages}
    system = architect_system()
    if system:
        kw["system"] = system
    msg = paid_cache.claude_create(anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY), "prompt_set", **kw)
    _CLAUDE_CALLS[0] += 1
    return "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")


def _json_list(text: str) -> list:
    m = re.search(r"\[.*\]", text or "", re.S)
    data = json.loads(m.group(0)) if m else []
    return [d for d in data if isinstance(d, dict)] if isinstance(data, list) else []


def _clean_prompts(data: list, brand_re, imp: dict, seen: set, out: list) -> None:
    """Adds usable prompts from Claude's JSON to out (in place), deduped on unique_prompt."""
    heads = {p["source_query"].lower(): p["prompt_id"] for p in out if p.get("source_query") and not p.get("fanout")}
    for d in data:
        p = re.sub(r"\s*[\u2013\u2014]\s*", ", ", str(d.get("prompt") or "")).strip()
        u = unique_prompt(p)
        if len(u) < 10 or u in seen or (brand_re and brand_re.search(p)) or d.get("campaign") not in CAMPAIGNS or EXCLUDE_RE.search(p):
            continue
        seen.add(u)
        fan = bool(d.get("fanout"))
        sq = str(d.get("source_query") or d.get("parent_source_query") or "").strip() or None
        pid = prompt_id_for(p)
        row = {"campaign": d["campaign"], "prompt": p, "prompt_id": pid, "unique_prompt": u, "source_query": sq,
               "impressions": imp.get((sq or "").lower()), "target_url": d.get("target_url") or None,
               "topic": (str(d.get("topic")).strip() or None) if d.get("topic") else None, "fanout": fan}
        if fan:
            row["parent_source_query"] = sq
            row["parent_prompt_id"] = heads.get((sq or "").lower())
        elif sq and sq.lower() not in heads:
            heads[sq.lower()] = pid
        out.append(row)


_QWORD = re.compile(r"^(how|what|why|when|which|who|where|can|do|does|is|are|should)\b", re.I)


def observed_followups(site_id: str, gsc: dict | None, limit: int = 200) -> list[dict]:
    """Real follow-up queries, no model involved: fan-out queries the AI engines reported on this site's
    earlier runs (ve_platform_runs.fan_out_queries) and Search Console question queries."""
    out, seen = [], set()
    if site_id:
        for r in col("ve_platform_runs").find({"site_id": site_id, "fan_out_queries.0": {"$exists": True}},
                                               {"fan_out_queries": 1}).sort("_id", -1).limit(limit):
            for q in r.get("fan_out_queries") or []:
                u = unique_prompt(q)
                if u and u not in seen:
                    seen.add(u)
                    out.append({"query": str(q).strip(), "source": "ai_fan_out"})
    for q in (gsc or {}).get("top_queries") or []:
        u = unique_prompt(q.get("query"))
        if u and u not in seen and _QWORD.match(q.get("query") or ""):
            seen.add(u)
            out.append({"query": q["query"].strip(), "source": "search_console", "impressions": q.get("impressions")})
    return out


def deterministic_fanout(heads: list[dict], observed: list[dict], brand_re, seen: set, per_head: int = 2) -> list[dict]:
    """Fan-out rows built only from observed queries: a query is a follow-up of a head prompt when it holds
    every content token of the head's source query plus at least one more (narrower, same topic)."""
    out = []
    for h in heads:
        base = _tokens(h.get("source_query") or "")
        if len(base) < 1:
            continue
        n = 0
        for o in observed:
            if n >= per_head:
                break
            q = re.sub(r"\s*[\u2013\u2014]\s*", ", ", o["query"])
            u = unique_prompt(q)
            toks = _tokens(q)
            if len(u) < 10 or u in seen or (brand_re and brand_re.search(q)) or EXCLUDE_RE.search(q) or not (base < toks):
                continue
            seen.add(u)
            n += 1
            out.append({"campaign": h["campaign"], "prompt": q, "prompt_id": prompt_id_for(q), "unique_prompt": u,
                        "source_query": h.get("source_query"), "impressions": o.get("impressions"), "target_url": h.get("target_url"),
                        "topic": h.get("topic"), "fanout": True, "fanout_source": o["source"],
                        "parent_source_query": h.get("source_query"), "parent_prompt_id": h["prompt_id"]})
    return out


def merge_fanout(out: list[dict], det: list[dict]) -> list[dict]:
    """Head prompts first, then observed (deterministic) follow-ups, then Claude's follow-ups, capped at MAX_PROMPTS."""
    heads = [p for p in out if not p.get("fanout")]
    model_fan = [p for p in out if p.get("fanout")]
    for p in model_fan:
        p.setdefault("fanout_source", "claude")
    return (heads + det + model_fan)[:MAX_PROMPTS]


def build_prompts(site: dict, kw_set: dict, gsc: dict | None, brand: list[str]) -> tuple[list[dict], str | None]:
    """30 to 50 prompts: head prompts plus 1 to 2 fan-out follow-ups per head topic.
    One follow-up call when Claude returns fewer than 30 usable ones."""
    if not config.ANTHROPIC_API_KEY:
        return [], "No prompt set: Claude is not available on the engine."
    questions = [q for q in (gsc or {}).get("top_queries") or [] if re.match(r"^(how|what|why|when|which|who|where|can|do|does|is|are|should)\b", q.get("query") or "", re.I)][:40]
    kws, seen_kw = [], set()
    for k in kw_set["items"]:
        if k["keyword"] not in seen_kw:
            seen_kw.add(k["keyword"])
            kws.append({"keyword": k["keyword"], "url": k.get("url"), "intent": k.get("intent")})
    kws = kws[:MAX_KEYWORDS]
    n = max(MIN_PROMPTS + 6, min(MAX_PROMPTS, len(kws) + len(questions)))
    from . import profile
    prof = profile.latest(site.get("site_id") or "")
    svc, locs = profile.services(prof), profile.locations(prof)
    market = "; ".join(l["country"] + (f" ({', '.join(l.get('cities') or [])})" if l.get("cities") else "") for l in locs)
    prompt = (
        f"Website: {site.get('site_url')} ({(site.get('meta') or {}).get('site_name') or ''}).\n"
        + (f"Services the business sells (from its business profile): {', '.join(svc)}.\n" if svc else "")
        + (f"Target market: {market}. Phrase prompts as someone in that market would.\n" if market else "")
        + f"Write {n} prompts in total (never more than {MAX_PROMPTS}) a real buyer or researcher would type into ChatGPT, Gemini, Claude or Perplexity, used to measure whether AI answers cite or name this business.\n"
        + (ARCHITECT_RULES if not architect_bundle() else "Method: the seo-geo-prompt-set-architect skill in the system prompt; key rules again:\n" + ARCHITECT_RULES) + "\n"
        "Rules: neutral and non-branded (never name this business or any competitor); natural, specific; no em dashes or en dashes; "
        f"split across three campaigns: {', '.join(CAMPAIGNS)}. "
        "Base every head prompt on one of the given keywords or questions and return it as source_query, plus target_url = the url given with it (or null).\n"
        "Query fan-out: for each head topic also write 1 to 2 follow-up prompts the same person would ask next in the same chat "
        "(narrower, adds a constraint or compares options). Mark them fanout true, give the head prompt's source_query as source_query and the same target_url. "
        "Fan-out prompts count toward the total.\n"
        'Answer with JSON only: [{"campaign":"...","topic":"...","prompt":"...","source_query":"...","target_url":"...","fanout":false}]\n\n'
        f"Keywords: {json.dumps(kws, ensure_ascii=False)}\nSearch Console questions: {json.dumps([{'query': q['query'], 'impressions': q.get('impressions'), 'url': q.get('page')} for q in questions], ensure_ascii=False)}"
    )
    observed = observed_followups(site.get("site_id") or "", gsc)
    if observed:
        prompt += ("\nObserved follow-up queries (real, already used as fan-out where they fit; do not repeat them): "
                   + json.dumps([o["query"] for o in observed[:60]], ensure_ascii=False))
    brand_re = _brand_re(brand)
    imp = {q["query"].lower(): q.get("impressions") for q in (gsc or {}).get("top_queries") or []}
    out, seen = [], set()
    messages = [{"role": "user", "content": prompt}]
    try:
        text = _claude(messages)
        _clean_prompts(_json_list(text), brand_re, imp, seen, out)
    except Exception as e:  # noqa: BLE001
        return [], f"No prompt set: Claude could not write it ({type(e).__name__})."
    if len(out) < MIN_PROMPTS:
        missing = MIN_PROMPTS - len(out) + 4
        follow = (f"Only {len(out)} of those prompts were usable (the others were branded, duplicates, in an unknown campaign or excluded). "
                  f"Write {missing} more prompts, all different from these: {json.dumps([p['prompt'] for p in out], ensure_ascii=False)}. "
                  "Same rules and the same JSON shape, JSON only.")
        try:
            text2 = _claude(messages + [{"role": "assistant", "content": text}, {"role": "user", "content": follow}])
            _clean_prompts(_json_list(text2), brand_re, imp, seen, out)
        except Exception as e:  # noqa: BLE001
            return out[:MAX_PROMPTS], f"Claude returned {len(out)} usable prompts and the follow-up call failed ({type(e).__name__}); a set needs {MIN_PROMPTS}."
    seen_det = {p["unique_prompt"] for p in out}
    out = merge_fanout(out, deterministic_fanout([p for p in out if not p.get("fanout")], observed, brand_re, seen_det))
    if len(out) < MIN_PROMPTS:
        return out, f"Claude returned only {len(out)} usable prompts after a follow-up call; a set needs {MIN_PROMPTS}. The previous set is kept."
    return out, None


def save_prompt_set(site_id: str, prompts: list, kw_version: int) -> dict | None:
    """Saved only with 30 or more prompts; otherwise the previous set stays. The set is written as
    "pending", then its prompts, then flipped to "active" (ENG-18): a crash part way never leaves an
    active set with no prompts (readers only use active sets)."""
    if len(prompts) < MIN_PROMPTS:
        return None
    ps = col("ve_prompt_sets")
    last = ps.find_one({"site_id": site_id}, sort=[("version", -1)])
    v = (last["version"] + 1) if last else 1
    t = _now()
    sid = ps.insert_one({"site_id": site_id, "version": v, "created_at": t, "keyword_set_version": kw_version, "count": len(prompts),
                         "status": "pending", "source": "engine"}).inserted_id
    col("ve_prompts").delete_many({"site_id": site_id, "prompt_set_version": v})  # leftovers of a crashed attempt at this version
    col("ve_prompts").insert_many([{**p, "site_id": site_id, "prompt_set_version": v, "code": f"P{i + 1:02d}", "created_at": t}
                                   for i, p in enumerate(prompts)])
    ps.update_one({"_id": sid}, {"$set": {"status": "active", "activated_at": _now()}})
    return {"version": v, "count": len(prompts)}
