"""The "analyze" job: crawl the whole site, pull DataForSEO ranks (within the
monthly limit), run rules v1, write suggested copy, and store findings and
recommendations. Runs on its own when a site connects and every week after."""
from __future__ import annotations

import json
import logging
import re
import traceback
from datetime import datetime, timezone

from bson import ObjectId

from datetime import timedelta

from . import budget, config, copywriter, crawl, dataforseo, families, google_pull, paid_cache, profile, rules, signals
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


def pick_location(payload: dict, meta: dict, prof: dict | None = None, platform: str | None = None) -> tuple[str | None, str]:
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
    if platform == "other":
        # Added by URL: there is no WordPress timezone or language to read.
        return None, "No country is set for this website. Choose one when you run the analysis, or set the main country in the business profile"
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


RANKED_LIMIT = 300


def ranked_input_hash(host: str, location_name: str | None, language_code: str, limit: int = RANKED_LIMIT) -> str:
    """Key of one ranked keywords pull: a change of host, location, language or limit is a new paid pull."""
    return paid_cache.key_hash({"kind": "ranked_keywords", "host": host, "location_name": location_name,
                                "language_code": language_code, "limit": limit})


def monthly_copy(site_id: str, host: str, want: list[dict], job: dict, lease) -> tuple:
    """(copy {key: text}, written_at {key: datetime}, deferred keys, info, note). Claude is called at most
    once a month per site (ve_paid_cache kind claude_copy_run); an item whose content key
    (copywriter.item_hash) was written this month reuses that text with its original date. A call that
    could not run (no key, API error before any text) is not counted, so a later job may try again."""
    copy, at, todo = {}, {}, []
    reused = 0
    hashes = {}
    for it in want:
        h = hashes[str(it["key"])] = copywriter.item_hash(it)
        hit = paid_cache.get(site_id, "claude_copy", h)
        if hit:
            if hit["status"] == "ok" and (hit.get("data") or {}).get("text"):
                copy[str(it["key"])] = hit["data"]["text"]
                at[str(it["key"])] = hit["fetched_at"]
                reused += 1
            continue  # written (or rejected by the checks) earlier this month: no new call
        todo.append(it)
    info = {"written_now": 0, "reused_from_cache": reused, "deferred": 0, "claude_called": False}
    if not todo:
        return copy, at, set(), info, None
    gate = paid_cache.get(site_id, "claude_copy_run", "month")
    if gate:
        info["deferred"] = len(todo)
        return copy, at, {str(it["key"]) for it in todo}, info, (
            f"Suggested text for {len(todo)} recommendation(s) waits for the monthly update on "
            f"{paid_cache.next_month_start().date().isoformat()}: this month's copy was written "
            f"{gate['fetched_at'].date().isoformat()}.")
    lease.progress("copy", f"writing {len(todo)} suggested copy items")
    calls_before = paid_cache.claude_calls()
    out, note = copywriter.write(todo)
    out = {str(k): v for k, v in (out or {}).items()}
    # Claude ran (a paid answer came back, even one that could not be parsed): this month's copy is now written.
    if out or note is None or paid_cache.claude_calls() > calls_before:
        now = _now()
        for it in todo:
            k = str(it["key"])
            text = out.get(k)
            if text or note is None:
                paid_cache.put(site_id, host, "claude_copy", hashes[k], inputs={"url": it.get("url"), "kind": copywriter.item_kind(it)},
                               status="ok" if text else "empty", data={"text": text, "kind": copywriter.item_kind(it)},
                               job_id=job["_id"], now=now)
            if text:
                copy[k], at[k] = text, now
        paid_cache.put(site_id, host, "claude_copy_run", "month", inputs={"items": len(todo)}, status="ok",
                       data={"items": len(todo), "written": len(out)}, job_id=job["_id"], now=now)
        info.update(written_now=len(out), claude_called=True)
    return copy, at, set(), info, note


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

    # 2. DataForSEO ranked keywords (skipped honestly when not possible). Paid, so pulled once a
    # month per input (owner decision 2026-12-08): a later run in the same month with the same host,
    # location, language and limit reuses that month's snapshot and makes no call.
    keywords, dfs = [], None
    if c["status"] == "ok":
        prof = profile.latest(site_id)
        loc, loc_src = pick_location(payload, site.get("meta") or {}, prof, platform=site.get("platform"))
        ms = budget.month_start()
        snap = {"site_id": site_id, "host": host, "kind": "ranked_keywords", "created_at": None, "location_name": loc,
                "location_source": loc_src, "language_code": payload.get("language_code") or profile.language(prof) or "en",
                "profile_version": (prof or {}).get("version"), "job_id": str(job["_id"]), "month_start": ms}
        snap["input_hash"] = ranked_input_hash(host, loc, snap["language_code"])
        cached = col("ve_dfs_snapshots").find_one({"site_id": site_id, "kind": "ranked_keywords", "status": "ok", "month_start": ms,
                                                   "input_hash": snap["input_hash"]}, sort=[("created_at", -1)]) if loc else None
        if cached:
            keywords = cached.get("items") or []
            at = cached["created_at"] if cached["created_at"].tzinfo else cached["created_at"].replace(tzinfo=timezone.utc)
            dfs = {"status": "ok", "error": None, "row_count": cached.get("row_count"), "location_name": loc, "cost_usd": 0,
                   "cached": True, "fetched_at": at, "month_start": ms, "snapshot_id": str(cached["_id"]),
                   "note": f"Ranked keywords in {loc} pulled {at.date().isoformat()} (monthly); reused from the database, no new DataForSEO call."}
        elif not loc:
            snap.update(status="skipped", error=f"Keyword data was not pulled: {loc_src}. Add the target country in the Business tab in DoctorFizz.")
        elif not dataforseo.configured():
            snap.update(status="skipped", error="Keyword data was not pulled: DataForSEO is not set up on the engine.")
        else:
            lease.progress("keywords", f"DataForSEO ranked keywords, {loc}")
            try:
                r = dataforseo.ranked_keywords(host, loc, snap["language_code"], host=host, site_id=site_id, job_id=job["_id"], limit=RANKED_LIMIT)
                keywords = r["items"]
                snap.update(status="ok", error=None, row_count=len(keywords), total_count=r["total_count"], items=keywords, cost_usd=r["cost_usd"])
            except budget.CapReached as e:
                snap.update(status="capped", error=str(e))
            except dataforseo.DfsError as e:
                snap.update(status="error", error=str(e))
        if not cached:
            snap["created_at"] = _now()
            col("ve_dfs_snapshots").insert_one(snap)
            dfs = {**{k: snap.get(k) for k in ("status", "error", "row_count", "location_name", "cost_usd")}, "cached": False,
                   "fetched_at": snap["created_at"] if snap["status"] == "ok" else None, "month_start": ms}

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
    # 3c. rule families (dfve/families/*): each runs on its own; one that fails adds a note and changes nothing else.
    fam = {"findings": [], "status": {}, "checked": {}, "notes": []}
    family_names: set = set()
    ctx = None
    if c["status"] == "ok":
        lease.progress("families", "rule families")
        try:
            mods, load_notes = families.discover()
            family_names = {n for n, _ in mods}
            ctx = families.build_ctx(site, c, crawl_id=crawl_id, keywords=keywords, gsc=gsc_snap, ga4=ga4_snap,
                                     bing=bing_snap, inventory=inv_items)
            fam = families.run_families(ctx, mods)
            fam["notes"] = load_notes + fam["notes"]
        except Exception as e:  # noqa: BLE001 - the families must never stop the core analysis
            logging.getLogger("dfve").error("families failed: %s", traceback.format_exc())
            fam["notes"].append(f"Rule families were not run ({type(e).__name__}).")
        notes += fam["notes"]
    core_findings = findings
    findings = findings + fam["findings"]
    # 3d. spec 5.10: every rec carries its query or prompt and the winning competitor source (filled from stored data only).
    if ctx is not None:
        try:
            notes += families.enrich(findings, ctx)
        except Exception as e:  # noqa: BLE001 - enrichment is extra context and must never stop the analysis
            logging.getLogger("dfve").error("rec enrichment failed: %s", traceback.format_exc())
            notes.append(f"Rec enrichment was not run ({type(e).__name__}).")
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
        "issues": rules.summary(findings), "families": fam["status"], "job_id": str(job["_id"]),
        "clarity_tag": crawl.clarity_summary(ok_pages) if c["status"] == "ok" else None,
    })

    # 4. recommendations: new ones only; open ones that no longer fire are resolved
    rc = col("ve_recommendations")
    existing = {families.rec_key(r): r for r in rc.find({"site_id": site_id, "status": {"$in": ["proposed", "approved", "rejected"]}})}
    fired = {families.rec_key(f) for f in findings} | set(fam.get("fired") or ())
    resolved = 0
    if c["status"] == "ok":
        for key, r in existing.items():
            if r.get("rule_family") or (r.get("rule_id") or "").split(".")[0] in family_names:
                # A family rec: resolved only when its family ran fine this time and checked that rule.
                if families.can_resolve(r, fam) and r["status"] == "proposed" and key not in fired:
                    rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": {"status": "resolved", "resolved_at": t, "resolved_by_crawl": str(crawl_id)}})
                    resolved += 1
                continue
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
    # Open recs that fired again get this run's enrichment (query and competitor source), only where the rec had none of its own.
    by_key = {families.rec_key(f): f for f in findings if f.get("enrichment")}
    for key, r in existing.items():
        f = by_key.get(key)
        if not f:
            continue
        before, now = set((r.get("enrichment") or {}).get("fields") or []), list(f["enrichment"]["fields"])
        upd = {k: f[k] for k in now if (not r.get(k) or k in before) and r.get(k) != f[k]}
        upd.update({k: None for k in before - set(now)})  # a value this step filled before and can no longer back up
        enr = {**f["enrichment"], "fields": [k for k in now if k in upd or k in before or not r.get(k)]}
        if upd or r.get("enrichment") != enr:
            rc.update_one({"_id": r["_id"]}, {"$set": {**upd, "enrichment": enr}})
    # Family recs whose identity leaves out some fields (key_ignores, e.g. one citation gap rec per prompt): a proposed rec
    # that fired again takes this run's page, winning source, text and evidence, so it never shows last week's source.
    fresh = {families.rec_key(f): f for f in fam["findings"] if f.get("key_ignores")}
    for key, r in existing.items():
        f = fresh.get(key)
        if not f or r["status"] != "proposed":
            continue
        upd = {k: f.get(k) for k in ("url", "query", "prompt_id", "competitor_source", "problem", "fix", "evidence", "priority")
               if r.get(k) != f.get(k)}
        if upd:
            rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": {**upd, "ruleset_version": rv, "updated_at": t}})
    # Core rules and rule families each get their own cap, so a busy core run never hides family recs.
    new = ([f for f in core_findings if families.rec_key(f) not in existing][:300]
           + [f for f in fam["findings"] if families.rec_key(f) not in existing][:300])

    inv = inventory_map(site)
    by_url = {(p.get("final_url") or p["url"]): p for p in pages}
    # Suggested copy (5.11): titles and descriptions as before, plus answer-first intros, FAQ blocks and link anchors.
    # Claude is paid, so copy is written once a month (owner decision 2026-12-08): the month's first analysis writes
    # it for new recs and for open proposed recs that fired again without copy; later runs that month reuse cached
    # text for the same inputs and leave the rest for the next monthly update.
    fired_by_key = {families.rec_key(f): f for f in findings}
    backfill = [(r, fired_by_key[k]) for k, r in existing.items()
                if r["status"] == "proposed" and not r.get("copy") and k in fired_by_key] if c["status"] == "ok" else []
    want = copywriter.select([it for it in (
        [copywriter.build_item(str(i), f, by_url.get(f["url"]) or {}, pages) for i, f in enumerate(new)]
        + [copywriter.build_item(f"r{r['_id']}", f, by_url.get(f["url"]) or {}, pages) for r, f in backfill]) if it])
    kinds = {str(it["key"]): copywriter.item_kind(it) for it in want}
    copy, copy_at, deferred, copy_info, copy_note = monthly_copy(site_id, host, want, job, lease)
    if copy_note:
        notes.append(copy_note)
    ms_label = paid_cache.month_label(budget.month_start())
    later = paid_cache.next_month_start().date().isoformat()
    deferred_note = f"Suggested text is written with the monthly update on {later}."

    def copy_fields(key: str) -> dict:
        at = copy_at.get(key)
        return {"copy_written_at": at, "copy_month": budget.month_start(at) if at else None,
                "copy_note": deferred_note if key in deferred else None}

    backfilled = 0
    for r, f in backfill:
        key = f"r{r['_id']}"
        text = copy.get(key)
        item = inv.get(_norm(f["url"]))
        upd = {**copy_fields(key)}
        if text:
            upd.update(copy=text, copy_kind=kinds.get(key),
                       apply={"field": f["apply_field"], "value": text} if (f.get("apply_field") and item) else r.get("apply"))
            backfilled += 1
        if text or upd["copy_note"] != r.get("copy_note"):
            rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": upd})

    docs = []
    for i, f in enumerate(new):
        item = inv.get(_norm(f["url"]))
        text = copy.get(str(i))
        docs.append({**copy_fields(str(i)),
            "site_id": site_id, "crawl_id": str(crawl_id), "ruleset_version": rv, "rule_id": f["rule_id"], "family": f["family"],
            "priority": f["priority"], "url": f["url"], "post_id": item.get("id") if item else None,
            "problem": f["problem"], "evidence": f["evidence"], "fix": f["fix"], "copy": text,
            "copy_kind": kinds.get(str(i)) if text else None,
            "apply": {"field": f["apply_field"], "value": text} if (f["apply_field"] and text and item) else None,
            "status": "proposed", "created_at": t, "source": "engine",
            # Optional rec fields (spec 5.10); None for the core rules.
            "query": f.get("query"), "prompt_id": f.get("prompt_id"), "competitor_source": f.get("competitor_source"),
            **({"rule_family": f["rule_family"]} if f.get("rule_family") else {}),
            **({"key_ignores": list(f["key_ignores"])} if f.get("key_ignores") else {}),
            **({"enrichment": f["enrichment"]} if f.get("enrichment") else {}),
        })
    if docs:
        rc.insert_many(docs)

    # GEO and the weekly measure run next as their own job (they take longer).
    if c["status"] == "ok":
        from . import jobs
        jobs.enqueue("geo", site_id, host, requested_by="engine", reason=f"after analyze {job['_id']}")

    return {"crawl_id": str(crawl_id), "crawl_status": c["status"], "crawl_error": c["error"], "pages": len(ok_pages), "fetched": len(pages),
            "findings": len(findings), "new_recommendations": len(docs), "resolved": resolved, "suggested_text": len(copy),
            "copy": {**copy_info, "backfilled": backfilled, "month": ms_label},
            "dataforseo": dfs, "google": gres, "data_used": {"search_console": bool(gsc_snap), "bing": bool(c["status"] == "ok" and latest_snapshot("ve_bing_snapshots", site_id)), "ga4": bool(ga4_snap), "wordpress_items": len(inv_items)}, "notes": notes, "ruleset_version": rv,
            "families": fam["status"], "family_findings": len(fam["findings"])}
