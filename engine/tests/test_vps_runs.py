"""VPS AI answer runs (owner decision 2026-12-09): the full prompt set on the engines the VPS browser
collector runs, DataForSEO only for the rest and sized to the money left; failed VPS runs stored as
failed with a reason, never as "not cited". The Node CLI is never started: subprocess.Popen is mocked.
DataForSEO is mocked; Mongo is the test database."""
import json
import re
import subprocess
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import budget, config, dataforseo, llm_runs, vps_runs
from dfve.db import col

SID = "engine-test-vps-runs"
HOST = "vpsruns.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {}}
COLS = ("ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles", "ve_dfs_snapshots", "ve_llm_month_plans")
MONTH = datetime(2027, 3, 1, tzinfo=timezone.utc)
WEEK1 = MONTH + timedelta(hours=9)
DASH = re.compile("[–—]")


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"host": HOST})
    wipe()
    yield
    wipe()


@pytest.fixture
def vps(monkeypatch):
    """VPS route switched on with no waiting; returns the list of sleeps asked for."""
    slept = []
    monkeypatch.setattr(config, "VPS_RUN_CMD", "node /fake/geo-run-one.mjs")
    monkeypatch.setattr(config, "VPS_RUN_SOCKET", "")
    monkeypatch.setattr(config, "VPS_ENGINES", ["google_aio", "gemini", "claude"])
    monkeypatch.setattr(config, "VPS_PACE_SECONDS", 0.0)
    monkeypatch.setattr(config, "VPS_CONCURRENCY", 2)
    monkeypatch.setattr(config, "VPS_LOCK_RETRIES", 2)
    monkeypatch.setattr(config, "VPS_LOCK_BACKOFF_SECONDS", 5.0)
    monkeypatch.setattr(config, "VPS_BLOCK_STOP", 2)
    monkeypatch.setattr(vps_runs, "_sleep", lambda s: slept.append(s))
    return slept


class FakePopen:
    """Stands in for the Node CLI. handler(payload) returns the stdout text, or raises
    subprocess.TimeoutExpired to play a wedged browser."""
    handler = None
    calls: list = []
    killed: list = []

    def __init__(self, args, **kw):
        self.args, self.kw, self.pid, self.returncode = args, kw, 4242, 0
        self._timed_out = False

    def communicate(self, input=None, timeout=None):
        if self._timed_out:
            return "", ""
        payload = json.loads(input) if input else {}
        FakePopen.calls.append(payload)
        try:
            return FakePopen.handler(payload), ""
        except subprocess.TimeoutExpired:
            self._timed_out = True
            raise

    def kill(self):
        FakePopen.killed.append(self.pid)


def _popen(monkeypatch, handler):
    FakePopen.handler, FakePopen.calls, FakePopen.killed = staticmethod(handler), [], []
    monkeypatch.setattr(vps_runs.subprocess, "Popen", FakePopen)
    monkeypatch.setattr(vps_runs.os, "killpg", lambda pid, sig: FakePopen.killed.append(pid))


def ok_line(engine, answer, citations=(), **extra):
    return "collector log line\n" + json.dumps({"ok": True, "engine": engine, "answer": answer, "citations": list(citations),
                                                "session_mode": "browser_persistent_profile", "proxy": "none", "error": None,
                                                "error_code": None, **extra}) + "\n"


def err_line(engine, error, code="collector_error"):
    return json.dumps({"ok": True, "engine": engine, "answer": "", "citations": [], "error": error, "error_code": code}) + "\n"


LONG = "Runs well for small teams. " * 30


# ---------------- the CLI call and one result ----------------

def test_success_is_an_llm_run_result_with_via_vps(vps, monkeypatch):
    _popen(monkeypatch, lambda p: ok_line(p["engine"], "Vps Runs and Rival Books are good. " + LONG,
                                          ["https://vpsruns.example/pricing", "https://rivalbooks.com/x", "not a url"]))
    r = vps_runs.ask_vps("gemini", "best bookkeeping", {"country_iso": "IN", "location_name": "India"})
    assert r["via"] == "vps" and r["source"] == "vps_browser" and r["mode"] == "web_ui" and r["has_answer"] is True
    assert r["cited_urls"] == ["https://vpsruns.example/pricing", "https://rivalbooks.com/x"] and r["cost_usd"] is None
    assert r["location"] is None and "VPS network" in r["location_note"] and r["session_mode"] == "browser_persistent_profile"
    sent = FakePopen.calls[0]
    assert sent["engine"] == "gemini" and sent["prompt"] == "best bookkeeping" and sent["location"]["country_iso"] == "IN"
    assert FakePopen.calls and FakePopen.killed == []
    # Google AI Overviews: the country goes in as gl; no AI Overview shown is a real "no answer", not a failure.
    _popen(monkeypatch, lambda p: ok_line(p["engine"], ""))
    r = vps_runs.ask_vps("google_aio", "best bookkeeping", {"country_iso": "IN", "location_name": "India"})
    assert r["has_answer"] is False and r["location_code"] == "IN" and r["location_param"] == "gl" and r["mode"] == "google_serp_browser"
    # Claude through the collector is the Anthropic API with web search, said as such.
    _popen(monkeypatch, lambda p: ok_line(p["engine"], LONG, ["https://a.example/"], model="claude-sonnet-4-6"))
    r = vps_runs.ask_vps("claude", "best bookkeeping", None)
    assert r["source"] == "vps_anthropic_api" and r["mode"] == "anthropic_api_web_search" and r["web_search"] is True
    assert "no location parameter" in r["location_note"]


def test_blocked_and_captcha_are_failures_not_answers(vps, monkeypatch):
    _popen(monkeypatch, lambda p: err_line(p["engine"], "blocked: Google unusual traffic check (429 captcha page)"))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("google_aio", "q", None)
    assert e.value.code == "blocked" and "429" in e.value.reason
    # A short page that is only a human check, returned as if it were an answer.
    _popen(monkeypatch, lambda p: ok_line(p["engine"], "Verify you are human. Performing security verification."))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "blocked"
    _popen(monkeypatch, lambda p: ok_line(p["engine"], "Something went wrong. Please try again."))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "engine_error"
    _popen(monkeypatch, lambda p: ok_line(p["engine"], "   "))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("claude", "q", None)
    assert e.value.code == "empty"
    _popen(monkeypatch, lambda p: err_line(p["engine"], "no session for gemini, capture it"))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "no_session"
    # Secrets in an error never reach the stored reason.
    _popen(monkeypatch, lambda p: err_line(p["engine"], "proxy http://user:pa55@res.example:7777 refused, key sk-ant-abc123"))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert "pa55" not in e.value.reason and "abc123" not in e.value.reason


def test_timeout_kills_the_process_group(vps, monkeypatch):
    def wedged(p):
        raise subprocess.TimeoutExpired("node", 1)
    _popen(monkeypatch, wedged)
    sigs = []
    monkeypatch.setattr(vps_runs.os, "killpg", lambda pid, sig: (FakePopen.killed.append(pid), sigs.append(sig)))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    # SIGTERM first: the CLI exits and Playwright's exit hook kills its Chrome (Chrome has its own process group).
    assert e.value.code == "timeout" and FakePopen.killed == [4242] and sigs == [vps_runs.signal.SIGTERM]
    # The CLI is told its deadline (lock wait + per prompt limit), and the caller waits a grace on top.
    sent = FakePopen.calls[0]
    assert sent["deadline_ms"] == int((config.VPS_TIMEOUT_SECONDS + config.VPS_LOCK_WAIT_SECONDS) * 1000)
    assert vps_runs._deadline(None, sent)[1] > sent["deadline_ms"] / 1000


def test_socket_route_round_trip(vps, monkeypatch):
    """On the VPS the CLI sits behind the root socket unit: one connection, JSON in, one JSON line out."""
    import os
    import socket
    import tempfile
    import threading
    tmp = tempfile.mkdtemp(prefix="dfv", dir="/tmp")  # AF_UNIX paths are short (104 bytes on macOS)
    path = os.path.join(tmp, "g.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(path)
    srv.listen(1)
    got = {}

    def serve():
        c, _ = srv.accept()
        buf = b""
        while not buf.endswith(b"\n"):
            b = c.recv(4096)
            if not b:
                break
            buf += b
        got["payload"] = json.loads(buf)
        c.sendall(ok_line("gemini", LONG, ["https://x.example/"]).encode())
        c.close()
    t = threading.Thread(target=serve, daemon=True)
    t.start()
    monkeypatch.setattr(config, "VPS_RUN_SOCKET", path)
    r = vps_runs.ask_vps("gemini", "q", None)
    t.join(5)
    srv.close()
    assert r["via"] == "vps" and r["cited_urls"] == ["https://x.example/"] and got["payload"]["engine"] == "gemini"
    assert got["payload"]["deadline_ms"] > 0
    os.unlink(path)
    monkeypatch.setattr(config, "VPS_RUN_SOCKET", os.path.join(tmp, "missing.sock"))
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "start_failed"
    os.rmdir(tmp)


def test_malformed_output_is_a_failure(vps, monkeypatch):
    for out in ("", "not json at all\n", '{"partial": true\n', json.dumps({"no_ok_key": 1}) + "\n"):
        _popen(monkeypatch, lambda p, out=out: out)
        with pytest.raises(vps_runs.VpsFailure) as e:
            vps_runs.ask_vps("gemini", "q", None)
        assert e.value.code == "malformed", out
    _popen(monkeypatch, lambda p: json.dumps({"ok": True, "engine": "gemini", "answer": None, "citations": "x"}) + "\n")
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "malformed"
    _popen(monkeypatch, lambda p: ok_line("claude", LONG))  # answered for another engine
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "malformed"

    def no_node(*a, **k):
        raise FileNotFoundError("node")
    monkeypatch.setattr(vps_runs.subprocess, "Popen", no_node)
    with pytest.raises(vps_runs.VpsFailure) as e:
        vps_runs.ask_vps("gemini", "q", None)
    assert e.value.code == "start_failed"


def test_lock_busy_retries_with_backoff_then_records_the_rest(vps, monkeypatch):
    _popen(monkeypatch, lambda p: err_line(p["engine"], "lock busy: another GEO process is using the gemini browser on this host", "lock_busy"))
    items = [({"_id": i, "prompt": f"p{i}"}, "gemini", 1) for i in range(3)]
    got, failed = [], []
    stats = vps_runs.run_queue(items, None, lambda it, r: got.append(it), lambda it, c, why: failed.append((it[0]["_id"], c, why)))
    assert got == [] and [f[:2] for f in failed] == [(0, "lock_busy"), (1, "lock_busy"), (2, "lock_busy")]
    assert len(FakePopen.calls) == 1 + config.VPS_LOCK_RETRIES  # the first prompt only, then the rest are not asked
    assert vps == [5.0, 10.0] and failed[1][2].startswith("not asked") and stats["gemini"]["codes"] == {"lock_busy": 3}
    # A lock freed during the backoff: the prompt is asked and answered.
    state = {"n": 0}

    def freed(p):
        state["n"] += 1
        return err_line("gemini", "lock busy: x", "lock_busy") if state["n"] == 1 else ok_line("gemini", LONG)
    _popen(monkeypatch, freed)
    got, failed = [], []
    vps_runs.run_queue(items[:1], None, lambda it, r: got.append(it), lambda *a: failed.append(a))
    assert len(got) == 1 and failed == []


def test_two_blocks_in_a_row_stop_the_engine_for_the_pass(vps, monkeypatch):
    def h(p):
        if p["engine"] == "google_aio":
            return err_line("google_aio", "blocked: Google unusual traffic check (429 captcha page)")
        return ok_line(p["engine"], LONG)
    _popen(monkeypatch, h)
    items = [({"_id": i, "prompt": f"p{i}"}, e, 1) for i in range(4) for e in ("google_aio", "gemini")]
    got, failed = [], []
    stats = vps_runs.run_queue(items, None, lambda it, r: got.append(it), lambda it, c, why: failed.append((it, c, why)))
    assert stats["gemini"] == {"ok": 4, "failed": 0, "codes": {}}
    assert stats["google_aio"]["codes"] == {"blocked": 2, "not_asked": 2}
    assert sum(1 for p in FakePopen.calls if p["engine"] == "google_aio") == 2
    assert all("blocked on the VPS 2 times" in why for _, c, why in failed if c == "not_asked")


def test_capabilities_follow_the_cli_when_no_list_is_set(vps, monkeypatch):
    monkeypatch.setattr(config, "VPS_ENGINES", [])
    vps_runs._caps_cache.clear()
    _popen(monkeypatch, lambda p: json.dumps({"ok": True, "engines": ["google_aio", "gemini", "claude", "chatgpt", "copilot"],
                                              "excluded": {"perplexity": "needs proxy"}}) + "\n")
    caps = vps_runs.capabilities(refresh=True)
    # Claude on the VPS is the paid Anthropic API, outside the engine's limits: only when switched on.
    assert caps["engines"] == ["google_aio", "gemini", "chatgpt"] and "DFVE_VPS_CLAUDE" in caps["excluded"]["claude"]
    assert [{k: v for k, v in c.items() if k != "deadline_ms"} for c in FakePopen.calls] == [{"op": "capabilities"}]
    monkeypatch.setattr(config, "VPS_CLAUDE", True)
    assert vps_runs.capabilities(refresh=True)["engines"] == ["google_aio", "gemini", "claude", "chatgpt"]
    # A proxy added later on the report worker moves chatgpt to the VPS route with no code change.
    assert llm_runs.engine_routes(["chatgpt", "perplexity", "google_ai_mode"]) == {
        "chatgpt": "vps", "perplexity": "dataforseo", "google_ai_mode": "dataforseo"}
    # A failed capabilities call is not cached: the next plan asks again.
    vps_runs._caps_cache.clear()
    _popen(monkeypatch, lambda p: "boom\n")
    assert vps_runs.capabilities()["engines"] == [] and "caps" not in vps_runs._caps_cache
    _popen(monkeypatch, lambda p: json.dumps({"ok": True, "engines": ["gemini"]}) + "\n")
    assert vps_runs.capabilities()["engines"] == ["gemini"]
    vps_runs._caps_cache.clear()
    monkeypatch.setattr(config, "VPS_RUN_CMD", "")
    assert vps_runs.vps_engines() == [] and set(llm_runs.engine_routes(["gemini"]).values()) == {"dataforseo"}


def test_dry_run_command_prints_the_parsed_run_and_writes_nothing(vps, monkeypatch, capsys):
    _popen(monkeypatch, lambda p: ok_line("gemini", LONG, ["https://x.example/"]))
    q = "dry run prompt for vps runs test"
    assert vps_runs.main(["try", "--engine", "gemini", "--prompt", q, "--country", "in"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["status"] == "ok" and out["via"] == "vps" and out["cited_urls"] == ["https://x.example/"] and out["answer_chars"] == len(LONG.strip())
    assert FakePopen.calls[0]["location"]["country_iso"] == "IN"
    _popen(monkeypatch, lambda p: err_line("gemini", "blocked: Cloudflare"))
    assert vps_runs.main(["try", "--engine", "gemini", "--prompt", "q"]) == 1
    assert json.loads(capsys.readouterr().out)["error_code"] == "blocked"
    assert col("ve_platform_runs").count_documents({"prompt": q}) == 0


# ---------------- the monthly pass with both routes ----------------

class FakeDfs:
    def __init__(self):
        self.calls = []

    def __call__(self, endpoint, task, *, host, site_id, job_id, estimate, **_):
        self.calls.append(endpoint)
        if endpoint.startswith("serp/"):
            return {"cost": 0.004, "result": [{"items": [{"type": "ai_overview", "markdown": "Rival Books is fine.", "references": []}]}]}
        return {"cost": 0.03, "result": [{"model_name": "m", "web_search": True, "items": [
            {"type": "message", "sections": [{"type": "text", "text": "Try Rival Books.", "annotations": []}]}]}]}


def _setup(monkeypatch, prompts=4, left=1000.0):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 1, "code": f"P{i:02d}", "prompt": f"vps prompt {i}",
                                    "campaign": "c1" if i % 2 else "c2"} for i in range(prompts)])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"], "items": []})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Vps Runs",
                                            "competitors": [{"name": "Rival Books", "domain": "rivalbooks.com"}]})
    fake = FakeDfs()
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(dataforseo, "post", fake)
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": HOST, "cap": 10.0, "spent": 10.0 - left, "left": left})
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(llm_runs, "_now", lambda: WEEK1)
    return fake


def _vps_handler(p):
    e, prompt = p["engine"], p["prompt"]
    if e == "claude":
        return err_line("claude", "blocked: Anthropic API 429 too many requests")
    if e == "google_aio" and prompt.endswith(" 1"):
        raise subprocess.TimeoutExpired("node", 1)
    cites = ["https://vpsruns.example/guide"] if e == "gemini" else ["https://rivalbooks.com/"]
    return ok_line(e, f"Vps Runs and Rival Books for {prompt}. " + LONG, cites)


def test_full_set_on_vps_engines_dataforseo_sized_to_the_money_left(db, vps, monkeypatch):
    # Money for 5 of 8 prompts x 3 runs on ChatGPT, Perplexity and AI Mode only (plus the analysis reserve).
    dfs_per_prompt = sum(llm_runs.ALL_ENGINES[e][2] for e in ("chatgpt", "perplexity", "google_ai_mode"))
    fake = _setup(monkeypatch, prompts=8, left=dfs_per_prompt * 3 * 5 + llm_runs.OTHER_MONTHLY_FLOOR_USD + 0.001)
    _popen(monkeypatch, _vps_handler)
    out = llm_runs.run(SITE, 1, ObjectId())
    plan = col("ve_llm_month_plans").find_one({"site_id": SID})
    assert plan["routes"] == {"chatgpt": "dataforseo", "claude": "vps", "gemini": "vps", "perplexity": "dataforseo",
                              "google_aio": "vps", "google_ai_mode": "dataforseo"}
    ep = plan["engine_plan"]
    assert ep["gemini"]["prompts_measured"] == 8 and ep["gemini"]["runs_planned"] == 3
    assert ep["chatgpt"]["prompts_measured"] == 5 and ep["chatgpt"]["runs_planned"] == 3 and plan["prompts_measured"] == 8
    assert "run on the VPS browser at no DataForSEO cost: all 8 prompts" in plan["plan_note"]
    assert "5 of 8 prompts run this month, 3 times each on ChatGPT, Perplexity and Google AI Mode (DataForSEO)" in plan["plan_note"]
    assert "ChatGPT, Perplexity and Google AI Mode: 5 of 8 prompts measured this month" in plan["plan_note"]
    # DataForSEO was asked only for its own engines, on the 5 planned prompts.
    assert len(fake.calls) == 5 * 3 and not any("claude" in c or "gemini" in c or "organic" in c for c in fake.calls)
    assert sorted({p["engine"] for p in FakePopen.calls}) == ["claude", "gemini", "google_aio"]
    assert sum(1 for p in FakePopen.calls if p["engine"] == "gemini") == 8

    runs = list(col("ve_platform_runs").find({"site_id": SID}))
    by = {(r["engine"], r["prompt"]): r for r in runs}
    g = by[("gemini", "vps prompt 0")]
    assert g["via"] == "vps" and g["status"] == "ok" and g["cited"] is True and g["mentioned"] is True and g["run_number"] == 1
    assert g["month_start"] == MONTH and g["cost_usd"] is None and g["source"] == "vps_browser" and g["competitors_mentioned"] == ["Rival Books"]
    c = by[("chatgpt", next(r["prompt"] for r in runs if r["engine"] == "chatgpt"))]
    assert c["via"] == "dataforseo" and c["status"] == "ok"
    # Claude was blocked twice in a row: those two are failed "blocked", the rest "not asked", none is "not cited".
    cl = [r for r in runs if r["engine"] == "claude"]
    assert len(cl) == 8 and all(r["status"] == "failed" and r["has_answer"] is False and r["cited"] is None and r["mentioned"] is None for r in cl)
    assert sorted(r["error_code"] for r in cl) == ["blocked"] * 2 + ["not_asked"] * 6
    t = by[("google_aio", "vps prompt 1")]
    assert t["status"] == "failed" and t["error_code"] == "timeout" and t["cited"] is None
    # Coverage is said honestly, per engine.
    cov = out["coverage"]
    assert cov["gemini"]["label"] == "8 of 8 prompts measured on Gemini (VPS browser)"
    assert cov["google_aio"]["measured"] == 7 and cov["google_aio"]["label"] == "7 of 8 prompts measured on Google AI Overviews (VPS browser); failed runs: 1 timeout"
    assert cov["claude"]["measured"] == 0 and "2 blocked" in cov["claude"]["label"] and "6 not asked" in cov["claude"]["label"]
    assert cov["chatgpt"]["label"] == "5 of 5 prompts measured on ChatGPT (DataForSEO)"
    plan = col("ve_llm_month_plans").find_one({"site_id": SID})
    assert "Coverage this month:" in plan["note"] and "7 of 8 prompts measured on Google AI Overviews" in plan["note"]
    assert out["failed_runs"] == 9 and not DASH.search(plan["note"])
    # Failed runs are left out of the rates (has_answer False), so they never read as "not cited".
    from dfve import measure
    answered = [r for r in runs if r.get("has_answer") is not False]
    assert all(r["status"] == "ok" for r in answered)
    assert measure.majority(0, 0) is None
    # The ledger holds DataForSEO only: no VPS run is ever charged.
    assert col("ve_cost_ledger").count_documents({"host": HOST}) == 0
    assert all(r["cost_usd"] is None for r in runs if r["via"] == "vps")


def test_retry_in_the_same_week_asks_only_the_failed_vps_runs(db, vps, monkeypatch):
    _setup(monkeypatch, prompts=2)
    _popen(monkeypatch, _vps_handler)
    llm_runs.run(SITE, 1, ObjectId())
    first = len(FakePopen.calls)
    # The block is over: the same pass is retried two days later.
    monkeypatch.setattr(llm_runs, "_now", lambda: WEEK1 + timedelta(days=2))
    _popen(monkeypatch, lambda p: ok_line(p["engine"], "Vps Runs. " + LONG, ["https://vpsruns.example/"]))
    out = llm_runs.run(SITE, 1, ObjectId())
    asked = sorted((p["engine"], p["prompt"]) for p in FakePopen.calls)
    assert asked == [("claude", "vps prompt 0"), ("claude", "vps prompt 1"), ("google_aio", "vps prompt 1")] and first > 3
    assert out["run_number"] == 1 and out["runs"] == 3
    assert col("ve_platform_runs").count_documents({"site_id": SID, "status": "failed"}) == 0
    assert col("ve_platform_runs").count_documents({"site_id": SID, "engine": "claude", "run_number": 1}) == 2
    assert out["coverage"]["claude"]["label"] == "2 of 2 prompts measured on Claude (VPS browser)"


def test_vps_only_runs_without_dataforseo_and_rescore_keeps_failures_unknown(db, vps, monkeypatch):
    _setup(monkeypatch, prompts=2)
    monkeypatch.setattr(dataforseo, "configured", lambda: False)
    _popen(monkeypatch, _vps_handler)
    out = llm_runs.run(SITE, 1, ObjectId())
    plan = col("ve_llm_month_plans").find_one({"site_id": SID})
    assert plan["engine_plan"]["chatgpt"]["prompts_measured"] == 0 and "DataForSEO is not set up" in plan["plan_note"]
    assert out["runs"] > 0 and not col("ve_platform_runs").find_one({"site_id": SID, "via": "dataforseo"})
    llm_runs.rescore_runs(SITE)
    assert all(r["cited"] is None and r["mentioned"] is None for r in col("ve_platform_runs").find({"site_id": SID, "status": "failed"}))


def test_failure_never_replaces_a_stored_answer(db):
    ctx = {"site_id": SID, "host": HOST, "prompt_set_version": 1, "runs_planned": 3, "week_start": MONTH, "month_start": MONTH,
           "tloc": {"source": None}}
    p = {"_id": ObjectId(), "prompt": "x", "code": "P01"}
    r = {"engine": "gemini", "mode": "web_ui", "model": None, "answer": "Vps Runs " + LONG, "cited_urls": [], "has_answer": True,
         "cost_usd": None, "fan_out_queries": [], "via": "vps", "source": "vps_browser"}
    llm_runs.save_run(ctx, p, 1, r, llm_runs.brand_regex(["Vps Runs"]), [])
    llm_runs.save_failed(ctx, p, 1, "gemini", "timeout", "no answer within 240 seconds")
    d = col("ve_platform_runs").find_one({"site_id": SID})
    assert d["status"] == "ok" and d["mentioned"] is True and col("ve_platform_runs").count_documents({"site_id": SID}) == 1


def test_socket_answer_survives_a_peer_that_closed_before_our_half_close(vps, monkeypatch):
    """The CLI may answer and close before we half-close our side; macOS then raises ENOTCONN on shutdown.
    The answer is already in our buffer, so it must still be read (it was a collector_error before)."""
    import errno
    import os
    import socket
    import tempfile
    import threading
    tmp = tempfile.mkdtemp(prefix="dfv", dir="/tmp")
    path = os.path.join(tmp, "g.sock")
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(path)
    srv.listen(1)

    def serve():
        c, _ = srv.accept()
        buf = b""
        while not buf.endswith(b"\n"):
            b = c.recv(4096)
            if not b:
                break
            buf += b
        c.sendall(ok_line("gemini", LONG, ["https://x.example/"]).encode())
        c.close()

    class RacySocket(socket.socket):
        def shutdown(self, how):
            raise OSError(errno.ENOTCONN, "Socket is not connected")

    t = threading.Thread(target=serve, daemon=True)
    t.start()
    monkeypatch.setattr(socket, "socket", RacySocket)
    monkeypatch.setattr(config, "VPS_RUN_SOCKET", path)
    r = vps_runs.ask_vps("gemini", "q", None)
    t.join(5)
    srv.close()
    os.unlink(path)
    os.rmdir(tmp)
    assert r["via"] == "vps" and r["cited_urls"] == ["https://x.example/"]


def test_location_from_collector_geo_target():
    from dfve import vps_runs as v
    loc = {"country_iso": "GB", "location_name": "United Kingdom"}
    base = {"ok": True, "answer": "Some answer text that is long enough.", "citations": []}
    pinned = v.parse_result("gemini", {**base, "geo_target": {"country": "gb", "locale": "en-GB", "egress": "proxy", "proxy_country": "gb", "host_country": "in", "in_market": True}}, loc)
    assert pinned["location_code"] == "GB" and pinned["location_param"] == "geo_target" and "pinned to GB" in pinned["location_note"]
    direct = v.parse_result("chatgpt", {**base, "geo_target": {"country": "gb", "egress": "direct_host", "host_country": "in", "in_market": False}}, loc)
    assert direct["location_code"] is None
    none = v.parse_result("chatgpt", base, loc)
    assert none["location_code"] is None
