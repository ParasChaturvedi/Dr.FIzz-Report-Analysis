"""The "analyze" job: crawl the whole site, pull DataForSEO ranks (within the
monthly limit), run rules v1, write suggested copy, and store findings and
recommendations. Runs on its own when a site connects and every week after."""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone

from bson import ObjectId

from datetime import timedelta

from . import budget, config, copywriter, crawl, dataforseo, google_pull, profile, rules, signals
from .db import col

# WordPress timezone / locale → DataForSEO location. If neither tells us the
# country, the keyword pull is skipped and the reason is shown (no guessing).
TZ_COUNTRY = {
    "Asia/Kolkata": "India", "Asia/Calcutta": "India", "Europe/London": "United Kingdom", "Europe/Dublin": "Ireland",
    "Australia/Sydney": "Australia", "Australia/Melbourne": "Australia", "Australia/Brisbane": "Australia", "Australia/Perth": "Australia",
    "America/New_York": "United States", "America/Chicago": "United States", "America/Denver": "United States", "America/Los_Angeles": "United States",
    "America/Toronto": "Canada", "America/Vancouver": "Canada", "Asia/Dubai": "United Arab Emirates", "Asia/Singapore": "Singapore",
    "Pacific/Auckland": "New Zealand", "Africa/Johannesburg": "South Africa",
}
LOCALE_COUNTRY = {"IN": "India", "GB": "United Kingdom", "US": "United States", "AU": "Australia", "CA": "Canada", "AE": "United Arab Emirates",
                  "SG": "Singapore", "NZ": "New Zealand", "IE": "Ireland", "ZA": "South Africa"}


def pick_location(payload: dict, meta: dict, prof: dict | None = None) -> tuple[str | None, str]:
    if payload.get("location_name"):
        return payload["location_name"], "chosen in DoctorFizz"
    if profile.main_country(prof):
        return profile.main_country(prof), "business profile"
    tz = (meta or {}).get("timezone") or ""
    if tz in TZ_COUNTRY:
        return TZ_COUNTRY[tz], f"WordPress timezone {tz}"
    loc = (meta or {}).get("locale") or ""
    m = re.match(r"^[a-z]{2}_([A-Z]{2})", loc)
    # en_US is WordPress's default language, so it says nothing about the country.
    if m and loc != "en_US" and m.group(1) in LOCALE_COUNTRY:
        return LOCALE_COUNTRY[m.group(1)], f"WordPress language {loc}"
    return None, f"WordPress timezone ({tz or 'not set'}) and language ({loc or 'not set'}) do not name a country"


def _norm(u: str) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0]).rstrip("/").lower()


def inventory_map(site: dict) -> dict:
    sync = (site.get("last_inventory") or {}).get("sync_id")
    if not sync:
        return {}
    out = {}
    for b in col("plugin_inventory").find({"site_id": site["site_id"], "sync_id": sync}, {"items": 1}):
        for it in b.get("items") or []:
            if it.get("url"):
                out[_norm(it["url"])] = it
    return out


def inventory_items(site: dict) -> list:
    sync = (site.get("last_inventory") or {}).get("sync_id")
    if not sync:
        return []
    return [it for b in col("plugin_inventory").find({"site_id": site["site_id"], "sync_id": sync}, {"items": 1}) for it in (b.get("items") or [])]


def latest_snapshot(name: str, site_id: str) -> dict | None:
    """Newest successful Google snapshot from the last 8 days (older data is not used)."""
    since = datetime.now(timezone.utc) - timedelta(days=8)
    return col(name).find_one({"site_id": site_id, "status": "ok", "created_at": {"$gte": since}}, sort=[("created_at", -1)])


def _now():
    return datetime.now(timezone.utc)


def run(job: dict, lease) -> dict:
    site = col("plugin_sites").find_one({"site_id": job["site_id"]})
    if not site or site.get("status") != "connected":
        return {"skipped": "The site is not connected."}
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or site.get("site_url"))
    payload = job.get("payload") or {}
    rv = rules.ruleset_version()
    crawl_id = ObjectId()
    notes = []

    # 1. crawl
    lease.progress("crawl", "fetching robots.txt and sitemaps")
    c = crawl.crawl_site(site.get("site_url") or f"https://{host}", progress=lease.progress)
    pages = c["pages"]
    ok_pages = [p for p in pages if p.get("status") == 200 and "word_count" in p]
    path = None
    try:
        d = config.DATA_DIR / "crawls" / site_id
        d.mkdir(parents=True, exist_ok=True)
        path = d / f"{crawl_id}.jsonl"
        with open(path, "w") as fh:
            for p in pages:
                fh.write(json.dumps(p, default=str) + "\n")
    except OSError as e:
        notes.append(f"crawl file not written ({e.__class__.__name__})")
        path = None
    if pages:
        col("ve_crawl_pages").insert_many([{**p, "crawl_id": crawl_id, "site_id": site_id, "created_at": _now()} for p in pages])

    # 2. DataForSEO ranked keywords (skipped honestly when not possible)
    keywords, dfs = [], None
    if c["status"] == "ok":
        prof = profile.latest(site_id)
        loc, loc_src = pick_location(payload, site.get("meta") or {}, prof)
        snap = {"site_id": site_id, "host": host, "kind": "ranked_keywords", "created_at": None, "location_name": loc,
                "location_source": loc_src, "language_code": payload.get("language_code") or profile.language(prof) or "en",
                "profile_version": (prof or {}).get("version"), "job_id": str(job["_id"])}
        if not loc:
            snap.update(status="skipped", error=f"Keyword data was not pulled: {loc_src}. Add the target country in the Business tab in DoctorFizz.")
        elif not dataforseo.configured():
            snap.update(status="skipped", error="Keyword data was not pulled: DataForSEO is not set up on the engine.")
        else:
            lease.progress("keywords", f"DataForSEO ranked keywords, {loc}")
            try:
                r = dataforseo.ranked_keywords(host, loc, snap["language_code"], host=host, site_id=site_id, job_id=job["_id"])
                keywords = r["items"]
                snap.update(status="ok", error=None, row_count=len(keywords), total_count=r["total_count"], items=keywords, cost_usd=r["cost_usd"])
            except budget.CapReached as e:
                snap.update(status="capped", error=str(e))
            except dataforseo.DfsError as e:
                snap.update(status="error", error=str(e))
        snap["created_at"] = _now()
        col("ve_dfs_snapshots").insert_one(snap)
        dfs = {k: snap.get(k) for k in ("status", "error", "row_count", "location_name", "cost_usd")}

    # 2b. Search Console + GA4 (pulled by the app; only when Google is connected)
    gres = None
    if google_pull.connected(site_id):
        lease.progress("google", "Search Console and GA4")
        gres = google_pull.pull(site_id)
        if gres.get("status") == "error":
            notes.append(gres["note"])

    # 3. rules
    lease.progress("rules", "checking every page")
    findings = rules.evaluate(c, keywords) if c["status"] == "ok" else []
    # 3b. Search Console, GA4 and WordPress inventory signals
    gsc_snap, ga4_snap, inv_items = latest_snapshot("ve_gsc_snapshots", site_id), latest_snapshot("ve_ga4_snapshots", site_id), inventory_items(site)
    checked, unchecked_rules = set(), set()
    if c["status"] == "ok":
        lease.progress("signals", "Search Console, GA4 and WordPress data")
        bing_snap = latest_snapshot("ve_bing_snapshots", site_id)
        findings += signals.evaluate(c, gsc_snap, ga4_snap, inv_items, bing_snap)
        checked = {"gsc." if gsc_snap else None, "ga4." if ga4_snap else None, "wp." if inv_items else None, "bing." if bing_snap else None} - {None}
        # Bing crawl issues come from their own call: when it failed (or the snapshot is a CSV upload) they were not checked.
        if bing_snap and not isinstance(bing_snap.get("crawl_issues"), list):
            unchecked_rules.add("bing.crawl_issue")
    t = _now()
    if findings:
        col("ve_findings").insert_many([{**{k: v for k, v in f.items() if k != "apply_field"}, "site_id": site_id, "crawl_id": crawl_id,
                                          "ruleset_version": rv, "created_at": t} for f in findings])
    col("ve_crawls").insert_one({
        "_id": crawl_id, "site_id": site_id, "host": host, "created_at": t, "status": c["status"], "error": c["error"],
        "page_count": len(ok_pages), "fetched": len(pages), "failed": sum(1 for p in pages if not p.get("status") or p["status"] >= 400),
        "started_at": c["started_at"], "finished_at": c["finished_at"], "ruleset_version": rv, "file": str(path) if path else None,
        "discovery": {k: (len(v) if isinstance(v, list) else v) for k, v in (c.get("discovery") or {}).items()},
        "sitemap_files": list((c.get("discovery") or {}).get("sitemaps") or [])[:50],
        "crawl_notes": list((c.get("discovery") or {}).get("notes") or [])[:20],
        "blog_inventory": {"count": len(c.get("blog_inventory") or []), "items": (c.get("blog_inventory") or [])[:500]},
        "issues": rules.summary(findings), "job_id": str(job["_id"]),
    })

    # 4. recommendations: new ones only; open ones that no longer fire are resolved
    rc = col("ve_recommendations")
    existing = {(r["rule_id"], r["url"]): r for r in rc.find({"site_id": site_id, "status": {"$in": ["proposed", "approved", "rejected"]}})}
    fired = {(f["rule_id"], f["url"]) for f in findings}
    resolved = 0
    if c["status"] == "ok":
        for key, r in existing.items():
            data_rule = r["rule_id"].split(".")[0] + "." in {"gsc.", "ga4.", "wp.", "bing."}
            if data_rule and r["rule_id"].split(".")[0] + "." not in checked:
                continue  # that data did not come in this run, so it says nothing about the fix
            if r["rule_id"] in unchecked_rules:
                continue
            if r["rule_id"].startswith("target."):
                continue  # target recs are made and resolved by the geo job (target.py)
            if r["status"] == "proposed" and key not in fired:
                rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": {"status": "resolved", "resolved_at": t, "resolved_by_crawl": str(crawl_id)}})
                resolved += 1
    new = [f for f in findings if (f["rule_id"], f["url"]) not in existing][:300]

    inv = inventory_map(site)
    by_url = {(p.get("final_url") or p["url"]): p for p in pages}
    want = []
    for i, f in enumerate(new):
        if f["apply_field"] and len(want) < 60:
            p = by_url.get(f["url"]) or {}
            want.append({"key": str(i), "field": f["apply_field"], "url": f["url"], "title": p.get("title"),
                         "meta": p.get("meta_description"), "h1": (p.get("h1") or [None])[0],
                         "excerpt": " ".join((p.get("h2") or [])[:6]), "keyword": f["evidence"]["metrics"].get("keyword")})
    copy, copy_note = ({}, None)
    if want:
        lease.progress("copy", f"writing {len(want)} suggested titles and descriptions")
        copy, copy_note = copywriter.write(want)
    if copy_note:
        notes.append(copy_note)

    docs = []
    for i, f in enumerate(new):
        item = inv.get(_norm(f["url"]))
        text = copy.get(str(i))
        docs.append({
            "site_id": site_id, "crawl_id": str(crawl_id), "ruleset_version": rv, "rule_id": f["rule_id"], "family": f["family"],
            "priority": f["priority"], "url": f["url"], "post_id": item.get("id") if item else None,
            "problem": f["problem"], "evidence": f["evidence"], "fix": f["fix"], "copy": text,
            "apply": {"field": f["apply_field"], "value": text} if (f["apply_field"] and text and item) else None,
            "status": "proposed", "created_at": t, "source": "engine",
        })
    if docs:
        rc.insert_many(docs)

    # GEO and the weekly measure run next as their own job (they take longer).
    if c["status"] == "ok":
        from . import jobs
        jobs.enqueue("geo", site_id, host, requested_by="engine", reason=f"after analyze {job['_id']}")

    return {"crawl_id": str(crawl_id), "crawl_status": c["status"], "crawl_error": c["error"], "pages": len(ok_pages), "fetched": len(pages),
            "findings": len(findings), "new_recommendations": len(docs), "resolved": resolved, "suggested_text": len(copy),
            "dataforseo": dfs, "google": gres, "data_used": {"search_console": bool(gsc_snap), "bing": bool(c["status"] == "ok" and latest_snapshot("ve_bing_snapshots", site_id)), "ga4": bool(ga4_snap), "wordpress_items": len(inv_items)}, "notes": notes, "ruleset_version": rv}
