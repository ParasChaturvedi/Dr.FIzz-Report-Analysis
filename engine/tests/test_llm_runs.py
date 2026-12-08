"""Block 6 AI engine runs: 3 runs per prompt per engine per week (6.1), session mode and location (6.2),
full answer brand extraction (6.3), web search evidence (6.4) and share of voice per engine (6.8).
DataForSEO and Claude are always mocked; Mongo is the test database."""
import json
import re
import sys
import types
from datetime import timedelta

import pytest
from bson import ObjectId

from dfve import budget, config, dataforseo, llm_runs, measure
from dfve.db import col
from dfve.families import citation_gap as cg

SID = "engine-test-llm-runs"
HOST = "runs.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {}}
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles",
        "ve_dfs_snapshots", "ve_weekly_reports", "ve_crawls", "ve_findings", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots")
DASH = re.compile("[\u2013\u2014]")


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    yield
    wipe()


def _budget(monkeypatch, left, cap=10.0):
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": HOST, "cap": cap, "spent": cap - left, "left": left})


def _weeks_left():
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    nxt = (now.replace(day=28) + timedelta(days=4)).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return max(1.0, (nxt - now).days / 7)


# ---------------- 6.1 budget for 3 runs ----------------

def test_plan_keeps_three_runs_and_cuts_prompts_first(monkeypatch):
    wl = _weeks_left()
    per3 = llm_runs.PER_PROMPT * 3
    _budget(monkeypatch, left=per3 * 20 * wl + 0.01)
    assert llm_runs.plan_this_week(SITE, 20) == (20, 3, None)
    _budget(monkeypatch, left=per3 * 8 * wl + 0.01)
    n, runs, note = llm_runs.plan_this_week(SITE, 20)
    assert (n, runs) == (8, 3) and "8 of 20 prompts" in note and "3 times" in note
    assert llm_runs.prompts_this_week(SITE, 20) == (8, note)  # older callers get the same prompt count


def test_plan_drops_to_fewer_runs_with_a_note_then_to_none(monkeypatch):
    wl = _weeks_left()
    one = llm_runs.PER_PROMPT
    _budget(monkeypatch, left=one * 2 * 6 * wl + 0.01)  # 3 runs would leave 4 prompts (< 5); 2 runs give 6
    n, runs, note = llm_runs.plan_this_week(SITE, 20)
    assert (n, runs) == (6, 2) and "Only 2 runs" in note and "instead of 3" in note
    _budget(monkeypatch, left=one * 5 * wl + 0.01)
    n, runs, note = llm_runs.plan_this_week(SITE, 20)
    assert (n, runs) == (5, 1) and "Only 1 run per prompt" in note
    _budget(monkeypatch, left=one * 2 * wl)
    n, runs, note = llm_runs.plan_this_week(SITE, 20)
    assert (n, runs) == (0, 0) and "Not enough" in note
    for t in (note,):
        assert not DASH.search(t)


# ---------------- fake DataForSEO ----------------

LONG_TAIL = "filler sentence about bookkeeping. " * 200  # pushes the late brand past 2,000 characters


class FakeDfs:
    def __init__(self, refuse_country=None):
        self.calls = []
        self.refuse_country = refuse_country

    def __call__(self, endpoint, task, *, host, site_id, job_id, estimate):
        self.calls.append((endpoint, dict(task)))
        if self.refuse_country and task.get("web_search_country_iso_code") == self.refuse_country and "claude" in endpoint:
            raise dataforseo.DfsError("DataForSEO task error 40501: Invalid Field: 'web_search_country_iso_code'.")
        if endpoint.startswith("serp/"):
            return {"cost": 0.002, "result": [{"items": [{"type": "ai_overview", "markdown": "Runs Example and Rival Books are both fine.",
                                                         "references": [{"url": "https://rivalbooks.com/x", "domain": "rivalbooks.com", "source": "Rival"}]}]}]}
        engine = endpoint.split("/")[1]
        if engine == "gemini":  # no web_search flag in the response: annotations are the evidence
            res = {"model_name": "gemini-x", "items": [{"type": "message", "sections": [
                {"type": "text", "text": "Rival Books is popular.", "annotations": [
                    {"url": "https://vertexaisearch.cloud.google.com/redirect/abc", "direct_url": "https://rivalbooks.com/g"}]}]}]}
        else:
            res = {"model_name": f"{engine}-model", "web_search": engine != "perplexity", "search_results": [{"url": "u"}],
                   "items": [{"type": "message", "sections": [{"type": "text", "text": "Try Rival Books. " + LONG_TAIL + "Also Runs Example (runs.example).",
                                                                "annotations": [{"url": f"https://{HOST}/pricing/"}] if engine == "chatgpt" else None}]}]}
        return {"cost": 0.01, "result": [res]}


class FakeClaude:
    def __init__(self):
        self.prompts = []
        self.messages = types.SimpleNamespace(create=self._create)

    def _create(self, model, max_tokens, messages):
        prompt = messages[0]["content"]
        self.prompts.append(prompt)
        payload = json.loads(prompt.rsplit("\n\n", 1)[1])
        out = [{"i": p["i"], "brands": [b for b in ("Rival Books", "Runs Example") if b in p["answer"]]} for p in payload]
        return types.SimpleNamespace(content=[types.SimpleNamespace(type="text", text=json.dumps(out))])


def _setup(monkeypatch, fake, prompts=2):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 1, "code": f"P0{i + 1}", "prompt": f"best bookkeeping {i}",
                                    "prompt_id": f"p_{i}"} for i in range(prompts)])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India", "United Kingdom"], "items": []})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Runs Example",
                                            "competitors": [{"name": "Rival Books", "domain": "rivalbooks.com"}, {"name": "Quiet Co", "domain": "quietco.com"}]})
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(dataforseo, "post", fake)
    _budget(monkeypatch, left=1000.0)
    client = FakeClaude()
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setitem(sys.modules, "anthropic", types.SimpleNamespace(Anthropic=lambda api_key: client))
    return client


def test_three_runs_per_prompt_engine_with_mode_location_web_search_and_full_text(db, monkeypatch):
    fake = FakeDfs()
    claude = _setup(monkeypatch, fake)
    out = llm_runs.run(SITE, 1, ObjectId())
    engines = list(llm_runs.ALL_ENGINES)
    assert out["runs"] == 2 * len(engines) * 3 and out["runs_per_prompt"] == 3 and out["note"] is None
    docs = list(col("ve_platform_runs").find({"site_id": SID}))
    for p in ("best bookkeeping 0", "best bookkeeping 1"):
        for e in engines:
            assert sorted(d["run_number"] for d in docs if d["prompt"] == p and d["engine"] == e) == [1, 2, 3]
    by = {d["engine"]: d for d in docs if d["run_number"] == 1 and d["prompt"] == "best bookkeeping 0"}
    # 6.2 session mode and location
    assert by["chatgpt"]["session_mode"] == "api_logged_out" and by["google_aio"]["session_mode"] == "serp_api"
    assert by["chatgpt"]["location"] == "India" and by["chatgpt"]["location_code"] == "IN"
    assert by["chatgpt"]["location_param"] == "web_search_country_iso_code" and by["chatgpt"]["location_source"] == "keyword_set"
    assert by["gemini"]["location"] is None and by["gemini"]["location_note"] == "engine API has no location parameter"
    assert by["google_ai_mode"]["location"] == "India" and by["google_ai_mode"]["location_param"] == "location_name"
    sent = [t for ep, t in fake.calls if "chat_gpt" in ep][0]
    assert sent["web_search_country_iso_code"] == "IN"
    assert all("web_search_country_iso_code" not in t for ep, t in fake.calls if "gemini" in ep)
    assert [t for ep, t in fake.calls if ep.startswith("serp/")][0]["location_name"] == "India"
    # 6.4 web search evidence
    assert by["chatgpt"]["web_search"] is True and by["chatgpt"]["web_search_evidence"] == "result.web_search"
    assert by["perplexity"]["web_search"] is False
    assert by["gemini"]["web_search"] is True and "annotations" in by["gemini"]["web_search_evidence"]
    assert by["gemini"]["cited_urls"] == ["https://rivalbooks.com/g"]  # direct URL, not the Vertex redirect
    assert by["google_aio"]["web_search"] is None and by["google_aio"]["web_search_evidence"].startswith("not applicable")
    # 6.3 the whole answer goes to brand extraction; the late brand past 2,000 characters is found
    assert by["claude"]["answer_chars"] > 2000 and "Runs Example" in by["claude"]["brands_named"]
    assert by["claude"]["brands_status"] == "ok" and by["claude"]["mentioned"] is True
    assert any(LONG_TAIL[:50] in p and "Also Runs Example" in p for p in claude.prompts)
    assert by["claude"]["competitors_mentioned"] == ["Rival Books"]
    # A second call in the same week asks nothing again.
    n_calls = len(fake.calls)
    assert llm_runs.run(SITE, 1, ObjectId())["runs"] == 0 and len(fake.calls) == n_calls
    # A missing run number (job died part way) is filled, and only that one.
    col("ve_platform_runs").delete_many({"site_id": SID, "run_number": 3, "engine": "claude"})
    again = llm_runs.run(SITE, 1, ObjectId())
    assert again["runs"] == 2 and {d["run_number"] for d in col("ve_platform_runs").find({"site_id": SID, "engine": "claude"})} == {1, 2, 3}


def test_refused_country_runs_again_without_location_and_says_so(db, monkeypatch):
    fake = FakeDfs(refuse_country="IN")
    _setup(monkeypatch, fake, prompts=1)
    llm_runs.run(SITE, 1, ObjectId())
    d = col("ve_platform_runs").find_one({"site_id": SID, "engine": "claude", "run_number": 1})
    assert d["location"] is None and d["location_code"] is None and "refused country IN" in d["location_note"]
    assert d["has_answer"] is True


def test_brand_extraction_failure_is_marked_not_silent(db, monkeypatch):
    _setup(monkeypatch, FakeDfs(), prompts=1)

    def boom(**k):
        raise RuntimeError("down")
    monkeypatch.setitem(sys.modules, "anthropic", types.SimpleNamespace(
        Anthropic=lambda api_key: types.SimpleNamespace(messages=types.SimpleNamespace(create=boom))))
    llm_runs.run(SITE, 1, ObjectId())
    d = col("ve_platform_runs").find_one({"site_id": SID, "engine": "chatgpt"})
    assert d["brands_named"] == [] and d["brands_status"] == "failed"


def test_web_search_ran_evidence():
    assert llm_runs.web_search_ran({"web_search": False}, ["u"], True) == (False, "result.web_search")
    assert llm_runs.web_search_ran({}, ["u"], True)[0] is True
    assert llm_runs.web_search_ran({}, [], True)[0] is True
    assert llm_runs.web_search_ran({}, [], False) == (None, "no result.web_search flag and no annotations in the response")


def test_batches_respect_count_and_size():
    b = llm_runs._batches(["x" * 100] * 25)
    assert [len(x) for x in b] == [10, 10, 5]
    big = llm_runs._batches(["x" * 100000, "y" * 100000, "z"])
    assert big == [[0], [1, 2]]


def test_country_iso():
    assert llm_runs.country_iso("United Kingdom") == "GB" and llm_runs.country_iso("London,England,United Kingdom") == "GB"
    assert llm_runs.country_iso("India") == "IN" and llm_runs.country_iso("Atlantis") is None and llm_runs.country_iso(None) is None


# ---------------- 6.1 and 6.8 in the weekly report ----------------

def _report_runs(ws):
    pid = ObjectId()
    docs = []
    # chatgpt: cited in 2 of 3 runs, mentioned in 3 of 3; rival named in run 1
    for k, cited in ((1, True), (2, True), (3, False)):
        docs.append({"engine": "chatgpt", "run_number": k, "cited": cited, "mentioned": True,
                     "competitors_mentioned": ["Rival Books"] if k == 1 else []})
    # claude: cited in 1 of 3 runs, mentioned once; rival in all three, older run without the stored field
    for k in (1, 2, 3):
        docs.append({"engine": "claude", "run_number": k, "cited": k == 1, "mentioned": k == 1,
                     **({"competitors_mentioned": ["Rival Books"]} if k < 3 else {"brands_named": ["Rival Books Ltd"]})})
    # a retried job stored run 2 of claude again: counted once
    docs.append({**docs[-2], "captured_at": ws + timedelta(hours=5)})
    out = []
    for d in docs:
        out.append({"site_id": SID, "prompt_set_version": 1, "prompt_id": pid, "prompt_code": "P01", "prompt": "best bookkeeping 0",
                    "week_start": ws, "captured_at": ws + timedelta(hours=1), "has_answer": True, "brands_named": [], **d})
    col("ve_platform_runs").insert_many(out)


def test_measure_counts_all_runs_k_of_n_and_sov_by_engine(db, monkeypatch):
    col("plugin_sites").insert_one(SITE)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best bookkeeping 0"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1,
                                            "competitors": [{"name": "Rival Books", "domain": "rivalbooks.com"}, {"name": "Quiet Co"}]})
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    _report_runs(llm_runs.week_start())
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["runs"] == 6  # 3 chatgpt + 3 claude; the repeated run 2 is not double counted
    assert w["citation_rate"] == round(3 / 6, 4) and w["mention_rate"] == round(4 / 6, 4)
    pp = {p["engine"]: p for p in w["per_prompt"]}
    assert pp["chatgpt"]["cited_runs"] == 2 and pp["chatgpt"]["runs"] == 3 and pp["chatgpt"]["cited"] is True
    assert pp["chatgpt"]["cited_label"] == "2 of 3" and pp["chatgpt"]["run_numbers"] == [1, 2, 3]
    assert pp["claude"]["cited_label"] == "1 of 3" and pp["claude"]["cited"] is False and pp["claude"]["mentioned"] is False
    assert w["engines"]["chatgpt"]["citation_rate"] == round(2 / 3, 4)
    s = w["sov_by_engine"]
    assert s["chatgpt"]["brand_mentions"] == 3 and s["chatgpt"]["total_mentions"] == 4 and s["chatgpt"]["sov"] == 0.75 and s["chatgpt"]["runs"] == 3
    assert s["claude"]["brand_mentions"] == 1 and s["claude"]["total_mentions"] == 4 and s["claude"]["sov"] == 0.25
    assert s["claude"]["competitor_mentions"] == {"Rival Books": 3, "Quiet Co": 0}
    assert w["runs_per_prompt_max"] == 3 and "2 of 3" in w["rate_method"] and not DASH.search(w["rate_method"])


def test_sov_without_competitors_is_null_with_reason():
    out = measure.engine_sov([{"engine": "claude", "mentioned": True}], [], [])
    assert out["claude"]["sov"] is None and "no competitors" in out["claude"]["note"]
    assert measure.majority(2, 3) is True and measure.majority(1, 2) is False and measure.majority(0, 0) is None


# ---------------- citation gap reads every run ----------------

def test_citation_gap_merges_runs_by_majority():
    pid = ObjectId()
    base = {"prompt_id": pid, "prompt": "q", "engine": "chatgpt", "has_answer": True, "brands_named": [], "cited_names": []}
    runs = [{**base, "run_number": 1, "cited": True, "cited_urls": ["https://acme.co.uk/"], "answer": "a"},
            {**base, "run_number": 2, "cited": False, "cited_urls": ["https://wise.com/x"], "answer": "b"},
            {**base, "run_number": 3, "cited": False, "cited_urls": ["https://wise.com/x", "https://gov.uk/y"], "answer": "c"}]
    ctx = {"platform_runs": runs, "prompts": [{"_id": pid, "prompt_id": "pA", "prompt": "q"}]}
    g = cg.group_runs(ctx)["pA"]["runs"][0]
    assert g["cited"] is False and g["cited_runs"] == 1 and g["answered_runs"] == 3 and g["run_count"] == 3
    assert g["cited_urls"] == ["https://acme.co.uk/", "https://wise.com/x", "https://gov.uk/y"]
    assert "a" in g["answer"] and "c" in g["answer"]
    runs[1]["cited"] = True
    assert cg.group_runs(ctx)["pA"]["runs"][0]["cited"] is True  # 2 of 3


def test_baseline_keeps_runs_two_and_three(db):
    from dfve import target
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"], "items": []})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    pid = col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "prompt": "q one", "prompt_id": "p_1"}).inserted_id
    ws = llm_runs.week_start() - timedelta(days=7)
    col("ve_platform_runs").insert_many([
        {"site_id": SID, "prompt_set_version": 1, "prompt_id": pid, "prompt": "q one", "engine": e, "week_start": ws, "run_number": k,
         "captured_at": ws + timedelta(hours=k), "has_answer": True, "cited": k < 3, "mentioned": k == 1}
        for e in ("chatgpt",) for k in (1, 2, 3)])
    try:
        target.freeze_baseline(SID)
        b = col("ve_baselines").find_one({"site_id": SID})
        p = b["per_prompt"][0]
        assert b["per_engine"]["chatgpt"]["runs"] == 3 and b["per_engine"]["chatgpt"]["citation_rate"] == round(2 / 3, 4)
        assert p["cited_label"] == "2 of 3" and p["cited"] is True and p["mentioned_label"] == "1 of 3" and p["mentioned"] is False
        assert p["mentioned_any"] is True and not any("fewer than 3 runs" in n for n in b["notes"])
    finally:
        col("ve_baselines").delete_many({"site_id": SID})


# ---------------- review regressions ----------------

def test_timeout_is_not_relabelled_as_a_refused_country(db, monkeypatch):
    """Only a field error (40501/40503 or the country field named) is retried without the country."""
    calls = []

    def flaky(endpoint, task, **k):
        calls.append(dict(task))
        raise dataforseo.DfsError("DataForSEO did not answer (ReadTimeout).")
    monkeypatch.setattr(dataforseo, "post", flaky)
    with pytest.raises(dataforseo.DfsError):
        llm_runs.ask("claude", "q", host=HOST, site_id=SID, job_id=None, location={"location_name": "India", "country_iso": "IN"})
    assert len(calls) == 1 and calls[0]["web_search_country_iso_code"] == "IN"
    assert llm_runs.refused_country(dataforseo.DfsError("DataForSEO task error 40501: Invalid Field"))
    assert not llm_runs.refused_country(dataforseo.DfsError("DataForSEO task error 40200: Payment Required."))


class _Resp:
    def __init__(self, cost, endpoint):
        self.status_code, self._cost, self._ep = 200, cost, endpoint

    def json(self):
        if "serp/" in self._ep:
            res = {"items": [{"type": "ai_overview", "markdown": "Some answer.", "references": []}]}
        else:
            res = {"model_name": "m", "web_search": True, "items": [{"type": "message", "sections": [{"type": "text", "text": "An answer."}]}]}
        return {"status_code": 20000, "cost": self._cost, "tasks": [{"status_code": 20000, "cost": self._cost, "result": [res]}]}


def test_fifty_prompt_site_three_runs_never_exceeds_the_monthly_cap(db, monkeypatch):
    """Real budget and ledger, fake HTTP that charges each call's estimate, the 4 worker
    threads as in production. Five weekly jobs in one month on a 50 prompt site stay under USD 10."""
    import threading
    import time
    from datetime import datetime, timezone
    host = "cap-sim.example"
    site = {**SITE, "host": host}
    col("ve_cost_ledger").delete_many({"host": host})
    col("ve_cost_caps").delete_many({"host": host})
    est = {**{f"ai_optimization/{v[0]}/llm_responses/live": v[2] for v in llm_runs.ENGINES.values()},
           **{v[0]: v[2] for v in llm_runs.SERP_ENGINES.values()}}
    lock, peak, live = threading.Lock(), [0], [0]

    def fake_post(url, json=None, **k):
        ep = url.split("/v3/", 1)[1]
        with lock:
            live[0] += 1
            peak[0] = max(peak[0], live[0])
        time.sleep(0.01)
        with lock:
            live[0] -= 1
        return _Resp(est[ep], ep)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 1, "code": f"P{i:02d}", "prompt": f"prompt number {i}"}
                                   for i in range(50)])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"], "items": []})
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "x")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "y")
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(dataforseo.httpx, "post", fake_post)
    try:
        spent_by_week = []
        for wk in range(5):
            ws = datetime(2026, 1, 5, tzinfo=timezone.utc) + timedelta(days=7 * wk)
            monkeypatch.setattr(llm_runs, "week_start", lambda d=None, ws=ws: ws)
            out = llm_runs.run(site, 1, ObjectId())
            spent_by_week.append(budget.get_budget(host)["spent"])
            if wk == 0:
                assert out["runs_per_prompt"] == 3 and 0 < out["prompts"] < 50 and "of 50 prompts" in out["note"]
                runs = list(col("ve_platform_runs").find({"site_id": SID, "week_start": ws}))
                assert len(runs) == out["prompts"] * len(llm_runs.ALL_ENGINES) * 3
        assert spent_by_week[-1] <= budget.get_budget(host)["cap"] == config.DEFAULT_CAP_USD
        # the last week may use what is left; then nothing more goes out
        col("ve_cost_caps").insert_one({"host": host, "provider": "dataforseo", "cost_cap_usd": spent_by_week[-1] + 0.3})
        ws = datetime(2026, 2, 9, tzinfo=timezone.utc)
        monkeypatch.setattr(llm_runs, "week_start", lambda d=None: ws)
        llm_runs.run(site, 1, ObjectId())
        assert budget.get_budget(host)["spent"] <= spent_by_week[-1] + 0.3 + 1e-9
        assert peak[0] >= 1
    finally:
        col("ve_cost_ledger").delete_many({"host": host})
        col("ve_cost_caps").delete_many({"host": host})


def test_reserve_counts_calls_in_flight(monkeypatch):
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": "h", "cap": 1.0, "spent": 0.9, "left": 0.1})
    budget.reserve("h", 0.06)
    try:
        with pytest.raises(budget.CapReached):
            budget.reserve("h", 0.06)  # the first call is not recorded yet but its money is held
    finally:
        budget.release("h", 0.06)
    budget.reserve("h", 0.06)
    budget.release("h", 0.06)
