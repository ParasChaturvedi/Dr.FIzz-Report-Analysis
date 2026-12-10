"""Monthly cache for every paid call (owner decision 2026-12-08).

Every paid data call (DataForSEO, Anthropic Claude) is made at most once per site
per calendar month (UTC) for the same inputs. The result is stored here and read
back for the rest of the month; every reader gets its fetch date (fetched_at) and
month (month_start) so cached data is never shown as fresh.

    ve_paid_cache {site_id, host, month_start, kind, input_hash, inputs, status,
                   data, cost_usd, fetched_at, job_id, note}
    unique on (site_id, month_start, kind, input_hash)

Only "ok" and "empty" results are stored. A capped or failed call is never
cached: it cost nothing, so a later job in the same month may try again.

Claude spend is also written to ve_cost_ledger with provider "anthropic" (usage
tokens x the model price below). It is not counted in the DataForSEO cap:
budget.get_budget filters by provider. Every Claude call goes through claude_create
(ENG-07): it holds an estimate against the site's monthly Claude limit and the
global all-sites limit first, and refuses the call (budget.CapReached) when either
would be passed. A model missing from CLAUDE_PRICES is priced at the Opus rate,
with a warning, so its spend is never left out of the ledger."""
from __future__ import annotations

import contextvars
import hashlib
import json
import logging
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from . import budget
from .db import col

log = logging.getLogger("dfve")
COL = "ve_paid_cache"

# USD per million tokens (Anthropic first-party list prices, model table cached 2026-11-03). Cache writes are
# priced at 1.25x input and cache reads at 0.1x input for Haiku; Opus 5.5 cache reads are USD 0.20.
CLAUDE_PRICES = {
    "claude-opus-5-5": {"input": 4.0, "output": 20.0, "cache_write": 5.0, "cache_read": 0.20},
    "claude-haiku-5-5": {"input": 0.10, "output": 0.50, "cache_write": 0.125, "cache_read": 0.01},
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def month_start(now: datetime | None = None) -> datetime:
    return budget.month_start(now or _now())


def next_month_start(now: datetime | None = None) -> datetime:
    return (month_start(now) + timedelta(days=32)).replace(day=1)


def month_label(m: datetime | None) -> str | None:
    return f"{m.year:04d}-{m.month:02d}" if m else None


def key_hash(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, default=str, ensure_ascii=False).encode()).hexdigest()[:24]


def _aware(d):
    return d.replace(tzinfo=timezone.utc) if isinstance(d, datetime) and d.tzinfo is None else d


def get(site_id: str, kind: str, input_hash: str, now: datetime | None = None) -> dict | None:
    """This month's stored result for the key, or None."""
    doc = col(COL).find_one({"site_id": site_id, "month_start": month_start(now), "kind": kind, "input_hash": input_hash,
                             "status": {"$in": ["ok", "empty"]}})
    if doc:
        doc["fetched_at"] = _aware(doc.get("fetched_at"))
        doc["month_start"] = _aware(doc.get("month_start"))
    return doc


def put(site_id: str, host: str, kind: str, input_hash: str, *, inputs=None, status: str = "ok", data=None,
        cost_usd: float | None = None, job_id=None, note: str | None = None, now: datetime | None = None) -> dict:
    """Store (or replace) this month's result for the key. Only ok and empty are stored."""
    if status not in ("ok", "empty"):
        raise ValueError("only ok or empty results are cached")
    t = now or _now()
    q = {"site_id": site_id, "month_start": month_start(t), "kind": kind, "input_hash": input_hash}
    doc = {**q, "host": budget.bare_host(host or ""), "inputs": inputs, "status": status, "data": data, "cost_usd": cost_usd,
           "fetched_at": t, "job_id": str(job_id) if job_id else None, "note": note}
    col(COL).update_one(q, {"$set": doc}, upsert=True)
    return doc


def update_data(site_id: str, kind: str, input_hash: str, data, now: datetime | None = None) -> None:
    col(COL).update_one({"site_id": site_id, "month_start": month_start(now), "kind": kind, "input_hash": input_hash},
                        {"$set": {"data": data}})


def stamp(doc: dict | None) -> dict:
    """{cached, fetched_at, month_start, period} for a stored result."""
    if not doc:
        return {"cached": False, "fetched_at": None, "month_start": None, "period": None}
    return {"cached": True, "fetched_at": doc.get("fetched_at"), "month_start": doc.get("month_start"),
            "period": month_label(doc.get("month_start"))}


def get_or_fetch(site: dict, kind: str, inputs, fetch_fn, *, job_id=None, now: datetime | None = None) -> tuple:
    """(data, meta). On a hit returns the stored data with meta.cached True and its fetched_at.
    On a miss calls fetch_fn() -> (status, data, cost_usd); ok and empty are stored, anything
    else (capped, error) is returned without storing. Exceptions from fetch_fn are not caught."""
    h = key_hash(inputs)
    hit = get(site["site_id"], kind, h, now)
    if hit:
        return hit.get("data"), {**stamp(hit), "status": hit.get("status")}
    status, data, cost = fetch_fn()
    if status in ("ok", "empty"):
        doc = put(site["site_id"], site.get("host") or "", kind, h, inputs=inputs, status=status, data=data, cost_usd=cost,
                  job_id=job_id, now=now)
        return data, {"cached": False, "fetched_at": doc["fetched_at"], "month_start": doc["month_start"],
                      "period": month_label(doc["month_start"]), "status": status}
    return data, {"cached": False, "fetched_at": None, "month_start": None, "period": None, "status": status}


# ---------------- Claude accounting ----------------

_ctx: contextvars.ContextVar = contextvars.ContextVar("dfve_claude_ctx", default=None)
_CALLS = [0]  # Claude calls that returned in this process (each one was paid), see claude_calls()


def claude_calls() -> int:
    """How many Claude calls returned (and so were paid) in this process so far. A monthly gate compares
    it before and after a step: an answer that was paid for but could not be parsed still counts."""
    return _CALLS[0]


@contextmanager
def claude_context(site_id: str, host: str, job_id=None):
    """Who the Claude calls inside this block are paid for (site, host, job)."""
    tok = _ctx.set({"site_id": site_id, "host": host, "job_id": job_id})
    try:
        yield
    finally:
        _ctx.reset(tok)


FALLBACK_MODEL = "claude-opus-5-5"  # the dearest priced model: an unknown model is never under-counted


def model_price(model: str) -> dict:
    p = CLAUDE_PRICES.get(model)
    if p is None:
        log.warning("no price for Claude model %s: priced at the %s rate", model, FALLBACK_MODEL)
        p = CLAUDE_PRICES[FALLBACK_MODEL]
    return p


def claude_usd(model: str, usage) -> float | None:
    if usage is None:
        return None
    p = model_price(model)

    def n(k):
        v = getattr(usage, k, None)
        if v is None and isinstance(usage, dict):
            v = usage.get(k)
        return v if isinstance(v, (int, float)) else 0
    usd = (n("input_tokens") * p["input"] + n("output_tokens") * p["output"]
           + n("cache_creation_input_tokens") * p["cache_write"] + n("cache_read_input_tokens") * p["cache_read"]) / 1e6
    return round(usd, 6)


def record_claude(msg, model: str, kind: str) -> None:
    """Write one Claude call to ve_cost_ledger (provider anthropic) for the current site context.
    Never raises: accounting must not stop the job."""
    _CALLS[0] += 1
    try:
        c = _ctx.get()
        if not c:
            return
        usd = claude_usd(model, getattr(msg, "usage", None))
        if usd:
            budget.record(c["host"], c["site_id"], usd, f"{model}:{kind}", c.get("job_id"), provider="anthropic")
    except Exception as e:  # noqa: BLE001
        log.warning("claude cost not recorded: %s", type(e).__name__)


def claude_estimate(model: str, kw: dict) -> float:
    """Most a call can cost: its input (about 3.5 characters a token, system included) plus max_tokens of output."""
    p = model_price(model)
    chars = len(json.dumps(kw.get("messages") or [], default=str, ensure_ascii=False)) + \
        len(json.dumps(kw.get("system") or "", default=str, ensure_ascii=False))
    return round((chars / 3.5 * p["input"] + int(kw.get("max_tokens") or 0) * p["output"]) / 1e6, 6)


def claude_create(client, kind: str, **kw):
    """client.messages.create(**kw) inside the current site's monthly Claude limit and the global limit.
    Raises budget.CapReached (no call made, nothing paid) when the estimate does not fit; records the real
    charge afterwards. Outside a site context (no job) only the global limit applies."""
    model = kw.get("model") or ""
    est = claude_estimate(model, kw)
    c = _ctx.get()
    host = (c or {}).get("host") or ""
    if c:
        budget.reserve(host, est, provider="anthropic")
    else:
        g = budget.get_global_budget("anthropic")
        if g["spent"] + est > g["cap"]:
            raise budget.CapReached(g, est)
    try:
        msg = client.messages.create(**kw)
        record_claude(msg, model, kind)
        return msg
    finally:
        if c:
            budget.release(host, est, provider="anthropic")


def ensure_indexes() -> None:
    from pymongo import ASCENDING
    col(COL).create_index([("site_id", ASCENDING), ("month_start", ASCENDING), ("kind", ASCENDING), ("input_hash", ASCENDING)], unique=True)
