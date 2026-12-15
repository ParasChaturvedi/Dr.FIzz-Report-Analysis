"""Client credits on the engine side (owner decision 2026-12-15). Same documents as the app (src/lib/credits/core.js):

  ve_credit_accounts { user_id, allowance_monthly, allowance_left, allowance_month, topup_left }
  ve_credit_holds    { hold_id, user_id, action, qty, credits, from_allowance, from_topup, status open|settled|released,
                       created_at, expires_at, month, site_id, host, job_id }
  ve_credit_ledger   insert only; unique (hold_id, kind)
  ve_credit_prices   { action, credits|None }

The app reserves before it queues a job and puts the hold id in payload.credit_hold_id. The worker settles the hold
when the job finishes (jobs.finish), releases it when the job fails for good (jobs.fail, jobs.reap). Settle and
release first flip the hold out of "open", so a repeat does nothing. The scheduler reserves the monthly data update
itself (reserve_scheduled_cycle) and skips the site when credits are short and CREDITS_ENFORCE=1."""
from __future__ import annotations

import os
import secrets
from datetime import datetime, timedelta, timezone

from bson import ObjectId
from pymongo import ReturnDocument
from pymongo.errors import DuplicateKeyError

from .db import col

ACCOUNTS = "ve_credit_accounts"
LEDGER = "ve_credit_ledger"
PRICES = "ve_credit_prices"
HOLDS = "ve_credit_holds"
HOLD_TTL = timedelta(hours=6)  # = core.js HOLD_TTL_MS
SCHEDULED = "plugin_scheduled_cycle"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def month_key(d: datetime | None = None) -> str:
    d = d or _now()
    return f"{d.year}-{d.month:02d}"


def enforcing() -> bool:
    return os.environ.get("CREDITS_ENFORCE", "").strip() == "1"


def hold_of(job: dict) -> str | None:
    h = (job.get("payload") or {}).get("credit_hold_id")
    return h if isinstance(h, str) and h else None


def _refund(h: dict, credits: int, now: datetime) -> dict:
    if credits <= 0:
        return {"allowance": 0, "topup": 0}
    to_a = min(credits, h.get("from_allowance") or 0) if h.get("month") == month_key(now) else 0
    to_t = min(credits - to_a, h.get("from_topup") or 0)
    if to_a or to_t:
        col(ACCOUNTS).update_one({"user_id": h["user_id"]}, {"$inc": {"allowance_left": to_a, "topup_left": to_t}, "$set": {"updated_at": now}})
    return {"allowance": to_a, "topup": to_t}


def _ledger(doc: dict) -> None:
    try:
        col(LEDGER).insert_one(doc)
    except DuplicateKeyError:
        pass


def settle(hold_id: str | None, credits: int | None = None, by: str = "engine") -> bool:
    if not hold_id:
        return False
    now = _now()
    h = col(HOLDS).find_one_and_update({"hold_id": hold_id, "status": "open"}, {"$set": {"status": "settled", "settled_at": now}},
                                       return_document=ReturnDocument.BEFORE)
    if not h:
        return False
    charge = h["credits"] if credits is None else max(0, min(h["credits"], int(credits)))
    back = _refund(h, h["credits"] - charge, now)
    _ledger({"kind": "settle", "hold_id": hold_id, "user_id": h["user_id"], "action": h.get("action"), "qty": h.get("qty"),
             "credits": charge, "refunded": h["credits"] - charge, "refund_to": back, "site_id": h.get("site_id"),
             "host": h.get("host"), "job_id": h.get("job_id"), "at": now, "by": by})
    return True


def release(hold_id: str | None, reason: str = "", by: str = "engine") -> bool:
    if not hold_id:
        return False
    now = _now()
    h = col(HOLDS).find_one_and_update({"hold_id": hold_id, "status": "open"},
                                       {"$set": {"status": "released", "released_at": now, "release_reason": reason[:200]}},
                                       return_document=ReturnDocument.BEFORE)
    if not h:
        return False
    back = _refund(h, h["credits"], now)
    _ledger({"kind": "release", "hold_id": hold_id, "user_id": h["user_id"], "action": h.get("action"), "qty": h.get("qty"),
             "credits": h["credits"], "refund_to": back, "reason": reason[:200], "site_id": h.get("site_id"),
             "host": h.get("host"), "job_id": h.get("job_id"), "at": now, "by": by})
    return True


def sweep() -> int:
    """Release open holds past expires_at (a job that never reported back)."""
    n = 0
    for h in col(HOLDS).find({"status": "open", "expires_at": {"$lt": _now()}}, {"hold_id": 1}).limit(500):
        n += 1 if release(h["hold_id"], "expired", "sweeper") else 0
    return n


def user_for_site(site_id: str) -> str | None:
    """= src/lib/refresh/allowance.js costUserForSite: the linked account, else the admin who created the key."""
    s = col("plugin_sites").find_one({"site_id": site_id}, {"linked_user_id": 1, "key_id": 1}) or {}
    uid = s.get("linked_user_id")
    if uid:
        try:
            u = col("users").find_one({"_id": ObjectId(str(uid))}, {"_id": 1})
        except Exception:
            u = None
        u = u or col("users").find_one({"_id": str(uid)}, {"_id": 1})
        if u:
            return str(u["_id"])
    if s.get("key_id"):
        k = col("plugin_api_keys").find_one({"key_id": s["key_id"]}, {"created_by": 1}) or {}
        if k.get("created_by"):
            u = col("users").find_one({"email": str(k["created_by"]).lower()}, {"_id": 1})
            if u:
                return str(u["_id"])
    return None


def _roll(user_id: str, now: datetime) -> None:
    m = month_key(now)
    r = col(ACCOUNTS).find_one_and_update({"user_id": user_id, "allowance_month": {"$ne": m}},
                                          [{"$set": {"allowance_left": {"$ifNull": ["$allowance_monthly", 0]}, "allowance_month": m, "updated_at": now}}],
                                          return_document=ReturnDocument.AFTER)
    if r:
        col(LEDGER).insert_one({"kind": "allowance_reset", "user_id": user_id, "credits": r.get("allowance_left") or 0, "month": m, "at": now, "by": "system"})


def reserve(user_id: str | None, action: str, qty: int = 1, site_id: str | None = None, host: str | None = None,
            by: str = "engine") -> dict:
    """= core.js reserve. {ok, hold_id, credits} or {ok: False, code}; shadow mode lets a refusal through."""
    now = _now()
    q = max(1, int(qty or 1))

    def refuse(code: str) -> dict:
        if not enforcing():
            col(LEDGER).insert_one({"kind": "shadow_block", "user_id": user_id, "action": action, "qty": q, "code": code,
                                    "site_id": site_id, "host": host, "at": now, "by": by})
            return {"ok": True, "shadow": True, "hold_id": None, "credits": 0, "would_block": code}
        return {"ok": False, "code": code}

    p = col(PRICES).find_one({"action": action}) or {}
    unit = p.get("credits")
    if not isinstance(unit, (int, float)) or isinstance(unit, bool):
        return refuse("PRICE_NOT_SET")
    if not user_id:
        return refuse("NO_ACCOUNT_USER")
    need = int(unit) * q
    _roll(user_id, now)
    before = col(ACCOUNTS).find_one_and_update(
        {"user_id": user_id, "$expr": {"$gte": [{"$add": [{"$ifNull": ["$allowance_left", 0]}, {"$ifNull": ["$topup_left", 0]}]}, need]}},
        [{"$set": {
            "topup_left": {"$subtract": [{"$ifNull": ["$topup_left", 0]}, {"$max": [0, {"$subtract": [need, {"$ifNull": ["$allowance_left", 0]}]}]}]},
            "allowance_left": {"$max": [0, {"$subtract": [{"$ifNull": ["$allowance_left", 0]}, need]}]},
            "updated_at": now}}],
        return_document=ReturnDocument.BEFORE) if need > 0 else {"allowance_left": 0}
    if before is None:
        return refuse("OUT_OF_CREDITS")
    fa = min(before.get("allowance_left") or 0, need)
    hold_id = f"ch_{secrets.token_hex(12)}"
    doc = {"hold_id": hold_id, "user_id": user_id, "action": action, "qty": q, "credits": need, "from_allowance": fa,
           "from_topup": need - fa, "status": "open", "created_at": now, "expires_at": now + HOLD_TTL, "month": month_key(now),
           "site_id": site_id, "host": host, "job_id": None}
    col(HOLDS).insert_one(doc)
    col(LEDGER).insert_one({"kind": "hold", "hold_id": hold_id, "user_id": user_id, "action": action, "qty": q, "credits": need,
                            "from_allowance": fa, "from_topup": need - fa, "site_id": site_id, "host": host, "at": now, "by": by})
    return {"ok": True, "hold_id": hold_id, "credits": need}


def reserve_scheduled_cycle(site: dict) -> dict:
    """The monthly data update a scheduled analysis starts: at most one charge per website and month. Returns
    {ok, hold_id} ({ok: True, hold_id: None, already: True} when this month's cycle is already paid or held)."""
    now = _now()
    if col(HOLDS).find_one({"site_id": site["site_id"], "action": SCHEDULED, "month": month_key(now), "status": {"$in": ["open", "settled"]}}, {"_id": 1}):
        return {"ok": True, "hold_id": None, "already": True}
    return reserve(user_for_site(site["site_id"]), SCHEDULED, 1, site["site_id"], site.get("host"), "engine:scheduler")


def attach(hold_id: str | None, job_id) -> None:
    if hold_id and job_id is not None:
        col(HOLDS).update_one({"hold_id": hold_id}, {"$set": {"job_id": str(job_id)}})


PAID_CYCLE = ("plugin_scheduled_cycle", "plugin_first_pull", "plugin_refresh")


def covered(site_id: str, now: datetime | None = None) -> bool:
    """Weekly rank checks and the monthly VPS browser runs are part of the monthly data update. With
    CREDITS_ENFORCE=1 they run only when that update (scheduled cycle, first pull or a refresh) was paid or is held
    for this website this month; otherwise they are skipped and the cached data stays. Shadow mode: always True."""
    if not enforcing():
        return True
    return bool(col(HOLDS).find_one({"site_id": site_id, "action": {"$in": list(PAID_CYCLE)}, "month": month_key(now),
                                     "status": {"$in": ["open", "settled"]}}, {"_id": 1}))
