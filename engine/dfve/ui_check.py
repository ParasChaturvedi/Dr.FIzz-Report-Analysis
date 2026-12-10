"""6.6 Copilot runs and 6.7 monthly UI spot checks, through the VPS browser.

DataForSEO does not cover Copilot, and API answers can differ from what a person sees
in the app (spec decision 1), so these two jobs ask the real web UIs. They reuse the
GEO browser collector the team already runs on the VPS (src/lib/seo/geo/collector.js)
through scripts/dfve-ui-collect.mjs (DFVE_UI_COLLECTOR_CMD) or an HTTP service with
the same JSON contract (DFVE_UI_COLLECTOR_URL). No new browser bot lives here.

Both jobs are off unless the collector and DFVE_UI_ENGINES are set.

kind "copilot_monthly": the site's prompt set on Copilot, once per site per calendar
  month (owner decision 2026-12-08, like the API engines), stored in ve_platform_runs
  with engine "copilot", source "vps_browser", month_start, week_start (history) and
  a run_number counted within the month, so the report counts Copilot like the other
  engines from the month's cached runs. Jobs queued with the old kind
  "copilot_weekly" run as "copilot_monthly". Copilot footnote chips
  name sources by a short stem with "+N" for more; stems are mapped to domains only
  from links in the answer, never guessed, and unexpanded "+N" sources are counted.
kind "ui_spot_monthly": a small sample of prompts on the ChatGPT, Gemini, Claude and
  Perplexity web UIs, stored in ve_platform_runs with engine "<engine>_ui" and
  week_start and month_start None (a spot check is a comparison, not a measure, so it
  never enters the report's scores, share of voice or the baseline), plus one ve_ui_spot_checks
  doc per engine and month comparing the UI result with the API run for the same prompt.

A blocked page (Cloudflare or Microsoft challenge, login wall) or any collector error
is stored as an error on that run with has_answer False and an empty answer: never a
made up answer."""
from __future__ import annotations

import json
import logging
import re
import shlex
import subprocess
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser

import httpx

from . import budget, config, llm_runs, profile, ranks
from .db import col

log = logging.getLogger("dfve")

SOURCE = "vps_browser"
KINDS = ("copilot_monthly", "ui_spot_monthly")
JOB_TYPES = {"copilot_monthly": "ui_copilot", "ui_spot_monthly": "ui_spot"}
ALIASES = {"copilot_weekly": "copilot_monthly"}  # kind stored on jobs queued before 2026-12-08
SPOT_ENGINES = ("chatgpt", "gemini", "claude", "perplexity")
# How old an API run may be and still be compared with this month's UI answer.
API_MAX_AGE = timedelta(days=35)

# Text of a challenge or wall page instead of an answer. Matched only on short pages,
# so an answer that merely talks about captchas is not thrown away.
BLOCK_PATTERNS = [
    (re.compile(r"verify you are human|are you a robot|captcha|turnstile", re.I), "blocked: human verification challenge"),
    (re.compile(r"performing security verification|checking your browser|just a moment\.\.\.|ray id", re.I), "blocked: Cloudflare security check"),
    (re.compile(r"let'?s make sure it'?s you|confirm your account|unusual activity|suspicious activity", re.I), "blocked: account verification step"),
    (re.compile(r"access denied|you have been blocked|too many requests", re.I), "blocked: access denied by the engine"),
    (re.compile(r"sign in to continue|log in to continue|please sign in", re.I), "blocked: login wall"),
]
BLOCK_MAX_LEN = 1500
ERROR_CODES = [
    (re.compile(r"no session for", re.I), "no_session"),
    (re.compile(r"login wall|composer never became visible", re.I), "login_wall"),
    (re.compile(r"timed out|timeout", re.I), "timeout"),
    (re.compile(r"unsupported", re.I), "unsupported"),
]


def _now() -> datetime:
    return datetime.now(timezone.utc)


def month_key(d: datetime | None = None) -> str:
    d = d or _now()
    return f"{d.year:04d}-{d.month:02d}"


def _collector_set() -> bool:
    return bool(config.UI_COLLECTOR_CMD or config.UI_COLLECTOR_URL)


def engines_for(kind: str) -> list[str]:
    kind = ALIASES.get(kind, kind)
    if kind == "copilot_monthly":
        return ["copilot"] if "copilot" in config.UI_ENGINES else []
    return [e for e in SPOT_ENGINES if e in config.UI_ENGINES]


def enabled(kind: str) -> bool:
    kind = ALIASES.get(kind, kind)
    return kind in KINDS and _collector_set() and bool(engines_for(kind))


def period_start(kind: str, d: datetime | None = None) -> datetime:
    """Both checks run once per calendar month."""
    return budget.month_start(d or _now())


# ── Collector call ───────────────────────────────────────────────────────────

def _redact(s: str) -> str:
    """Drop credentials an error message might carry (proxy URLs, bearer tokens)."""
    s = re.sub(r"(//)[^/\s:@]+:[^/\s@]+@", r"\1***@", str(s or ""))
    return re.sub(r"(?i)(bearer\s+)\S+", r"\1***", s)[:500]


def call_collector(engine: str, prompts: list[dict], *, brand: str, country: str) -> dict:
    """One collector call for one engine. Returns the collector's JSON or {ok: False, error}."""
    body = {"engines": [engine], "prompts": [{"id": p["id"], "prompt": p["prompt"]} for p in prompts],
            "brand": brand, "country": country}
    timeout = config.UI_PROMPT_TIMEOUT_SECONDS * max(1, len(prompts)) + 120
    if config.UI_COLLECTOR_URL:
        headers = {"Accept": "application/json", "User-Agent": "DoctorFizz-VisibilityEngine/1.0"}
        if config.UI_COLLECTOR_SECRET:
            headers["Authorization"] = f"Bearer {config.UI_COLLECTOR_SECRET}"
        try:
            r = httpx.post(config.UI_COLLECTOR_URL, json=body, headers=headers, timeout=timeout)
            data = r.json()
        except (httpx.HTTPError, ValueError) as e:
            return {"ok": False, "error": f"The UI collector could not be reached ({type(e).__name__})."}
        if not isinstance(data, dict):
            return {"ok": False, "error": f"The UI collector returned HTTP {r.status_code} with no JSON object."}
        return data if r.status_code < 300 else {"ok": False, "error": _redact(data.get("error") or f"HTTP {r.status_code}")}
    try:
        p = subprocess.run(shlex.split(config.UI_COLLECTOR_CMD), input=json.dumps(body), capture_output=True, text=True,
                           timeout=timeout, cwd=config.UI_COLLECTOR_CWD or None)
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"The UI collector did not finish within {timeout} seconds."}
    except OSError as e:
        return {"ok": False, "error": f"The UI collector could not be started ({type(e).__name__})."}
    for line in reversed((p.stdout or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                data = json.loads(line)
            except ValueError:
                continue
            if isinstance(data, dict) and "ok" in data:
                return data
    return {"ok": False, "error": f"The UI collector exited with code {p.returncode} and no result."}


# ── Answer reading ───────────────────────────────────────────────────────────

def classify(answer: str, error: str | None) -> tuple[str | None, str | None]:
    """(error message, error code) for a run, or (None, None) when it is a real answer."""
    if error:
        msg = _redact(error)
        return msg, next((c for rx, c in ERROR_CODES if rx.search(msg)), "collector_error")
    text = (answer or "").strip()
    if not text:
        return "The page showed no answer.", "empty"
    if len(text) <= BLOCK_MAX_LEN:
        for rx, why in BLOCK_PATTERNS:
            if rx.search(text):
                return why, "blocked"
    return None, None


class _Chips(HTMLParser):
    """Anchors (href, text) and loose "+N" chip texts in the answer HTML."""

    def __init__(self):
        super().__init__()
        self.links, self.plus, self._a = [], 0, None

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self._a = [dict(attrs).get("href") or "", ""]

    def handle_endtag(self, tag):
        if tag == "a" and self._a is not None:
            self.links.append((self._a[0], self._a[1].strip()))
            self._a = None

    def handle_data(self, data):
        if self._a is not None:
            self._a[1] += data
            return
        m = re.fullmatch(r"\s*\+\s*(\d{1,2})\s*", data or "")
        if m:
            self.plus += int(m.group(1))


def _stem_of(label: str) -> str:
    s = re.sub(r"\+\s*\d+\s*$", "", label or "").strip().lower()
    return re.sub(r"^\d+\s*", "", s).strip()


def map_citations(raw_html: str, urls: list[str]) -> dict:
    """Copilot footnote chips show a domain stem ("clutch", "wikipedia") and "+N" for more.
    A stem gets a domain only from a link in the answer: its own href, or a cited host whose
    name starts with the stem. Stems with no such link stay unresolved (domain None)."""
    pr = _Chips()
    try:
        pr.feed(raw_html or "")
    except Exception:  # noqa: BLE001 - broken HTML: keep what was parsed
        pass
    hosts = []
    for u in list(urls or []) + [h for h, _ in pr.links]:
        h = llm_runs._host(u) if (u or "").startswith("http") else ""
        if h and h not in hosts:
            hosts.append(h)
    stems, seen = [], set()
    for href, text in pr.links:
        m = re.search(r"\+\s*(\d{1,2})\s*$", text or "")
        if m:
            pr.plus += int(m.group(1))
        stem = _stem_of(text)
        # Chips are short labels; a sentence long link only adds its host above.
        if not stem or len(stem) > 40 or len(stem.split()) > 3 or stem in seen:
            continue
        seen.add(stem)
        dom = llm_runs._host(href) if href.startswith("http") else ""
        if not dom:
            key = re.sub(r"[^a-z0-9]", "", stem)
            dom = next((h for h in hosts if key and re.sub(r"[^a-z0-9]", "", h.split(".")[0]) == key), "") or \
                next((h for h in hosts if key and re.sub(r"[^a-z0-9]", "", h).startswith(key)), "")
        stems.append({"stem": stem, "domain": dom or None})
    return {"cited_domains": sorted(hosts), "citation_stems": stems[:60], "hidden_source_count": pr.plus}


# ── Shared run storage ───────────────────────────────────────────────────────

def _site_bits(site: dict) -> dict:
    prof = profile.latest(site["site_id"])
    country = profile.main_country(prof) or (site.get("meta") or {}).get("country") or None
    gl = ranks.country_code(country) or "in"
    terms = llm_runs.brand_terms(site)
    return {"country": country, "proxy_country": "gb" if gl == "uk" else gl, "terms": terms,
            "brand_re": llm_runs.brand_regex(llm_runs.match_terms(site)),  # whole words, same terms as the API runs (ENG-02)
            "brand": (profile.names(prof) or terms or [site.get("host") or ""])[0],
            "host": budget.bare_host(site.get("host") or "")}


def _active_prompts(site_id: str) -> tuple[dict | None, list[dict]]:
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if not ps:
        return None, []
    return ps, list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps["version"]}).sort("code", 1))


def _collect(engine: str, prompts: list[dict], bits: dict) -> tuple[dict, dict]:
    """{prompt code: result} for one engine plus the engine info (session mode, proxy)."""
    req = [{"id": str(p.get("code") or p["_id"]), "prompt": p["prompt"]} for p in prompts]
    data = call_collector(engine, req, brand=bits["brand"], country=bits["proxy_country"])
    if not data.get("ok"):
        err = _redact(data.get("error") or "The UI collector failed.")
        return {r["id"]: {"error": err} for r in req}, {}
    by_id, by_text = {}, {}
    for r in data.get("results") or []:
        if (r.get("engine_key") or engine) != engine:
            continue
        if r.get("prompt_id") not in (None, ""):
            by_id.setdefault(str(r["prompt_id"]), r)
        by_text.setdefault((r.get("prompt") or "").lower(), r)
    out = {}
    for q in req:
        out[q["id"]] = by_id.get(q["id"]) or by_text.get(q["prompt"].lower()) or {"error": "The UI collector returned no result for this prompt."}
    return out, (data.get("engines") or {}).get(engine) or {}


def _build_docs(site: dict, ps: dict, prompts: list[dict], engine: str, store_engine: str, results: dict, info: dict,
                bits: dict, *, week_start, month: str | None, run_number_of, purpose: str, month_start=None) -> list[dict]:
    now = _now()
    rows = []
    for p in prompts:
        r = results.get(str(p.get("code") or p["_id"])) or {"error": "no result"}
        answer = (r.get("answer") or "") if not r.get("error") else ""
        err, code = classify(answer, r.get("error"))
        if err:
            answer = ""
        urls = [u for u in (r.get("citations") or []) if isinstance(u, str) and u.startswith("http")][:50] if not err else []
        cm = map_citations(r.get("raw_html") or "", urls) if not err else {"cited_domains": [], "citation_stems": [], "hidden_source_count": 0}
        rows.append((p, r, answer, err, code, urls, cm))
    answered = [i for i, row in enumerate(rows) if row[2]]
    got, got_status = llm_runs.extract_brands_status([rows[i][2] for i in answered])
    named = [[] for _ in rows]
    bstatus = ["no_answer" for _ in rows]
    for i, b, st in zip(answered, got, got_status):
        named[i], bstatus[i] = b, st
    comp_res = llm_runs.competitor_patterns(site)
    # The browser asks from the target country only through the residential proxy; without it
    # the answer comes from the VPS's own network, so no target location is claimed.
    via_proxy = info.get("proxy") == "residential" and bool(bits["country"])
    loc_note = None if via_proxy else ("no residential proxy, so the page was asked from the VPS network, not the target country"
                                       if bits["country"] else "no target country known for this site")
    brand_re, host = bits["brand_re"], bits["host"]
    docs = []
    for (p, r, answer, err, code, urls, cm), nm, bst in zip(rows, named, bstatus):
        domains = cm["cited_domains"]
        stem_doms = [s["domain"] for s in cm["citation_stems"] if s["domain"]]
        all_doms = sorted(set(domains) | set(stem_doms))
        has = bool(answer)
        mentioned = bool(has and brand_re and brand_re.search(answer))
        cited = bool(has and any(d == host or d.endswith("." + host) for d in all_doms))
        pos = next((i + 1 for i, b in enumerate(nm) if brand_re and brand_re.search(b)), None) if mentioned else None
        docs.append({
            "site_id": site["site_id"], "prompt_set_version": ps["version"], "prompt_id": p["_id"], "prompt_code": p.get("code"),
            "prompt": p["prompt"], "campaign": p.get("campaign"), "engine": store_engine, "mode": "web_ui", "model": None,
            "location": bits["country"] if via_proxy else None, "location_note": loc_note,
            "proxy_country": bits["proxy_country"] if via_proxy else None, "proxy": info.get("proxy"),
            "session_mode": info.get("session_mode") or "unknown",
            "captured_at": now, "week_start": week_start, "month_start": month_start, "month": month, "run_number": run_number_of(p, store_engine),
            "cited_urls": urls, "cited_domains": all_doms, "citation_stems": cm["citation_stems"],
            "hidden_source_count": cm["hidden_source_count"], "citations_complete": cm["hidden_source_count"] == 0 if has else None,
            "cited": cited, "cited_names": [], "has_answer": has, "mentioned": mentioned, "our_position": pos,
            "brands_named": nm, "brands_status": bst,
            "competitors_mentioned": [name for name, rx in comp_res if rx.search(answer)] if has else [],
            "answer": answer[:20000], "fan_out_queries": [], "cost_usd": None,
            "parse_confidence": r.get("parse_confidence") if has else None,
            "error": err, "error_code": code, "source": SOURCE, "purpose": purpose, "ui_engine": engine,
        })
    return docs


# ── 6.6 Copilot monthly ──────────────────────────────────────────────────────

def run_copilot(site: dict, progress=None) -> dict:
    site_id = site["site_id"]
    ps, prompts = _active_prompts(site_id)
    if not ps or not prompts:
        return {"status": "skipped", "note": "No prompt set yet."}
    if config.UI_COPILOT_MAX_PROMPTS:
        prompts = prompts[: config.UI_COPILOT_MAX_PROMPTS]
    ws, ms = llm_runs.week_start(), llm_runs.month_start()
    month_q = {"site_id": site_id, "engine": "copilot", **llm_runs.month_query(ms)}
    have = {}
    for r in col("ve_platform_runs").find(month_q, {"prompt": 1, "run_number": 1}):
        k = (r.get("prompt") or "").lower()
        have[k] = max(have.get(k, 0), int(r.get("run_number") or 1))
    bits = _site_bits(site)
    total, errors, info_out = 0, {}, {}
    for n in range(1, config.UI_COPILOT_RUNS + 1):
        todo = [p for p in prompts if have.get(p["prompt"].lower(), 0) < n]
        if not todo:
            continue
        if progress:
            progress("copilot", f"Copilot run {n} of {config.UI_COPILOT_RUNS}: {len(todo)} prompts")
        results, info = _collect("copilot", todo, bits)
        info_out = info or info_out
        docs = _build_docs(site, ps, todo, "copilot", "copilot", results, info, bits, week_start=ws, month=None, month_start=ms,
                           run_number_of=lambda p, e: have.get(p["prompt"].lower(), 0) + 1, purpose="monthly_run")
        for d in docs:
            have[d["prompt"].lower()] = d["run_number"]
            if d["error"]:
                errors[d["error_code"]] = errors.get(d["error_code"], 0) + 1
        if docs:
            col("ve_platform_runs").insert_many(docs)
            total += len(docs)
        # A wall on every prompt means the next pass would only hit it again.
        if docs and all(d["error"] for d in docs):
            break
    ok = col("ve_platform_runs").count_documents({**month_q, "has_answer": True})
    return {"status": "ok" if ok else ("error" if total else "ok"), "runs": total, "answered_this_month": ok, "errors": errors,
            "session_mode": info_out.get("session_mode"), "proxy": info_out.get("proxy"), "month_start": ms,
            "note": None if total else "This month's Copilot runs are already done; the reports use the runs cached in the database."}


# ── 6.7 Monthly UI spot check ────────────────────────────────────────────────

def _latest_api_run(site_id: str, prompt: str, engine: str, since: datetime) -> dict | None:
    return col("ve_platform_runs").find_one(
        {"site_id": site_id, "engine": engine, "prompt": prompt, "has_answer": True, "captured_at": {"$gte": since},
         "source": {"$ne": SOURCE}}, {"answer": 0}, sort=[("captured_at", -1)])


def _sample(site_id: str, prompts: list[dict], engines: list[str], n: int, when: datetime) -> list[dict]:
    """Prompts that have a recent API answer to compare with, rotated month by month."""
    since = when - API_MAX_AGE
    texts = set(col("ve_platform_runs").distinct("prompt", {"site_id": site_id, "engine": {"$in": engines}, "has_answer": True,
                                                             "captured_at": {"$gte": since}, "source": {"$ne": SOURCE}}))
    cands = [p for p in prompts if p["prompt"] in texts]
    if not cands:
        return []
    start = ((when.year * 12 + when.month) * n) % len(cands)
    return (cands[start:] + cands[:start])[:n]


def compare(ui: dict, api: dict | None) -> dict:
    d = {"prompt_code": ui.get("prompt_code"), "prompt": ui.get("prompt"), "ui_run_id": ui.get("_id"),
         "ui": {"has_answer": ui.get("has_answer"), "mentioned": ui.get("mentioned"), "cited": ui.get("cited"), "error": ui.get("error")}}
    if not api:
        return {**d, "status": "no_api_run", "agree": None}
    d["api_run_id"] = api["_id"]
    d["api"] = {"mentioned": bool(api.get("mentioned")), "cited": bool(api.get("cited")), "captured_at": api.get("captured_at"),
                "source": api.get("source")}
    if not ui.get("has_answer"):
        return {**d, "status": "ui_error", "agree": None}
    a, u = set(api.get("cited_domains") or []), set(ui.get("cited_domains") or [])
    diff = [k for k in ("mentioned", "cited") if bool(api.get(k)) != bool(ui.get(k))]
    return {**d, "status": "compared", "agree": not diff, "differs_on": diff,
            "shared_domains": sorted(a & u)[:20], "api_only_domains": sorted(a - u)[:20], "ui_only_domains": sorted(u - a)[:20]}


def run_spot(site: dict, progress=None) -> dict:
    site_id = site["site_id"]
    ps, prompts = _active_prompts(site_id)
    if not ps or not prompts:
        return {"status": "skipped", "note": "No prompt set yet."}
    now, month = _now(), month_key()
    engines = [e for e in engines_for("ui_spot_monthly")
               if not col("ve_ui_spot_checks").find_one({"site_id": site_id, "month": month, "engine": e, "status": {"$in": ["ok", "not_run"]}}, {"_id": 1})]
    if not engines:
        return {"status": "ok", "note": "This month's UI spot checks are already done."}
    sample = _sample(site_id, prompts, engines, config.UI_SPOT_PROMPTS, now)
    if not sample:
        return {"status": "skipped", "note": "No API answer runs in the last 35 days to compare a UI spot check with."}
    bits = _site_bits(site)
    out = {}
    for e in engines:
        base = {"site_id": site_id, "month": month, "engine": e, "ui_engine": f"{e}_ui", "prompt_set_version": ps["version"],
                "prompts": [{"code": p.get("code"), "prompt": p["prompt"]} for p in sample], "created_at": _now(), "source": SOURCE}
        if progress:
            progress("ui_spot", f"{e} web UI: {len(sample)} prompts")
        results, info = _collect(e, sample, bits)
        if all((r.get("error") or "").startswith("unsupported") for r in results.values()):
            note = (f"The VPS browser collector has no {e} web UI adapter" + (" (it asks Claude through the Anthropic API, which is not a UI check)" if e == "claude" else "") + ".")
            col("ve_ui_spot_checks").insert_one({**base, "status": "not_run", "note": note, "session_mode": None,
                                                 "api_vs_ui": {"agree": None, "disagree": None, "compared": 0, "details": []}})
            out[e] = {"status": "not_run", "note": note}
            continue
        docs = _build_docs(site, ps, sample, e, f"{e}_ui", results, info, bits, week_start=None, month=month,
                           run_number_of=lambda p, eng: col("ve_platform_runs").count_documents(
                               {"site_id": site_id, "engine": eng, "month": month, "prompt": p["prompt"]}) + 1,
                           purpose="ui_spot_check")
        if docs:
            ids = col("ve_platform_runs").insert_many(docs).inserted_ids
            for d, i in zip(docs, ids):
                d["_id"] = i
        details = [compare(d, _latest_api_run(site_id, d["prompt"], e, now - API_MAX_AGE)) for d in docs]
        agree = sum(1 for x in details if x["agree"] is True)
        disagree = sum(1 for x in details if x["agree"] is False)
        compared = agree + disagree
        status = "ok" if compared else "error"
        note = None if compared else "No UI answer could be compared: " + "; ".join(sorted({d["error"] for d in docs if d["error"]}))[:400]
        col("ve_ui_spot_checks").insert_one({**base, "status": status, "note": note, "session_mode": info.get("session_mode"),
                                             "proxy": info.get("proxy"),
                                             "api_vs_ui": {"agree": agree if compared else None, "disagree": disagree if compared else None,
                                                           "compared": compared, "details": details}})
        out[e] = {"status": status, "agree": agree, "disagree": disagree, "compared": compared}
    return {"status": "ok", "month": month, "engines": out}


# ── Entry points ─────────────────────────────────────────────────────────────

def run(site: dict, kind: str, progress=None) -> dict:
    kind = ALIASES.get(kind, kind)
    if kind not in KINDS:
        raise ValueError(f"unknown UI check kind {kind!r}")
    if not enabled(kind):
        return {"status": "skipped", "note": "The VPS browser collector is not set up for this check (DFVE_UI_COLLECTOR_CMD or DFVE_UI_COLLECTOR_URL, and DFVE_UI_ENGINES)."}
    return run_copilot(site, progress) if kind == "copilot_monthly" else run_spot(site, progress)


def _job(kind: str):
    def handler(job: dict, lease) -> dict:
        site = col("plugin_sites").find_one({"site_id": job["site_id"]})
        if not site or site.get("status") != "connected":
            return {"skipped": "The site is not connected."}
        return run(site, kind, progress=lease.progress)
    return handler


copilot_job = _job("copilot_monthly")
spot_job = _job("ui_spot_monthly")
