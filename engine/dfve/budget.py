"""Monthly paid-data limits per website. Same rules as src/lib/plugin/budget.js:
cap = the ve_cost_caps doc for the bare host and provider, else the provider default
(DataForSEO DEFAULT_CAP_USD, Claude the "*site*" doc else DEFAULT_CLAUDE_CAP_USD); spent = the sum of real
charges in ve_cost_ledger since the 1st of this month (UTC).

Claude (provider "anthropic", ENG-07) also has a global monthly limit across all
websites: the ve_cost_caps doc with host "*", else CLAUDE_GLOBAL_CAP_USD."""
from __future__ import annotations

import os
import re
import socket
import threading
from datetime import datetime, timedelta, timezone

from . import config
from .db import col


def bare_host(host: str) -> str:
    h = re.sub(r"^https?://", "", (host or "").strip().lower()).split("/")[0]
    return h[4:] if h.startswith("www.") else h


def month_start(now: datetime | None = None) -> datetime:
    n = now or datetime.now(timezone.utc)
    return datetime(n.year, n.month, 1, tzinfo=timezone.utc)


GLOBAL = "*"  # ve_cost_caps host of the all-sites Claude limit
SITE_DEFAULT = "*site*"  # ve_cost_caps host of the admin's per website Claude default (app: claudeCap.SITE_DEFAULT_HOST)
PROVIDER_LABEL = {"dataforseo": "DataForSEO", "anthropic": "Claude"}


def default_cap(provider: str) -> float:
    if provider == "anthropic":
        doc = col("ve_cost_caps").find_one({"host": SITE_DEFAULT, "provider": provider})
        return float(doc["cost_cap_usd"]) if doc else config.DEFAULT_CLAUDE_CAP_USD
    return config.DEFAULT_CAP_USD


def get_budget(host: str, provider: str = "dataforseo") -> dict:
    h = bare_host(host)
    cap_doc = col("ve_cost_caps").find_one({"host": h, "provider": provider})
    cap = float(cap_doc["cost_cap_usd"]) if cap_doc else default_cap(provider)
    rows = list(col("ve_cost_ledger").aggregate([
        {"$match": {"host": h, "provider": provider, "at": {"$gte": month_start()}}},
        {"$group": {"_id": None, "usd": {"$sum": "$usd"}}},
    ]))
    spent = round(rows[0]["usd"], 4) if rows else 0.0
    return {"host": h, "provider": provider, "cap": cap, "spent": spent, "left": round(cap - spent, 4)}


def get_global_budget(provider: str = "anthropic") -> dict:
    """This month's spend across every website for the provider, against the global limit."""
    cap_doc = col("ve_cost_caps").find_one({"host": GLOBAL, "provider": provider})
    cap = float(cap_doc["cost_cap_usd"]) if cap_doc else config.CLAUDE_GLOBAL_CAP_USD
    rows = list(col("ve_cost_ledger").aggregate([
        {"$match": {"provider": provider, "at": {"$gte": month_start()}}},
        {"$group": {"_id": None, "usd": {"$sum": "$usd"}}},
    ]))
    spent = round(rows[0]["usd"], 4) if rows else 0.0
    return {"host": GLOBAL, "provider": provider, "cap": cap, "spent": spent, "left": round(cap - spent, 4)}


class CapReached(Exception):
    def __init__(self, budget: dict, estimate: float):
        self.budget = budget
        self.estimate = estimate
        label = PROVIDER_LABEL.get(budget.get("provider") or "dataforseo", "paid data")
        who = "all websites" if budget.get("host") == GLOBAL else budget["host"]
        what = "call" if budget.get("provider") == "anthropic" else "pull"
        super().__init__(
            f"This month's {label} limit for {who} is reached: spent ${budget['spent']:.2f} "
            f"of ${budget['cap']:.2f}, and this {what} needs about ${estimate:.2f}."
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


# Money held for paid calls that are in flight, per (host, provider). The engine runs up to 4 calls
# at once per worker and several workers may run (ENG-22); without the hold, each call could pass
# check() before any of them is recorded and together go over the monthly cap. Holds live in Mongo
# (ve_budget_holds) so every worker process sees them; a hold whose process died expires after
# HOLD_TTL. _held mirrors this process's own holds (DataForSEO keeps the bare host as its key).
HOLDS = "ve_budget_holds"
HOLD_TTL = timedelta(minutes=30)
OWNER = f"{socket.gethostname()}:{os.getpid()}"
_held: dict = {}
_held_lock = threading.Lock()


def _key(h: str, provider: str):
    return h if provider == "dataforseo" else (h, provider)


def held_usd(match: dict, exclude=None) -> float:
    """Money held by calls in flight (every worker) that match, leaving out the hold exclude."""
    q = {**match, "expires_at": {"$gt": datetime.now(timezone.utc)}}
    if exclude is not None:
        q["_id"] = {"$ne": exclude}
    rows = list(col(HOLDS).aggregate([{"$match": q}, {"$group": {"_id": None, "usd": {"$sum": "$usd"}}}]))
    return round(rows[0]["usd"], 6) if rows else 0.0


def reserve(host: str, estimate: float, provider: str = "dataforseo") -> dict:
    """check() that also counts calls already in flight in any worker, then holds this call's estimate.
    The hold is written first and the limit checked after, so two workers reserving at once both see
    each other: at worst both are refused, never both let through. Claude calls are also held against
    the global all-sites limit."""
    h = bare_host(host)
    t = datetime.now(timezone.utc)
    with _held_lock:
        b = get_budget(host, provider)
        hid = col(HOLDS).insert_one({"host": h, "provider": provider, "usd": float(estimate), "owner": OWNER,
                                     "at": t, "expires_at": t + HOLD_TTL}).inserted_id
        try:
            held = held_usd({"host": h, "provider": provider}, exclude=hid)
            if b["spent"] + held + estimate > b["cap"]:
                raise CapReached({**b, "spent": round(b["spent"] + held, 4)}, estimate)
            if provider == "anthropic":
                g = get_global_budget(provider)
                gheld = held_usd({"provider": provider}, exclude=hid)
                if g["spent"] + gheld + estimate > g["cap"]:
                    raise CapReached({**g, "spent": round(g["spent"] + gheld, 4)}, estimate)
        except BaseException:
            col(HOLDS).delete_one({"_id": hid})
            raise
        _held[_key(h, provider)] = _held.get(_key(h, provider), 0.0) + estimate
        return b


def release(host: str, estimate: float, provider: str = "dataforseo") -> None:
    h = bare_host(host)
    k = _key(h, provider)
    with _held_lock:
        col(HOLDS).find_one_and_delete({"host": h, "provider": provider, "usd": float(estimate), "owner": OWNER},
                                       sort=[("at", 1)])
        left = _held.get(k, 0.0) - estimate
        if left > 1e-9:
            _held[k] = left
        else:
            _held.pop(k, None)
