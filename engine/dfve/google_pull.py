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


def pull(site_id: str) -> dict:
    if not connected(site_id):
        return {"status": "skipped", "note": "Neither Google nor Bing Webmaster is connected for this site."}
    try:
        r = httpx.post(f"{APP_URL}/api/engine/google-pull", json={"site_id": site_id},
                       headers={"x-dfve-engine": engine_secret()}, timeout=150)
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        return {"status": "error", "note": f"Google pull did not run ({type(e).__name__})."}
    if r.status_code != 200:
        return {"status": "error", "note": f"Google pull failed: {data.get('error', r.status_code)}"}
    return {"status": "ok", **(data.get("result") or {}), "note": data.get("skipped")}
