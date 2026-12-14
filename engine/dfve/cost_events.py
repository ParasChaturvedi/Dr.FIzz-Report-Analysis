"""REF-06 cost ledger (engine side): one ve_cost_events doc per paid call, grouped by ve_cost_pulls.

    ve_cost_events {pull_id, product, trigger, user_id, user_email, user_source, site_id, host, report_id,
                    refresh_id, job_id, part, provider, endpoint, units, provider_request_id, real_cost_usd,
                    cost_source, exact, price_ref, ok, http_status, error, at, backfilled}
    ve_cost_pulls  {_id = pull_id, product, trigger, user_id, user_email, user_source, site_id, host, report_id,
                    refresh_id, job_ids[], started_at, last_event_at, closed_at, status (open | closed),
                    total_usd, inexact_usd, unknown_cost_events, events, by_provider {p: {usd, calls}},
                    by_part {part: {usd, calls, unknown_calls}}, cached_parts[], cached {part: {fetched_at, hits}}}

Who a call is paid for comes from the current cost scope (a context variable set by the worker around each
job, see worker.work_one). Python context variables are NOT inherited by ThreadPoolExecutor threads, so every
pool task that may make a paid call is wrapped with run_in_scope(): without it, the call would be recorded
against a "system" pull and its Claude spend would miss the site's caps (paid_cache.claude_create reads the
same context).

Pull ids (one pull = one event the admin sees as a row):
    payload.pull_id given by the app      used as is (first pull, refresh, admin analyze)
    refresh with no pull id               refresh:<refresh analyze job id>
    first pull with no pull id            first:<site_id>
    engine scheduled work                 sched:<site_id>:<YYYY-MM IST month>  (monthly pull + weekly passes)
    admin analyze with no pull id         admin:<job id>
    no job at all (CLI, scripts)          sys:<host>:<YYYY-MM-DD IST>, trigger system (recorded, never dropped)

User attribution (D7): payload user_id/user_email from the app; else the site's plugin_sites.linked_user_id
(a narrow read of users {_id, email}); else the plugin key's admin user (plugin_api_keys.created_by, the key
admin who issued the key). user_source says which one applied.

Costs (D8, D9): DataForSEO is the response's own cost (provider_reported, exact). Claude is provider usage
tokens (input, output, cache write, cache read, web search requests) x the published price table in
prices/anthropic.json (token_usage_x_price). A model missing from that table is recorded with real_cost_usd
None and cost_source unmetered, never a guessed number. Units-only providers (proxy, Moz, ApyHub) use
prices/units.json, which is empty until the owner sets the contract rates: their events keep the units and a
null cost ("unknown (rate not set)").

Every function here is best effort and never raises: accounting must not stop a job."""
from __future__ import annotations

import contextvars
import functools
import json
import logging
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .db import col

log = logging.getLogger("dfve")

EVENTS = "ve_cost_events"
PULLS = "ve_cost_pulls"
PRODUCT = "plugin"  # the engine only does plugin work; the report tool records from the app
TRIGGERS = ("first_pull", "refresh", "scheduled", "rerun", "admin_manual", "system")
EXACT_SOURCES = ("provider_reported", "token_usage_x_price", "free")
COST_SOURCES = EXACT_SOURCES + ("units_x_contract_rate", "bytes_x_rate", "unmetered")
IST = timezone(timedelta(hours=5, minutes=30))
PRICES_DIR = Path(__file__).resolve().parent / "prices"
STALE_AFTER = timedelta(hours=6)  # an open non-scheduled pull with no event or job this long is closed

# Claude call kinds (paid_cache.claude_create) -> ledger part.
CLAUDE_PARTS = {"copy": "claude_copy", "prompt_set": "claude_prompt_set", "narrative": "claude_narrative",
                "brand_extraction": "claude_brand_extract", "geo_answer": "claude_geo_answer"}
# DataForSEO endpoints the engine calls -> ledger part (callers may pass a more precise part).
DFS_PARTS = (
    ("dataforseo_labs/google/ranked_keywords", "ranked_keywords"),
    ("dataforseo_labs/google/keyword_ideas", "keyword_ideas"),
    ("dataforseo_labs/google/keyword_overview", "keyword_overview"),
    ("ai_optimization/llm_mentions", "llm_mentions"),
    ("serp/bing/organic", "bing_ranks"),
    ("ai_optimization/chat_gpt/", "ai_answers_chatgpt"),
    ("ai_optimization/claude/", "ai_answers_claude"),
    ("ai_optimization/gemini/", "ai_answers_gemini"),
    ("ai_optimization/perplexity/", "ai_answers_perplexity"),
    ("serp/google/ai_mode", "ai_answers_google_ai_mode"),
    ("serp/google/organic", "ai_answers_google_aio"),
)
# ve_paid_cache kinds -> ledger part, for "served from cache" markers.
CACHE_PARTS = {"dfs_keyword_ideas": "keyword_ideas", "dfs_keyword_overview": "keyword_overview", "bing_serp": "bing_ranks",
               "claude_copy": "claude_copy", "claude_copy_run": "claude_copy", "claude_prompt_set": "claude_prompt_set",
               "claude_narrative_weekly": "claude_narrative", "claude_page_narrative": "claude_narrative",
               "ranked_keywords": "ranked_keywords", "llm_mentions": "llm_mentions"}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(d):
    return d.replace(tzinfo=timezone.utc) if isinstance(d, datetime) and d.tzinfo is None else d


def ist_month(d: datetime | None = None) -> str:
    t = (_aware(d) or _now()).astimezone(IST)
    return f"{t.year:04d}-{t.month:02d}"


def ist_day(d: datetime | None = None) -> str:
    return (_aware(d) or _now()).astimezone(IST).date().isoformat()


def ist_month_start(d: datetime | None = None) -> datetime:
    """The UTC instant the IST month of d started (00:00 IST on the 1st)."""
    t = (_aware(d) or _now()).astimezone(IST)
    return datetime(t.year, t.month, 1, tzinfo=IST).astimezone(timezone.utc)


def _bare(host: str | None) -> str:
    from .budget import bare_host
    return bare_host(host or "")


# ---------------- price tables (shared with the app) ----------------

@functools.lru_cache(maxsize=None)
def load_prices(name: str) -> dict:
    """prices/<name>.json (anthropic, units, parts). The app reads the same files."""
    with open(PRICES_DIR / f"{name}.json", encoding="utf-8") as fh:
        return json.load(fh)


def anthropic_card() -> dict:
    return load_prices("anthropic")


def unit_rate(provider: str) -> tuple[float | None, str]:
    """(USD per unit or None when the owner has not set it, rate card version)."""
    u = load_prices("units")
    r = ((u.get("rates") or {}).get(provider) or {}).get("usd_per_unit")
    return (float(r) if isinstance(r, (int, float)) and not isinstance(r, bool) else None), u.get("version")


# ---------------- scope ----------------

_scope: contextvars.ContextVar = contextvars.ContextVar("dfve_cost_scope", default=None)


def current() -> dict | None:
    return _scope.get()


@contextmanager
def cost_scope(scope: dict | None):
    """Every paid call inside this block is recorded against scope["pull_id"]. The pull doc is made by its first
    event or cache marker (a job that pays for nothing and reads no paid cache leaves no empty pull behind)."""
    tok = _scope.set(dict(scope) if scope else None)
    try:
        yield scope
    finally:
        _scope.reset(tok)


def run_in_scope(fn):
    """Wrap fn for a ThreadPoolExecutor: each call runs in a copy of the context that was current when it was
    wrapped (cost scope, Claude site context, refresh scope), so pool threads record and cap like the job."""
    ctx = contextvars.copy_context()

    @functools.wraps(fn)
    def wrapped(*a, **kw):
        return ctx.copy().run(fn, *a, **kw)
    return wrapped


def system_scope(host: str | None = None, site_id: str | None = None, now: datetime | None = None) -> dict:
    h = _bare(host)
    return {"pull_id": f"sys:{h or '-'}:{ist_day(now)}", "product": PRODUCT, "trigger": "system", "user_id": None,
            "user_email": None, "user_source": None, "site_id": site_id, "host": h, "report_id": None,
            "refresh_id": None, "job_id": None}


def _user_by_id(uid):
    from bson import ObjectId
    if not uid:
        return None
    q = [uid]
    try:
        q.insert(0, ObjectId(str(uid)))
    except Exception:  # noqa: BLE001 - not an ObjectId string
        pass
    return col("users").find_one({"_id": {"$in": q}}, {"_id": 1, "email": 1})


def resolve_user(site: dict | None, payload: dict | None = None) -> dict:
    """{user_id, user_email, user_source}: payload (the app said who), else the site's linked user, else the plugin
    key's admin user (D7), else nobody. Reads only users {_id, email} and plugin_api_keys {created_by}."""
    p = payload or {}
    if p.get("user_id") or p.get("user_email"):
        return {"user_id": str(p["user_id"]) if p.get("user_id") else None,
                "user_email": (p.get("user_email") or None), "user_source": "payload"}
    try:
        site = site or {}
        if site.get("linked_user_id"):
            u = _user_by_id(site["linked_user_id"])
            return {"user_id": str(site["linked_user_id"]), "user_email": (u or {}).get("email") or site.get("linked_email"),
                    "user_source": "linked_user"}
        if site.get("key_id"):
            k = col("plugin_api_keys").find_one({"key_id": site["key_id"]}, {"created_by": 1})
            email = ((k or {}).get("created_by") or "").strip().lower()
            if email:
                u = col("users").find_one({"email": email}, {"_id": 1, "email": 1})
                return {"user_id": str(u["_id"]) if u else None, "user_email": email, "user_source": "key_admin"}
    except Exception as e:  # noqa: BLE001
        log.warning("cost user not resolved: %s", type(e).__name__)
    return {"user_id": None, "user_email": None, "user_source": None}


def trigger_for_job(job: dict) -> str:
    p = job.get("payload") or {}
    if p.get("trigger") in TRIGGERS:
        return p["trigger"]
    if p.get("refresh"):
        return "refresh"
    reason = job.get("reason") or ""
    by = job.get("requested_by") or "engine"
    if reason == "first":
        return "first_pull"
    if by == "engine":
        return "scheduled"
    if reason == "manual" or by.startswith("app:"):
        return "admin_manual"
    return "system"


def pull_for_job(job: dict, site: dict | None = None) -> dict:
    """The cost scope of one engine job (see the module doc for the pull id rules)."""
    p = job.get("payload") or {}
    site_id = job.get("site_id")
    host = _bare(job.get("host") or (site or {}).get("host"))
    trig = trigger_for_job(job)
    pid = p.get("pull_id")
    refresh_id = (str(p.get("refresh_job_id") or job.get("_id"))) if trig == "refresh" else None
    if not pid:
        if trig == "refresh":
            pid = f"refresh:{refresh_id}"
        elif trig == "first_pull":
            pid = f"first:{site_id}"
        elif trig == "scheduled":
            pid = f"sched:{site_id}:{ist_month(job.get('created_at'))}"
        elif trig == "admin_manual":
            pid = f"admin:{job.get('_id')}"
        else:
            pid = f"sys:{host or '-'}:{ist_day(job.get('created_at'))}"
    if site is None and site_id:
        try:
            site = col("plugin_sites").find_one({"site_id": site_id}, {"linked_user_id": 1, "linked_email": 1, "key_id": 1, "host": 1})
        except Exception:  # noqa: BLE001
            site = None
    return {"pull_id": str(pid), "product": PRODUCT, "trigger": trig, **resolve_user(site, p), "site_id": site_id,
            "host": host, "report_id": None, "refresh_id": refresh_id, "job_id": str(job["_id"]) if job.get("_id") is not None else None}


def payload_fields(scope: dict | None = None) -> dict:
    """What a job queued from inside this scope carries so its spend joins the same pull."""
    s = scope or current()
    if not s:
        return {}
    return {k: s.get(k) for k in ("pull_id", "trigger", "user_id", "user_email") if s.get(k) is not None}


# ---------------- pulls ----------------

_BASE = ("product", "trigger", "user_id", "user_email", "user_source", "site_id", "host", "report_id", "refresh_id")


def _upsert_pull(pull_id: str, scope: dict, update: dict, at: datetime) -> None:
    from pymongo.errors import DuplicateKeyError
    upd = dict(update)
    soi = {**{k: scope.get(k) for k in _BASE}, "started_at": at}
    for op in upd.values():  # a field set by the update must not also be in $setOnInsert
        for k in list(op):
            soi.pop(k.split(".")[0], None)
    upd["$setOnInsert"] = soi
    for _ in range(2):  # two first upserts of one id at once: the loser retries as an update
        try:
            col(PULLS).update_one({"_id": pull_id}, upd, upsert=True)
            return
        except DuplicateKeyError:
            continue


def open_pull(scope: dict, now: datetime | None = None) -> None:
    try:
        at = now or _now()
        upd = {"$set": {"status": "open", "closed_at": None, "last_seen_at": at}}
        if scope.get("job_id"):
            upd["$addToSet"] = {"job_ids": scope["job_id"]}
        _upsert_pull(scope["pull_id"], scope, upd, at)
    except Exception as e:  # noqa: BLE001
        log.warning("cost pull not opened: %s", type(e).__name__)


def close_pull(pull_id: str, now: datetime | None = None) -> bool:
    try:
        return col(PULLS).update_one({"_id": pull_id, "status": "open"},
                                     {"$set": {"status": "closed", "closed_at": now or _now()}}).modified_count == 1
    except Exception as e:  # noqa: BLE001
        log.warning("cost pull not closed: %s", type(e).__name__)
        return False


def close_if_done(pull_id: str, finished_job_id=None, now: datetime | None = None) -> bool:
    """Close a pull when no other job of it is still queued or running. Scheduled pulls span the IST month and are
    closed by close_stale() once the month is over."""
    if not pull_id or str(pull_id).startswith("sched:"):
        return False
    try:
        q = {"payload.pull_id": pull_id, "status": {"$in": ["queued", "running"]}}
        if finished_job_id is not None:
            q["_id"] = {"$ne": finished_job_id}
        if col("ve_jobs").find_one(q, {"_id": 1}):
            return False
    except Exception:  # noqa: BLE001
        return False
    return close_pull(pull_id, now)


def close_stale(now: datetime | None = None) -> int:
    """Scheduler pass: close scheduled pulls of an IST month that is over, and other pulls idle for STALE_AFTER."""
    t = now or _now()
    n = 0
    try:
        n += col(PULLS).update_many({"status": "open", "trigger": "scheduled", "started_at": {"$lt": ist_month_start(t)}},
                                    {"$set": {"status": "closed", "closed_at": t}}).modified_count
        for p in col(PULLS).find({"status": "open", "trigger": {"$ne": "scheduled"},
                                  "$and": [{"$or": [{"last_event_at": {"$lt": t - STALE_AFTER}}, {"last_event_at": None}]},
                                           {"$or": [{"last_seen_at": {"$lt": t - STALE_AFTER}}, {"last_seen_at": None}]}]},
                                 {"_id": 1}):
            if close_if_done(p["_id"], now=t):
                n += 1
    except Exception as e:  # noqa: BLE001
        log.warning("stale cost pulls not closed: %s", type(e).__name__)
    return n


# ---------------- events ----------------

def _num(x):
    return float(x) if isinstance(x, (int, float)) and not isinstance(x, bool) else None


def record_event(*, part: str, provider: str, endpoint: str | None = None, units: dict | None = None,
                 provider_request_id: str | None = None, real_cost_usd=None, cost_source: str = "unmetered",
                 ok: bool = True, http_status: int | None = None, error: str | None = None, price_ref: str | None = None,
                 host: str | None = None, site_id: str | None = None, now: datetime | None = None) -> dict | None:
    """Insert one ve_cost_events doc for the current scope (a system pull when there is none) and add it to the
    pull's totals. A provider_request_id already recorded (a retried write) is not counted twice. Never raises."""
    from pymongo.errors import DuplicateKeyError
    try:
        sc = current() or system_scope(host, site_id, now)
        at = now or _now()
        usd = _num(real_cost_usd)
        if cost_source not in COST_SOURCES:
            cost_source = "unmetered"
        if usd is None and cost_source in ("provider_reported", "token_usage_x_price", "units_x_contract_rate", "bytes_x_rate"):
            cost_source = "unmetered"
        if cost_source == "free":
            usd = 0.0
        exact = usd is not None and cost_source in EXACT_SOURCES
        doc = {"pull_id": sc["pull_id"], "product": sc.get("product") or PRODUCT, "trigger": sc.get("trigger") or "system",
               "user_id": sc.get("user_id"), "user_email": sc.get("user_email"), "user_source": sc.get("user_source"),
               "site_id": sc.get("site_id") or site_id, "host": sc.get("host") or _bare(host),
               "report_id": sc.get("report_id"), "refresh_id": sc.get("refresh_id"), "job_id": sc.get("job_id"),
               "part": part, "provider": provider, "endpoint": endpoint, "units": units or {},
               "real_cost_usd": round(usd, 6) if usd is not None else None, "cost_source": cost_source, "exact": exact,
               "price_ref": price_ref, "ok": bool(ok), "http_status": http_status, "error": (str(error)[:120] if error else None),
               "at": at, "backfilled": False}
        if provider_request_id:
            doc["provider_request_id"] = str(provider_request_id)
        try:
            doc["_id"] = col(EVENTS).insert_one(doc).inserted_id
        except DuplicateKeyError:
            return None
        inc = {"events": 1, f"by_provider.{provider}.calls": 1, f"by_part.{part}.calls": 1}
        if usd is not None:
            inc.update({"total_usd": usd, f"by_provider.{provider}.usd": usd, f"by_part.{part}.usd": usd})
            if not exact:
                inc["inexact_usd"] = usd
        else:
            inc.update({"unknown_cost_events": 1, f"by_part.{part}.unknown_calls": 1})
        upd = {"$inc": inc, "$set": {"last_event_at": at, "status": "open", "closed_at": None}}
        if sc.get("job_id"):
            upd["$addToSet"] = {"job_ids": sc["job_id"]}
        _upsert_pull(sc["pull_id"], {**sc, "site_id": doc["site_id"], "host": doc["host"]}, upd, at)
        return doc
    except Exception as e:  # noqa: BLE001
        log.warning("cost event not recorded: %s", type(e).__name__)
        return None


def mark_cached(part: str, fetched_at: datetime | None = None, now: datetime | None = None) -> None:
    """A paid part served from cache: no event (it cost nothing now), a $0 "served from cache" marker on the pull
    with the date the data was fetched. Only inside a scope (a system pull is never opened just for a marker)."""
    sc = current()
    if not sc or not part:
        return
    try:
        at = now or _now()
        add = {"cached_parts": part, **({"job_ids": sc["job_id"]} if sc.get("job_id") else {})}
        _upsert_pull(sc["pull_id"], sc, {"$addToSet": add, "$inc": {f"cached.{part}.hits": 1, f"by_part.{part}.usd": 0.0,
                                                                  f"by_part.{part}.cached_hits": 1},
                                         "$set": {f"cached.{part}.fetched_at": _aware(fetched_at), "last_seen_at": at,
                                                  "status": "open", "closed_at": None}}, at)
    except Exception as e:  # noqa: BLE001
        log.warning("cache marker not recorded: %s", type(e).__name__)


def dfs_part(endpoint: str) -> str:
    for prefix, part in DFS_PARTS:
        if prefix in (endpoint or ""):
            return part
    return "dataforseo_other"


def claude_part(kind: str) -> str:
    return CLAUDE_PARTS.get(kind) or (kind if str(kind).startswith("claude_") else "claude_other")


# ---------------- Claude ----------------

def _usage_n(usage, k):
    v = getattr(usage, k, None)
    if v is None and isinstance(usage, dict):
        v = usage.get(k)
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0


def claude_tokens(usage) -> dict:
    """Every billed usage class of one Anthropic message (kept on the event so it can be re-priced later)."""
    stu = getattr(usage, "server_tool_use", None)
    if stu is None and isinstance(usage, dict):
        stu = usage.get("server_tool_use")
    ws = 0
    if stu is not None:
        v = stu.get("web_search_requests") if isinstance(stu, dict) else getattr(stu, "web_search_requests", None)
        ws = int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0
    return {"input": _usage_n(usage, "input_tokens"), "output": _usage_n(usage, "output_tokens"),
            "cache_write": _usage_n(usage, "cache_creation_input_tokens"), "cache_read": _usage_n(usage, "cache_read_input_tokens"),
            "web_search_requests": ws}


def record_claude(msg_or_usage, model: str, kind: str, *, request_id: str | None = None, host: str | None = None,
                  site_id: str | None = None, usd: float | None = None) -> dict | None:
    """One Anthropic message as a cost event: token usage x the price table (token_usage_x_price). usd is the price
    the caller already computed with paid_cache.claude_usd; a model not in prices/anthropic.json is unmetered."""
    x = msg_or_usage
    if isinstance(x, dict) and "usage" in x:  # {"usage": ..., "id": ...} (the VPS collector's JSON)
        usage, rid = x["usage"], x.get("id")
    elif isinstance(x, dict):  # a usage dict itself
        usage, rid = x, None
    else:  # an anthropic Message
        usage, rid = getattr(x, "usage", None), getattr(x, "id", None)
    rid = request_id or rid
    known = model in (anthropic_card().get("models") or {})
    if usage is None:
        src, cost = "unmetered", None
    elif not known:
        log.warning("no price for Claude model %s: cost event recorded as unknown", model)
        src, cost = "unmetered", None
    else:
        src, cost = "token_usage_x_price", usd
        if cost is None:
            from .paid_cache import claude_usd
            cost = claude_usd(model, usage)
    return record_event(part=claude_part(kind), provider="anthropic", endpoint=f"messages:{model}",
                        units={"model": model, "tokens": claude_tokens(usage) if usage is not None else None,
                               "web_search_requests": claude_tokens(usage)["web_search_requests"] if usage is not None else 0},
                        provider_request_id=str(rid) if isinstance(rid, str) and rid else None,
                        real_cost_usd=cost, cost_source=src, price_ref=anthropic_card().get("version") if known else None,
                        host=host, site_id=site_id)


# ---------------- client-safe job results ----------------

import re as _re

# Money fields of a job result (REF-05 / REF-06: clients never see a cost). They are moved, by dotted path, into
# result["internal"], which the app sends to admins only. The weekly report ("report") is not touched.
MONEY_KEYS = frozenset({"cost_usd", "usd", "cost", "estimate", "estimate_usd", "budget", "claude_budget"})
SKIP_KEYS = frozenset({"report", "internal"})
MONEY_RX = _re.compile(r"\$\s?\d|\bUSD\s?\d")
CLIENT_LIMIT_NOTE = ("A paid data step was skipped because this month's paid data limit for this website is reached. "
                     "The current data stays.")
CLIENT_REFRESH_NOTE = ("Refresh not started: it is temporarily unavailable. Nothing paid was pulled and the current data stays.")
CLIENT_GENERIC_NOTE = "A paid data step did not run. The admin can see the details."


def client_text(text: str) -> str:
    """The client version of an engine message that names money."""
    if not isinstance(text, str) or not MONEY_RX.search(text):
        return text
    if text.startswith("Refresh not started"):
        return CLIENT_REFRESH_NOTE
    if "limit" in text:
        return CLIENT_LIMIT_NOTE
    return CLIENT_GENERIC_NOTE


def client_safe(result):
    """Job result with every money field moved into result["internal"] and every message that names an amount
    replaced by a client version (the original is kept in internal). Safe to call twice."""
    if not isinstance(result, dict):
        return result
    internal = dict(result.get("internal") or {})

    def walk(x, path):
        if isinstance(x, dict):
            out = {}
            for k, v in x.items():
                kp = f"{path}.{k}" if path else str(k)
                if k in SKIP_KEYS and not path:
                    out[k] = v
                elif k in MONEY_KEYS:
                    internal[kp] = v
                else:
                    out[k] = walk(v, kp)
            return out
        if isinstance(x, list):
            return [walk(v, f"{path}[{i}]") for i, v in enumerate(x)]
        if isinstance(x, str) and MONEY_RX.search(x):
            internal[path] = x
            return client_text(x)
        return x

    out = walk(result, "")
    if internal:
        out["internal"] = internal
    return out


# ---------------- indexes ----------------

def ensure_indexes() -> None:
    from pymongo import ASCENDING, DESCENDING
    e, p = col(EVENTS), col(PULLS)
    e.create_index([("pull_id", ASCENDING), ("at", ASCENDING)])
    e.create_index([("user_id", ASCENDING), ("at", DESCENDING)])
    e.create_index([("site_id", ASCENDING), ("at", DESCENDING)])
    e.create_index([("host", ASCENDING), ("provider", ASCENDING), ("at", DESCENDING)])
    e.create_index([("product", ASCENDING), ("at", DESCENDING)])
    try:  # retry de-duplication; a repeated id already stored would stop the index: logged, not fatal
        e.create_index([("provider", ASCENDING), ("provider_request_id", ASCENDING)], unique=True, name="uniq_provider_request",
                       partialFilterExpression={"provider_request_id": {"$type": "string"}})
    except Exception as ex:  # noqa: BLE001
        log.warning("ve_cost_events unique request id index not made: %s", str(ex)[:200])
    p.create_index([("user_id", ASCENDING), ("started_at", DESCENDING)])
    p.create_index([("site_id", ASCENDING), ("started_at", DESCENDING)])
    p.create_index([("host", ASCENDING), ("product", ASCENDING), ("started_at", DESCENDING)])
    p.create_index([("started_at", DESCENDING)])
    p.create_index([("status", ASCENDING), ("last_event_at", ASCENDING)])
