"""6.6 Copilot monthly runs and 6.7 monthly UI spot checks. The VPS browser collector
is mocked: no browser, engine web UI, proxy or paid API is called."""
import json
import sys
from datetime import datetime, timedelta, timezone

import pytest

from dfve import config, jobs, llm_runs, ui_check, worker
from dfve.db import col

SID = "engine-test-uicheck"
COLS = ("plugin_sites", "plugin_api_keys", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_ui_spot_checks",
        "ve_business_profiles", "ve_jobs")
PROMPTS = ["best widget makers in pune", "handmade widgets for workshops", "who repairs widgets for free",
           "widget agency india", "top widget brands", "cheap widgets online"]

COPILOT_HTML = ('<div><p>Acme Widgets is a good pick.</p>'
                '<a href="https://www.clutch.co/profile/acme">clutch</a>'
                '<a href="https://acme-ui.test/about">acme-ui</a>'
                '<a>goodfirms</a><span>+2</span></div>')


@pytest.fixture
def site(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("plugin_api_keys").delete_many({"key_id": SID})
    wipe()
    monkeypatch.setattr(config, "UI_COLLECTOR_CMD", "node scripts/dfve-ui-collect.mjs")
    monkeypatch.setattr(config, "UI_COLLECTOR_URL", "")
    monkeypatch.setattr(config, "UI_ENGINES", {"copilot", "chatgpt", "gemini", "claude", "perplexity"})
    monkeypatch.setattr(config, "UI_COPILOT_RUNS", 1)
    monkeypatch.setattr(config, "UI_SPOT_PROMPTS", 3)
    now = datetime.now(timezone.utc)
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "www.acme-ui.test", "key_id": SID, "last_seen_at": now})
    col("plugin_api_keys").insert_one({"key_id": SID, "site_id": SID, "status": "active"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Acme Widgets",
                                            "locations": [{"country": "United Kingdom", "cities": []}]})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 2, "status": "active", "count": len(PROMPTS)})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 2, "code": f"P{i + 1:02d}", "prompt": p, "campaign": "c1"}
                                   for i, p in enumerate(PROMPTS)])
    yield col("plugin_sites").find_one({"site_id": SID})
    wipe()


def fake_collector(answers, calls):
    """answers: {(engine, prompt_text): result dict}; anything missing comes back as an error."""
    def call(engine, prompts, *, brand, country):
        calls.append({"engine": engine, "prompts": prompts, "brand": brand, "country": country})
        res = []
        for p in prompts:
            a = answers.get((engine, p["prompt"]), {"error": "no fake answer"})
            res.append({"engine_key": engine, "prompt_id": p["id"], "prompt": p["prompt"], "citations": [], "raw_html": "", "answer": "", **a})
        return {"ok": True, "engines": {engine: {"session_mode": "browser_logged_out", "proxy": "residential"}}, "results": res}
    return call


def test_disabled_without_env(site, monkeypatch):
    monkeypatch.setattr(config, "UI_COLLECTOR_CMD", "")
    for kind in ui_check.KINDS:
        assert not ui_check.enabled(kind)
        assert "not set up" in ui_check.run(site, kind)["note"]
    assert worker.schedule_ui(site) == 0
    monkeypatch.setattr(config, "UI_COLLECTOR_CMD", "x")
    monkeypatch.setattr(config, "UI_ENGINES", set())
    assert not ui_check.enabled("copilot_monthly") and not ui_check.enabled("ui_spot_monthly")
    monkeypatch.setattr(config, "UI_ENGINES", {"gemini"})
    assert not ui_check.enabled("copilot_monthly") and ui_check.enabled("ui_spot_monthly")


def test_copilot_monthly_stores_runs_maps_stems_and_never_fakes(site, monkeypatch):
    calls = []
    answers = {
        ("copilot", PROMPTS[0]): {"answer": "Acme Widgets and Bolt Co are the usual picks for Pune. " * 5,
                                  "citations": ["https://www.clutch.co/profile/acme", "https://acme-ui.test/about", "https://www.goodfirms.co/x"],
                                  "raw_html": COPILOT_HTML, "parse_confidence": 0.9},
        ("copilot", PROMPTS[1]): {"answer": "Let's make sure it's you. Confirm your account to continue."},
        ("copilot", PROMPTS[2]): {"error": "no session for copilot - capture one"},
        ("copilot", PROMPTS[3]): {"answer": "Bolt Co is a widget agency in India with long warranties. " * 5,
                                  "citations": ["https://boltco.example/"], "raw_html": '<a href="https://boltco.example/">boltco</a><a>reddit</a>'},
    }
    monkeypatch.setattr(ui_check, "call_collector", fake_collector(answers, calls))
    r = ui_check.run(site, "copilot_monthly")
    assert r["runs"] == len(PROMPTS) and r["answered_this_month"] == 2 and r["session_mode"] == "browser_logged_out"
    assert calls[0]["engine"] == "copilot" and calls[0]["country"] == "gb" and calls[0]["brand"] == "Acme Widgets"
    docs = {d["prompt"]: d for d in col("ve_platform_runs").find({"site_id": SID})}
    ok = docs[PROMPTS[0]]
    assert ok["engine"] == "copilot" and ok["source"] == "vps_browser" and ok["session_mode"] == "browser_logged_out"
    assert ok["run_number"] == 1 and ok["week_start"] == llm_runs.week_start() and ok["prompt_set_version"] == 2
    assert ok["month_start"] == llm_runs.month_start() and ok["purpose"] == "monthly_run"
    assert ok["has_answer"] and ok["mentioned"] and ok["cited"] and ok["error"] is None
    stems = {s["stem"]: s["domain"] for s in ok["citation_stems"]}
    assert stems == {"clutch": "clutch.co", "acme-ui": "acme-ui.test", "goodfirms": "goodfirms.co"}
    assert ok["hidden_source_count"] == 2 and ok["citations_complete"] is False
    assert "goodfirms.co" in ok["cited_domains"]
    # a stem with no link anywhere in the answer stays unresolved, never guessed
    assert {s["stem"]: s["domain"] for s in docs[PROMPTS[3]]["citation_stems"]}["reddit"] is None
    assert docs[PROMPTS[3]]["mentioned"] is False and docs[PROMPTS[3]]["cited"] is False
    blocked = docs[PROMPTS[1]]
    assert blocked["error_code"] == "blocked" and blocked["answer"] == "" and blocked["has_answer"] is False
    assert blocked["mentioned"] is False and blocked["cited"] is False and blocked["citations_complete"] is None
    assert docs[PROMPTS[2]]["error_code"] == "no_session"
    assert docs[PROMPTS[5]]["error"] == "no fake answer" and docs[PROMPTS[5]]["has_answer"] is False
    # same month again (a later week too): nothing is asked twice; the month's runs are cached
    again = ui_check.run(site, "copilot_monthly")
    assert again["runs"] == 0 and len(calls) == 1 and "cached" in again["note"]
    col("ve_platform_runs").update_many({"site_id": SID}, {"$set": {"week_start": llm_runs.week_start() - timedelta(days=7)}})
    assert ui_check.run(site, "copilot_monthly")["runs"] == 0 and len(calls) == 1
    # the old job kind still runs, as the monthly check
    assert ui_check.run(site, "copilot_weekly")["runs"] == 0 and len(calls) == 1


def test_copilot_three_runs_numbered(site, monkeypatch):
    monkeypatch.setattr(config, "UI_COPILOT_RUNS", 3)
    calls = []
    answers = {("copilot", p): {"answer": f"An answer about {p} that names Bolt Co. " * 5} for p in PROMPTS}
    monkeypatch.setattr(ui_check, "call_collector", fake_collector(answers, calls))
    r = ui_check.run(site, "copilot_monthly")
    assert r["runs"] == 3 * len(PROMPTS) and len(calls) == 3
    nums = sorted(d["run_number"] for d in col("ve_platform_runs").find({"site_id": SID, "prompt": PROMPTS[0]}))
    assert nums == [1, 2, 3]


def test_copilot_stops_when_every_prompt_is_blocked(site, monkeypatch):
    monkeypatch.setattr(config, "UI_COPILOT_RUNS", 3)
    calls = []
    monkeypatch.setattr(ui_check, "call_collector", fake_collector({("copilot", p): {"answer": "Verify you are human"} for p in PROMPTS}, calls))
    r = ui_check.run(site, "copilot_monthly")
    assert len(calls) == 1 and r["status"] == "error" and r["errors"] == {"blocked": len(PROMPTS)}


def _api_run(prompt, engine, mentioned, cited, domains, days_ago=2):
    col("ve_platform_runs").insert_one({"site_id": SID, "prompt_set_version": 2, "prompt": prompt, "engine": engine, "has_answer": True,
                                        "mentioned": mentioned, "cited": cited, "cited_domains": domains,
                                        "captured_at": datetime.now(timezone.utc) - timedelta(days=days_ago),
                                        "week_start": llm_runs.week_start(), "source": "dataforseo_llm_responses"})


def test_spot_monthly_compares_ui_with_api(site, monkeypatch):
    for p in PROMPTS[:3]:
        _api_run(p, "chatgpt", True, False, ["clutch.co"])
    _api_run(PROMPTS[0], "gemini", False, False, [])
    _api_run(PROMPTS[5], "chatgpt", True, True, [], days_ago=60)  # too old to compare
    calls = []
    answers = {
        ("chatgpt", PROMPTS[0]): {"answer": "Acme Widgets is a strong option. " * 5, "citations": ["https://clutch.co/a"]},
        ("chatgpt", PROMPTS[1]): {"answer": "Bolt Co leads here. " * 5, "citations": ["https://boltco.example/"]},
        ("chatgpt", PROMPTS[2]): {"answer": "Performing security verification. Ray ID 123"},
        ("gemini", PROMPTS[0]): {"answer": "Bolt Co and Zed Ltd make widgets. " * 5},
        ("claude", PROMPTS[0]): {"error": "unsupported: the collector has no claude web UI adapter"},
        ("claude", PROMPTS[1]): {"error": "unsupported: the collector has no claude web UI adapter"},
        ("claude", PROMPTS[2]): {"error": "unsupported: the collector has no claude web UI adapter"},
    }
    monkeypatch.setattr(ui_check, "call_collector", fake_collector(answers, calls))
    r = ui_check.run(site, "ui_spot_monthly")
    month = ui_check.month_key()
    assert r["status"] == "ok" and r["month"] == month
    assert {c["engine"] for c in calls} == {"chatgpt", "gemini", "claude", "perplexity"}
    assert [p["prompt"] for p in calls[0]["prompts"]] and len(calls[0]["prompts"]) == 3
    assert all(p["prompt"] in PROMPTS[:3] for p in calls[0]["prompts"])  # only prompts with a recent API run

    sc = col("ve_ui_spot_checks").find_one({"site_id": SID, "month": month, "engine": "chatgpt"})
    v = sc["api_vs_ui"]
    assert sc["status"] == "ok" and sc["session_mode"] == "browser_logged_out" and len(sc["prompts"]) == 3
    assert v["agree"] == 1 and v["disagree"] == 1 and v["compared"] == 2
    det = {d["prompt"]: d for d in v["details"]}
    assert det[PROMPTS[0]]["agree"] is True and det[PROMPTS[0]]["shared_domains"] == ["clutch.co"]
    assert det[PROMPTS[1]]["agree"] is False and det[PROMPTS[1]]["differs_on"] == ["mentioned"]
    assert det[PROMPTS[2]]["status"] == "ui_error" and det[PROMPTS[2]]["agree"] is None

    g = col("ve_ui_spot_checks").find_one({"site_id": SID, "month": month, "engine": "gemini"})["api_vs_ui"]
    assert g["agree"] == 1 and {d["status"] for d in g["details"]} == {"compared", "no_api_run"}

    cl = col("ve_ui_spot_checks").find_one({"site_id": SID, "month": month, "engine": "claude"})
    assert cl["status"] == "not_run" and "Anthropic API" in cl["note"] and cl["api_vs_ui"]["agree"] is None
    assert col("ve_platform_runs").count_documents({"site_id": SID, "engine": "claude_ui"}) == 0

    pp = col("ve_ui_spot_checks").find_one({"site_id": SID, "month": month, "engine": "perplexity"})
    assert pp["status"] == "error" and pp["api_vs_ui"]["agree"] is None

    ui = list(col("ve_platform_runs").find({"site_id": SID, "engine": "chatgpt_ui"}))
    assert len(ui) == 3 and all(d["week_start"] is None and d["month"] == month and d["purpose"] == "ui_spot_check"
                                and d["source"] == "vps_browser" and d["run_number"] == 1 for d in ui)
    # weekly report runs are API only: spot check runs carry no week_start
    assert col("ve_platform_runs").count_documents({"site_id": SID, "week_start": llm_runs.week_start(), "engine": {"$regex": "_ui$"}}) == 0

    # same month again: finished engines are not asked again; perplexity (error) is
    # retried only once it has an API run to compare with
    calls.clear()
    assert "No API answer runs" in ui_check.run(site, "ui_spot_monthly")["note"] and calls == []
    _api_run(PROMPTS[0], "perplexity", False, False, [])
    ui_check.run(site, "ui_spot_monthly")
    assert {c["engine"] for c in calls} == {"perplexity"}


def test_spot_skips_without_api_runs(site, monkeypatch):
    monkeypatch.setattr(ui_check, "call_collector", fake_collector({}, []))
    assert "No API answer runs" in ui_check.run(site, "ui_spot_monthly")["note"]


def test_schedule_once_per_period(site, monkeypatch):
    assert worker.schedule_ui(site) == 2
    types = sorted(j["type"] for j in col("ve_jobs").find({"site_id": SID}))
    assert types == ["ui_copilot", "ui_spot"]
    assert worker.schedule_ui(site) == 0  # open jobs
    col("ve_jobs").update_many({"site_id": SID}, {"$set": {"status": "done"}})
    assert worker.schedule_ui(site) == 0  # already ran this month
    # Copilot is monthly now: a job from last week of the same month does not start another one
    col("ve_jobs").update_many({"site_id": SID, "type": "ui_copilot"},
                               {"$set": {"created_at": max(llm_runs.week_start() - timedelta(days=1), llm_runs.month_start())}})
    assert worker.schedule_ui(site) == 0
    col("ve_jobs").update_many({"site_id": SID, "type": "ui_copilot"},
                               {"$set": {"created_at": llm_runs.month_start() - timedelta(days=1)}})
    assert worker.schedule_ui(site) == 1
    j = col("ve_jobs").find_one({"site_id": SID, "type": "ui_copilot", "status": "queued"})
    assert j["payload"] == {"kind": "copilot_monthly"} and j["reason"] == "monthly"
    # no prompt set: nothing is scheduled
    col("ve_jobs").delete_many({"site_id": SID})
    col("ve_prompt_sets").delete_many({"site_id": SID})
    assert worker.schedule_ui(site) == 0


def test_job_handler_runs_through_worker(site, monkeypatch):
    calls = []
    monkeypatch.setattr(ui_check, "call_collector", fake_collector({("copilot", PROMPTS[0]): {"answer": "Acme Widgets. " * 20}}, calls))
    # only this job type, so a job another test left in the shared test DB is not claimed
    monkeypatch.setattr(worker, "HANDLERS", {"ui_copilot": worker.HANDLERS["ui_copilot"]})
    jobs.enqueue("ui_copilot", SID, "www.acme-ui.test", payload={"kind": "copilot_weekly"})
    assert worker.work_one("test-worker")
    j = col("ve_jobs").find_one({"site_id": SID, "type": "ui_copilot"})
    assert j["status"] == "done", j.get("error")
    assert j["result"]["runs"] == len(PROMPTS)


def test_call_collector_subprocess_contract(tmp_path, monkeypatch):
    fake = tmp_path / "collector.py"
    fake.write_text(
        "import json,sys\n"
        "req=json.load(sys.stdin)\n"
        "print('collector log line')\n"
        "print(json.dumps({'ok':True,'engines':{req['engines'][0]:{'session_mode':'browser_logged_in','proxy':'none'}},"
        "'results':[{'engine_key':req['engines'][0],'prompt_id':p['id'],'prompt':p['prompt'],'answer':'x','citations':[]} for p in req['prompts']]}))\n")
    monkeypatch.setattr(config, "UI_COLLECTOR_URL", "")
    monkeypatch.setattr(config, "UI_COLLECTOR_CWD", str(tmp_path))
    monkeypatch.setattr(config, "UI_COLLECTOR_CMD", f"{sys.executable} {fake}")
    out = ui_check.call_collector("copilot", [{"id": "P01", "prompt": "q"}], brand="Acme", country="in")
    assert out["ok"] and out["results"][0]["prompt_id"] == "P01" and out["engines"]["copilot"]["session_mode"] == "browser_logged_in"
    monkeypatch.setattr(config, "UI_COLLECTOR_CMD", f"{sys.executable} -c \"import sys; sys.exit(3)\"")
    bad = ui_check.call_collector("copilot", [{"id": "P01", "prompt": "q"}], brand="Acme", country="in")
    assert bad == {"ok": False, "error": "The UI collector exited with code 3 and no result."}


def test_errors_are_redacted():
    msg, code = ui_check.classify("", "proxy http://user:secretpass@in.proxy.example:7777 failed, Bearer abc.def timed out")
    assert "secretpass" not in msg and "abc.def" not in msg and code == "timeout"
    assert ui_check.classify("A long real answer that mentions captcha solving services. " * 40, None) == (None, None)
    assert ui_check.classify("Just a moment...", None)[1] == "blocked"


def test_location_claimed_only_through_the_proxy_and_brand_status_stored(site, monkeypatch):
    """Review fix: without the residential proxy the page is asked from the VPS network, so no
    target location is stored; Copilot runs also carry brands_status and competitors_mentioned."""
    col("ve_business_profiles").update_one({"site_id": SID}, {"$set": {"competitors": [{"name": "Bolt Co"}]}})
    answers = {("copilot", PROMPTS[0]): {"answer": "Acme Widgets and Bolt Co are the usual picks. " * 5}}
    base = fake_collector(answers, [])

    def no_proxy(engine, prompts, **k):
        out = base(engine, prompts, **k)
        out["engines"][engine]["proxy"] = "none"
        return out
    monkeypatch.setattr(ui_check, "call_collector", no_proxy)
    ui_check.run(site, "copilot_monthly")
    d = col("ve_platform_runs").find_one({"site_id": SID, "prompt": PROMPTS[0]})
    assert d["location"] is None and d["proxy_country"] is None and "VPS network" in d["location_note"]
    assert d["brands_status"] == "not_run" and d["competitors_mentioned"] == ["Bolt Co"]
    blocked = col("ve_platform_runs").find_one({"site_id": SID, "prompt": PROMPTS[1]})
    assert blocked["brands_status"] == "no_answer" and blocked["competitors_mentioned"] == []
    col("ve_platform_runs").delete_many({"site_id": SID})
    monkeypatch.setattr(ui_check, "call_collector", base)  # residential proxy: the target country is real
    ui_check.run(site, "copilot_monthly")
    d = col("ve_platform_runs").find_one({"site_id": SID, "prompt": PROMPTS[0]})
    assert d["location"] == "United Kingdom" and d["proxy_country"] == "gb" and d["location_note"] is None
