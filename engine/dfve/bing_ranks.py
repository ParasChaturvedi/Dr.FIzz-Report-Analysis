"""Monthly Bing ranks for the shortlisted keywords of the main location, from the
DataForSEO SERP API (Bing organic, live mode, regular results).

Paid, so monthly (owner decision 2026-12-08): every keyword is fetched at most
once per site per calendar month (UTC) through paid_cache, and later geo jobs of
the month rebuild the docs from the stored result without paying again. The
geo job runs this after LLM mentions and before the AI answers, so the month's
AI run plan is sized on the money left after it.

At most MAX_KEYWORDS keywords a month, and only as many as the money left this
month covers (dataforseo.BING_SERP_ESTIMATE each); the rest are skipped with a
note. One ve_bing_ranks doc per keyword per month:

    ve_bing_ranks {site_id, month_start, keyword, location, language_code, rank,
                   rank_absolute, url, found, depth, top_domains, status, error,
                   source, cached, fetched_at, cost_usd, updated_at}
    unique on (site_id, month_start, keyword, location)

rank is the position among Bing organic results (rank_group), None when the site
is not in the first `depth` results or the lookup failed (error says why).
Nothing is estimated."""
from __future__ import annotations

from datetime import datetime, timezone

from . import budget, dataforseo, paid_cache, profile
from .db import col

COL = "ve_bing_ranks"
KIND = "bing_serp"
SOURCE = "dataforseo_bing_organic"
MAX_KEYWORDS = 20  # about USD 0.12 a month at the live price


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _ours(domain: str | None, host: str) -> bool:
    d = budget.bare_host(domain or "")
    return bool(d and host and (d == host or d.endswith("." + host)))


def find_rank(items: list, host: str) -> dict:
    """The first organic result on this site: {rank, rank_absolute, url, found}."""
    for it in items or []:
        if _ours(it.get("domain") or it.get("url"), host):
            return {"rank": it.get("rank_group"), "rank_absolute": it.get("rank_absolute"), "url": it.get("url"), "found": True}
    return {"rank": None, "rank_absolute": None, "url": None, "found": False}


def keywords_for(site_id: str) -> tuple[list[str], str | None, str]:
    """Shortlisted keywords of the main location (the keyword set's first location, else the
    profile's main country), in shortlist order, and the location and language to ask in."""
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    prof = profile.latest(site_id)
    lang = profile.language(prof) or "en"
    if not kw:
        return [], None, lang
    locs = [l for l in kw.get("locations") or [] if l]
    loc = locs[0] if locs else profile.main_country(prof)
    out = []
    for i in kw.get("items") or []:
        k = (i.get("keyword") or "").strip().lower()
        if k and k not in out and (i.get("location") in (loc, None)):
            out.append(k)
    return out, loc, lang


def _inputs(keyword: str, loc: str, lang: str) -> dict:
    return {"engine": "bing", "keyword": keyword, "location": loc, "language": lang, "depth": dataforseo.BING_SERP_DEPTH}


def _save(site_id: str, ms: datetime, keyword: str, loc: str, lang: str, fields: dict) -> None:
    q = {"site_id": site_id, "month_start": ms, "keyword": keyword, "location": loc}
    col(COL).update_one(q, {"$set": {**q, "language_code": lang, "depth": dataforseo.BING_SERP_DEPTH, "source": SOURCE,
                                     "updated_at": _now(), **fields}}, upsert=True)


def run(site: dict, job_id) -> dict:
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or "")
    if not dataforseo.configured():
        return {"status": "skipped", "note": "Bing ranks skipped: DataForSEO is not set up on the engine."}
    kws, loc, lang = keywords_for(site_id)
    if not loc:
        return {"status": "skipped", "note": "Bing ranks skipped: no main location in the keyword shortlist or the business profile."}
    if not kws:
        return {"status": "skipped", "note": "Bing ranks skipped: there is no keyword shortlist for the main location yet."}
    capped_note = f"Bing ranks are checked for the first {MAX_KEYWORDS} of {len(kws)} shortlisted keywords." if len(kws) > MAX_KEYWORDS else None
    kws = kws[:MAX_KEYWORDS]
    ms = paid_cache.month_start()
    # Plan: keywords already paid for this month are rebuilt from the cache; the rest must fit the money left.
    hits = {k: paid_cache.get(site_id, KIND, paid_cache.key_hash(_inputs(k, loc, lang))) for k in kws}
    todo = [k for k in kws if not hits[k]]
    left = float(budget.get_budget(host)["left"])
    afford = max(0, int(left // dataforseo.BING_SERP_ESTIMATE)) if dataforseo.BING_SERP_ESTIMATE else len(todo)
    skipped = todo[afford:]
    written = fetched = errors = 0
    stopped = None
    for k in kws:
        if k in skipped:
            continue
        hit, paid = hits[k], {}
        if hit:
            data, meta = hit.get("data") or {}, paid_cache.stamp(hit)
        else:
            try:
                def fetch(k=k):
                    r = dataforseo.bing_organic(k, loc, lang, host=host, site_id=site_id, job_id=job_id)
                    paid["cost"] = r["cost_usd"]
                    d = {"items": r["items"], "se_results_count": r["se_results_count"], "check_url": r["check_url"]}
                    return ("ok" if r["items"] else "empty"), d, r["cost_usd"]
                data, meta = paid_cache.get_or_fetch(site, KIND, _inputs(k, loc, lang), fetch, job_id=job_id)
                fetched += 1
            except budget.CapReached as e:
                stopped = str(e)
                break
            except dataforseo.DfsError as e:
                errors += 1
                _save(site_id, ms, k, loc, lang, {"status": "error", "error": f"DataForSEO did not return Bing results: {e}"[:300],
                                                  "rank": None, "rank_absolute": None, "url": None, "found": None,
                                                  "top_domains": [], "cached": False, "fetched_at": None, "cost_usd": None})
                continue
            data = data or {}
        items = data.get("items") or []
        _save(site_id, ms, k, loc, lang, {**find_rank(items, host), "status": "ok" if items else "empty",
                                          "error": None if items else "Bing returned no organic results for this keyword.",
                                          "top_domains": [budget.bare_host(i.get("domain") or "") for i in items[:10] if i.get("domain")],
                                          "cached": bool(meta.get("cached")), "fetched_at": meta.get("fetched_at"),
                                          "cost_usd": paid.get("cost")})
        written += 1
    notes = [n for n in (capped_note,) if n]
    if skipped:
        notes.append(f"Bing ranks skipped for {len(skipped)} of {len(kws)} keywords: not enough of this month's DataForSEO limit left "
                     f"(USD {max(left, 0):.2f} left, about USD {dataforseo.BING_SERP_ESTIMATE:.3f} per keyword).")
    if stopped:
        notes.append(f"Bing ranks stopped: {stopped}")
    if errors:
        notes.append(f"Bing ranks failed for {errors} keyword(s); they are tried again with the next job.")
    return {"status": "ok" if written else ("skipped" if skipped or stopped else "error"), "location": loc, "keywords": len(kws),
            "written": written, "fetched": fetched, "errors": errors, "skipped": len(skipped), "note": " ".join(notes) or None}
