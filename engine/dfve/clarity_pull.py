"""Daily Microsoft Clarity pull. The app holds the encrypted Clarity token, so the
engine asks it (same shared secret as the Google pull). The Clarity Data Export API
is free; the app spends at most 2 of the project's 10 daily calls."""
from __future__ import annotations

from datetime import datetime, timezone

import httpx

from .db import col
from .google_pull import APP_URL, engine_secret


def connected(site_id: str) -> bool:
    return bool(col("ve_connections").find_one({"site_id": site_id, "provider": "clarity", "status": "connected"}, {"_id": 1}))


def day_start(now: datetime | None = None) -> datetime:
    n = now or datetime.now(timezone.utc)
    return n.replace(hour=0, minute=0, second=0, microsecond=0)


def pull(site_id: str) -> dict:
    if not connected(site_id):
        return {"status": "skipped", "note": "Microsoft Clarity is not connected for this site."}
    try:
        r = httpx.post(f"{APP_URL}/api/engine/clarity-pull", json={"site_id": site_id},
                       headers={"x-dfve-engine": engine_secret()}, timeout=90)
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        return {"status": "error", "note": f"Clarity pull did not run ({type(e).__name__})."}
    if r.status_code != 200:
        return {"status": "error", "note": f"Clarity pull failed: {data.get('error', r.status_code)}"}
    res = data.get("result") or {}
    return {"status": res.get("status") or "skipped", "rows": res.get("rows"), "error": res.get("error"), "note": data.get("skipped")}


def run(job: dict, lease) -> dict:
    lease.progress("clarity", "Microsoft Clarity daily pull")
    return pull(job["site_id"])
