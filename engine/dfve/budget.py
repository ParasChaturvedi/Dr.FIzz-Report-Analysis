"""DataForSEO monthly limit per website. Same rules as src/lib/plugin/budget.js:
cap = the ve_cost_caps doc for the bare host, else DEFAULT_CAP_USD; spent = the sum
of real charges in ve_cost_ledger since the 1st of this month (UTC)."""
from __future__ import annotations

import re
import threading
from datetime import datetime, timezone

from . import config
from .db import col


def bare_host(host: str) -> str:
    h = re.sub(r"^https?://", "", (host or "").strip().lower()).split("/")[0]
    return h[4:] if h.startswith("www.") else h


def month_start(now: datetime | None = None) -> datetime:
    n = now or datetime.now(timezone.utc)
    return datetime(n.year, n.month, 1, tzinfo=timezone.utc)


def get_budget(host: str, provider: str = "dataforseo") -> dict:
    h = bare_host(host)
    cap_doc = col("ve_cost_caps").find_one({"host": h, "provider": provider})
    cap = float(cap_doc["cost_cap_usd"]) if cap_doc else config.DEFAULT_CAP_USD
    rows = list(col("ve_cost_ledger").aggregate([
        {"$match": {"host": h, "provider": provider, "at": {"$gte": month_start()}}},
        {"$group": {"_id": None, "usd": {"$sum": "$usd"}}},
    ]))
    spent = round(rows[0]["usd"], 4) if rows else 0.0
    return {"host": h, "cap": cap, "spent": spent, "left": round(cap - spent, 4)}


class CapReached(Exception):
    def __init__(self, budget: dict, estimate: float):
        self.budget = budget
        self.estimate = estimate
        super().__init__(
            f"This month's DataForSEO limit for {budget['host']} is reached: spent ${budget['spent']:.2f} "
            f"of ${budget['cap']:.2f}, and this pull needs about ${estimate:.2f}."
        )


def check(host: str, estimate: float) -> dict:
    b = get_budget(host)
    if b["spent"] + estimate > b["cap"]:
        raise CapReached(b, estimate)
    return b


def record(host: str, site_id: str, usd: float, endpoint: str, job_id, provider: str = "dataforseo") -> None:
    if not usd or usd <= 0:
        return
    col("ve_cost_ledger").insert_one({
        "host": bare_host(host), "site_id": site_id, "provider": provider,
        "usd": float(usd), "endpoint": endpoint, "job_id": str(job_id) if job_id else None,
        "at": datetime.now(timezone.utc),
    })


# Money held for DataForSEO calls that are in flight in this process. The engine runs up to
# 4 calls at once; without this, each could pass check() before any of them is recorded and
# together go over the monthly cap.
_held: dict = {}
_held_lock = threading.Lock()


def reserve(host: str, estimate: float) -> dict:
    """check() that also counts calls already in flight, then holds this call's estimate."""
    h = bare_host(host)
    with _held_lock:
        b = get_budget(host)
        held = _held.get(h, 0.0)
        if b["spent"] + held + estimate > b["cap"]:
            raise CapReached({**b, "spent": round(b["spent"] + held, 4)}, estimate)
        _held[h] = held + estimate
        return b


def release(host: str, estimate: float) -> None:
    h = bare_host(host)
    with _held_lock:
        left = _held.get(h, 0.0) - estimate
        if left > 1e-9:
            _held[h] = left
        else:
            _held.pop(h, None)
