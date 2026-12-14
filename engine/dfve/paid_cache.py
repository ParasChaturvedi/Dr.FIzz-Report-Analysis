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
tokens x the model price below) and, with its token counts, to ve_cost_events (cost_events.py, REF-06). It is not counted in the DataForSEO cap:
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

from . import budget, cost_events
from .db import col

log = logging.getLogger("dfve")
COL = "ve_paid_cache"

# USD per million tokens and per server tool request: the shared price table prices/anthropic.json (REF-06, read by
# the app too, one table only). Opus 5.5: $4 / $20, 5 minute cache writes $5 (1.25x input), cache reads $0.20.
# Haiku 5.5 has two rate cards chosen by prompt length ("long": above over_tokens). The engine only writes 5 minute
# cache entries (cache_control ephemeral, no ttl), so cache_write is the 5 minute rate. Server tools: web search is
# $10 per 1,000 searches on top of tokens; web fetch is not metered; code execution is free with web search or fetch.
# A server tool not listed is priced at 0 with a warning.
_CARD = cost_events.anthropic_card()
CLAUDE_PRICES = _CARD["models"]
SERVER_TOOL_USD = _CARD["server_tools_usd_per_request"]
WEB_SEARCH_USD = SERVER_TOOL_USD["web_search_requests"]
# Most searches a web_search tool with no max_uses is counted for in an estimate (the API sets no limit of its own).
WEB_SEARCH_DEFAULT_MAX_USES = 10
# Paid kinds a re-pull refresh fetches again (REF-01). Owner decision D3 (2026-12-11): a refresh re-pulls ALL paid
# data, the suggested text included (COPY_REFRESH_KINDS, used by the analyze job around its copy step); only the
# prompt set (claude_prompt_set) is reused, so the AI answers stay comparable.
REFRESH_KINDS = frozenset({"dfs_keyword_ideas", "dfs_keyword_overview", "bing_serp"})
COPY_REFRESH_KINDS = frozenset({"claude_copy", "claude_copy_run"})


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


_refresh: contextvars.ContextVar = contextvars.ContextVar("dfve_refresh_scope", default=None)


@contextmanager
def refresh_scope(since: datetime, kinds=REFRESH_KINDS):
    """REF-01: inside this block a stored result of one of `kinds` fetched before `since` (the refresh job's
    created_at) counts as a miss, so get_or_fetch() pays for it again once and put() replaces the month's doc.
    A result fetched at or after `since` (by this refresh) is a hit, so each key is re-pulled at most once."""
    tok = _refresh.set({"since": _aware(since), "kinds": frozenset(kinds)})
    try:
        yield
    finally:
        _refresh.reset(tok)


def refresh_since(kind: str | None = None) -> datetime | None:
    """The refresh cut-off in force for `kind` (any kind when None), or None outside a refresh scope."""
    r = _refresh.get()
    if not r or (kind is not None and kind not in r["kinds"]):
        return None
    return r["since"]


def get(site_id: str, kind: str, input_hash: str, now: datetime | None = None) -> dict | None:
    """This month's stored result for the key, or None. Inside refresh_scope() a result of a refreshed kind that
    was fetched before the refresh started is treated as missing (it is fetched again and replaced)."""
    doc = col(COL).find_one({"site_id": site_id, "month_start": month_start(now), "kind": kind, "input_hash": input_hash,
                             "status": {"$in": ["ok", "empty"]}})
    if doc:
        doc["fetched_at"] = _aware(doc.get("fetched_at"))
        doc["month_start"] = _aware(doc.get("month_start"))
        since = refresh_since(kind)
        if since is not None and (doc["fetched_at"] is None or doc["fetched_at"] < since):
            return None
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


def update_data(site_id: str, kind: str, input_hash: str, data, now: datetime | None = None, add_cost_usd=None) -> None:
    """Replace the stored data of this month's key; add_cost_usd (a later paid top-up call) is added to its cost_usd."""
    q = {"site_id": site_id, "month_start": month_start(now), "kind": kind, "input_hash": input_hash}
    if isinstance(add_cost_usd, (int, float)) and not isinstance(add_cost_usd, bool) and add_cost_usd:
        # cost_usd may be null on the stored doc, where $inc would fail: add in a pipeline update.
        col(COL).update_one(q, [{"$set": {"data": {"$literal": data},
                                          "cost_usd": {"$add": [{"$ifNull": ["$cost_usd", 0]}, float(add_cost_usd)]}}}])
        return
    col(COL).update_one(q, {"$set": {"data": data}})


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
        cost_events.mark_cached(cost_events.CACHE_PARTS.get(kind, kind), hit.get("fetched_at"))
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


def _usage_n(usage, k):
    v = getattr(usage, k, None)
    if v is None and isinstance(usage, dict):
        v = usage.get(k)
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else 0


def _card(p: dict, prompt_tokens: float) -> dict:
    """The rate card that applies to a prompt of this many tokens (Haiku 5.5 has a long-prompt card)."""
    long = p.get("long")
    return long if long and prompt_tokens > long["over_tokens"] else p


def server_tool_usd(usage) -> float:
    """USD for usage.server_tool_use (dict or attribute form): web searches at WEB_SEARCH_USD each, web fetch 0."""
    stu = getattr(usage, "server_tool_use", None)
    if stu is None and isinstance(usage, dict):
        stu = usage.get("server_tool_use")
    if stu is None:
        return 0.0
    if isinstance(stu, dict):
        fields = dict(stu)
    else:
        fields = {k: getattr(stu, k) for k in dir(stu) if k.endswith("_requests") and not k.startswith("_")}
        extra = getattr(stu, "model_extra", None)
        if isinstance(extra, dict):
            fields.update({k: v for k, v in extra.items() if k.endswith("_requests")})
    usd = 0.0
    for k, v in fields.items():
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not v:
            continue
        if k not in SERVER_TOOL_USD:
            log.warning("no price for Claude server tool %s: counted at 0", k)
            continue
        usd += v * SERVER_TOOL_USD[k]
    return usd


def claude_usd(model: str, usage) -> float | None:
    """Real charge of one call: tokens at the model's rate card plus server tool charges (web search)."""
    if usage is None:
        return None
    p = model_price(model)
    inp, out = _usage_n(usage, "input_tokens"), _usage_n(usage, "output_tokens")
    cw, cr = _usage_n(usage, "cache_creation_input_tokens"), _usage_n(usage, "cache_read_input_tokens")
    c = _card(p, inp + cw + cr)
    usd = (inp * c["input"] + out * c["output"] + cw * c["cache_write"] + cr * c["cache_read"]) / 1e6
    return round(usd + server_tool_usd(usage), 6)


def record_claude(msg, model: str, kind: str) -> None:
    """Write one Claude call to the ledgers: ve_cost_ledger (provider anthropic, the caps read it) for the current
    site context, and ve_cost_events (REF-06) with its token usage and message id. A call made with no site context
    (a script, or a thread that lost the context) is still written: to the caps ledger with no host, so it counts
    against the global Claude limit, and as an event of a "system" pull. Never raises."""
    _CALLS[0] += 1
    try:
        c = _ctx.get() or {}
        usage = getattr(msg, "usage", None)
        usd = claude_usd(model, usage)
        if usd:
            budget.record(c.get("host") or "", c.get("site_id"), usd, f"{model}:{kind}", c.get("job_id"), provider="anthropic")
        cost_events.record_claude(msg, model, kind, usd=usd if model in CLAUDE_PRICES else None,
                                  host=c.get("host"), site_id=c.get("site_id"))
    except Exception as e:  # noqa: BLE001
        log.warning("claude cost not recorded: %s", type(e).__name__)


def _chars(x) -> int:
    if not x:
        return 0
    return len(x) if isinstance(x, str) else len(json.dumps(x, default=str, ensure_ascii=False))


def claude_estimate(model: str, kw: dict) -> float:
    """Most a call can cost: its input (about 3.5 characters a token) plus max_tokens of output, plus the most its
    server tools can charge. Input counts the messages, the system prompt and the tool definitions; system blocks
    that carry cache_control are priced at the cache write rate (the most they can cost: a write, never a read).
    A web_search tool adds max_uses (else WEB_SEARCH_DEFAULT_MAX_USES) searches at WEB_SEARCH_USD."""
    p = model_price(model)
    plain = _chars(kw.get("messages") or []) + _chars(kw.get("tools") or [])
    cached = 0
    system = kw.get("system")
    if isinstance(system, list):
        for b in system:
            if isinstance(b, dict) and b.get("cache_control"):
                cached += _chars(b.get("text") if isinstance(b.get("text"), str) else b)
            else:
                plain += _chars(b.get("text") if isinstance(b, dict) and isinstance(b.get("text"), str) else b)
    elif system:
        plain += _chars(system)
    if kw.get("cache_control"):  # top-level automatic caching: the whole prompt may be written to the cache
        cached, plain = cached + plain, 0
    c = _card(p, (plain + cached) / 3.5)
    usd = (plain / 3.5 * c["input"] + cached / 3.5 * c["cache_write"] + int(kw.get("max_tokens") or 0) * c["output"]) / 1e6
    for t in kw.get("tools") or []:
        if isinstance(t, dict) and str(t.get("type") or "").startswith("web_search"):
            usd += int(t.get("max_uses") or WEB_SEARCH_DEFAULT_MAX_USES) * WEB_SEARCH_USD
    return round(usd, 6)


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
