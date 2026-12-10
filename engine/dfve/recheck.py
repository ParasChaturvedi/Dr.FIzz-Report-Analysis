"""Provisional score after applied fixes (ENG-16).

The weekly scores read the latest full crawl, so a fix applied on Tuesday would not
move them until the next weekly crawl. After the app's live check confirms that an
applied title or meta description is on the public page (ve_live_checks status
"done", last.status "live"), the worker queues a "recheck" job for the site. It
re-fetches only the changed URLs (every URL confirmed live since the latest full crawl
started, so a second recheck keeps the first one's changes), re-runs the page rules
on them, swaps their findings into the crawl's findings (delta findings) and works out
both scores again with the same scoring as the weekly report.

The result is stored in ve_delta_checks and on the weekly report rows that read the
same crawl ("provisional"), labelled as provisional. It never replaces seo_score or
geo_score: the next full crawl does that. Only free data is read (the site's own
pages and stored snapshots); no paid call is made.

Not re-checked (kept as the weekly crawl found them, and named in the result):
site level rules, broken internal links (link statuses are not stored with the
crawl), the rule families, pages the crawl did not read, pages that need
JavaScript to show their content, and pages that did not answer."""
from __future__ import annotations

from datetime import datetime, timezone

from . import crawl as crawl_mod, rules, ruleset, scoring
from .db import col

MAX_URLS = 100
CROSS_PAGE_RULES = {"title.duplicate", "meta.duplicate", "kw.striking_distance_title"}  # depend on other pages too
NOT_RECHECKED_RULES = {"links.broken_internal"}
LABEL = "Provisional: {n} changed {pages} re-checked after applied fixes. The full score updates at the next weekly crawl."
FAMILIES_NOTE = "Rule family checks keep the weekly crawl result until the next crawl."
PAGE_FIELDS_DROP = ("_id", "crawl_id", "site_id", "created_at")


def _aware(d):
    return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)


def base_crawl(site_id: str) -> dict | None:
    return col("ve_crawls").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])


def _since(crawl: dict):
    return _aware(crawl.get("started_at") or crawl.get("created_at"))


def confirmed_checks(site_id: str, crawl: dict) -> list[dict]:
    """Live checks that confirmed an applied change on the public page after the crawl started."""
    return list(col("ve_live_checks").find(
        {"site_id": site_id, "status": "done", "last.status": "live", "updated_at": {"$gt": _since(crawl)}},
        {"url": 1, "field": 1, "updated_at": 1, "rechecked_at": 1}).sort("updated_at", -1).limit(MAX_URLS * 2))


def due(site_id: str) -> bool:
    """A recheck is due when a change was confirmed live after the latest full crawl and is not rechecked yet."""
    c = base_crawl(site_id)
    if not c:
        return False
    return any(not x.get("rechecked_at") for x in confirmed_checks(site_id, c))


def page_rule_ids(with_keywords: bool) -> set[str]:
    ids = set((rules._sec().get("rules") or {}).keys())
    ids = {r for r in ids if not r.startswith("site.")} - NOT_RECHECKED_RULES
    if not with_keywords:
        ids = {r for r in ids if not r.startswith("kw.")}
    return ids


def _keywords(site_id: str, crawl: dict) -> list[dict] | None:
    """The ranked keywords the crawl's analysis used (stored monthly pull), only when that pull counted."""
    if "dataforseo" not in ((crawl.get("scoring_inputs") or {}).get("sources") or []):
        return None
    snap = col("ve_dfs_snapshots").find_one({"site_id": site_id, "kind": "ranked_keywords", "status": "ok",
                                             "created_at": {"$lte": crawl.get("created_at")}}, sort=[("created_at", -1)])
    return (snap or {}).get("items") if snap else None


def merge_findings(base: list[dict], recomputed: list[dict], changed: set[str], rule_ids: set[str]) -> tuple[list, list, list]:
    """Base findings with those of the re-checked rules on the changed pages (and the cross page rules
    everywhere) replaced by the recomputed ones. Returns (findings, removed, added)."""
    def swapped(f):
        return f["rule_id"] in rule_ids and (scoring.norm_url(f.get("url")) in changed or f["rule_id"] in CROSS_PAGE_RULES)
    keep = [f for f in base if not swapped(f)]
    new = [f for f in recomputed if swapped(f)]
    key = lambda f: (f["rule_id"], scoring.norm_url(f.get("url")))  # noqa: E731
    before, after = {key(f) for f in base if swapped(f)}, {key(f) for f in new}
    removed = [{"rule_id": r, "url": u} for r, u in sorted(before - after)]
    added = [{"rule_id": f["rule_id"], "url": f.get("url"), "problem": f.get("problem")} for f in new if key(f) not in before]
    return keep + new, removed, added


def _score_inputs(site_id: str, crawl: dict, pages: list[dict]):
    from .measure import _latest_fresh
    from . import llm_runs
    tnow, missing = llm_runs._now(), []
    fresh = {k for k, name in (("gsc", "ve_gsc_snapshots"), ("bing", "ve_bing_snapshots"), ("ga4", "ve_ga4_snapshots"))
             if _latest_fresh(name, {"site_id": site_id, "status": "ok"}, k, tnow, missing, k)}
    crawled = {scoring.norm_url(u) for p in pages for u in (p.get("url"), p.get("final_url")) if u}
    exceptions = scoring.exceptions_of(col("ve_recommendations").find(
        {"site_id": site_id, "status": {"$in": list(scoring.EXCEPTION_STATUSES)}, "exception": {"$ne": None}},
        {"rule_id": 1, "url": 1, "status": 1, "exception": 1, "evidence": 1, "decided_at": 1}))
    return fresh, crawled, exceptions


def _scores(sc: dict) -> dict:
    return {f"{k}_{f}": sc[k][src] for k in ("seo", "geo") for f, src in (
        ("score", "score"), ("score_value", "value"), ("score_status", "status"), ("coverage", "coverage"))}


def latest_for(site_id: str, crawl_id) -> dict | None:
    """The newest provisional result worked out on this crawl, for the weekly report row (None when there is none)."""
    if crawl_id is None:
        return None
    d = col("ve_delta_checks").find_one({"site_id": site_id, "base_crawl_id": crawl_id, "status": "ok"}, sort=[("created_at", -1)])
    return d.get("provisional") if d else None


def run(job: dict, lease, fetch=None) -> dict:
    """fetch(url, host) -> page record (tests pass their own; default crawl.fetch_page)."""
    site = col("plugin_sites").find_one({"site_id": job["site_id"]})
    if not site or site.get("status") != "connected":
        return {"skipped": "The site is not connected."}
    site_id = site["site_id"]
    base = base_crawl(site_id)
    if not base:
        return {"skipped": "No full crawl yet; the first analysis works out the scores."}
    checks = confirmed_checks(site_id, base)
    if not checks:
        return {"skipped": "No applied change was confirmed live since the latest crawl."}
    urls = list(dict.fromkeys(c["url"] for c in checks if c.get("url")))[:MAX_URLS]

    pages = [{k: v for k, v in p.items() if k not in PAGE_FIELDS_DROP}
             for p in col("ve_crawl_pages").find({"crawl_id": base["_id"]}).sort("_id", 1)]
    index = {}
    for i, p in enumerate(pages):
        for u in (p.get("url"), p.get("final_url")):
            if u:
                index.setdefault(scoring.norm_url(u), i)
    host = base.get("host") or site.get("host") or ""
    lease.progress("recheck", f"re-checking {len(urls)} changed pages")
    skipped, changed = [], set()
    client = None
    try:
        if fetch is None:
            client = crawl_mod.http_client()
            fetch = lambda u, h: crawl_mod.fetch_page(client, u, h)  # noqa: E731
        for u in urls:
            i = index.get(scoring.norm_url(u))
            if i is None:
                skipped.append({"url": u, "reason": "not read by the latest crawl, so not in the score"})
                continue
            old = pages[i]
            try:
                p = fetch(old["url"], host)
            except Exception as e:  # noqa: BLE001 - one page that fails is skipped, never guessed
                p = {"url": old["url"], "status": None, "error": type(e).__name__}
            if p.get("status") is None:
                skipped.append({"url": u, "reason": f"the page did not answer ({p.get('error') or 'no response'})"})
                continue
            if p.get("needs_render") or old.get("needs_render"):
                skipped.append({"url": u, "reason": "the page needs JavaScript to show its content"})
                continue
            p["in_sitemap"] = old.get("in_sitemap")
            pages[i] = p
            changed |= {scoring.norm_url(x) for x in (old.get("url"), old.get("final_url"), p.get("final_url")) if x}
    finally:
        if client is not None:
            client.close()

    now = datetime.now(timezone.utc)
    rechecked = [u for u in urls if u not in {s["url"] for s in skipped}]
    doc = {"site_id": site_id, "host": host, "job_id": str(job["_id"]), "created_at": now, "base_crawl_id": base["_id"],
           "base_crawl_at": base.get("created_at"), "urls_rechecked": rechecked, "urls_skipped": skipped,
           "live_check_ids": [c["_id"] for c in checks], "ruleset_version": ruleset.version()}
    if not changed:
        doc.update(status="no_pages", note="None of the changed pages could be re-checked; the score stays as the weekly crawl found it.")
        col("ve_delta_checks").insert_one(doc)
        _mark(checks, now, doc.get("_id"))
        return {"status": "no_pages", "skipped": skipped}

    keywords = _keywords(site_id, base)
    rule_ids = page_rule_ids(keywords is not None)
    recomputed = rules.evaluate({"pages": pages, "discovery": {"sitemaps": base.get("sitemap_files") or []},
                                 "link_status": {}, "base": None}, keywords)
    base_findings = list(col("ve_findings").find({"crawl_id": base["_id"]}, {"_id": 0}))
    findings, removed, added = merge_findings(base_findings, recomputed, changed, rule_ids)
    fresh, crawled, exceptions = _score_inputs(site_id, base, pages)
    before = scoring.compute(base, base_findings, exceptions=exceptions, fresh=fresh, crawled_urls=crawled)
    after = scoring.compute(base, findings, exceptions=exceptions, fresh=fresh, crawled_urls=crawled)
    n = len(rechecked)
    prov = {"provisional": True, "label": LABEL.format(n=n, pages="page" if n == 1 else "pages"), "note": FAMILIES_NOTE,
            "at": now, "base_crawl_id": base["_id"], "urls_rechecked": n, "findings_fixed": len(removed), "findings_new": len(added),
            **_scores(after), "weekly": _scores(before)}
    doc.update(status="ok", findings_removed=removed, findings_added=added, provisional=prov,
               rules_rechecked=sorted(rule_ids))
    col("ve_delta_checks").insert_one(doc)
    # Shown on the weekly report rows that read this crawl; the next weekly measure replaces it.
    col("ve_weekly_reports").update_many({"site_id": site_id, "crawl_id": base["_id"]}, {"$set": {"provisional": prov}})
    _mark(checks, now, doc["_id"])
    return {"status": "ok", "urls_rechecked": n, "skipped": len(skipped), "findings_fixed": len(removed),
            "findings_new": len(added), "seo_score": prov["seo_score_value"], "geo_score": prov["geo_score_value"]}


def _mark(checks: list[dict], now, delta_id) -> None:
    col("ve_live_checks").update_many({"_id": {"$in": [c["_id"] for c in checks]}, "rechecked_at": None},
                                      {"$set": {"rechecked_at": now, "delta_check_id": delta_id}})
