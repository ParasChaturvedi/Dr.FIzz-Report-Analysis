"""Block 6 AI engine runs: 3 runs per prompt per engine per calendar month, one pass a week (6.1, owner decision 2026-12-08), session mode and location (6.2),
full answer brand extraction (6.3), web search evidence (6.4) and share of voice per engine (6.8).
DataForSEO and Claude are always mocked; Mongo is the test database."""
import json
import re
import sys
import types
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import budget, config, dataforseo, llm_runs, measure
from dfve.db import col
from dfve.families import citation_gap as cg

SID = "engine-test-llm-runs"
HOST = "runs.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {}}
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles",
        "ve_dfs_snapshots", "ve_weekly_reports", "ve_crawls", "ve_findings", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots",
        "ve_llm_month_plans")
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


# A fixed month for the clock: 1 March 2027 is a Monday, 31 days, so 3 weekly passes fit.
MONTH = datetime(2027, 3, 1, tzinfo=timezone.utc)
WEEK1 = MONTH + timedelta(hours=9)


def _clock(monkeypatch, when):
    monkeypatch.setattr(llm_runs, "_now", lambda: when)


def _reserve(now=WEEK1):
    """Money the plan keeps for the month's analysis DataForSEO pull (empty ledger: the floor estimate)."""
    return llm_runs.OTHER_MONTHLY_FLOOR_USD


# ---------------- 6.1 monthly budget for 3 runs ----------------

def test_plan_keeps_three_runs_and_cuts_prompts_first(db, monkeypatch):
    per3 = llm_runs.PER_PROMPT * 3
    assert llm_runs.passes_possible(WEEK1) == 3
    _budget(monkeypatch, left=per3 * 20 + _reserve() + 0.01)
    p = llm_runs.plan_month(SITE, 20, now=WEEK1)
    assert (p["prompts"], p["runs"], p["note"]) == (20, 3, None)
    assert p["budget"]["reserve_other_usd"] == round(_reserve(), 4) and "not pulled yet" in p["budget"]["other_monthly_basis"]
    # the same money without the reserve would have covered 20 prompts: the reserve is really kept back
    _budget(monkeypatch, left=per3 * 20 + 0.01)
    assert llm_runs.plan_month(SITE, 20, now=WEEK1)["prompts"] < 20
    _budget(monkeypatch, left=per3 * 8 + _reserve() + 0.01)
    p = llm_runs.plan_month(SITE, 20, now=WEEK1)
    assert (p["prompts"], p["runs"]) == (8, 3) and "8 of 20 prompts run this month" in p["note"] and "3 times" in p["note"]
    assert not DASH.search(p["note"])


def test_plan_drops_to_fewer_runs_with_a_note_then_to_none(db, monkeypatch):
    one = llm_runs.PER_PROMPT
    _budget(monkeypatch, left=one * 2 * 6 + _reserve() + 0.01)  # 3 runs would leave 4 prompts (< 5); 2 runs give 6
    p = llm_runs.plan_month(SITE, 20, now=WEEK1)
    assert (p["prompts"], p["runs"]) == (6, 2) and "Only 2 runs" in p["note"] and "instead of 3" in p["note"]
    _budget(monkeypatch, left=one * 5 + _reserve() + 0.01)
    p = llm_runs.plan_month(SITE, 20, now=WEEK1)
    assert (p["prompts"], p["runs"]) == (5, 1) and "Only 1 run per prompt" in p["note"]
    _budget(monkeypatch, left=one * 2 + _reserve())
    p = llm_runs.plan_month(SITE, 20, now=WEEK1)
    assert (p["prompts"], p["runs"]) == (0, 0) and "Not enough" in p["note"] and "kept for" in p["note"]
    assert not DASH.search(p["note"])


def test_plan_late_in_the_month_fits_fewer_passes(db, monkeypatch):
    _budget(monkeypatch, left=1000.0)
    late = MONTH + timedelta(days=27)  # 28 March: only one weekly pass left before April
    p = llm_runs.plan_month(SITE, 20, now=late)
    assert (p["prompts"], p["runs"]) == (20, 1) and "month ends before 3 weekly passes fit" in p["note"]


def test_other_monthly_usd_reserves_the_single_analysis_pull_then_zero(db):
    """The analysis DataForSEO data is pulled once a month: before that pull the plan keeps its cost back
    (last month's ledger, at least the floor, AI calls left out); once it is in this month's ledger, 0."""
    host = "reserve.example"
    col("ve_cost_ledger").delete_many({"host": host})
    try:
        usd, basis = llm_runs.other_monthly_usd(host, WEEK1)
        assert usd == llm_runs.OTHER_MONTHLY_FLOOR_USD and "estimate" in basis
        col("ve_cost_ledger").insert_many([
            {"host": host, "provider": "dataforseo", "usd": 0.25, "endpoint": "dataforseo_labs/google/ranked_keywords/live", "at": WEEK1 - timedelta(days=7)},
            {"host": host, "provider": "dataforseo", "usd": 0.1, "endpoint": "dataforseo_labs/google/keyword_ideas/live", "at": WEEK1 - timedelta(days=6)},
            # AI checks and LLM Mentions are not part of the analysis pull
            {"host": host, "provider": "dataforseo", "usd": 5.0, "endpoint": "ai_optimization/claude/llm_responses/live", "at": WEEK1 - timedelta(days=7)},
            {"host": host, "provider": "dataforseo", "usd": 1.0, "endpoint": "ai_optimization/llm_mentions/target_metrics/live", "at": WEEK1 - timedelta(days=7)},
            {"host": host, "provider": "dataforseo", "usd": 2.0, "endpoint": "serp/google/ai_mode/live/advanced", "at": WEEK1 - timedelta(days=7)},
            # two months ago: not counted
            {"host": host, "provider": "dataforseo", "usd": 3.0, "endpoint": "dataforseo_labs/google/ranked_keywords/live", "at": WEEK1 - timedelta(days=40)},
        ])
        usd, basis = llm_runs.other_monthly_usd(host, WEEK1)
        assert usd == 0.35 and "ledger" in basis and not DASH.search(basis)
        col("ve_cost_ledger").insert_one({"host": host, "provider": "dataforseo", "usd": 0.04,
                                          "endpoint": "dataforseo_labs/google/ranked_keywords/live", "at": WEEK1 + timedelta(hours=1)})
        usd, basis = llm_runs.other_monthly_usd(host, WEEK1 + timedelta(days=8))
        assert usd == 0.0 and "already pulled" in basis
        p = llm_runs.plan_month({**SITE, "host": host}, 5, now=WEEK1 + timedelta(days=8))
        assert p["budget"]["reserve_other_usd"] == 0.0 and not DASH.search(p["note"] or "")
    finally:
        col("ve_cost_ledger").delete_many({"host": host})


def test_geo_job_runs_llm_mentions_before_the_ai_run_plan(db, monkeypatch):
    """LLM Mentions are paid first, so the month's AI run plan is sized on the money left after them."""
    from dfve import geo, llm_mentions, shortlist, target
    order = []
    col("plugin_sites").insert_one(SITE)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best widgets"})
    monkeypatch.setattr(shortlist, "build_shortlist", lambda *a, **k: {"items": [], "notes": [], "shortlist_note": None, "locations": [],
                                                                         "weights": {}, "weights_version": 1})
    monkeypatch.setattr(target, "run", lambda *a, **k: {})
    monkeypatch.setattr(target, "freeze_baseline", lambda *a, **k: {})
    monkeypatch.setattr(measure, "build", lambda *a, **k: {})
    monkeypatch.setattr(llm_mentions, "run", lambda *a, **k: order.append("mentions") or {})
    monkeypatch.setattr(llm_runs, "run", lambda *a, **k: order.append("ai_runs") or {})
    lease = types.SimpleNamespace(progress=lambda *a, **k: None)
    geo.run({"site_id": SID, "_id": ObjectId()}, lease)
    assert order == ["mentions", "ai_runs"]


# ---------------- fake DataForSEO ----------------

LONG_TAIL = "filler sentence about bookkeeping. " * 200  # pushes the late brand past 2,000 characters


class FakeDfs:
    def __init__(self, refuse_country=None):
        self.calls = []
        self.refuse_country = refuse_country

    def __call__(self, endpoint, task, *, host, site_id, job_id, estimate, **_):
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


def test_monthly_passes_one_a_week_then_cached(db, monkeypatch):
    """Run 1 in the month's first geo job, run 2 a week later, run 3 the week after; the fourth
    week asks nothing and uses the month's cached runs. Every run carries month_start and run_number."""
    fake = FakeDfs()
    claude = _setup(monkeypatch, fake)
    engines = list(llm_runs.ALL_ENGINES)
    _clock(monkeypatch, WEEK1)
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["runs"] == 2 * len(engines) and out["run_number"] == 1 and out["runs_per_prompt"] == 3 and out["note"] is None
    assert out["period"] == "2027-03" and out["passes_done"] == 1 and out["cached"] is False
    docs = list(col("ve_platform_runs").find({"site_id": SID}))
    assert {d["run_number"] for d in docs} == {1} and all(d["month_start"] == MONTH and d["week_start"] == MONTH for d in docs)
    by = {d["engine"]: d for d in docs if d["prompt"] == "best bookkeeping 0"}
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
    plan = col("ve_llm_month_plans").find_one({"site_id": SID})
    assert plan["month"] == "2027-03" and plan["runs_planned"] == 3 and len(plan["prompt_ids"]) == 2
    assert [x["run_number"] for x in plan["passes"]] == [1] and plan["budget"]["left_for_ai"] > 0

    # A second job in the same week asks nothing again.
    n_calls = len(fake.calls)
    _clock(monkeypatch, WEEK1 + timedelta(days=2))
    again = llm_runs.run(SITE, 1, ObjectId())
    assert again["runs"] == 0 and len(fake.calls) == n_calls and "Run 1 of 3" in again["note"] and not DASH.search(again["note"])

    # Weeks 2 and 3: one new pass each, run 2 then run 3, on the same prompts.
    for week, k in ((1, 2), (2, 3)):
        _clock(monkeypatch, WEEK1 + timedelta(days=7 * week))
        out = llm_runs.run(SITE, 1, ObjectId())
        assert out["runs"] == 2 * len(engines) and out["run_number"] == k and out["passes_done"] == k
        new = list(col("ve_platform_runs").find({"site_id": SID, "run_number": k}))
        assert all(d["month_start"] == MONTH and d["week_start"] == MONTH + timedelta(days=7 * week) for d in new)
    for p in ("best bookkeeping 0", "best bookkeeping 1"):
        for e in engines:
            assert sorted(d["run_number"] for d in col("ve_platform_runs").find({"site_id": SID, "prompt": p, "engine": e})) == [1, 2, 3]

    # Week 4: the month's 3 runs are done; no AI engine is asked, the cached runs are used.
    n_calls = len(fake.calls)
    _clock(monkeypatch, WEEK1 + timedelta(days=21))
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["runs"] == 0 and out["cached"] is True and len(fake.calls) == n_calls
    assert "3 runs per prompt are done" in out["note"] and "2027-04-01" in out["note"] and not DASH.search(out["note"])

    # Next month: a new plan and run 1 again.
    _clock(monkeypatch, datetime(2027, 4, 5, 9, tzinfo=timezone.utc))
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["run_number"] == 1 and out["period"] == "2027-04" and out["runs"] == 2 * len(engines)
    assert col("ve_llm_month_plans").count_documents({"site_id": SID}) == 2


def test_retry_fills_only_the_current_pass(db, monkeypatch):
    fake = FakeDfs()
    _setup(monkeypatch, fake)
    _clock(monkeypatch, WEEK1)
    llm_runs.run(SITE, 1, ObjectId())
    _clock(monkeypatch, WEEK1 + timedelta(days=7))
    llm_runs.run(SITE, 1, ObjectId())
    # The job died part way through run 2 (claude) and run 1 lost a row too.
    col("ve_platform_runs").delete_many({"site_id": SID, "run_number": 2, "engine": "claude"})
    col("ve_platform_runs").delete_many({"site_id": SID, "run_number": 1, "engine": "perplexity", "prompt": "best bookkeeping 0"})
    n_calls = len(fake.calls)
    _clock(monkeypatch, WEEK1 + timedelta(days=8))  # retried the next day: same pass
    again = llm_runs.run(SITE, 1, ObjectId())
    assert again["runs"] == 2 and again["run_number"] == 2 and len(fake.calls) == n_calls + 2
    assert all("claude" in ep for ep, _ in fake.calls[n_calls:])
    assert {d["run_number"] for d in col("ve_platform_runs").find({"site_id": SID, "engine": "claude"})} == {1, 2}
    # the gap in an earlier pass is not refilled; that pair is reported as k of 2
    assert col("ve_platform_runs").count_documents({"site_id": SID, "engine": "perplexity", "prompt": "best bookkeeping 0", "run_number": 1}) == 0
    assert col("ve_platform_runs").count_documents({"site_id": SID, "run_number": 3}) == 0


def test_month_prompt_list_is_fixed_after_run_one(db, monkeypatch):
    fake = FakeDfs()
    _setup(monkeypatch, fake, prompts=8)
    per3 = sum(v[2] for v in llm_runs.ALL_ENGINES.values()) * 3
    _budget(monkeypatch, left=per3 * 6 + _reserve() + 0.01)  # 6 of 8 prompts fit 3 runs
    _clock(monkeypatch, WEEK1)
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["prompts"] == 6 and "6 of 8 prompts run this month" in out["note"]
    first = {d["prompt"] for d in col("ve_platform_runs").find({"site_id": SID, "run_number": 1})}
    assert len(first) == 6
    # Money changes later in the month (more, or less): runs 2 and 3 still ask the same 6 prompts.
    _budget(monkeypatch, left=1000.0)
    _clock(monkeypatch, WEEK1 + timedelta(days=7))
    llm_runs.run(SITE, 1, ObjectId())
    _budget(monkeypatch, left=per3 / 3 * 6 + _reserve(WEEK1 + timedelta(days=14)) + 0.01)  # just enough for run 3 of the 6
    _clock(monkeypatch, WEEK1 + timedelta(days=14))
    llm_runs.run(SITE, 1, ObjectId())
    for k in (2, 3):
        assert {d["prompt"] for d in col("ve_platform_runs").find({"site_id": SID, "run_number": k})} == first
    assert col("ve_llm_month_plans").count_documents({"site_id": SID}) == 1


def test_pass_never_spends_the_weekly_analysis_reserve(db, monkeypatch):
    """The plan is sized on estimates. When the money left after the analysis reserve no longer
    covers a pass (real charges ran above the estimates), the pass is cut to whole prompts and says so."""
    fake = FakeDfs()
    _setup(monkeypatch, fake, prompts=4)
    one = sum(v[2] for v in llm_runs.ALL_ENGINES.values())
    _clock(monkeypatch, WEEK1)
    llm_runs.run(SITE, 1, ObjectId())  # run 1 on all 4 prompts (plenty of money)
    later = WEEK1 + timedelta(days=7)
    _budget(monkeypatch, left=one * 2.5 + _reserve(later))  # only 2 whole prompts fit before the reserve
    _clock(monkeypatch, later)
    n_calls = len(fake.calls)
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["run_number"] == 2 and out["runs"] == 2 * len(llm_runs.ALL_ENGINES)
    assert len(fake.calls) == n_calls + 2 * len(llm_runs.ALL_ENGINES)
    assert "Run 2 asked 2 of 4 prompts" in out["note"] and not DASH.search(out["note"])
    # No money at all past the reserve: nothing is asked, the pass is not marked started.
    _budget(monkeypatch, left=_reserve(later + timedelta(days=7)))
    _clock(monkeypatch, later + timedelta(days=7))
    n_calls = len(fake.calls)
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["runs"] == 0 and len(fake.calls) == n_calls and "Run 3 asked 0 of 4 prompts" in out["note"]
    assert [x["run_number"] for x in col("ve_llm_month_plans").find_one({"site_id": SID})["passes"]] == [1, 2]


def test_ai_cost_ratio_reads_real_charges_against_estimates(db):
    host = "ratio.example"
    col("ve_cost_ledger").delete_many({"host": host})
    try:
        assert llm_runs.ai_cost_ratio(host) == 1.0
        now = datetime.now(timezone.utc)
        ep = "ai_optimization/claude/llm_responses/live"
        col("ve_cost_ledger").insert_many([
            {"host": host, "provider": "dataforseo", "usd": llm_runs.ENGINES["claude"][2] * 1.5, "endpoint": ep, "at": now},
            {"host": host, "provider": "dataforseo", "usd": 5.0, "endpoint": "dataforseo_labs/google/ranked_keywords/live", "at": now}])
        assert abs(llm_runs.ai_cost_ratio(host) - 1.5) < 1e-9
    finally:
        col("ve_cost_ledger").delete_many({"host": host})


def test_later_passes_keep_the_engines_run_one_was_planned_for(db, monkeypatch):
    fake = FakeDfs()
    _setup(monkeypatch, fake)
    col("ve_keyword_sets").update_one({"site_id": SID}, {"$set": {"locations": []}})  # no search location at run 1
    _clock(monkeypatch, WEEK1)
    first = llm_runs.run(SITE, 1, ObjectId())
    assert first["run_number"] == 1 and not any(ep.startswith("serp/") for ep, _ in fake.calls)
    col("ve_keyword_sets").update_one({"site_id": SID}, {"$set": {"locations": ["India"]}})  # known from week 2
    _clock(monkeypatch, WEEK1 + timedelta(days=7))
    n_calls = len(fake.calls)
    out = llm_runs.run(SITE, 1, ObjectId())
    assert out["run_number"] == 2 and not any(ep.startswith("serp/") for ep, _ in fake.calls[n_calls:])
    assert {d["engine"] for d in col("ve_platform_runs").find({"site_id": SID, "run_number": 2})} == set(llm_runs.ENGINES)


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


# ---------------- 6.1 and 6.8 in the weekly report (the month's runs) ----------------

def _report_runs(ws, month=None):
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
                    "week_start": ws, "captured_at": ws + timedelta(hours=1), "has_answer": True, "brands_named": [],
                    **({"month_start": month} if month else {}), **d})
    col("ve_platform_runs").insert_many(out)


def test_measure_counts_all_runs_k_of_n_and_sov_by_engine(db, monkeypatch):
    col("plugin_sites").insert_one(SITE)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best bookkeeping 0"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1,
                                            "competitors": [{"name": "Rival Books", "domain": "rivalbooks.com"}, {"name": "Quiet Co"}]})
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    _clock(monkeypatch, WEEK1 + timedelta(days=15))
    # the three passes came in three different weeks of the month; all of them count
    _report_runs(MONTH, month=MONTH)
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
    ap = w["ai_period"]
    assert ap["period"] == "2027-03" and ap["runs_complete"] == "3 of 3" and ap["passes_done"] == 3
    assert ap["fallback_previous_month"] is False and ap["cached"] is True  # nothing new came in this week


def test_measure_uses_the_current_month_else_the_previous_one(db, monkeypatch):
    col("plugin_sites").insert_one(SITE)
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best bookkeeping 0"})
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    _clock(monkeypatch, WEEK1)
    feb = datetime(2027, 2, 15, tzinfo=timezone.utc)
    # older runs without month_start: the month comes from captured_at
    _report_runs(feb)
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["runs"] == 6 and w["ai_period"]["period"] == "2027-02" and w["ai_period"]["fallback_previous_month"] is True
    assert w["ai_period"]["runs_complete"] == "3 of 3" and w["ai_period"]["cached"] is True
    # run 1 of March arrives: the report switches to March, 1 of 3 passes
    col("ve_platform_runs").insert_one({"site_id": SID, "prompt_set_version": 1, "prompt": "best bookkeeping 0", "engine": "chatgpt",
                                        "run_number": 1, "week_start": MONTH, "month_start": MONTH, "captured_at": WEEK1,
                                        "has_answer": True, "cited": True, "mentioned": True, "brands_named": []})
    col("ve_llm_month_plans").insert_one({"site_id": SID, "month_start": MONTH, "prompt_set_version": 1, "runs_planned": 3, "prompt_ids": []})
    measure.build(SITE)
    w = col("ve_weekly_reports").find_one({"site_id": SID})
    assert w["runs"] == 1 and w["citation_rate"] == 1.0 and w["ai_period"]["period"] == "2027-03"
    assert w["ai_period"]["runs_complete"] == "1 of 3" and w["ai_period"]["fallback_previous_month"] is False
    assert w["ai_period"]["cached"] is False
    # UI spot checks (no week_start, no month_start) never count
    col("ve_platform_runs").insert_one({"site_id": SID, "prompt": "best bookkeeping 0", "engine": "chatgpt_ui", "week_start": None,
                                        "month_start": None, "month": "2027-03", "captured_at": WEEK1, "has_answer": True, "cited": False})
    measure.build(SITE)
    assert col("ve_weekly_reports").find_one({"site_id": SID})["runs"] == 1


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
    col("ve_platform_runs").insert_many([
        {"site_id": SID, "prompt_set_version": 1, "prompt_id": pid, "prompt": "q one", "engine": e, "run_number": k,
         "week_start": MONTH + timedelta(days=7 * (k - 1)), "month_start": MONTH,
         "captured_at": MONTH + timedelta(days=7 * (k - 1), hours=1), "has_answer": True, "cited": k < 3, "mentioned": k == 1}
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
    threads as in production. Five weekly geo jobs in one month on a 50 prompt site: three
    passes on one fixed prompt list, then two weeks with no AI call, all under USD 10 with the
    weekly analysis reserve still free."""
    import threading
    import time
    host = "cap-sim.example"
    site = {**SITE, "host": host}
    col("ve_cost_ledger").delete_many({"host": host})
    col("ve_cost_caps").delete_many({"host": host})
    est = {**{f"ai_optimization/{v[0]}/llm_responses/live": v[2] for v in llm_runs.ENGINES.values()},
           **{v[0]: v[2] for v in llm_runs.SERP_ENGINES.values()}}
    lock, peak, live, calls = threading.Lock(), [0], [0], [0]

    def fake_post(url, json=None, **k):
        ep = url.split("/v3/", 1)[1]
        with lock:
            live[0] += 1
            calls[0] += 1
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
        spent_by_week, prompts_by_pass = [], {}
        for wk in range(5):
            _clock(monkeypatch, WEEK1 + timedelta(days=7 * wk))
            before = calls[0]
            out = llm_runs.run(site, 1, ObjectId())
            spent_by_week.append(budget.get_budget(host)["spent"])
            if wk == 0:
                assert out["runs_per_prompt"] == 3 and 0 < out["prompts"] < 50 and "of 50 prompts" in out["note"]
            if wk < 3:
                runs = list(col("ve_platform_runs").find({"site_id": SID, "run_number": wk + 1}))
                assert len(runs) == out["prompts"] * len(llm_runs.ALL_ENGINES) and out["run_number"] == wk + 1, out
                prompts_by_pass[wk + 1] = {r["prompt"] for r in runs}
            else:
                assert calls[0] == before and out["runs"] == 0 and out["cached"] is True
        assert prompts_by_pass[1] == prompts_by_pass[2] == prompts_by_pass[3]
        cap = budget.get_budget(host)["cap"]
        assert cap == config.DEFAULT_CAP_USD
        # the AI runs leave the reserve for the month's analysis pull unspent (it was not pulled in this test)
        assert spent_by_week[-1] <= cap - llm_runs.OTHER_MONTHLY_FLOOR_USD + 1e-9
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


def test_profile_location_always_reaches_the_serp_engines(db, monkeypatch):
    """B9-08: Google AI Overviews and AI Mode never drop out for a site whose business profile stores a location,
    whatever week it is: no keyword set and no DataForSEO snapshot are needed."""
    fake = FakeDfs()
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "best bookkeeping 0", "prompt_id": "p_0"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Runs Example",
                                            "locations": [{"country": "United Kingdom", "cities": []}]})
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(dataforseo, "post", fake)
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    _budget(monkeypatch, left=1000.0)
    assert col("ve_keyword_sets").count_documents({"site_id": SID}) == 0 and col("ve_dfs_snapshots").count_documents({"site_id": SID}) == 0
    tl = llm_runs.target_location(SITE)
    assert (tl["location_name"], tl["source"], tl["country_iso"]) == ("United Kingdom", "business_profile", "GB")
    for week in range(3):
        _clock(monkeypatch, WEEK1 + timedelta(days=7 * week))
        out = llm_runs.run(SITE, 1, ObjectId())
        assert "AI Overviews and AI Mode were skipped" not in (out.get("note") or "")
        serp = list(col("ve_platform_runs").find({"site_id": SID, "run_number": week + 1, "engine": {"$in": list(llm_runs.SERP_ENGINES)}}))
        assert {d["engine"] for d in serp} == set(llm_runs.SERP_ENGINES), f"week {week + 1}"
        assert all(d["location"] == "United Kingdom" and d["location_source"] == "business_profile" and d["location_note"] is None
                   for d in serp)
    assert all(t["location_name"] == "United Kingdom" for ep, t in fake.calls if ep.startswith("serp/"))
