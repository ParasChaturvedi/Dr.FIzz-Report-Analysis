"""Weekly Google ranks from the Itzfizz keyword rank checker (spec decision 6:
weekly, through the existing rank checker, so DataForSEO cost stays predictable).

The rank checker is the VPS Playwright worker the Keyword-rank-checker app calls
(app/lib/RankCheck.php tryVpsWorker): POST {RANK_WORKER_URL}/rank with header
"Authorization: Bearer {RANK_WORKER_SECRET}" and JSON
{keyword, domain, country (2 letter, gl), language (hl), depth (pages: 1,2,3,5,10)}.
A 2xx answer is {ok: true, found, position, ranking_url, scanned, cached, ...};
a failure is a non 2xx answer {ok: false, code, error} with codes such as
google_blocked, google_cooldown, worker_busy, worker_error, unauthorized.

The worker searches google.com per country only, so cities in the business
profile are not used. Every keyword gets one ve_rank_checks doc per run:
{site_id, keyword, location, rank (int or None), url, checked_at,
 source: "itzfizz_rank_checker", error} plus run details. A failed or skipped
check keeps rank None and says why in error; nothing is guessed."""
from __future__ import annotations

import re
import time
from datetime import datetime, timedelta, timezone

import httpx
from pymongo import ASCENDING, DESCENDING

from . import config, profile
from .db import col

SOURCE = "itzfizz_rank_checker"
# A site is checked at most once per week; a little under 7 days so the weekly
# job is never skipped because last week's checks finished later than they started.
MIN_GAP = timedelta(days=6)
# Worker answers that mean more requests now would only hit the same wall.
STOP_CODES = {"google_blocked", "google_cooldown", "unauthorized", "worker_not_configured"}

# Country name (as the business profile and DataForSEO write it) to Google gl code.
COUNTRY_CODES = {
    "india": "in", "united states": "us", "united kingdom": "uk", "canada": "ca", "australia": "au",
    "united arab emirates": "ae", "singapore": "sg", "ireland": "ie", "new zealand": "nz", "south africa": "za",
    "germany": "de", "france": "fr", "netherlands": "nl", "spain": "es", "italy": "it", "portugal": "pt",
    "belgium": "be", "switzerland": "ch", "austria": "at", "sweden": "se", "norway": "no", "denmark": "dk",
    "finland": "fi", "poland": "pl", "saudi arabia": "sa", "qatar": "qa", "kuwait": "kw", "oman": "om",
    "bahrain": "bh", "malaysia": "my", "philippines": "ph", "indonesia": "id", "thailand": "th", "vietnam": "vn",
    "japan": "jp", "south korea": "kr", "hong kong": "hk", "pakistan": "pk", "bangladesh": "bd", "sri lanka": "lk",
    "nepal": "np", "nigeria": "ng", "kenya": "ke", "egypt": "eg", "brazil": "br", "mexico": "mx", "argentina": "ar",
    "chile": "cl", "colombia": "co", "israel": "il", "turkey": "tr",
}


def configured() -> bool:
    return bool(config.RANK_WORKER_URL and config.RANK_WORKER_SECRET)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def country_code(location: str | None) -> str | None:
    s = (location or "").strip().lower()
    if re.fullmatch(r"[a-z]{2}", s):
        return "uk" if s == "gb" else s
    return COUNTRY_CODES.get(s)


def _language(prof: dict | None) -> str:
    lc = (profile.language(prof) or "en").split("_")[0]
    return lc if re.fullmatch(r"[a-z]{2,3}(-[a-z]{2})?", lc) else "en"


def _domain(host: str) -> str:
    h = (host or "").strip().lower()
    h = re.sub(r"^[a-z]+://", "", h).split("/")[0].split(":")[0]
    return h[4:] if h.startswith("www.") else h


def targets(site_id: str) -> tuple[dict | None, list[tuple[str, str | None]]]:
    """Latest keyword set as unique (keyword, location) pairs: the main location
    first, then the other profile locations, then any other location in the set."""
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", DESCENDING)])
    if not kw:
        return None, []
    prof = profile.latest(site_id)
    order = [l["country"] for l in profile.locations(prof)]
    for l in kw.get("locations") or []:
        if l and l not in order:
            order.append(l)
    main = order[0] if order else None
    seen, pairs = set(), []
    for i in kw.get("items") or []:
        k = (i.get("keyword") or "").strip()
        if not k:
            continue
        loc = i.get("location") or main
        if (k.lower(), loc) in seen:
            continue
        seen.add((k.lower(), loc))
        pairs.append((k, loc))
    rank = {l: n for n, l in enumerate(order)}
    pairs.sort(key=lambda p: rank.get(p[1], len(order)))  # stable: keyword set order kept inside a location
    return kw, pairs


def ask(keyword: str, domain: str, gl: str, hl: str, depth: int) -> dict:
    """One call to the rank checker. Returns {ok, rank, url, scanned, cached, code, error}."""
    try:
        r = httpx.post(f"{config.RANK_WORKER_URL}/rank",
                       json={"keyword": keyword, "domain": domain, "country": gl, "language": hl, "depth": depth},
                       headers={"Authorization": f"Bearer {config.RANK_WORKER_SECRET}", "Accept": "application/json",
                                "User-Agent": "DoctorFizz-VisibilityEngine/1.0"},
                       timeout=config.RANK_TIMEOUT_SECONDS)
    except httpx.HTTPError as e:
        return {"ok": False, "code": "worker_transport_error", "error": f"The rank checker could not be reached ({type(e).__name__})."}
    try:
        data = r.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        if r.status_code in (401, 403):
            return {"ok": False, "code": "unauthorized", "error": f"The rank checker refused the engine's key (HTTP {r.status_code})."}
        return {"ok": False, "code": "worker_unreadable_response", "error": f"The rank checker returned HTTP {r.status_code} with no JSON."}
    if r.status_code < 200 or r.status_code >= 300 or not data.get("ok"):
        code = str(data.get("code") or ("unauthorized" if r.status_code == 401 else "worker_http_error"))
        return {"ok": False, "code": code, "error": str(data.get("error") or f"The rank checker returned HTTP {r.status_code}.")}
    pos = data.get("position")
    pos = int(pos) if isinstance(pos, (int, float)) and not isinstance(pos, bool) and pos >= 1 else None
    return {"ok": True, "rank": pos, "url": (data.get("ranking_url") or None) if pos else None,
            "scanned": data.get("scanned"), "cached": bool(data.get("cached")), "code": "ok", "error": None}


def check_site(site_id: str, run_id=None, progress=None, sleep=time.sleep, force: bool = False) -> dict:
    """Check the latest keyword set for one site and store ve_rank_checks.
    A retry of the same run_id resumes where it stopped."""
    if not configured():
        return {"skipped": "The rank checker is not set up on the engine (RANK_WORKER_URL and RANK_WORKER_SECRET are empty)."}
    site = col("plugin_sites").find_one({"site_id": site_id})
    if not site or not site.get("host"):
        return {"skipped": "The site was not found."}
    c = col("ve_rank_checks")
    c.create_index([("site_id", ASCENDING), ("checked_at", DESCENDING)])
    c.create_index([("site_id", ASCENDING), ("run_id", ASCENDING)])
    if not force:
        recent = c.find_one({"site_id": site_id, "checked_at": {"$gte": _now() - MIN_GAP}, "run_id": {"$ne": run_id}})
        if recent:
            return {"skipped": "Ranks were already checked this week."}
    kw, pairs = targets(site_id)
    if not pairs:
        return {"skipped": "There is no keyword set yet."}
    run_id = run_id if run_id is not None else f"manual-{int(time.time())}"
    # A retry of this run checks again what an earlier attempt had to skip.
    c.delete_many({"site_id": site_id, "run_id": run_id, "error": {"$regex": "^Not checked"}})
    done = {(d["keyword"].lower(), d.get("location")) for d in c.find({"site_id": site_id, "run_id": run_id}, {"keyword": 1, "location": 1})}
    prof = profile.latest(site_id)
    hl, domain, depth = _language(prof), _domain(site["host"]), config.RANK_DEPTH_PAGES
    cap = config.RANK_MAX_CHECKS
    stats = {"checked": 0, "ranked": 0, "errors": 0, "skipped_cap": 0, "resumed": len(done)}
    stop_reason, transport_fails, calls = None, 0, 0

    def store(k, loc, gl, rank=None, url=None, error=None, extra=None):
        c.insert_one({"site_id": site_id, "keyword": k, "location": loc, "rank": rank, "url": url, "checked_at": _now(),
                      "source": SOURCE, "error": error, "run_id": run_id, "keyword_set_version": kw.get("version"),
                      "country_code": gl, "language": hl, "depth_pages": depth, **(extra or {})})

    for n, (k, loc) in enumerate(pairs):
        if (k.lower(), loc) in done:
            continue
        gl = country_code(loc)
        if stop_reason:
            store(k, loc, gl, error=f"Not checked: {stop_reason}")
            stats["errors"] += 1
            continue
        if not loc or not gl:
            store(k, loc, gl, error="No target country in the business profile." if not loc else f"The rank checker has no Google country code for {loc}.")
            stats["errors"] += 1
            continue
        if calls >= cap:
            store(k, loc, gl, error=f"Not checked: the weekly limit of {cap} rank checks per site was reached.")
            stats["skipped_cap"] += 1
            continue
        if calls:
            sleep(config.RANK_BATCH_PAUSE_SECONDS if calls % config.RANK_BATCH_SIZE == 0 else config.RANK_PACE_SECONDS)
        if progress:
            progress("ranks", f"{n + 1} of {len(pairs)}: {k} ({loc})")
        res = ask(k, domain, gl, hl, depth)
        calls += 1
        if not res["ok"] and res["code"] in ("worker_busy", "worker_transport_error"):
            sleep(config.RANK_BATCH_PAUSE_SECONDS)  # busy or unreachable: one polite retry
            res = ask(k, domain, gl, hl, depth)
            calls += 1
        if res["ok"]:
            transport_fails = 0
            store(k, loc, gl, rank=res["rank"], url=res["url"],
                  extra={"found": res["rank"] is not None, "scanned": res["scanned"], "cached": res["cached"], "worker_code": "ok"})
            stats["checked"] += 1
            stats["ranked"] += res["rank"] is not None
            continue
        store(k, loc, gl, error=res["error"], extra={"worker_code": res["code"]})
        stats["errors"] += 1
        # Unreachable, or a proxy page instead of the worker's JSON: the worker is not answering.
        transport_fails = transport_fails + 1 if res["code"] in ("worker_transport_error", "worker_unreadable_response") else 0
        if res["code"] in STOP_CODES:
            stop_reason = f"the rank checker stopped this run ({res['code']}: {res['error']})"
        elif transport_fails >= 2:
            stop_reason = "the rank checker could not be reached."
    return {"run_id": str(run_id), "keyword_set_version": kw.get("version"), "pairs": len(pairs), "calls": calls,
            **stats, "stopped": stop_reason}


def run(job: dict, lease) -> dict:
    """The weekly "ranks" job."""
    return check_site(job["site_id"], run_id=job["_id"], progress=lease.progress,
                      force=bool((job.get("payload") or {}).get("force")))
