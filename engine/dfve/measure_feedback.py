"""Stage 07 Measure feeds back into the shortlist (8.6).

Suggestions (ve_shortlist_suggestions, one doc per site and calendar month, rewritten
by each weekly report of that month until it is applied or dismissed):
    {site_id, month_start, period, status ("suggested", "accepted", "applied", "dismissed"),
     (an older one left "suggested" becomes "superseded" when a newer one is applied)
     drop_prompts [{prompt_id, prompt_oid, code, prompt, reason, runs, answered}],
     add_keywords [{keyword, impressions, clicks, position, page}], reason,
     ai_month, notes, updated_at}

Dead prompts are read from a full month of AI runs only (all passes of the month
done). A prompt is dead when, across that month, no engine answered it with any
brand named or any source cited, or when every source cited is a site with a
country domain of another market (for example only .co.uk sites for an India
market; .com and other generic domains never count as foreign).

New keyword candidates: Search Console queries with at least MIN_IMPRESSIONS
impressions in the newest snapshot that are not in the keyword set, not brand
searches, not excluded words (jobs, login, free...) and not removed by hand.

Nothing is applied on its own. apply_due (called by shortlist.build_shortlist at
the start of every geo job) applies the newest suggestion of an earlier month
only when the user accepted it in the app (status "accepted", set by the
shortlist_suggestion action, which may narrow the lists to the items picked) or
the site's admin setting ve_site_settings.auto_feedback is true (default off),
and only when no AI run has been stored yet for the current month, so the
month's paid runs always use one fixed prompt set. Applying adds the keywords to
the hand edits (ve_shortlist_overrides.added) and writes a new prompt set version
without the dead prompts (skipped when fewer than shortlist.MIN_PROMPTS would remain)."""
from __future__ import annotations

from . import llm_runs
from .db import col

COL = "ve_shortlist_suggestions"
MIN_IMPRESSIONS = 50
MAX_KEYWORDS = 20
GENERIC_TLDS = {"com", "org", "net", "io", "co", "ai", "info", "biz", "app", "dev", "edu", "gov", "int", "mil", "xyz", "online", "site"}


def _tld(domain: str) -> str:
    return (domain or "").lower().rstrip(".").rsplit(".", 1)[-1]


def _market_tld(site_id: str) -> str | None:
    from . import profile, ranks
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)], projection={"locations": 1})
    loc = ((kw or {}).get("locations") or [None])[0]
    if not loc:
        locs = profile.locations(profile.latest(site_id))
        loc = locs[0]["country"] if locs else None
    cc = ranks.country_code(loc) or ranks.country_code((loc or "").split(",")[-1])
    return "uk" if cc == "gb" else cc


def dead_prompts(site_id: str, runs: list[dict]) -> list[dict]:
    by_oid, by_text = {}, {}
    for p in col("ve_prompts").find({"site_id": site_id}, {"prompt": 1, "prompt_id": 1, "code": 1}):
        by_oid[p["_id"]] = p
        by_text[(p.get("prompt") or "").lower()] = p
    market = _market_tld(site_id)
    groups: dict = {}
    for r in runs:
        p = by_oid.get(r.get("prompt_id")) or by_text.get((r.get("prompt") or "").lower())
        key = (p or {}).get("prompt_id") or str((p or {}).get("_id") or r.get("prompt_id") or r.get("prompt"))
        g = groups.setdefault(key, {"p": p, "prompt": r.get("prompt"), "runs": 0, "answered": 0, "signal": 0, "domains": set()})
        g["runs"] += 1
        if r.get("has_answer") is False:
            continue
        g["answered"] += 1
        if r.get("brands_named") or r.get("mentioned") or r.get("cited") or r.get("cited_urls") or r.get("cited_domains"):
            g["signal"] += 1
        g["domains"] |= set(r.get("cited_domains") or [])
    out = []
    for key, g in groups.items():
        reason = None
        if not g["answered"]:
            reason = f"no engine gave an answer in {g['runs']} runs this month"
        elif not g["signal"]:
            reason = f"no engine named any brand or cited any source in {g['answered']} answered runs"
        elif market and g["domains"]:
            tlds = {_tld(d) for d in g["domains"]}
            if all(len(t) == 2 and t not in GENERIC_TLDS and t != market for t in tlds):
                reason = f"every cited source is outside the target market (.{market}): " + ", ".join(sorted(g["domains"])[:5])
        if reason:
            p = g["p"] or {}
            out.append({"prompt_id": key, "prompt_oid": p.get("_id"), "code": p.get("code"), "prompt": p.get("prompt") or g["prompt"],
                        "reason": reason, "runs": g["runs"], "answered": g["answered"]})
    out.sort(key=lambda x: (x.get("code") or "", x["prompt"] or ""))
    return out


def keyword_candidates(site: dict, gsc: dict | None, kw: dict | None) -> list[dict]:
    from .shortlist import EXCLUDE_RE, _brand_re, _overrides
    if not gsc:
        return []
    have = {(i.get("keyword") or "").strip().lower() for i in (kw or {}).get("items") or []}
    removed = {str(k).strip().lower() for k in _overrides(site["site_id"]).get("removed") or []}
    brand = _brand_re(llm_runs.brand_terms(site))
    out = []
    for q in gsc.get("top_queries") or []:
        k = (q.get("query") or "").strip().lower()
        if not k or (q.get("impressions") or 0) < MIN_IMPRESSIONS or k in have or k in removed:
            continue
        if EXCLUDE_RE.search(k) or (brand and brand.search(k)):
            continue
        out.append({"keyword": k, "impressions": q.get("impressions"), "clicks": q.get("clicks"), "position": q.get("position"), "page": q.get("page")})
    out.sort(key=lambda x: (-(x["impressions"] or 0), x["keyword"]))
    return out[:MAX_KEYWORDS]


def suggest(site: dict, doc: dict, runs: list[dict], gsc: dict | None) -> dict:
    """Write (or refresh) this month's suggestion doc. Never applies anything."""
    site_id = site["site_id"]
    m = llm_runs.month_start()
    cur = col(COL).find_one({"site_id": site_id, "month_start": m})
    if cur and cur.get("status") in ("accepted", "applied", "dismissed"):
        return {"status": cur["status"], "month": llm_runs.month_label(m)}
    ap = doc.get("ai_period") or {}
    notes = []
    full = bool(runs) and (ap.get("passes_done") or 0) >= (ap.get("runs_planned") or llm_runs.RUNS_PER_MONTH)
    if ap.get("fallback_previous_month"):
        # Last month's runs were judged by last month's suggestion; this month has no run yet.
        full = False
        drop = []
        notes.append(f"dead prompts wait for this month's AI runs (the report still shows {ap.get('period')})")
    elif full:
        drop = dead_prompts(site_id, runs)
    else:
        drop = []
        notes.append(f"dead prompts are judged on a full month of AI runs; {ap.get('period') or 'this month'} has {ap.get('runs_complete') or '0 of 3'} passes")
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    add = keyword_candidates(site, gsc, kw)
    if not gsc:
        notes.append("no Search Console data, so no new keyword candidates")
    reason = (f"{len(drop)} prompt(s) got no brand or citation from any engine across {ap.get('period')}; " if full else "") + \
             f"{len(add)} Search Console quer(ies) with at least {MIN_IMPRESSIONS} impressions are not in the keyword set. " \
             "Applied only at the start of next month when auto feedback is on; otherwise these are suggestions."
    out = {"site_id": site_id, "month_start": m, "period": llm_runs.month_label(m), "status": "suggested", "drop_prompts": drop,
           "add_keywords": add, "reason": reason, "ai_month": ap.get("period") if full else None, "notes": notes,
           "week_start": doc.get("week_start"), "updated_at": llm_runs._now()}
    col(COL).update_one({"site_id": site_id, "month_start": m}, {"$set": out}, upsert=True)
    return {"status": "suggested", "drop_prompts": len(drop), "add_keywords": len(add)}


def auto_feedback(site_id: str) -> bool:
    return bool((col("ve_site_settings").find_one({"site_id": site_id}) or {}).get("auto_feedback"))


def apply_due(site: dict) -> dict:
    """Apply last month's suggestion at the start of this month, only with auto_feedback on."""
    site_id = site["site_id"]
    m = llm_runs.month_start()
    auto = auto_feedback(site_id)
    earlier = {"site_id": site_id, "month_start": {"$lt": m}}
    # Accepted in the app: applied even with auto feedback off. Otherwise only with auto feedback on.
    sug = col(COL).find_one({**earlier, "status": {"$in": ["suggested", "accepted"] if auto else ["accepted"]}}, sort=[("month_start", -1)])
    if not sug:
        if not auto and col(COL).find_one({**earlier, "status": "suggested"}, {"_id": 1}):
            return {"status": "off", "note": None}
        return {"status": "none"}
    if col("ve_platform_runs").find_one({"site_id": site_id, **llm_runs.month_query(m)}, {"_id": 1}):
        return {"status": "waiting", "note": "Shortlist feedback waits for next month: AI runs for this month have already started."}
    from .shortlist import MIN_PROMPTS
    applied, notes = {"keywords_added": [], "prompts_dropped": [], "prompt_set_version": None}, []
    adds = [a["keyword"] for a in sug.get("add_keywords") or []]
    if adds:
        col("ve_shortlist_overrides").update_one({"site_id": site_id}, {"$addToSet": {"added": {"$each": adds}},
                                                                          "$set": {"updated_at": llm_runs._now(), "updated_by": "engine:feedback"}}, upsert=True)
        applied["keywords_added"] = adds
    drop = {d["prompt_id"] for d in sug.get("drop_prompts") or []}
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if drop and ps:
        cur = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps["version"]}).sort("code", 1))
        kept = [p for p in cur if (p.get("prompt_id") or str(p["_id"])) not in drop]
        if len(kept) == len(cur):
            notes.append("none of the dead prompts is in the active prompt set any more")
        elif len(kept) < MIN_PROMPTS:
            notes.append(f"dead prompts kept: dropping them would leave {len(kept)} prompts, fewer than {MIN_PROMPTS}")
        else:
            last = col("ve_prompt_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
            v, t = last["version"] + 1, llm_runs._now()
            col("ve_prompt_sets").insert_one({"site_id": site_id, "version": v, "created_at": t, "keyword_set_version": ps.get("keyword_set_version"),
                                              "count": len(kept), "status": "active", "source": "feedback", "suggestion_id": sug["_id"]})
            col("ve_prompts").insert_many([{**{k: x for k, x in p.items() if k != "_id"}, "prompt_id": p.get("prompt_id") or str(p["_id"]),
                                            "prompt_set_version": v, "created_at": t} for p in kept])
            col("ve_prompt_sets").update_many({"site_id": site_id, "version": {"$lt": v}, "status": "active"},
                                              {"$set": {"status": "replaced", "replaced_at": t}})
            applied["prompts_dropped"] = sorted(drop & {p.get("prompt_id") or str(p["_id"]) for p in cur})
            applied["prompt_set_version"] = v
    col(COL).update_one({"_id": sug["_id"]}, {"$set": {"status": "applied", "applied_at": llm_runs._now(), "applied": applied, "apply_notes": notes}})
    # Older suggestions that were never applied are replaced by this one.
    col(COL).update_many({"site_id": site_id, "status": {"$in": ["suggested", "accepted"]}, "month_start": {"$lt": sug["month_start"]}},
                         {"$set": {"status": "superseded", "superseded_by": sug["_id"]}})
    return {"status": "applied", **applied, "note": "; ".join(notes) or None}

