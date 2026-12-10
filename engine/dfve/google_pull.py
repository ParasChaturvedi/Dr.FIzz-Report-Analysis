"""Ask the app (which holds the Google client secret) to pull Search Console and
GA4 for a site. Auth is a shared secret kept in Mongo (ve_engine_config), so no
extra env var is needed on either side."""
from __future__ import annotations

import os
import secrets

import httpx

from .db import col

APP_URL = os.environ.get("DFVE_APP_URL", "https://app.doctorfizz.com")


def engine_secret() -> str:
    c = col("ve_engine_config")
    doc = c.find_one({"_id": "engine_secret"})
    if doc and doc.get("value"):
        return doc["value"]
    c.update_one({"_id": "engine_secret"}, {"$setOnInsert": {"value": secrets.token_hex(32)}}, upsert=True)
    return c.find_one({"_id": "engine_secret"})["value"]


def connected(site_id: str) -> bool:
    # A Google connection still choosing its Search Console / GA4 property counts when a Tag Manager container is chosen.
    return bool(col("ve_connections").find_one({"site_id": site_id, "$or": [
        {"provider": {"$in": ["google", "bing"]}, "status": "connected"},
        {"provider": "google", "status": "choose_property", "gtm.container_id": {"$nin": [None, ""]}}]}, {"_id": 1}))


def _call(path: str, body: dict, label: str) -> dict:
    """POST one engine route of the app; {status: ok|error, ...result, note}."""
    try:
        r = httpx.post(f"{APP_URL}{path}", json=body, headers={"x-dfve-engine": engine_secret()}, timeout=150)
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        return {"status": "error", "note": f"{label} pull did not run ({type(e).__name__})."}
    if r.status_code != 200:
        return {"status": "error", "note": f"{label} pull failed: {data.get('error', r.status_code)}"}
    return {"status": "ok", **(data.get("result") or {}), "note": data.get("skipped")}


def pull(site_id: str) -> dict:
    """The weekly pull inside the analysis: Search Console, GA4, Tag Manager and Bing Webmaster."""
    if not connected(site_id):
        return {"status": "skipped", "note": "Neither Google nor Bing Webmaster is connected for this site."}
    return _call("/api/engine/google-pull", {"site_id": site_id}, "Google")


# Pulls a person queued from the Sites page (B9-01): the app answers 202 with the job id and polls the job.
def google_job(job: dict, lease=None) -> dict:
    """google_pull job: Search Console, GA4 and (with a chosen container) Tag Manager, without Bing."""
    sid = job["site_id"]
    if not col("ve_connections").find_one({"site_id": sid, "provider": "google", "status": {"$in": ["connected", "choose_property"]}}, {"_id": 1}):
        return {"status": "skipped", "note": "Google is not connected for this site."}
    if lease:
        lease.progress("google", "Pulling Search Console and GA4")
    return _call("/api/engine/google-pull", {"site_id": sid, "only": "google"}, "Google")


def bing_job(job: dict, lease=None) -> dict:
    """bing_pull job: Bing Webmaster searches, crawl issues and the sitemap state."""
    sid = job["site_id"]
    if not col("ve_connections").find_one({"site_id": sid, "provider": "bing", "status": "connected"}, {"_id": 1}):
        return {"status": "skipped", "note": "Bing Webmaster is not connected for this site."}
    if lease:
        lease.progress("bing", "Pulling Bing Webmaster")
    return _call("/api/engine/bing-pull", {"site_id": sid}, "Bing")
