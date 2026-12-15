"""AI answer runs on the VPS browser (owner decision 2026-12-09).

The report GEO worker already runs Google AI Overviews, Gemini and Claude on the VPS
with its local Playwright collector (src/lib/seo/geo/collector.js) at no DataForSEO cost.
The engine reuses that collector through one small Node entry, scripts/geo-run-one.mjs:
one {engine, prompt, location} JSON on stdin, one JSON result line on stdout. Nothing here
drives a browser and nothing touches the report's Mongo collections or its queue.

How it is reached: on the VPS through the root socket unit dfve-geo-run.socket (one connection =
one CLI run in its own systemd service instance, so its Chrome is always stopped with it; the
engine service runs as dfve and cannot enter /opt/drfizz itself), else DFVE_VPS_RUN_CMD run directly
(local development).

Which engines run here: DFVE_VPS_ENGINES when set, else what the CLI reports
({"op": "capabilities"}), which follows the report worker's GEO_WORKER_ENGINES and adds
ChatGPT and Perplexity only when they go through the residential proxy
(GEO_LOCAL_PROXY_SERVER). Claude there is the paid Anthropic API, so it is only used when
DFVE_VPS_CLAUDE=1. Google AI Mode has no local collector, so it stays on DataForSEO.

Pacing and safety: one prompt at a time per engine (the collector's engine lock is shared
with the report worker, so the two never drive the same engine at once), at most
VPS_CONCURRENCY engines in parallel, VPS_PACE_SECONDS between two prompts on one engine,
a pause after a block and a stop for the pass after VPS_BLOCK_STOP blocks in a row. A
lock held by the report worker is retried VPS_LOCK_RETRIES times with a backoff.

Real data only: a blocked page, a captcha, a timeout, a lock that stayed busy or output
that is not the expected JSON is a FAILED run with a reason (VpsFailure), stored as such
by llm_runs.save_failed. It is never an empty answer counted as "not cited".

Try one prompt by hand (writes nothing):
    .venv/bin/python -m dfve.vps_runs capabilities
    .venv/bin/python -m dfve.vps_runs try --engine gemini --prompt "best bookkeeping software for startups" --country IN
"""
from __future__ import annotations

import json
import logging
import os
import re
import shlex
import signal
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import config, cost_events

log = logging.getLogger("dfve")

# Engines the CLI knows (Visibility Engine ids). google_ai_mode has no local collector.
SUPPORTED = ("google_aio", "gemini", "claude", "chatgpt", "perplexity")
NAMES = {"chatgpt": "ChatGPT", "claude": "Claude", "gemini": "Gemini", "perplexity": "Perplexity",
         "google_aio": "Google AI Overviews", "google_ai_mode": "Google AI Mode"}
CHAT_ENGINES = {"gemini", "chatgpt", "perplexity"}

# Error text that means the engine walled us off (stored as "blocked").
BLOCKED_RX = re.compile(r"blocked|captcha|unusual traffic|\b429\b|too many requests|verify you are human|security verification|"
                        r"make sure it'?s you|access denied", re.I)
# A short chat answer that is only an engine error stub.
ERROR_STUB_RX = re.compile(r"something went wrong|an error occurred|network error|please try again|i'?m having trouble", re.I)

_sleep = time.sleep  # tests replace it
_caps_cache: dict = {}
_CAPS_TTL = 600.0


class VpsFailure(Exception):
    """A VPS run that produced no real answer. code: lock_busy, blocked, timeout, malformed, no_session,
    login_wall, empty, engine_error, unsupported, not_configured, start_failed, collector_error,
    not_asked (the engine was stopped earlier in the pass)."""

    def __init__(self, code: str, reason: str):
        super().__init__(f"{code}: {reason}")
        self.code, self.reason = code, reason


def _redact(s) -> str:
    s = re.sub(r"(//)[^/\s:@]+:[^/\s@]+@", r"\1***@", str(s or ""))
    s = re.sub(r"(?i)(bearer\s+)\S+", r"\1***", s)
    return re.sub(r"sk-ant-[A-Za-z0-9_\-]+", "sk-ant-***", s)[:400]


def configured() -> bool:
    return bool(config.VPS_RUN_SOCKET or config.VPS_RUN_CMD)


def _deadline(timeout: float | None, payload: dict) -> tuple[float, float]:
    """(seconds the CLI may take before it stops itself, seconds the caller waits in all). The CLI is given
    its lock wait plus the per prompt limit; the caller waits a grace on top, so the CLI normally ends
    first and closes its own Chrome (a kill is only the last resort)."""
    lock_s = max(0.0, float(payload.get("lock_wait_ms") or 0) / 1000.0)
    cli_s = float(timeout or config.VPS_TIMEOUT_SECONDS) + lock_s
    return cli_s, cli_s + max(5.0, config.VPS_KILL_GRACE_SECONDS)


def _parse_stdout(stdout: str, how: str) -> dict:
    for line in reversed((stdout or "").strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                data = json.loads(line)
            except ValueError:
                continue
            if isinstance(data, dict) and "ok" in data:
                return data
    return {"ok": False, "error": f"the VPS run {how} and gave no JSON result", "error_code": "malformed"}


def _call_socket(payload: dict, cli_s: float, wait_s: float) -> dict:
    """The CLI behind the root systemd socket unit (dfve-geo-run.socket): one connection = one CLI process in
    its own service instance, whose whole cgroup (Chrome included) systemd stops when it ends or passes
    RuntimeMaxSec. Closing the connection on our timeout leaves the cleanup to that unit."""
    import socket
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(10)
        s.connect(config.VPS_RUN_SOCKET)
    except OSError as e:
        return {"ok": False, "error": f"the VPS run socket could not be reached ({type(e).__name__})", "error_code": "start_failed"}
    chunks, t0 = [], time.monotonic()
    try:
        s.sendall((json.dumps(payload) + "\n").encode())
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass  # the far end already answered and closed (ENOTCONN on macOS): its answer is still in our buffer
        while True:
            left = wait_s - (time.monotonic() - t0)
            if left <= 0:
                return {"ok": False, "error": f"no answer within {int(wait_s)} seconds", "error_code": "timeout"}
            s.settimeout(min(left, 30))
            try:
                b = s.recv(65536)
            except socket.timeout:
                continue
            if not b:
                break
            chunks.append(b)
    except OSError as e:
        return {"ok": False, "error": f"the VPS run socket failed ({type(e).__name__})", "error_code": "collector_error"}
    finally:
        try:
            s.close()
        except OSError:
            pass
    return _parse_stdout(b"".join(chunks).decode("utf-8", "replace"), "closed the connection")


def _stop_group(proc) -> None:
    """SIGTERM the CLI's process group (the CLI exits and Playwright's exit hook kills its Chrome, which
    Playwright starts in a process group of its own), then SIGKILL whatever is left of the group."""
    for sig, wait in ((signal.SIGTERM, 10), (signal.SIGKILL, 10)):
        try:
            os.killpg(proc.pid, sig)
        except (OSError, ProcessLookupError):
            if sig == signal.SIGKILL:
                try:
                    proc.kill()
                except OSError:
                    pass
        try:
            proc.communicate(timeout=wait)
            return
        except Exception:  # noqa: BLE001 - still running: next signal
            continue


def call_cli(payload: dict, timeout: float | None = None) -> dict:
    """Run the CLI once. Returns its JSON object, or {"ok": False, "error", "error_code"} for a timeout,
    a start failure or output with no JSON result line. The CLI gets a deadline (deadline_ms) and stops
    itself, closing its Chrome; past a grace the caller stops it (SIGTERM, then SIGKILL of its group)."""
    if not configured():
        return {"ok": False, "error": "no VPS run socket or command (DFVE_VPS_RUN_SOCKET / DFVE_VPS_RUN_CMD)", "error_code": "not_configured"}
    cli_s, wait_s = _deadline(timeout, payload)
    payload = {**payload, "deadline_ms": int(cli_s * 1000)}
    if config.VPS_RUN_SOCKET:
        return _call_socket(payload, cli_s, wait_s)
    try:
        proc = subprocess.Popen(shlex.split(config.VPS_RUN_CMD), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                text=True, cwd=config.VPS_RUN_CWD or None, start_new_session=True)
    except OSError as e:
        return {"ok": False, "error": f"the VPS run command could not be started ({type(e).__name__})", "error_code": "start_failed"}
    try:
        stdout, _ = proc.communicate(json.dumps(payload), timeout=wait_s)
    except subprocess.TimeoutExpired:
        _stop_group(proc)
        return {"ok": False, "error": f"no answer within {int(wait_s)} seconds", "error_code": "timeout"}
    return _parse_stdout(stdout, f"exited with code {proc.returncode}")


def capabilities(refresh: bool = False) -> dict:
    """{engines, excluded, source}: the engines this host runs. Cached for 10 minutes."""
    if config.VPS_ENGINES:
        return {"engines": [e for e in config.VPS_ENGINES if e in SUPPORTED], "excluded": {}, "source": "DFVE_VPS_ENGINES"}
    if not configured():
        return {"engines": [], "excluded": {}, "source": "not configured"}
    hit = _caps_cache.get("caps")
    if hit and not refresh and time.monotonic() - hit[0] < _CAPS_TTL:
        return hit[1]
    data = call_cli({"op": "capabilities"}, timeout=60)
    if data.get("ok") and isinstance(data.get("engines"), list):
        excluded = dict(data.get("excluded") or {})
        engines = [e for e in data["engines"] if e in SUPPORTED]
        if "claude" in engines and not config.VPS_CLAUDE:
            # The collector's Claude is the paid Anthropic API, outside the engine's ledger and caps.
            engines.remove("claude")
            excluded["claude"] = "paid Anthropic API on the VPS, outside the engine's limits: set DFVE_VPS_CLAUDE=1 to run it there"
        caps = {"engines": engines, "excluded": excluded, "source": "geo-run-one capabilities (GEO_WORKER_ENGINES)"}
        _caps_cache["caps"] = (time.monotonic(), caps)
        return caps
    # Not cached: a passing hiccup must not route a whole month to DataForSEO for 10 minutes of plans.
    caps = {"engines": [], "excluded": {}, "source": f"capabilities failed: {_redact(data.get('error'))}"}
    log.warning("VPS capabilities unavailable: %s", caps["source"])
    return caps


def vps_engines() -> list[str]:
    return capabilities()["engines"]


# ── Reading one result ───────────────────────────────────────────────────────

def _code_for_error(err: str) -> str:
    e = err.lower()
    if e.startswith("lock busy"):
        return "lock_busy"
    if e.startswith("unsupported"):
        return "unsupported"
    if BLOCKED_RX.search(e):
        return "blocked"
    if "no session for" in e:
        return "no_session"
    if "login wall" in e or "composer never became visible" in e:
        return "login_wall"
    if "timed out" in e or "timeout" in e:
        return "timeout"
    return "collector_error"


def _location(engine: str, location: dict | None, proxy: str | None, geo: dict | None = None) -> dict:
    iso = (location or {}).get("country_iso")
    geo = geo if isinstance(geo, dict) else {}
    # The collector pins every web-app engine to the site's country (locale, timezone, hl/gl and, with a
    # per-country proxy user, the proxy exit). It reports what it really did as geo_target; in_market true
    # means the request left from the target country, so the run is labelled with it. Otherwise it is not.
    if engine not in ("google_aio", "claude") and iso and geo.get("country") and geo.get("in_market") is True:
        how = (f"through the residential proxy pinned to {str(geo.get('proxy_country')).upper()}" if geo.get("egress") == "proxy"
               else f"from the VPS network, which is in {str(geo.get('host_country') or '').upper()}")
        return {"location": (location or {}).get("location_name"), "location_code": iso, "location_param": "geo_target",
                "location_note": f"asked in the web app {how}, locale {geo.get('locale')}"}
    if engine == "google_aio":
        if iso:
            return {"location": (location or {}).get("location_name"), "location_code": iso, "location_param": "gl",
                    "location_note": f"Google search with gl={iso.lower()}, asked from the VPS network"}
        return {"location": None, "location_code": None, "location_param": "gl",
                "location_note": "no target country known for this site, so Google was asked with no country"}
    if engine == "claude":
        return {"location": None, "location_code": None, "location_param": None,
                "location_note": "Anthropic API with web search has no location parameter"}
    if proxy == "residential":
        return {"location": None, "location_code": None, "location_param": "residential_proxy",
                "location_note": "asked in the web app through the residential proxy; its country is set on the proxy, not per site"}
    return {"location": None, "location_code": None, "location_param": None,
            "location_note": "asked in the web app from the VPS network, not from the target country"}


def parse_result(engine: str, data, location: dict | None = None) -> dict:
    """The CLI's JSON as an llm_runs result (same keys as llm_runs.ask), or VpsFailure."""
    if not isinstance(data, dict) or "ok" not in data:
        raise VpsFailure("malformed", "the VPS run returned no JSON result object")
    if not data.get("ok"):
        code = data.get("error_code") or "collector_error"
        raise VpsFailure(code, _redact(data.get("error") or "the VPS run failed"))
    if data.get("engine") not in (None, engine):
        raise VpsFailure("malformed", f"the VPS run answered for {data.get('engine')!r}, not {engine!r}")
    err = data.get("error")
    if err:
        code = data.get("error_code") if data.get("error_code") in ("lock_busy", "unsupported") else _code_for_error(str(err))
        raise VpsFailure(code, _redact(err))
    answer = data.get("answer")
    citations = data.get("citations")
    if not isinstance(answer, str) or not isinstance(citations, list):
        raise VpsFailure("malformed", "the VPS result has no answer text or citation list")
    answer = answer.strip()
    if engine != "google_aio":
        if not answer:
            raise VpsFailure("empty", "the engine page showed no answer")
        from .ui_check import classify  # same wall patterns as the Copilot and UI spot runs
        why, code = classify(answer, None)
        if why:
            raise VpsFailure("blocked" if code == "blocked" else code, why)
        if len(answer) < 400 and ERROR_STUB_RX.search(answer):
            raise VpsFailure("engine_error", "the engine showed an error message instead of an answer")
    urls = []
    for u in citations:
        if isinstance(u, str) and u.startswith("http") and u not in urls:
            urls.append(u)
    proxy = data.get("proxy")
    is_api = engine == "claude"
    out = {
        "engine": engine, "via": "vps",
        "mode": "anthropic_api_web_search" if is_api else ("google_serp_browser" if engine == "google_aio" else "web_ui"),
        "model": data.get("model"), "answer": answer, "cited_urls": urls[:50], "cited_names": [],
        # google_aio: an empty answer is Google showing no AI Overview for the query (a real result, not a failure).
        "has_answer": bool(answer), "cost_usd": None, "fan_out_queries": [],
        "session_mode": data.get("session_mode") or ("api_logged_out" if is_api else "unknown"),
        "proxy": proxy, "language_code": None, "parse_confidence": data.get("parse_confidence"),
        "source": "vps_anthropic_api" if is_api else "vps_browser",
        **_location(engine, location, proxy, data.get("geo_target")),
    }
    if is_api:
        out.update(web_search=True if urls else None, web_search_requested=True,
                   web_search_evidence="search result URLs in the answer" if urls else "web search tool requested, no source URLs returned")
    elif engine == "google_aio":
        out.update(web_search=None, web_search_requested=None, web_search_evidence="not applicable: Google AI answer on a search results page")
    else:
        out.update(web_search=None, web_search_requested=None, web_search_evidence="not reported by the web app")
    return out


def ask_vps(engine: str, prompt: str, location: dict | None = None) -> dict:
    """One prompt on one engine through the CLI. Returns an llm_runs result or raises VpsFailure."""
    payload = {"engine": engine, "prompt": prompt,
               "location": {"country_iso": (location or {}).get("country_iso"), "location_name": (location or {}).get("location_name")},
               "lock_wait_ms": int(config.VPS_LOCK_WAIT_SECONDS * 1000)}
    data = call_cli(payload)
    usd = record_claude_usage(engine, data)
    record_proxy_bytes(engine, data)
    r = parse_result(engine, data, location)
    if usd is not None:
        r["cost_usd"] = usd
    return r


def record_claude_usage(engine: str, data) -> float | None:
    """REF-06: the VPS Claude engine calls the Anthropic API (paid). When the CLI result carries the message usage
    (usage, model, request_id: printed by scripts/geo-run-one.mjs), it is written to ve_cost_ledger (the Claude caps)
    and ve_cost_events (part claude_geo_answer, token usage x price). A run that reached the API but reported no usage
    is still recorded, with an unknown cost, so the spend is visible and never guessed. Returns the USD when known.
    Never raises."""
    if engine != "claude" or not isinstance(data, dict):
        return None
    usage = data.get("usage")
    if not usage and not data.get("ok"):
        return None  # the run never reached the API (lock busy, bad input): nothing was paid
    try:
        from . import budget, paid_cache
        model = str(data.get("model") or "")
        c = paid_cache._ctx.get() or {}
        if not usage:
            cost_events.record_event(part="claude_geo_answer", provider="anthropic", endpoint=f"messages:{model or 'unknown'}",
                                     units={"model": model or None, "tokens": None, "source": "vps"}, real_cost_usd=None,
                                     cost_source="unmetered", error="usage_not_reported", host=c.get("host"), site_id=c.get("site_id"))
            return None
        usd = paid_cache.claude_usd(model, usage)
        if usd:
            budget.record(c.get("host") or "", c.get("site_id"), usd, f"{model}:geo_answer_vps", c.get("job_id"), provider="anthropic")
        cost_events.record_claude({"usage": usage, "id": data.get("request_id")}, model, "geo_answer", usd=usd,
                                  host=c.get("host"), site_id=c.get("site_id"))
        return usd if model in paid_cache.CLAUDE_PRICES else None
    except Exception as e:  # noqa: BLE001
        log.warning("VPS Claude cost not recorded: %s", type(e).__name__)
        return None


def record_proxy_bytes(engine: str, data) -> dict | None:
    """REF-06: a browser engine routed through the residential proxy (billed per GB) moves bytes; the CLI prints them
    as proxy_bytes (scripts/geo-run-one.mjs, measured per finished request in Chrome). Written to ve_cost_events as
    part proxy_bandwidth, units.bytes, priced by prices/units.json proxy usd_per_unit (USD per GB) when the owner has
    set it, else cost null ("unknown"). No bytes (direct engine, API engine) writes nothing. Never raises."""
    if not isinstance(data, dict):
        return None
    b = data.get("proxy_bytes")
    if not isinstance(b, (int, float)) or isinstance(b, bool) or b <= 0:
        return None
    try:
        from . import paid_cache
        rate, version = cost_events.unit_rate("proxy")
        usd = round(b / 1e9 * rate, 6) if rate is not None else None
        c = paid_cache._ctx.get() or {}
        return cost_events.record_event(part="proxy_bandwidth", provider="proxy", endpoint=f"geo:{engine}",
                                        units={"bytes": int(b), "engine": engine, "source": "vps"}, real_cost_usd=usd,
                                        cost_source="bytes_x_rate", price_ref=version if usd is not None else None,
                                        host=c.get("host"), site_id=c.get("site_id"))
    except Exception as e:  # noqa: BLE001
        log.warning("VPS proxy bytes not recorded: %s", type(e).__name__)
        return None


# ── A pass over many prompts ─────────────────────────────────────────────────

def run_queue(items: list, location: dict | None, on_result, on_failure, progress=None) -> dict:
    """Ask every (prompt doc, engine, run number) in items on the VPS. Each engine is one sequential
    queue; up to VPS_CONCURRENCY engines run at once. on_result(item, result) stores an answer,
    on_failure(item, code, reason) stores a failed run. Returns {engine: {ok, failed, codes}}."""
    by_engine: dict = {}
    for it in items:
        by_engine.setdefault(it[1], []).append(it)
    stats = {e: {"ok": 0, "failed": 0, "codes": {}} for e in by_engine}
    done = [0]
    lock = threading.Lock()
    total = len(items)

    def tick():
        with lock:
            done[0] += 1
            n = done[0]
        if progress and (n == 1 or n % 5 == 0 or n == total):
            try:
                progress("ai_answers_vps", f"{n} of {total} VPS AI answers")
            except Exception:  # noqa: BLE001 - progress is best effort
                pass

    def fail(it, code, reason):
        st = stats[it[1]]
        st["failed"] += 1
        st["codes"][code] = st["codes"].get(code, 0) + 1
        on_failure(it, code, reason)
        tick()

    def engine_worker(engine: str):
        queue = by_engine[engine]
        blocks = 0
        for i, it in enumerate(queue):
            if i and config.VPS_PACE_SECONDS:
                _sleep(config.VPS_PACE_SECONDS)
            tries = 0
            while True:
                try:
                    r = ask_vps(engine, it[0]["prompt"], location)
                except VpsFailure as f:
                    # A busy engine lock, or a socket that refused us (its connection limit), may clear: wait and ask again.
                    if f.code in ("lock_busy", "start_failed") and tries < config.VPS_LOCK_RETRIES:
                        tries += 1
                        _sleep(config.VPS_LOCK_BACKOFF_SECONDS * tries)
                        continue
                    fail(it, f.code, f.reason)
                    if f.code == "blocked":
                        blocks += 1
                        if blocks >= config.VPS_BLOCK_STOP:
                            why = (f"not asked: {NAMES.get(engine, engine)} was blocked on the VPS {blocks} times in a row "
                                   f"earlier in this pass ({f.reason})")
                            for rest in queue[i + 1:]:
                                fail(rest, "not_asked", why)
                            return
                        _sleep(config.VPS_BLOCK_BACKOFF_SECONDS)
                    elif f.code in ("lock_busy", "unsupported", "not_configured", "start_failed", "no_session"):
                        # The same cause holds for the rest of this engine's queue: record it once per prompt, ask nothing more.
                        why = f"not asked: {f.reason}"
                        for rest in queue[i + 1:]:
                            fail(rest, f.code, why)
                        return
                    break
                except Exception as e:  # noqa: BLE001 - one bad prompt never stops the pass
                    fail(it, "collector_error", _redact(f"{type(e).__name__}: {e}"))
                    break
                blocks = 0
                try:
                    on_result(it, r)
                    stats[engine]["ok"] += 1
                except Exception as e:  # noqa: BLE001 - storing failed: say so, the answer is not counted
                    log.warning("storing VPS answer failed: %s", type(e).__name__)
                    stats[engine]["failed"] += 1
                    stats[engine]["codes"]["store_error"] = stats[engine]["codes"].get("store_error", 0) + 1
                tick()
                break

    with ThreadPoolExecutor(max_workers=max(1, min(config.VPS_CONCURRENCY, len(by_engine) or 1))) as pool:
        list(pool.map(cost_events.run_in_scope(engine_worker), list(by_engine)))
    return stats


# ── Dry run by hand ──────────────────────────────────────────────────────────

def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(prog="python -m dfve.vps_runs", description="Try the VPS AI answer runner. Writes nothing to the database.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("capabilities", help="engines this host runs and why the others do not")
    t = sub.add_parser("try", help="ask one prompt on one engine and print the parsed run")
    t.add_argument("--engine", required=True, choices=SUPPORTED)
    t.add_argument("--prompt", required=True)
    t.add_argument("--country", default=None, help="ISO 3166 alpha 2 code, e.g. IN")
    t.add_argument("--location-name", default=None)
    t.add_argument("--raw", action="store_true", help="also print the CLI's raw JSON")
    a = ap.parse_args(argv)
    if not configured():
        print(json.dumps({"ok": False, "error": "no VPS run route: /run/dfve-geo-run.sock is missing (dfve-geo-run.socket) and DFVE_VPS_RUN_CMD is not set"}))
        return 2
    if a.cmd == "capabilities":
        print(json.dumps(capabilities(refresh=True), indent=2))
        return 0
    loc = {"country_iso": (a.country or "").upper() or None, "location_name": a.location_name or a.country}
    payload = {"engine": a.engine, "prompt": a.prompt, "location": loc, "lock_wait_ms": int(config.VPS_LOCK_WAIT_SECONDS * 1000)}
    t0 = time.monotonic()
    data = call_cli(payload)
    secs = round(time.monotonic() - t0, 1)
    if a.raw:
        print(json.dumps({k: (v[:2000] if isinstance(v, str) else v) for k, v in data.items() if k != "raw_html"}, indent=2))
    try:
        r = parse_result(a.engine, data, loc)
        print(json.dumps({"status": "ok", "seconds": secs, **{k: v for k, v in r.items() if k != "answer"},
                          "answer_chars": len(r["answer"]), "answer_start": r["answer"][:600]}, indent=2, default=str))
        return 0
    except VpsFailure as f:
        print(json.dumps({"status": "failed", "seconds": secs, "engine": a.engine, "error_code": f.code, "reason": f.reason}, indent=2))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
