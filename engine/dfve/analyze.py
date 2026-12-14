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

from contextlib import nullcontext as _nullcontext
from datetime import timedelta

from . import budget, config, copywriter, cost_events, crawl, dataforseo, families, google_pull, paid_cache, profile, rec_merge, refresh, rules, scoring, signals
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


MAX_COPY_RUNS = 4  # copy runs a month per site: the first, then more only while a backlog and Claude budget remain (ENG-15)


def copy_allowance(host: str) -> float:
    """USD one copy run may spend: BUDGET_SHARE of the smaller of the site's and the global Claude budget left this month."""
    left = min(budget.get_budget(host, "anthropic")["left"], budget.get_global_budget("anthropic")["left"])
    return max(0.0, left) * copywriter.BUDGET_SHARE


def monthly_copy(site_id: str, host: str, want: list[dict], job: dict, lease, allow_call: bool = True) -> tuple:
    """(copy {key: text}, written_at {key: datetime}, deferred keys, info, note). want is sorted by score impact.
    An item whose content key (copywriter.item_hash) was written this month reuses that text with its original date.
    Copy runs (ve_paid_cache kind claude_copy_run, ENG-15): the month's first run takes as many items as the Claude
    budget allows (copywriter.plan); what did not fit is the backlog, and a later analysis that month runs again
    (at most MAX_COPY_RUNS) while a backlog and budget remain. With no backlog left, new items wait for next month.
    A call that could not run (no key, API error before any text) is not counted, so a later job may try again.
    info["backlog_keys"] lists the deferred keys that wait for the next run (popped by the caller)."""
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
                cost_events.mark_cached("claude_copy", hit["fetched_at"])
            continue  # written (or rejected by the checks) earlier this month: no new call
        todo.append(it)
    info = {"written_now": 0, "reused_from_cache": reused, "deferred": 0, "backlog": 0, "claude_called": False, "backlog_keys": set()}
    if not todo:
        return copy, at, set(), info, None
    if not allow_call:  # REF-02: a refused refresh makes no paid call; the next analysis writes these
        info["deferred"] = len(todo)
        return copy, at, {str(it["key"]) for it in todo}, info, (
            f"Suggested text for {len(todo)} recommendation(s) was not written: the refresh was refused before any paid call. "
            "It is written by the next analysis.")
    gate = paid_cache.get(site_id, "claude_copy_run", "month")
    g = (gate or {}).get("data") or {}
    runs = int(g.get("runs") or 1) if gate else 0
    if gate and not (int(g.get("backlog") or 0) > 0 and runs < MAX_COPY_RUNS):
        info["deferred"] = len(todo)
        return copy, at, {str(it["key"]) for it in todo}, info, (
            f"Suggested text for {len(todo)} recommendation(s) waits for the monthly update on "
            f"{paid_cache.next_month_start().date().isoformat()}: this month's copy was written "
            f"{gate['fetched_at'].date().isoformat()}.")
    take, later = copywriter.plan(todo, copy_allowance(host))
    info.update(backlog=len(later), backlog_keys={str(it["key"]) for it in later})
    later_note = (f"Suggested text for {len(later)} recommendation(s) waits for the next copy run: this run reached its size "
                  "or this month's Claude budget.") if later else None
    if not take:
        info["deferred"] = len(later)
        return copy, at, {str(it["key"]) for it in later}, info, (
            "Suggested text was not written: this month's Claude budget is used up. It is written next month, "
            f"on {paid_cache.next_month_start().date().isoformat()}.")
    lease.progress("copy", f"writing {len(take)} suggested copy items")
    calls_before = paid_cache.claude_calls()
    out, note = copywriter.write(take)
    out = {str(k): v for k, v in (out or {}).items()}
    deferred = {str(it["key"]) for it in later}
    # Claude ran (a paid answer came back, even one that could not be parsed): this run counts.
    if out or note is None or paid_cache.claude_calls() > calls_before:
        now = _now()
        for it in take:
            k = str(it["key"])
            text = out.get(k)
            if text or note is None:
                paid_cache.put(site_id, host, "claude_copy", hashes[k], inputs={"url": it.get("url"), "kind": copywriter.item_kind(it)},
                               status="ok" if text else "empty", data={"text": text, "kind": copywriter.item_kind(it)},
                               job_id=job["_id"], now=now)
            if text:
                copy[k], at[k] = text, now
        paid_cache.put(site_id, host, "claude_copy_run", "month", inputs={"items": len(take)}, status="ok",
                       data={"items": len(take), "written": len(out), "backlog": len(later), "runs": runs + 1,
                             "total_items": int(g.get("total_items") or 0) + len(take)},
                       job_id=job["_id"], now=now)
        info.update(written_now=len(out), claude_called=True)
    else:
        deferred = set()  # the call never ran: nothing is waiting on a run, the next analysis tries again
        info.update(backlog=0, backlog_keys=set())
        later_note = None
    info["deferred"] = len(deferred)
    return copy, at, deferred, info, " ".join(x for x in (note, later_note) if x) or None


INVENTORY_WAIT = timedelta(minutes=10)
INVENTORY_WAITS_MAX = 6


def wait_for_inventory(site: dict, host: str, job: dict) -> dict | None:
    """CONN-06: the first analysis of a WordPress site waits for the plugin's page list (inventory), so its recs get a
    post_id and 1-click apply. While no inventory has completed it queues itself again INVENTORY_WAIT later, at most
    INVENTORY_WAITS_MAX times; after that it runs anyway (open recs are linked to the inventory on a later run)."""
    payload = job.get("payload") or {}
    if site.get("platform") == "other" or not (payload.get("wait_for_inventory") or job.get("reason") == "first"):
        return None
    inv = site.get("last_inventory") or {}
    if inv.get("completed_at") or inv.get("sync_id"):
        return None
    n = int(payload.get("inventory_waits") or 0)
    if n >= INVENTORY_WAITS_MAX:
        return None
    from . import jobs
    due = _now() + INVENTORY_WAIT
    nxt = jobs.enqueue("analyze", site["site_id"], host, payload={**payload, "wait_for_inventory": True, "inventory_waits": n + 1},
                       requested_by=job.get("requested_by") or "engine", reason=job.get("reason") or "first",
                       not_before=due, exclude_id=job.get("_id"))
    return {"skipped": f"Waiting for the WordPress page list from the plugin (check {n + 1} of {INVENTORY_WAITS_MAX}); "
                       f"the analysis runs again at {due.strftime('%H:%M')} UTC.",
            "inventory_waits": n + 1, "next_job_id": str(nxt.get("_id")), "deferred_until": due}


# Recommendation statuses (G06): proposed, approved (waiting for the plugin), applied (the plugin wrote it),
# verified (applied and the check passes on the next crawl), applied_not_fixed (applied, but the check still
# fails: new evidence, new text, decide again), resolved (no longer fires without being applied),
# rejected, not_applicable. Every status here keeps its rec key, so a finding never makes a second rec.
TRACKED = ["proposed", "approved", "applied", "applied_not_fixed", "rejected", "not_applicable"]
COPY_STATUSES = ("proposed", "applied_not_fixed")  # recs whose suggested text may be (re)written
DATA_PREFIXES = {"gsc.", "ga4.", "wp.", "bing.", "kw."}  # rules that need a data pull this run (ENG-08: kw. = DataForSEO)
APPLY_GRACE = timedelta(hours=1)  # an apply this close to the crawl may still be behind a page cache: judged next run


def _aware(d):
    return d.replace(tzinfo=timezone.utc) if isinstance(d, datetime) and d.tzinfo is None else d


def impact(f: dict) -> float:
    """Score weight of a finding (ENG-15: copy for the findings that move the SEO and GEO scores most is written first)."""
    part = scoring.part_of(f.get("rule_id") or "", f.get("family"))
    return 0.0 if part in (None, "not_scored") else scoring._prio_weight(f.get("priority"))


def run(job: dict, lease) -> dict:
    site = col("plugin_sites").find_one({"site_id": job["site_id"]})
    if not site or site.get("status") != "connected":
        return {"skipped": "The site is not connected."}
    site_id, host = site["site_id"], budget.bare_host(site.get("host") or site.get("site_url"))
    payload = job.get("payload") or {}
    waiting = wait_for_inventory(site, host, job)
    if waiting:
        return waiting
    rv = rules.ruleset_version()
    # Job scoped crawl id (ENG-14): a retried job reuses its crawl id and clears what a dead attempt left.
    crawl_id = job.get("crawl_id") or ObjectId()
    if job.get("crawl_id"):
        col("ve_crawl_pages").delete_many({"crawl_id": crawl_id})
        col("ve_findings").delete_many({"crawl_id": crawl_id})
    else:
        col("ve_jobs").update_one({"_id": job["_id"]}, {"$set": {"crawl_id": crawl_id}})
    notes = []

    # REF-01 / REF-02: a refresh re-pulls paid data only when the job asks for it and the engine allows it, and only
    # after the run-time cost check passed; a refused refresh makes no paid call at all.
    rmode = refresh.mode(job)
    repull, no_paid, refresh_info = False, False, None
    if rmode["refresh"]:
        refresh_info = {"repull": False, "reason": rmode["reason"]} if not rmode["repull"] else {"repull": True}
        if rmode["repull"]:
            g = refresh.gate(site, job)
            est = {k: g["estimate"][k] for k in ("total", "dataforseo", "anthropic")}
            if g["ok"]:
                repull = True
                refresh_info.update(estimate=est, parts=g["estimate"]["parts"])
            else:
                no_paid = True
                # REF-05: the client message names no amount; the admin message (amounts, limits) ends up in result.internal.
                refresh_info = {"repull": False, "refused": True, "message": g["client_message"], "admin_message": g["message"],
                                "skipped": g["skipped"], "estimate": est}
                notes.append(f"{g['client_message']} The crawl and the free checks still ran; no paid data was pulled, no suggested text "
                             "was written, and the AI answer pass was not queued.")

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
        # A re-pull refresh skips the month's snapshot, but reuses one this refresh already pulled (a retried job pays once).
        cq = {"site_id": site_id, "kind": "ranked_keywords", "status": "ok", "month_start": ms, "input_hash": snap["input_hash"]}
        if repull:
            cq["created_at"] = {"$gte": refresh.since(job)}
        cached = col("ve_dfs_snapshots").find_one(cq, sort=[("created_at", -1)]) if loc else None
        if cached:
            keywords = cached.get("items") or []
            at = cached["created_at"] if cached["created_at"].tzinfo else cached["created_at"].replace(tzinfo=timezone.utc)
            cost_events.mark_cached("ranked_keywords", at)
            dfs = {"status": "ok", "error": None, "row_count": cached.get("row_count"), "location_name": loc, "cost_usd": 0,
                   "cached": True, "fetched_at": at, "month_start": ms, "snapshot_id": str(cached["_id"]),
                   "note": f"Ranked keywords in {loc} pulled {at.date().isoformat()} (monthly); reused from the database, no new DataForSEO call."}
        elif not loc:
            snap.update(status="skipped", error=f"Keyword data was not pulled: {loc_src}. Add the target country in the Business tab in DoctorFizz.")
        elif no_paid:
            snap.update(status="skipped", error="Keyword data was not pulled: the refresh was refused before any paid call (monthly limit).")
        elif not dataforseo.configured():
            snap.update(status="skipped", error="Keyword data was not pulled: DataForSEO is not set up on the engine.")
        else:
            lease.progress("keywords", f"DataForSEO ranked keywords, {loc}")
            try:
                r = dataforseo.ranked_keywords(host, loc, snap["language_code"], host=host, site_id=site_id, job_id=job["_id"], limit=RANKED_LIMIT)
                keywords = r["items"]
                snap.update(status="ok", error=None, row_count=len(keywords), total_count=r["total_count"], items=keywords, cost_usd=r["cost_usd"])
            except budget.CapReached as e:
                # The snapshot error is shown to clients (Data sources): no amounts there; the admin text is kept apart.
                snap.update(status="capped", error="Keyword data was not pulled: this month's paid data limit for this website is reached.",
                            error_admin=str(e))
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
        checked = {"gsc." if gsc_snap else None, "ga4." if ga4_snap else None, "wp." if inv_items else None, "bing." if bing_snap else None,
                   # ENG-08: kw. rules were checked only when the ranked keywords pull (or this month's stored pull) succeeded.
                   "kw." if (dfs or {}).get("status") == "ok" else None} - {None}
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
    # B9-05: a finding is saved (and turned into a rec) only with evidence (rules.has_evidence). One that has none is
    # counted by rule; it still counts as fired, so an open rec is never resolved because its evidence was missing.
    dropped_ev: dict = {}
    dropped_keys: set = set()

    def _with_evidence(fs):
        keep = []
        for f in fs:
            if rules.has_evidence(f):
                keep.append(f)
            else:
                dropped_ev[f.get("rule_id")] = dropped_ev.get(f.get("rule_id"), 0) + 1
                dropped_keys.add(families.rec_key(f))
        return keep
    core_findings = _with_evidence(core_findings)
    fam["findings"] = _with_evidence(fam["findings"])
    findings = core_findings + fam["findings"]
    if dropped_ev:
        notes.append(f"{sum(dropped_ev.values())} finding(s) were not saved because they carried no evidence: "
                     + ", ".join(f"{k} ({v})" for k, v in sorted(dropped_ev.items())) + ".")
    t = _now()
    finding_ids: dict = {}  # rec_key -> ve_findings id of this crawl (merged recs list theirs, QA G05)
    if findings:
        ins = col("ve_findings").insert_many([{**{k: v for k, v in f.items() if k != "apply_field"}, "site_id": site_id, "crawl_id": crawl_id,
                                                "ruleset_version": rv, "created_at": t} for f in findings])
        for f, fid in zip(findings, ins.inserted_ids):
            finding_ids.setdefault(families.rec_key(f), str(fid))
    col("ve_crawls").replace_one({"_id": crawl_id}, {
        "_id": crawl_id, "site_id": site_id, "host": host, "created_at": t, "status": c["status"], "error": c["error"],
        "page_count": len(ok_pages), "fetched": len(pages), "failed": sum(1 for p in pages if not p.get("status") or p["status"] >= 400),
        "started_at": c["started_at"], "finished_at": c["finished_at"], "ruleset_version": rv, "file": str(path) if path else None,
        "discovery": {k: (len(v) if isinstance(v, list) else v) for k, v in (c.get("discovery") or {}).items()},
        "sitemap_files": list((c.get("discovery") or {}).get("sitemaps") or [])[:50],
        "crawl_notes": list((c.get("discovery") or {}).get("notes") or [])[:20],
        "blog_inventory": {"count": len(c.get("blog_inventory") or []), "items": (c.get("blog_inventory") or [])[:500]},
        "issues": rules.summary(findings), "families": fam["status"], "job_id": str(job["_id"]),
        "clarity_tag": crawl.clarity_summary(ok_pages) if c["status"] == "ok" else None,
        # What the scores may count from this crawl (dfve/scoring.py): data sources read, rules that could not run,
        # what each rule family checked, and the denominators of the counted readiness checks.
        "scoring_inputs": {
            "sources": sorted({{"gsc.": "gsc", "ga4.": "ga4", "wp.": "wordpress", "bing.": "bing", "kw.": "dataforseo"}[x] for x in checked}),
            "unchecked_rules": sorted(unchecked_rules),
            "family_checked": {k: (sorted(v) if v is not None else None) for k, v in (fam.get("checked") or {}).items()},
            "denominators": signals.denominators(c, gsc_snap) if c["status"] == "ok" else {},
        } if c["status"] == "ok" else None,
    }, upsert=True)

    # 4. recommendations: new ones only; open ones that no longer fire are resolved, applied ones verified (G06)
    rc = col("ve_recommendations")
    existing_all = list(rc.find({"site_id": site_id, "status": {"$in": TRACKED}}))
    existing: dict = {}
    for r in existing_all:  # older runs may have left two recs with one key (G06): the earliest status in TRACKED keeps it
        for k in rec_merge.keys_of(r):  # a merged rec (G05) stands for the key of every rule it covers
            if k not in existing or TRACKED.index(r["status"]) < TRACKED.index(existing[k]["status"]):
                existing[k] = r
    open_recs = list({id(r): r for r in existing.values()}.values())  # each rec once, merged recs included
    fired = {families.rec_key(f) for f in findings} | set(fam.get("fired") or ()) | dropped_keys
    resolved = reraised = verified = not_fixed = 0
    # Accepted exceptions (not applicable, or rejected with a reason) come back as proposed when the evidence changed (ENG-05).
    fired_ev = {families.rec_key(f): f for f in findings}
    for r in open_recs:
        if r.get("members"):
            reraised += rec_merge.reraise(rc, r, fired_ev, t)
            continue
        key = families.rec_key(r)
        f = fired_ev.get(key)
        h = scoring.exception_hash(r)
        if f and h and r["status"] in ("not_applicable", "rejected") and h != scoring.evidence_hash(f.get("evidence")):
            rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": {
                "status": "proposed", "evidence": f.get("evidence"), "reraised_at": t, "reraised_from": r["status"],
                "reraised_note": "The evidence changed since this was marked, so it is open again.", "exception": None}})
            r["status"] = "proposed"
            reraised += 1
    # Pages this crawl fetched; above the page cap the crawl samples a different slice each week (ENG-20),
    # so a rec on a page outside this week's slice says nothing about whether it was fixed.
    sampled = bool((c.get("discovery") or {}).get("sampled"))
    crawled_norm = {_norm(u) for p in pages for u in (p.get("url"), p.get("final_url")) if u}
    page_by_norm = {}
    for p in pages:
        for u in (p.get("url"), p.get("final_url")):
            if u:
                page_by_norm.setdefault(_norm(u), p)

    def checkable(r: dict) -> bool:
        """Did this crawl check the rec's rule on its page? Only then may its status move."""
        if sampled and r.get("url") and _norm(r["url"]) not in crawled_norm:
            return False
        if r.get("members"):  # a merged rec (G05) moves only when the crawl checked every rule it covers
            return all(checkable({**r, "members": None, "rule_id": m.get("rule_id"), "rule_family": m.get("rule_family")})
                       for m in r["members"])
        rid = r.get("rule_id") or ""
        if r.get("rule_family") or rid.split(".")[0] in family_names:
            return families.can_resolve(r, fam)  # a family rec: only when its family ran fine and checked that rule
        prefix = rid.split(".")[0] + "."
        if prefix in DATA_PREFIXES and prefix not in checked:
            return False  # that data did not come in this run, so it says nothing about the fix
        if rid in unchecked_rules:
            return False
        return not rid.startswith("target.")  # target recs are made and resolved by the geo job (target.py)

    def live_value(r: dict):
        """What the crawled page shows now in the field the rec applied (title or meta description)."""
        fld = (r.get("apply") or {}).get("field") or r.get("copy_kind")
        p = page_by_norm.get(_norm(r.get("url")))
        if not p or fld not in ("seo_title", "seo_description"):
            return None
        return p.get("title") if fld == "seo_title" else p.get("meta_description")

    crawl_start = _aware(c.get("started_at")) or t
    if c["status"] == "ok":
        for r in existing_all:
            st = r["status"]
            if st not in ("proposed", "approved", "applied", "applied_not_fixed") or not checkable(r):
                continue
            keys = rec_merge.keys_of(r)
            fires = any(k in fired for k in keys)
            key = next((k for k in keys if k in fired_ev), keys[0])
            if st in ("proposed", "approved") and not fires:
                # An approved rec that no longer fires was fixed another way: the plugin no longer applies it.
                rc.update_one({"_id": r["_id"], "status": st}, {"$set": {"status": "resolved", "resolved_at": t, "resolved_by_crawl": str(crawl_id),
                                                                          "resolved_from": st}})
                r["status"] = "resolved"
                resolved += 1
            elif st in ("applied", "applied_not_fixed") and not fires:
                rc.update_one({"_id": r["_id"], "status": st}, {"$set": {"status": "verified", "verified_at": t, "verified_by_crawl": str(crawl_id),
                                                                          "live_value": live_value(r), "reraised_note": None}})
                r["status"] = "verified"
                verified += 1
            elif st == "applied" and (_aware(r.get("applied_at")) or crawl_start) <= crawl_start - APPLY_GRACE:
                f = fired_ev.get(key) or {}
                rc.update_one({"_id": r["_id"], "status": "applied"}, {"$set": {
                    "status": "applied_not_fixed", "not_fixed_at": t, "not_fixed_by_crawl": str(crawl_id),
                    "applied_evidence": r.get("evidence"), "evidence": f.get("evidence") or r.get("evidence"),
                    "applied_copy": r.get("copy"), "live_value": live_value(r), "copy": None, "apply": None,
                    "reraised_note": "The change was applied, but the check still fails on the live page. New text is suggested; decide again."}})
                r.update(status="applied_not_fixed", copy=None, apply=None)
                not_fixed += 1
            elif st == "applied_not_fixed" and fired_ev.get(key) and fired_ev[key].get("evidence") != r.get("evidence"):
                rc.update_one({"_id": r["_id"], "status": st}, {"$set": {"evidence": fired_ev[key]["evidence"], "live_value": live_value(r), "updated_at": t}})
    # Open recs that fired again get this run's enrichment (query and competitor source), only where the rec had none of its own.
    by_key = {families.rec_key(f): f for f in findings if f.get("enrichment")}
    for key, r in existing.items():
        f = by_key.get(key)
        if not f or (r.get("members") and key != families.rec_key(r)):  # a merged rec takes only its own rule's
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
        if not f or r["status"] != "proposed" or r.get("members"):
            continue
        upd = {k: f.get(k) for k in ("url", "query", "prompt_id", "competitor_source", "problem", "fix", "evidence", "priority")
               if r.get(k) != f.get(k)}
        if upd:
            rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": {**upd, "ruleset_version": rv, "updated_at": t}})
    # Core rules and rule families each get their own cap, so a busy core run never hides family recs.
    new = ([f for f in core_findings if families.rec_key(f) not in existing][:300]
           + [f for f in fam["findings"] if families.rec_key(f) not in existing][:300])

    inv = inventory_map(site)
    # #9: the plugin version decides which copy kinds carry a 1-click apply (rules.APPLY_FIELDS).
    plugin_version = (site.get("meta") or {}).get("plugin_version")

    def apply_field_of(f, kind):
        if f and f.get("apply_field"):
            return f["apply_field"]
        return kind if rules.can_apply(kind, plugin_version) else None
    # CONN-06: open recs made before the WordPress page list arrived get its post id now, and title or description
    # copy gets its 1-click apply.
    linked = 0
    for r in existing_all:
        item = inv.get(_norm(r.get("url"))) if r["status"] in ("proposed", "approved", "applied_not_fixed") else None
        if not item:
            continue
        upd = {}
        if not r.get("post_id") and item.get("id"):
            upd["post_id"] = item["id"]
        if not r.get("apply") and r.get("copy") and rules.can_apply(r.get("copy_kind"), plugin_version):
            upd["apply"] = {"field": r["copy_kind"], "value": r["copy"]}
        if upd:
            rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": upd})
            r.update(upd)
            linked += 1

    def page_of(u):
        return page_by_norm.get(_norm(u)) or {}
    # Suggested copy (5.11): titles and descriptions, plus answer-first intros, FAQ blocks and link anchors.
    # Claude is paid: an item's text is cached for the month (copywriter.item_hash); a run is sized by the Claude
    # budget left and takes the findings with the most score impact first (ENG-15).
    # Titles and descriptions (G05): one text per URL and field that passes every rule firing there, shared by every
    # new rec and every open proposed rec on that page and field, so applying one never re-fires another.
    fired_by_key = {families.rec_key(f): f for f in findings}
    from .families import meta_rules as _mr
    kw_by_url, brands = {}, []
    if ctx is not None:
        try:
            kw_by_url, brands = _mr._target_keywords(ctx), _mr._brand_names(ctx)
        except Exception:  # noqa: BLE001 - copy constraints are extra; the checks still run without them
            kw_by_url, brands = {}, []
    claim_urls = {_norm(f.get("url")) for f in findings if f.get("rule_id") == "meta_rules.unsourced_claim"}
    groups: dict = {}

    def add_member(f, m):
        g = groups.setdefault((_norm(f["url"]), copywriter.copy_kind(f)), {"findings": [], "members": [], "url": f["url"]})
        g["findings"].append(f)
        g["members"].append(m)

    try:  # facts for JSON-LD and llms.txt copy (#9); without a profile those items are built from the page only, or skipped
        prof_copy = profile.latest(site_id)
    except Exception:  # noqa: BLE001
        prof_copy = None
    long_items = []
    for i, f in enumerate(new):
        if copywriter.copy_kind(f) in copywriter.LIMITS:
            add_member(f, {"key": str(i), "new": i, "copy": None, "impact": impact(f)})
        else:
            it = copywriter.build_item(str(i), f, page_of(f["url"]), pages, profile=prof_copy)
            if it:
                long_items.append({**it, "impact": impact(f)})
    rec_f: dict = {}  # rec id -> the finding its copy is written from (a merged rec: its first rule that fired)
    if c["status"] == "ok":
        for r in open_recs:
            fs = [fired_by_key[k] for k in rec_merge.keys_of(r) if k in fired_by_key]
            if r["status"] not in COPY_STATUSES or not fs:
                continue
            f = rec_f[str(r["_id"])] = fs[0]
            if copywriter.copy_kind(f) in copywriter.LIMITS:
                add_member(f, {"key": f"r{r['_id']}", "rec": r, "f": f, "copy": r.get("copy"), "impact": sum(impact(x) for x in fs)})
                for x in fs[1:]:  # the other rules of a merged rec (G05): the one text must pass them too
                    if (_norm(x["url"]), copywriter.copy_kind(x)) == (_norm(f["url"]), copywriter.copy_kind(f)):
                        groups[(_norm(f["url"]), copywriter.copy_kind(f))]["findings"].append(x)
            elif not r.get("copy"):
                it = copywriter.build_item(f"r{r['_id']}", f, page_of(f["url"]), pages, profile=prof_copy)
                if it:
                    long_items.append({**it, "impact": impact(f)})
    want, group_of, alias = [], {}, {}
    for (nu, fld), g in groups.items():
        p = page_of(g["url"])
        kws = _mr._page_keywords(p, kw_by_url) if kw_by_url else []
        miss = [m for m in g["members"] if not m.get("copy")]
        key = (miss or g["members"])[0]["key"]
        item = copywriter.build_meta_item(key, g["findings"], p, target_keyword=kws[0] if kws else None, brands=brands)
        if nu in claim_urls:
            item["no_claims"] = True
        copies = {m["copy"] for m in g["members"] if m.get("copy")}
        if not miss and len(copies) == 1 and copywriter.check(item, next(iter(copies)))[0] is not None:
            continue  # every rec on this page and field already shares one text that passes all the checks
        for m in g["members"]:
            alias[m["key"]] = key
        group_of[key] = g
        want.append({**item, "impact": sum(m["impact"] for m in g["members"])})
    want = sorted(want + long_items, key=lambda it: -it["impact"])  # stable: equal impact keeps the finding order
    kinds = {str(it["key"]): copywriter.item_kind(it) for it in want}
    # D3 (2026-12-11): a re-pull refresh writes the suggested text again too (only the prompt set is reused).
    with paid_cache.refresh_scope(refresh.since(job), paid_cache.COPY_REFRESH_KINDS) if repull else _nullcontext():
        copy, copy_at, deferred, copy_info, copy_note = monthly_copy(site_id, host, want, job, lease, allow_call=not no_paid)
    backlog_keys = copy_info.pop("backlog_keys", set())
    if copy_note:
        notes.append(copy_note)
    ms_label = paid_cache.month_label(budget.month_start())
    later = paid_cache.next_month_start().date().isoformat()
    deferred_note = f"Suggested text is written with the monthly update on {later}."
    backlog_note = "Suggested text is written in the next copy run (this run reached its size or this month's Claude budget)."

    def copy_fields(key: str) -> dict:
        key = alias.get(key, key)
        at = copy_at.get(key)
        return {"copy_written_at": at, "copy_month": budget.month_start(at) if at else None,
                "copy_note": (backlog_note if key in backlog_keys else deferred_note) if key in deferred else None}

    def rec_update(r, f, key, text, kind):
        item = inv.get(_norm(f["url"]))
        upd = {**copy_fields(key)}
        if text:
            fld = apply_field_of(f, kind)
            upd.update(copy=text, copy_kind=kind,
                       apply={"field": fld, "value": text} if (fld and item) else r.get("apply"))
            if item and not r.get("post_id"):
                upd["post_id"] = item.get("id")
        if text or upd["copy_note"] != r.get("copy_note"):
            rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": upd})
        return bool(text)

    backfilled = 0
    member_text = {}
    for key, g in group_of.items():
        text = copy.get(key)
        for m in g["members"]:
            if "new" in m:
                member_text[m["key"]] = text
            elif text and text != m.get("copy") or (not text and not m.get("copy")):
                backfilled += rec_update(m["rec"], m["f"], m["key"], text, kinds.get(key))
    rec_by_key = {f"r{x['_id']}": x for x in open_recs}
    for it in long_items:
        r = rec_by_key.get(str(it["key"]))
        if r:
            backfilled += rec_update(r, rec_f[str(r["_id"])], str(it["key"]), copy.get(str(it["key"])), kinds.get(str(it["key"])))

    docs = []
    for i, f in enumerate(new):
        item = inv.get(_norm(f["url"]))
        text = member_text.get(str(i)) if str(i) in member_text else copy.get(str(i))
        kind = kinds.get(alias.get(str(i), str(i)))
        docs.append({**copy_fields(str(i)),
            "site_id": site_id, "crawl_id": str(crawl_id), "ruleset_version": rv, "rule_id": f["rule_id"], "family": f["family"],
            "priority": f["priority"], "url": f["url"], "post_id": item.get("id") if item else None,
            "problem": f["problem"], "evidence": f["evidence"], "fix": f["fix"], "copy": text,
            "copy_kind": kind if text else None,
            "apply": {"field": apply_field_of(f, kind), "value": text} if (apply_field_of(f, kind) and text and item) else None,
            "status": "proposed", "created_at": t, "source": "engine",
            # Optional rec fields (spec 5.10); None for the core rules.
            "query": f.get("query"), "prompt_id": f.get("prompt_id"), "competitor_source": f.get("competitor_source"),
            **({"target": f["target"]} if f.get("target") else {}),
            **({"rule_family": f["rule_family"]} if f.get("rule_family") else {}),
            **({"key_ignores": list(f["key_ignores"])} if f.get("key_ignores") else {}),
            **({"enrichment": f["enrichment"]} if f.get("enrichment") else {}),
        })
    if docs:
        rc.insert_many(docs)
    # G05 (owner decision 2026-12-10): recs on one URL and field with the same proposed text become one rec.
    merge = {"groups": 0, "absorbed": 0}
    if c["status"] == "ok":
        fired_ids = {k: {**f, "_finding_id": finding_ids.get(k)} for k, f in fired_ev.items()}
        m = rec_merge.merge_site(site_id, fired=fired_ids, now=t)
        merge = {"groups": m["groups"], "absorbed": m["absorbed"]}
    # GOAL-13: every open rec carries the score part it feeds and the points one fix gains (newest weekly report);
    # recs that move no score are flagged with the reason. A failure here never stops the analysis.
    try:
        impact_stamp = scoring.stamp_recs(site_id, now=t)
    except Exception:  # noqa: BLE001
        logging.getLogger("dfve").error("score impact stamp failed: %s", traceback.format_exc())
        impact_stamp = None
        notes.append("Score points on the recommendations could not be updated this run.")
    # GOAL-07: the plugin-ready content change (answer-first, FAQ, internal links) on every open rec, from the copy
    # already written inside the monthly Claude limits. No paid call here.
    try:
        from . import content_fixes
        content_changes = content_fixes.stamp(site_id, now=t)
    except Exception as e:  # noqa: BLE001 - never fails the analysis
        content_changes = {"error": str(e)[:200]}

    # GEO and the weekly measure run next as their own job (they take longer). Queued even when the
    # crawl failed (ENG-14): the AI runs and the weekly report do not need this week's crawl.
    # A refresh passes its flags on (REF-01): the geo job re-pulls only when this job does, keeps the prompt set, and runs
    # one extra AI pass. A refused refresh queues no geo job: the weekly geo job runs as usual.
    from . import jobs
    if not no_paid:
        # REF-06: the geo job's spend joins this job's cost pull (same pull id, trigger and user).
        cost_fields = cost_events.payload_fields()
        geo_payload = dict(cost_fields)
        if rmode["refresh"]:
            geo_payload = {**cost_fields, "refresh": True, "repull": repull, "refresh_job_id": str(job["_id"]),
                           "reuse_prompt_set": rmode["reuse_prompt_set"], "refresh_role": rmode["role"],
                           "refresh_since": refresh.since(job)}
        g_job = jobs.enqueue("geo", site_id, host, payload=geo_payload, requested_by="engine",
                             reason=f"after analyze {job['_id']}" + ("" if c["status"] == "ok" else f" (crawl {c['status']})"))
        # A geo job already queued (not running) takes the refresh flags, so the refresh is not lost behind it.
        g_job = g_job or {}
        gp = g_job.get("payload") or {}
        if cost_fields and not rmode["refresh"] and not gp.get("pull_id") and g_job.get("status") == "queued":
            col("ve_jobs").update_one({"_id": g_job["_id"], "status": "queued", "payload.pull_id": {"$exists": False}},
                                      {"$set": {f"payload.{k}": v for k, v in cost_fields.items()}})
        if rmode["refresh"] and gp.get("refresh_job_id") != geo_payload["refresh_job_id"]:
            hit = col("ve_jobs").update_one({"_id": g_job["_id"], "status": "queued"},
                                            {"$set": {f"payload.{k}": v for k, v in geo_payload.items()}}).modified_count
            if not hit:  # the geo job already started: it runs without the refresh flags, so say so
                notes.append("A geo job was already running, so the refresh's AI answer pass, LLM mentions and Bing ranks "
                             "were not run again; the next geo job runs as usual.")
                if refresh_info is not None:
                    refresh_info["geo_queued"] = False
                    refresh_info["geo_running_job_id"] = str(g_job["_id"])

    return cost_events.client_safe({"crawl_id": str(crawl_id), "crawl_status": c["status"], "crawl_error": c["error"], "pages": len(ok_pages), "fetched": len(pages),
            "findings": len(findings), "new_recommendations": len(docs), "merged": merge, "score_impact": impact_stamp, "resolved": resolved, "reraised": reraised, "suggested_text": len(copy),
            "verified": verified, "applied_not_fixed": not_fixed, "linked_to_inventory": linked,
            "copy": {**copy_info, "backfilled": backfilled, "month": ms_label},
            "dataforseo": dfs, "google": gres, "data_used": {"search_console": bool(gsc_snap), "bing": bool(c["status"] == "ok" and latest_snapshot("ve_bing_snapshots", site_id)), "ga4": bool(ga4_snap), "wordpress_items": len(inv_items)}, "notes": notes, "ruleset_version": rv,
            "families": fam["status"], "family_findings": len(fam["findings"]),
            "findings_dropped_no_evidence": dropped_ev, "content_changes": content_changes, **({"refresh": refresh_info} if refresh_info is not None else {})})
