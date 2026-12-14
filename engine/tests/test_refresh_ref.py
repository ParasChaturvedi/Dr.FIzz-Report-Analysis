"""REF-01 refresh jobs and REF-02 run-time cost check. DataForSEO and Claude are always mocked; Mongo is the
test database (drfizz_paritytest_<pid>, see conftest)."""
import re
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import analyze, budget, bing_ranks, config, copywriter, dataforseo, geo, llm_mentions, llm_runs, measure, paid_cache, \
    refresh, shortlist, target
from dfve.db import col

DASH = re.compile("[–—]")
SID = "engine-test-refresh-ref"
HOST = "refresh.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {}}
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots",
        "ve_paid_cache", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles",
        "ve_llm_month_plans", "ve_llm_mentions", "ve_bing_ranks", "ve_refresh_audit", "ve_shortlist_builds", "ve_jobs",
        "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots", "ve_targets")


class Lease:
    def progress(self, *a, **k):
        pass


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"site_id": SID})
    wipe()
    yield SID
    wipe()


# ---------------- mode ----------------

def test_mode_needs_payload_and_engine_switch(monkeypatch):
    assert refresh.mode({"payload": {}})["refresh"] is False
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    m = refresh.mode({"payload": {"refresh": True, "reuse_prompt_set": True}})
    assert m["refresh"] and not m["repull"] and "did not ask for a re-pull" in m["reason"]
    monkeypatch.setattr(config, "REFRESH_REPULL", False)
    m = refresh.mode({"payload": {"refresh": True, "repull": True}})
    assert not m["repull"] and "switched off on the engine" in m["reason"]
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    assert refresh.mode({"payload": {"refresh": True, "repull": True}})["repull"] is True
    for v, want in (("1", True), ("on", True), ("yes", True), ("0", False), ("", False)):
        import importlib
        monkeypatch.setenv("DFVE_REFRESH_REPULL", v)
        assert importlib.reload(config).REFRESH_REPULL is want
    monkeypatch.delenv("DFVE_REFRESH_REPULL")
    importlib.reload(config)


# ---------------- paid_cache refresh scope ----------------

def test_refresh_scope_refetches_each_key_once_and_keeps_claude_gates(db):
    old = datetime.now(timezone.utc) - timedelta(hours=2)
    paid_cache.put(SID, HOST, "bing_serp", "h1", data={"items": ["old"]}, now=old)
    paid_cache.put(SID, HOST, "claude_copy_run", "month", data={"runs": 1}, now=old)
    calls = []

    def fetch():
        calls.append(1)
        return "ok", {"items": ["new"]}, 0.006
    site = {"site_id": SID, "host": HOST}
    assert paid_cache.get(SID, "bing_serp", "h1")["data"] == {"items": ["old"]}  # outside a refresh: the month's hit
    since = datetime.now(timezone.utc) - timedelta(minutes=1)
    with paid_cache.refresh_scope(since):
        assert paid_cache.get(SID, "bing_serp", "h1") is None
        assert paid_cache.get(SID, "claude_copy_run", "month") is not None, "Claude monthly gates are kept"
        # get_or_fetch keys by key_hash(inputs): seed that key as old first
        h = paid_cache.key_hash({"k": 1})
        paid_cache.put(SID, HOST, "bing_serp", h, data={"items": ["old"]}, now=old)
        d1, m1 = paid_cache.get_or_fetch(site, "bing_serp", {"k": 1}, fetch)
        d2, m2 = paid_cache.get_or_fetch(site, "bing_serp", {"k": 1}, fetch)
    assert calls == [1], "re-pulled exactly once"
    assert d1 == d2 == {"items": ["new"]} and m1["cached"] is False and m2["cached"] is True
    assert col("ve_paid_cache").count_documents({"site_id": SID, "kind": "bing_serp", "input_hash": h}) == 1, "the month doc is replaced"
    assert paid_cache.refresh_since() is None


# ---------------- REF-02 run-time cost check ----------------

def _budgets(monkeypatch, dfs_left=10.0, ant_left=10.0, glob_left=300.0):
    def gb(host, provider="dataforseo"):
        left = dfs_left if provider == "dataforseo" else ant_left
        cap = 10.0
        return {"host": budget.bare_host(host), "provider": provider, "cap": cap, "spent": cap - left, "left": left}
    monkeypatch.setattr(budget, "get_budget", gb)
    monkeypatch.setattr(budget, "get_global_budget", lambda provider="anthropic": {
        "host": "*", "provider": provider, "cap": 300.0, "spent": 300.0 - glob_left, "left": glob_left})


EST = {"parts": [{"key": "keywords", "label": "Keyword data pull", "provider": "dataforseo", "usd": 0.15},
                 {"key": "llm_mentions", "label": "LLM mentions", "provider": "dataforseo", "usd": 0.52},
                 {"key": "brand_extraction", "label": "Brand names in the AI answers (Claude)", "provider": "anthropic", "usd": 0.02}],
       "dataforseo": 0.67, "anthropic": 0.02, "total": 0.69}


def test_check_refuses_whole_refresh_and_counts_holds(db, monkeypatch):
    _budgets(monkeypatch, dfs_left=1.0)
    assert refresh.check(HOST, EST)["ok"] is True
    # Money held by calls in flight elsewhere counts: 0.5 held leaves 0.5, under the 0.67 needed.
    hid = col(budget.HOLDS).insert_one({"host": HOST, "provider": "dataforseo", "usd": 0.5, "owner": "other",
                                        "at": datetime.now(timezone.utc), "expires_at": datetime.now(timezone.utc) + timedelta(minutes=5)}).inserted_id
    try:
        r = refresh.check(HOST, EST)
    finally:
        col(budget.HOLDS).delete_one({"_id": hid})
    assert r["ok"] is False and [s["key"] for s in r["skipped"]] == ["llm_mentions"]
    assert r["message"].startswith("Refresh not started.") and "$0.50 is left" in r["message"] and not DASH.search(r["message"])
    # The global Claude limit refuses too.
    _budgets(monkeypatch, glob_left=0.01)
    r = refresh.check(HOST, EST)
    assert r["ok"] is False and "all websites" in r["message"] and r["skipped"][0]["key"] == "brand_extraction"


def test_gate_writes_one_audit_doc_on_refusal(db, monkeypatch):
    _budgets(monkeypatch, dfs_left=0.05)
    monkeypatch.setattr(refresh, "estimate", lambda site, psv=None, now=None: EST)
    job = {"_id": ObjectId(), "payload": {"refresh": True, "repull": True}}
    g = refresh.gate(SITE, job)
    assert g["ok"] is False
    docs = list(col("ve_refresh_audit").find({"site_id": SID}))
    assert len(docs) == 1
    d = docs[0]
    assert {k: d[k] for k in ("host", "event", "by", "role", "job_id")} == {
        "host": HOST, "event": "refresh_refused", "by": "engine", "role": "engine", "job_id": str(job["_id"])}
    assert d["estimate"] == {"total": 0.69, "dataforseo": 0.67, "anthropic": 0.02} and d["refused"] == g["message"]
    assert [s["key"] for s in d["skipped"]] == ["keywords", "llm_mentions"] and isinstance(d["at"], datetime)
    _budgets(monkeypatch)
    assert refresh.gate(SITE, job)["ok"] is True and col("ve_refresh_audit").count_documents({"site_id": SID}) == 1


def test_estimate_uses_engine_prices(db, monkeypatch):
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test-key")
    _seed_geo()
    monkeypatch.setattr(llm_runs, "engine_routes", lambda engines: {e: ("vps" if e == "gemini" else "dataforseo") for e in engines})
    est = refresh.estimate(SITE, 1)
    parts = {p["key"]: p for p in est["parts"]}
    assert parts["keywords"]["usd"] == llm_runs.OTHER_MONTHLY_FLOOR_USD
    assert parts["llm_mentions"]["count"] == 4 and parts["llm_mentions"]["usd"] == round(4 * dataforseo.LLM_MENTIONS_ESTIMATE, 4)
    assert parts["bing_ranks"]["count"] == 2 and parts["bing_ranks"]["usd"] == round(2 * dataforseo.BING_SERP_ESTIMATE, 4)
    dfs_engines = [e for e in llm_runs.ALL_ENGINES if e != "gemini"]
    assert parts["ai_runs"]["usd"] == round(2 * sum(llm_runs.ALL_ENGINES[e][2] for e in dfs_engines), 4), "VPS engines cost nothing"
    assert parts["brand_extraction"]["provider"] == "anthropic" and parts["brand_extraction"]["usd"] > 0
    assert est["total"] == round(est["dataforseo"] + est["anthropic"], 4)



def test_estimate_prices_only_dataforseo_engines_of_this_months_plan(db, monkeypatch):
    """Since 2026-12-10 ChatGPT, Gemini, Google AI Overviews and Perplexity run on the VPS: a stored plan's engine_plan
    routes are what the refresh pass really runs, so only its DataForSEO engines (Claude, Google AI Mode) are priced,
    the same way refreshCore.js costInputs reads the plan for the Sites page estimate."""
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    _seed_geo()
    # routing at estimate time must not matter once the plan is stored
    monkeypatch.setattr(llm_runs, "engine_routes", lambda engines: {e: "dataforseo" for e in engines})
    ids = [p["_id"] for p in col("ve_prompts").find({"site_id": SID})]
    vps = {"via": "vps", "prompt_ids": ids, "runs_planned": 3}
    col(llm_runs.MONTH_PLANS).insert_one({
        "site_id": SID, "prompt_set_version": 1, "month_start": llm_runs.month_start(), "prompt_ids": ids, "runs_planned": 3,
        "engines": list(llm_runs.ALL_ENGINES), "passes": [],
        "engine_plan": {"chatgpt": vps, "gemini": vps, "perplexity": vps, "google_aio": vps,
                        "claude": {"via": "dataforseo", "prompt_ids": ids[:1], "runs_planned": 3},
                        "google_ai_mode": {"via": "dataforseo", "prompt_ids": ids[:1], "runs_planned": 3}}})
    plan = refresh.ai_plan(SITE, 1)
    assert plan["source"] == "this month's plan"
    assert plan["dataforseo_calls"] == {"claude": 1, "google_ai_mode": 1}
    assert plan["answers"] == 4 * 2 + 2  # VPS answers still need brand extraction
    est = refresh.estimate(SITE, 1)
    parts = {p["key"]: p for p in est["parts"]}
    assert parts["ai_runs"]["usd"] == round(llm_runs.ALL_ENGINES["claude"][2] + llm_runs.ALL_ENGINES["google_ai_mode"][2], 4)
    assert parts["ai_runs"]["count"] == 2


# ---------------- REF-01 analyze ----------------

def _analyze_setup(monkeypatch, fake_site, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "x")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "y")
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "Asia/Kolkata", "locale": "en_IN"}})
    calls, queued = [], []

    def ranked(domain, loc, lang, **k):
        calls.append(loc)
        return {"total_count": 0, "cost_usd": 0.044, "items": []}
    monkeypatch.setattr(dataforseo, "ranked_keywords", ranked)
    monkeypatch.setattr(copywriter, "write", lambda items: ({}, None))
    from dfve import jobs
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: queued.append((a, k)) or {"_id": ObjectId(), "status": "running"})
    return calls, queued


def _job(payload):
    return {"_id": ObjectId(), "site_id": SID, "payload": payload, "created_at": datetime.now(timezone.utc)}


def test_analyze_refresh_without_repull_changes_nothing(db, fake_site, monkeypatch, tmp_path):
    calls, queued = _analyze_setup(monkeypatch, fake_site, tmp_path)
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    r1 = analyze.run(_job({}), Lease())
    assert len(calls) == 1 and "refresh" not in r1 and queued[-1][1]["payload"] == {}
    r2 = analyze.run(_job({"refresh": True, "refresh_role": "client", "reuse_prompt_set": True, "prompt_set_version": 1}), Lease())
    assert len(calls) == 1 and r2["dataforseo"]["cached"] is True, "the month's ranked keywords are reused"
    assert r2["refresh"]["repull"] is False and "did not ask for a re-pull" in r2["refresh"]["reason"]
    gp = queued[-1][1]["payload"]
    assert gp["refresh"] is True and gp["repull"] is False and gp["reuse_prompt_set"] is True
    assert col("ve_refresh_audit").count_documents({"site_id": SID}) == 0


def test_analyze_repull_pulls_ranked_keywords_again_and_passes_flags(db, fake_site, monkeypatch, tmp_path):
    calls, queued = _analyze_setup(monkeypatch, fake_site, tmp_path)
    analyze.run(_job({}), Lease())
    monkeypatch.setattr(config, "REFRESH_REPULL", False)
    r = analyze.run(_job({"refresh": True, "repull": True, "reuse_prompt_set": True}), Lease())
    assert len(calls) == 1 and r["refresh"]["repull"] is False and "switched off" in r["refresh"]["reason"]
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    job = _job({"refresh": True, "repull": True, "refresh_role": "admin", "reuse_prompt_set": True})
    r = analyze.run(job, Lease())
    assert len(calls) == 2 and r["dataforseo"]["cached"] is False and r["refresh"]["repull"] is True
    # REF-05/06: the estimate is admin only (result.internal), never in the client part of the result.
    assert "estimate" not in r["refresh"] and r["internal"]["refresh.estimate"]["dataforseo"] > 0
    gp = queued[-1][1]["payload"]
    assert gp == {"refresh": True, "repull": True, "refresh_job_id": str(job["_id"]), "reuse_prompt_set": True,
                  "refresh_role": "admin", "refresh_since": job["created_at"]}
    # The mocked geo job is already running: the refresh flags cannot reach it and the result says so.
    assert r["refresh"].get("geo_queued") is False and any("A geo job was already running" in n for n in r["notes"])
    # A retried refresh job reuses the ranked keywords this refresh already pulled (it pays once).
    r = analyze.run(job, Lease())
    assert len(calls) == 2 and r["dataforseo"]["cached"] is True


def test_analyze_refused_refresh_makes_no_paid_call(db, fake_site, monkeypatch, tmp_path):
    calls, queued = _analyze_setup(monkeypatch, fake_site, tmp_path)
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    monkeypatch.setattr(refresh, "estimate", lambda site, psv=None, now=None: EST)
    _budgets(monkeypatch, dfs_left=0.1)
    written = []
    monkeypatch.setattr(copywriter, "write", lambda items: written.append(items) or ({}, None))
    job = _job({"refresh": True, "repull": True, "reuse_prompt_set": True})
    r = analyze.run(job, Lease())
    assert calls == [] and written == [] and queued == [], "no DataForSEO pull, no Claude copy, no geo job"
    assert r["refresh"]["refused"] is True and r["refresh"]["message"] == refresh.CLIENT_REFUSED
    # The admin message (amounts and limits) is kept in result.internal; nothing the client sees names money.
    assert r["internal"]["refresh.admin_message"].startswith("Refresh not started.") and "$" in r["internal"]["refresh.admin_message"]
    assert r["refresh"]["skipped"] and all("usd" not in s for s in r["refresh"]["skipped"]) and r["pages"] >= 4, "the free crawl still ran"
    assert any("free checks still ran" in n for n in r["notes"]) and not any("$" in n for n in r["notes"])
    assert col("ve_refresh_audit").count_documents({"site_id": SID, "event": "refresh_refused", "job_id": str(job["_id"])}) == 1


# ---------------- REF-01 geo: one extra AI pass, each paid kind once ----------------

class Fake:
    def __init__(self):
        self.calls = []

    def kinds(self):
        out = {}
        for ep, _ in self.calls:
            k = "mentions" if "llm_mentions" in ep else "bing" if "bing" in ep else "ai"
            out[k] = out.get(k, 0) + 1
        return out

    def __call__(self, endpoint, task, *, host, site_id, job_id, estimate, **_):
        self.calls.append((endpoint, dict(task)))
        if "llm_mentions" in endpoint:
            return {"cost": 0.1, "result": [{"aggregated_metrics": {"total": {"mentions": 3, "ai_search_volume": 40}}}]}
        if "bing" in endpoint:
            return {"cost": 0.006, "result": [{"items": [{"type": "organic", "rank_group": 2, "rank_absolute": 2,
                                                          "url": f"https://{HOST}/", "domain": HOST}]}]}
        if endpoint.startswith("serp/"):
            return {"cost": 0.004, "result": [{"items": [{"type": "ai_overview", "markdown": "Refresh Example is good.", "references": []}]}]}
        return {"cost": 0.02, "result": [{"model_name": "m", "web_search": True, "items": [
            {"type": "message", "sections": [{"type": "text", "text": "Refresh Example is good.", "annotations": []}]}]}]}


def _seed_geo():
    col("plugin_sites").insert_one(dict(SITE))
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active", "count": 2})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 1, "code": f"P0{i + 1}", "prompt": f"best bookkeeping {i}",
                                    "prompt_id": f"p_{i}"} for i in range(2)])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": ["India"], "keyword_count": 2,
                                       "items": [{"keyword": "best bookkeeping", "location": "India"},
                                                 {"keyword": "cheap bookkeeping", "location": "India"}]})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Refresh Example",
                                            "competitors": [{"name": "Rival Books", "domain": "rivalbooks.com"},
                                                            {"name": "Quiet Co", "domain": "quietco.com"}]})
    col("ve_dfs_snapshots").insert_one({"site_id": SID, "status": "ok", "kind": "ranked_keywords", "location_name": "India",
                                        "language_code": "en", "created_at": datetime.now(timezone.utc)})


def _geo_setup(monkeypatch):
    _seed_geo()
    fake = Fake()
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(dataforseo, "post", fake)
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": HOST, "provider": provider, "cap": 1000.0,
                                                                                   "spent": 0.0, "left": 1000.0})
    monkeypatch.setattr(shortlist, "build_shortlist", lambda *a, **k: pytest.fail("a refresh never rebuilds the shortlist"))
    monkeypatch.setattr(shortlist, "build_prompts_monthly", lambda *a, **k: pytest.fail("a refresh never rebuilds the prompt set"))
    monkeypatch.setattr(target, "run", lambda *a, **k: {})
    monkeypatch.setattr(target, "freeze_baseline", lambda *a, **k: {})
    monkeypatch.setattr(measure, "build", lambda *a, **k: {})
    return fake


def test_geo_repull_refetches_each_paid_kind_once_and_adds_one_refresh_pass(db, monkeypatch):
    fake = _geo_setup(monkeypatch)
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    # The month's weekly work first: mentions, Bing ranks and AI pass 1.
    llm_mentions.run(SITE, ObjectId())
    bing_ranks.run(SITE, ObjectId())
    first = llm_runs.run(SITE, 1, ObjectId())
    engines = list(llm_runs.ALL_ENGINES)
    assert first["run_number"] == 1 and first["runs"] == 2 * len(engines)
    before = fake.kinds()
    assert before == {"mentions": 4, "bing": 2, "ai": 2 * len(engines)}

    analyze_id = ObjectId()
    payload = {"refresh": True, "repull": True, "refresh_job_id": str(analyze_id), "reuse_prompt_set": True,
               "refresh_since": datetime.now(timezone.utc)}
    job = {"_id": ObjectId(), "site_id": SID, "payload": payload}
    # D3 (2026-12-11): a re-pull refresh rebuilds the shortlist on freshly pulled keyword ideas and overview (inside the
    # refresh scope, so the month's cached ones count as misses); the prompt set is still reused.
    rebuilt = []
    kw_items = [{"keyword": "best bookkeeping", "location": "India", "volume": 90, "metrics_fetched_at": datetime.now(timezone.utc)},
                {"keyword": "cheap bookkeeping", "location": "India", "volume": 30, "metrics_fetched_at": datetime.now(timezone.utc)}]

    def build(*a, **k):
        rebuilt.append((paid_cache.refresh_since("dfs_keyword_ideas"), paid_cache.refresh_since("dfs_keyword_overview")))
        return {"notes": [], "items": kw_items, "locations": ["India"], "weights": None, "weights_version": None, "shortlist_note": None}
    monkeypatch.setattr(shortlist, "build_shortlist", build)
    out = geo.run(job, Lease())
    assert len(rebuilt) == 1 and all(x is not None for x in rebuilt[0]), "keyword ideas and overview are re-pulled"
    ks = col("ve_keyword_sets").find_one({"site_id": SID})
    assert ks["version"] == 1 and ks["items"][0]["volume"] == 90 and ks.get("metrics_refreshed_at"), "same keywords: fresh metrics, same version"
    after = fake.kinds()
    assert {k: after[k] - before[k] for k in after} == {"mentions": 4, "bing": 2, "ai": 2 * len(engines)}, "each paid kind once"
    assert out["prompt_set"]["version"] == 1 and out["keyword_set"]["version"] == 1
    assert out["refresh"]["repull"] is True and out["refresh"]["prompt_set_version"] == 1
    assert col("ve_prompt_sets").count_documents({"site_id": SID}) == 1 and col("ve_keyword_sets").count_documents({"site_id": SID}) == 1
    ref = list(col("ve_platform_runs").find({"site_id": SID, "refresh_pass": True}))
    assert len(ref) == 2 * len(engines) and {d["run_number"] for d in ref} == {llm_runs.RUNS_PER_MONTH + 1}
    assert {d["refresh_job_id"] for d in ref} == {str(analyze_id)} and all(d["prompt_set_version"] == 1 for d in ref)
    assert col("ve_platform_runs").count_documents({"site_id": SID, "refresh_pass": {"$ne": True}}) == 2 * len(engines)
    plan = col("ve_llm_month_plans").find_one({"site_id": SID})
    assert [p["run_number"] for p in plan["passes"]] == [1], "a refresh pass is not a weekly pass"
    assert [p["run_number"] for p in plan["refresh_passes"]] == [llm_runs.RUNS_PER_MONTH + 1]
    assert col("ve_llm_mentions").count_documents({"site_id": SID}) == 4, "the month docs are replaced, not added"
    assert col("ve_bing_ranks").count_documents({"site_id": SID}) == 2

    # A retried refresh geo job pays for nothing again.
    n = len(fake.calls)
    geo.run({**job, "_id": ObjectId()}, Lease())
    assert len(fake.calls) == n

    # The weekly schedule is untouched: the next weekly pass is still run 2 (once a week has passed).
    nxt = datetime.now(timezone.utc) + timedelta(days=7)
    if llm_runs.month_start(nxt) == llm_runs.month_start():
        monkeypatch.setattr(llm_runs, "_now", lambda: nxt)
        w = llm_runs.run(SITE, 1, ObjectId())
        if plan["runs_planned"] >= 2:
            assert w["run_number"] == 2 and w["passes_done"] == 2


def test_geo_refresh_without_repull_reuses_everything(db, monkeypatch):
    fake = _geo_setup(monkeypatch)
    monkeypatch.setattr(config, "REFRESH_REPULL", True)
    llm_mentions.run(SITE, ObjectId())
    bing_ranks.run(SITE, ObjectId())
    llm_runs.run(SITE, 1, ObjectId())
    n = len(fake.calls)
    out = geo.run({"_id": ObjectId(), "site_id": SID, "payload": {"refresh": True, "repull": False, "reuse_prompt_set": True,
                                                                  "refresh_job_id": "x"}}, Lease())
    assert len(fake.calls) == n, "no paid call: this month's data is reused"
    assert out["refresh"]["repull"] is False and "reused" in out["refresh"]["reason"]
    assert col("ve_platform_runs").count_documents({"site_id": SID, "refresh_pass": True}) == 0


# ---------------- REF-06: cost pull of a refresh, D3 copy re-pull ----------------

def test_analyze_passes_its_cost_pull_to_the_geo_job_and_marks_cached_parts(db, fake_site, monkeypatch, tmp_path):
    from dfve import cost_events
    calls, queued = _analyze_setup(monkeypatch, fake_site, tmp_path)
    analyze.run(_job({}), Lease())  # this month's ranked keywords
    job = _job({"refresh": True, "reuse_prompt_set": True})
    sc = cost_events.pull_for_job(job, site={})
    try:
        with cost_events.cost_scope(sc):
            r = analyze.run(job, Lease())
        gp = queued[-1][1]["payload"]
        assert gp["pull_id"] == sc["pull_id"] == f"refresh:{job['_id']}" and gp["trigger"] == "refresh"
        assert r["dataforseo"]["cached"] is True and "cost_usd" not in r["dataforseo"]
        p = col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})
        assert "ranked_keywords" in p["cached_parts"], "served from cache is shown as a $0 part"
    finally:
        col(cost_events.PULLS).delete_many({"_id": sc["pull_id"]})


def test_repull_refresh_writes_the_suggested_text_again(db, monkeypatch):
    """D3 (2026-12-11): a re-pull refresh re-pulls ALL paid data, the suggested text included: inside the refresh scope
    with COPY_REFRESH_KINDS, copy written before the refresh started is a miss and the month's copy run gate is open."""
    since = datetime.now(timezone.utc)
    old = since - timedelta(hours=1)
    paid_cache.put(SID, HOST, "claude_copy", "h1", status="ok", data={"text": "old text"}, now=old)
    paid_cache.put(SID, HOST, "claude_copy_run", "month", status="ok", data={"runs": 4, "backlog": 0}, now=old)
    assert paid_cache.get(SID, "claude_copy", "h1")["data"]["text"] == "old text"
    with paid_cache.refresh_scope(since, paid_cache.COPY_REFRESH_KINDS):
        assert paid_cache.get(SID, "claude_copy", "h1") is None and paid_cache.get(SID, "claude_copy_run", "month") is None
        assert paid_cache.get(SID, "dfs_keyword_ideas", "x") is None
    with paid_cache.refresh_scope(since):  # the geo job's scope leaves the copy alone
        assert paid_cache.get(SID, "claude_copy", "h1")["data"]["text"] == "old text"
    assert "claude_prompt_set" not in paid_cache.COPY_REFRESH_KINDS | paid_cache.REFRESH_KINDS, "the prompt set is reused"
