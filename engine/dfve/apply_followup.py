"""After-apply follow ups (spec Stage 06): the app checks that an applied title or
meta description is live on the public page right away, then again at +10 min and
+1 h, and batches sitemap resubmits to at most one per site per hour. There is no
Vercel cron, so the worker asks the app to run whatever is due (same shared secret
as the Google pull). Only called when Mongo shows something due, so it is free and
quiet when nothing was applied."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import httpx

from .db import col
from .google_pull import APP_URL, engine_secret

SITEMAP_DEBOUNCE = timedelta(hours=1)


def due(now: datetime | None = None) -> bool:
    n = now or datetime.now(timezone.utc)
    if col("ve_live_checks").find_one({"status": "pending", "next_due_at": {"$lte": n},
                                       "$or": [{"claimed_until": None}, {"claimed_until": {"$lt": n}}]}, {"_id": 1}):
        return True
    return bool(col("ve_apply_sitemap").find_one({"pending": True, "$or": [
        {"last_submit_at": None}, {"last_submit_at": {"$lte": n - SITEMAP_DEBOUNCE}}]}, {"_id": 1}))


def tick(now: datetime | None = None) -> dict:
    if not due(now):
        return {"status": "idle"}
    try:
        r = httpx.post(f"{APP_URL}/api/engine/apply-followup", json={},
                       headers={"x-dfve-engine": engine_secret()}, timeout=75)
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        return {"status": "error", "note": f"After-apply follow up did not run ({type(e).__name__})."}
    if r.status_code != 200:
        return {"status": "error", "note": f"After-apply follow up failed: {data.get('error', r.status_code)}"}
    return {"status": "ok", **(data.get("result") or {})}
