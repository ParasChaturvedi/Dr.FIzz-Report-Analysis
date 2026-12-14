"""Fix batch E4 (QA-ISSUES.md): GEO runs, budget and pipeline.
ENG-02 whole word brand match and domain only citations, ENG-06 each AI run stored as it returns,
ENG-07 monthly Claude limits, ENG-09 shortlist cadence and carried baseline, ENG-12 prompt rotation,
ENG-14 pipeline robustness, ENG-17 LLM Mentions retries, ENG-18 prompt set written safely.
DataForSEO and Claude are always mocked; Mongo is the test database (own site ids, so other test
modules running at the same time never touch these rows)."""
import types
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import budget, config, dataforseo, geo, jobs, llm_mentions, llm_runs, measure, paid_cache, shortlist, target, worker
from dfve import measure_targets
from dfve.db import col

SID = "engine-test-e4"
HOST = "acme-e4.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {"site_name": "Best Widgets"}}
COLS = ("plugin_sites", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles", "ve_llm_month_plans",
        "ve_baselines", "ve_llm_mentions", "ve_shortlist_overrides", "ve_shortlist_weights", "ve_dfs_snapshots", "ve_gsc_snapshots",
        geo.BUILDS, "ve_jobs", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations")
MONTH = datetime(2027, 3, 1, tzinfo=timezone.utc)
WEEK1 = MONTH + timedelta(hours=9)
LEASE = types.SimpleNamespace(progress=lambda *a, **k: None)


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"host": {"$in": [HOST, "e4-other.example"]}})
        col("ve_cost_caps").delete_many({"host": {"$in": [HOST, "e4-other.example"]}})
    wipe()
    yield
    wipe()


def _profile(**extra):
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Acme Tools", "locations": [{"country": "India"}], **extra})


def _budget(monkeypatch, left=9.0, cap=10.0):
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": HOST, "provider": provider, "cap": cap,
                                                                                 "spent": cap - left, "left": left})


# ---------------- ENG-02 brand match and citations ----------------

def test_match_terms_skip_site_name_short_and_common_labels(db):
    _profile()
    terms = llm_runs.match_terms(SITE)
    assert "Acme Tools" in terms and HOST in terms and "acme-e4" in terms
    assert "Best Widgets" not in terms  # the plugin's site_name is never used to match answers
    # a short or ordinary domain label is not a brand on its own
    assert "abc" not in llm_runs.match_terms({**SITE, "host": "abc.example"})
    assert "digital" not in llm_runs.match_terms({**SITE, "host": "digital.example"})
    # ... unless a person typed it as the brand name
    col("ve_business_profiles").update_one({"site_id": SID}, {"$set": {"brand_name": "Digital"}})
    assert "digital" in llm_runs.match_terms({**SITE, "host": "digital.example"})


def test_brand_regex_matches_whole_words_only():
    rx = llm_runs.brand_regex(["acme", "acme.com"])
    assert rx.search("Try Acme for widgets") and rx.search("see acme.com today") and rx.search("(Acme)")
    assert not rx.search("acmetools sells them") and not rx.search("macme is a rival") and not rx.search("Acme_x")
    assert llm_runs.brand_regex([]) is None


def test_cited_means_the_site_domain_only():
    assert llm_runs.cited_domain(["acme-e4.example"], HOST) and llm_runs.cited_domain(["blog.acme-e4.example"], HOST)
    assert not llm_runs.cited_domain(["notacme-e4.example", "reddit.com"], HOST)
    assert not llm_runs.cited_domain([], HOST)


def test_rescore_runs_fixes_substring_and_title_matches(db):
    _profile()
    base = {"site_id": SID, "engine": "google_aio", "month_start": MONTH, "run_number": 1, "has_answer": True}
    col("ve_platform_runs").insert_many([
        # substring false positive and a cited title that only contains the brand word
        {**base, "prompt_id": 1, "answer": "acmetools-e4 and macme lead", "cited_domains": ["reddit.com"], "cited_names": ["Acme Tools review"],
         "mentioned": True, "cited": True, "brands_named": ["acmetools-e4"]},
        # a real mention and a real citation stay
        {**base, "prompt_id": 2, "answer": "Acme Tools is a good pick", "cited_domains": ["acme-e4.example"], "mentioned": True, "cited": True,
         "brands_named": ["Rival", "Acme Tools"]},
        # a truncated answer keeps an earlier mention (the cut text may have held it)
        {**base, "prompt_id": 3, "answer": "no name here", "answer_truncated": True, "cited_domains": [], "mentioned": True, "cited": False},
    ])
    out = llm_runs.rescore_runs(SITE)
    assert out == {"runs": 3, "changed": 2}
    by = {r["prompt_id"]: r for r in col("ve_platform_runs").find({"site_id": SID})}
    assert by[1]["mentioned"] is False and by[1]["cited"] is False and by[1]["rescore"] == "ENG-02"
    assert by[2]["mentioned"] is True and by[2]["cited"] is True and by[2]["our_position"] == 2
    assert by[3]["mentioned"] is True


# ---------------- ENG-06 runs stored as they return ----------------

def _run_setup(monkeypatch, prompts=3):
    col("plugin_sites").insert_one(SITE)
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 1, "code": f"P{i:02d}", "prompt": f"best widget shop number {i}",
                                    "campaign": "Mentions"} for i in range(prompts)])
    _budget(monkeypatch)
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    monkeypatch.setattr(llm_runs, "target_location", lambda site: {"location_name": None, "language_code": "en", "source": None,
                                                                    "country_iso": None})
    monkeypatch.setattr(llm_runs, "_now", lambda: WEEK1)
    monkeypatch.setattr(llm_runs, "ai_cost_ratio", lambda *a, **k: 1.0)


def _answer(engine, text="Acme Tools is great", urls=("https://acme-e4.example/x",)):
    return {"engine": engine, "mode": "web_search", "model": "m", "answer": text, "cited_urls": list(urls), "cited_names": [],
            "has_answer": bool(text), "cost_usd": 0.01, "fan_out_queries": [], "session_mode": "api_logged_out", "location": None,
            "location_code": None, "location_param": None, "location_note": None, "language_code": None, "web_search": True,
            "web_search_evidence": "x", "web_search_requested": True, "search_results_count": None}


def test_runs_are_stored_as_they_return_and_a_crash_never_pays_twice(db, monkeypatch):
    _run_setup(monkeypatch)
    _profile()
    calls = []

    def crashing(engine, prompt, **k):
        calls.append((engine, prompt))
        if len(calls) == 7:
            raise RuntimeError("worker died")
        return _answer(engine)
    monkeypatch.setattr(llm_runs, "ask", crashing)
    with pytest.raises(RuntimeError):
        llm_runs.run(SITE, 1, ObjectId())
    stored = list(col("ve_platform_runs").find({"site_id": SID}))
    assert len(stored) >= 1 and all(r["brands_status"] == "pending" for r in stored)
    assert all(r["month_start"] == MONTH and r["run_number"] == 1 and r["mentioned"] and r["cited"] for r in stored)
    paid = {(r["engine"], r["prompt"]) for r in stored}

    calls2 = []

    def ok(engine, prompt, **k):
        calls2.append((engine, prompt))
        return _answer(engine)
    monkeypatch.setattr(llm_runs, "ask", ok)
    monkeypatch.setattr(llm_runs, "extract_brands_status", lambda answers: ([["Rival", "Acme Tools"] for _ in answers], ["ok" for _ in answers]))
    out = llm_runs.run(SITE, 1, ObjectId())
    assert not paid & set(calls2), "an answer stored before the crash is never asked again"
    rows = list(col("ve_platform_runs").find({"site_id": SID}))
    assert len(rows) == 3 * len(llm_runs.ENGINES)  # one doc per prompt, engine and run number
    assert all(r["brands_status"] == "ok" and r["our_position"] == 2 for r in rows), "pending answers of the crashed job are read too"
    assert out["brands"]["read"] == len(rows) and out["prompts_total"] == 3


def test_save_run_upserts_one_doc_per_key(db, monkeypatch):
    ctx = {"site_id": SID, "host": HOST, "prompt_set_version": 1, "runs_planned": 3, "week_start": WEEK1, "month_start": MONTH,
           "tloc": {"source": None}}
    p = {"_id": ObjectId(), "prompt": "q", "code": "P01"}
    rx = llm_runs.brand_regex(["Acme Tools"])
    a = llm_runs.save_run(ctx, p, 1, _answer("chatgpt"), rx, [])
    b = llm_runs.save_run(ctx, p, 1, _answer("chatgpt", text=""), rx, [])
    assert a["_id"] == b["_id"] and col("ve_platform_runs").count_documents({"site_id": SID}) == 1
    assert col("ve_platform_runs").find_one({"site_id": SID})["brands_status"] == "no_answer"


def test_capped_brand_extraction_is_marked_and_filled_later(db, monkeypatch):
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test")

    class Boom:
        class messages:
            @staticmethod
            def create(**k):
                raise AssertionError("never called: the limit refuses first")
    import anthropic
    monkeypatch.setattr(anthropic, "Anthropic", lambda api_key=None: Boom())
    monkeypatch.setattr(paid_cache, "claude_create", lambda client, kind, **kw: (_ for _ in ()).throw(
        budget.CapReached({"host": HOST, "provider": "anthropic", "cap": 1.0, "spent": 1.0, "left": 0}, 0.1)))
    got, st = llm_runs.extract_brands_status(["an answer"])
    assert got == [[]] and st == ["capped"]
    assert "capped" in llm_runs.FILL_STATUSES and "failed" not in llm_runs.FILL_STATUSES


# ---------------- ENG-07 Claude monthly limits ----------------

class _Msg:
    def __init__(self, inp=1000, out=500):
        self.usage = {"input_tokens": inp, "output_tokens": out}
        self.content = [types.SimpleNamespace(type="text", text="[]")]


class _Client:
    def __init__(self):
        self.calls = 0
        outer = self

        class M:
            @staticmethod
            def create(**kw):
                outer.calls += 1
                return _Msg()
        self.messages = M()


def test_claude_site_limit_refuses_before_any_call(db):
    col("ve_cost_caps").insert_one({"host": HOST, "provider": "anthropic", "cost_cap_usd": 0.05})
    cl = _Client()
    with paid_cache.claude_context(SID, HOST, None):
        msg = paid_cache.claude_create(cl, "test", model="claude-haiku-5-5", max_tokens=1000, messages=[{"role": "user", "content": "hi"}])
        assert msg and cl.calls == 1
        b = budget.get_budget(HOST, "anthropic")
        assert b["cap"] == 0.05 and b["spent"] > 0 and b["provider"] == "anthropic"
        with pytest.raises(budget.CapReached) as ex:
            paid_cache.claude_create(cl, "test", model="claude-opus-5-5", max_tokens=4000, messages=[{"role": "user", "content": "hi"}])
    assert cl.calls == 1, "a refused call is never sent"
    assert "Claude limit" in str(ex.value) and HOST in str(ex.value)
    assert budget.get_budget(HOST)["spent"] == 0, "Claude spend never counts against the DataForSEO limit"


def test_claude_default_site_cap_and_global_cap(db, monkeypatch):
    assert budget.get_budget(HOST, "anthropic")["cap"] == config.DEFAULT_CLAUDE_CAP_USD
    monkeypatch.setattr(budget, "get_global_budget", lambda provider="anthropic": {"host": budget.GLOBAL, "provider": provider,
                                                                                   "cap": 100.0, "spent": 100.0, "left": 0.0})
    cl = _Client()
    with paid_cache.claude_context(SID, HOST, None), pytest.raises(budget.CapReached) as ex:
        paid_cache.claude_create(cl, "test", model="claude-haiku-5-5", max_tokens=100, messages=[])
    assert cl.calls == 0 and "all websites" in str(ex.value)
    # outside a site context only the global limit applies
    with pytest.raises(budget.CapReached):
        paid_cache.claude_create(cl, "test", model="claude-haiku-5-5", max_tokens=100, messages=[])


def test_claude_holds_are_per_provider(monkeypatch):
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": "h", "provider": provider, "cap": 1.0,
                                                                                 "spent": 0.0, "left": 1.0})
    monkeypatch.setattr(budget, "get_global_budget", lambda provider="anthropic": {"host": "*", "provider": provider, "cap": 99.0,
                                                                                   "spent": 0.0, "left": 99.0})
    budget.reserve("h", 0.9, provider="anthropic")
    try:
        budget.reserve("h", 0.9)  # DataForSEO money is not held by the Claude call
        budget.release("h", 0.9)
        with pytest.raises(budget.CapReached):
            budget.reserve("h", 0.2, provider="anthropic")
    finally:
        budget.release("h", 0.9, provider="anthropic")
    assert not budget._held


def test_unknown_claude_model_is_priced_at_the_opus_rate(db):
    usage = {"input_tokens": 1_000_000, "output_tokens": 0}
    assert paid_cache.claude_usd("claude-future-9", usage) == paid_cache.claude_usd("claude-opus-5-5", usage) == 4.0
    with paid_cache.claude_context(SID, HOST, None):
        paid_cache.record_claude(_Msg(), "claude-future-9", "test")
    row = col("ve_cost_ledger").find_one({"host": HOST, "provider": "anthropic"})
    assert row and row["usd"] > 0 and row["endpoint"] == "claude-future-9:test"
    assert paid_cache.claude_estimate("claude-opus-5-5", {"max_tokens": 1000, "messages": []}) >= 1000 * 20 / 1e6


# ---------------- ENG-09 shortlist cadence and carried baseline ----------------

def test_shortlist_rebuilt_monthly_or_after_a_hand_edit(db):
    now = WEEK1 + timedelta(days=8)
    assert geo.shortlist_due(SID, now) == (True, "no keyword set yet")
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "items": []})
    assert geo.shortlist_due(SID, now)[0] is True  # never built by the engine
    col(geo.BUILDS).insert_one({"site_id": SID, "built_at": WEEK1, "month_start": MONTH})
    due, why = geo.shortlist_due(SID, now)
    assert due is False and why.startswith("kept from 2027-03-01")
    col("ve_shortlist_overrides").insert_one({"site_id": SID, "updated_at": WEEK1 + timedelta(days=2)})
    assert geo.shortlist_due(SID, now) == (True, "the shortlist was edited by hand")
    col("ve_shortlist_overrides").delete_many({"site_id": SID})
    col("ve_shortlist_weights").insert_one({"site_id": SID, "version": 2, "created_at": WEEK1 + timedelta(days=3)})
    assert geo.shortlist_due(SID, now) == (True, "the scoring weights were changed")
    col("ve_shortlist_weights").delete_many({"site_id": SID})
    assert geo.shortlist_due(SID, MONTH + timedelta(days=32)) == (True, "first geo job of the month")


def _baseline(kw_v, ps_v, keywords, pids, complete=True):
    return col("ve_baselines").insert_one({
        "site_id": SID, "keyword_set_version": kw_v, "prompt_set_version": ps_v, "complete": complete, "created_at": WEEK1,
        "month_start": MONTH, "period": "2027-03",
        "per_keyword": [{"keyword": k, "location": "India"} for k in keywords],
        "per_prompt": [{"prompt_id": p, "engine": "chatgpt", "answered": 3, "cited_runs": 3 if p == "p1" else 0, "mentioned_runs": 0}
                       for p in pids]}).inserted_id


def test_baseline_carried_across_versions_on_the_intersection(db):
    bid = _baseline(1, 1, ["a", "b", "c", "d"], ["p1", "p2", "p3", "p4"])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 2, "items": [{"keyword": k, "location": "India"} for k in ("a", "b", "c", "z")]})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 2, "status": "active"})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 2, "prompt_id": p, "prompt": p} for p in ("p1", "p2", "p3", "new")])
    out = target.freeze_baseline(SID)
    assert out["status"] == "carried" and out["baseline_id"] == str(bid)
    assert out["comparable"]["keywords_common"] == 3 and out["comparable"]["prompts_common"] == 3
    b = col("ve_baselines").find_one({"_id": bid})
    assert b["carried"]["prompt_set_version"] == 2 and sorted(b["carried"]["prompt_ids"]) == ["p1", "p2", "p3"]
    assert col("ve_baselines").count_documents({"site_id": SID}) == 1, "no new baseline while the old one carries"
    # deltas use the shared prompts only (p4 dropped) and the report flags the version change
    assert measure_targets._baseline_ai(b)["citation_rate"] == round(3 / 9, 4)
    flag = measure_targets._version_flag(b, {"prompt_set_version": 2})
    assert flag["version_changed"] is True and "3 of 4 baseline prompts" in flag["version_note"]
    assert "prompt_ids" not in flag["carried"]
    assert measure_targets._version_flag({"prompt_set_version": 2}, {"prompt_set_version": 2})["version_changed"] is False


def test_baseline_rebased_when_too_little_carries(db):
    bid = _baseline(1, 1, ["a", "b", "c", "d"], ["p1", "p2", "p3", "p4"])
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 2, "items": [{"keyword": "x", "location": "India"}]})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 2, "status": "active"})
    col("ve_prompts").insert_many([{"site_id": SID, "prompt_set_version": 2, "prompt_id": p, "prompt": p} for p in ("p1", "q2", "q3")])
    out = target.freeze_baseline(SID)
    assert out["status"] == "incomplete"
    new = col("ve_baselines").find_one({"site_id": SID, "keyword_set_version": 2})
    assert new["rebased_from"]["baseline_id"] == bid and "only 0 of 4 baseline keywords" in new["rebased_from"]["reason"]


# ---------------- ENG-12 prompt rotation ----------------

def _prompts(n, campaigns=("Citation Commercial", "Mentions", "Citation Information")):
    return [{"_id": i, "code": f"P{i:02d}", "campaign": campaigns[i * len(campaigns) // n]} for i in range(n)]  # grouped in code order


def test_rotation_is_stratified_and_covers_every_prompt_over_months():
    ps = _prompts(12)
    m = datetime(2027, 3, 1, tzinfo=timezone.utc)
    first = llm_runs.rotate_prompts(ps, 4, m)
    assert len(first) == 4 and len({p["campaign"] for p in first[:3]}) == 3, "a window spreads across the campaigns"
    seen = set()
    for k in range(3):
        mk = datetime(2027 + (2 + k) // 12, (2 + k) % 12 + 1, 1, tzinfo=timezone.utc)
        seen |= {p["_id"] for p in llm_runs.rotate_prompts(ps, 4, mk)}
    assert seen == {p["_id"] for p in ps}, "the tail prompts are measured too"
    assert llm_runs.rotate_prompts(ps, 4, m) == first, "same month, same list"
    assert llm_runs.rotate_prompts(ps, 20, m) == ps and llm_runs.rotate_prompts(ps, 0, m) == []


def test_month_plan_says_n_of_m_prompts_measured(db, monkeypatch):
    _budget(monkeypatch, left=llm_runs.PER_PROMPT * 3 * 6 + llm_runs.OTHER_MONTHLY_FLOOR_USD + 0.01)
    ps = [{"_id": ObjectId(), "code": f"P{i:02d}", "campaign": "Mentions" if i % 2 else "Citation Commercial", "prompt": f"q{i}"} for i in range(10)]
    plan = llm_runs.month_plan(SITE, 1, ps, list(llm_runs.ALL_ENGINES), now=WEEK1)
    assert plan["prompts_measured"] == 6 and plan["prompts_total"] == 10
    assert "6 of 10 prompts measured this month" in plan["note"] and "rotates in each month" in plan["note"]


# ---------------- ENG-14 pipeline robustness ----------------

def test_failed_job_waits_for_its_backoff_before_a_retry(db):
    j = jobs.enqueue("e4test", SID, HOST)
    got = jobs.claim("w1", ["e4test"])
    assert got and got["_id"] == j["_id"]
    jobs.fail(got, "w1", "boom", retry=True)
    row = col("ve_jobs").find_one({"_id": j["_id"]})
    assert row["status"] == "queued" and row["next_attempt_at"] > jobs.now() + timedelta(minutes=4)
    assert jobs.claim("w1", ["e4test"]) is None, "not claimed inside the backoff"
    col("ve_jobs").update_one({"_id": j["_id"]}, {"$set": {"next_attempt_at": jobs.now() - timedelta(seconds=1)}})
    again = jobs.claim("w1", ["e4test"])
    assert again and again["attempts"] == 2
    assert jobs.backoff(2) == timedelta(minutes=20)
    jobs.finish(again, "w1", {})
    assert col("ve_jobs").find_one({"_id": j["_id"]})["status"] == "done"


def test_failed_analysis_is_queued_again_after_a_day():
    now = datetime(2027, 3, 10, tzinfo=timezone.utc)
    due = now - timedelta(days=7)
    assert worker.analyze_reason(None, due, now) == "first"
    failed = {"status": "failed", "created_at": now - timedelta(hours=30), "finished_at": now - timedelta(hours=25)}
    assert worker.analyze_reason(failed, due, now) == "retry after failure"
    assert worker.analyze_reason({**failed, "finished_at": now - timedelta(hours=2)}, due, now) is None
    assert worker.analyze_reason({"status": "done", "created_at": now - timedelta(days=2)}, due, now) is None
    assert worker.analyze_reason({"status": "done", "created_at": now - timedelta(days=8)}, due, now) == "weekly"


def test_geo_report_runs_even_when_the_ai_runs_crash(db, monkeypatch):
    col("plugin_sites").insert_one(SITE)
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "items": [{"keyword": "k"}]})
    col(geo.BUILDS).insert_one({"site_id": SID, "built_at": datetime.now(timezone.utc), "month_start": llm_runs.month_start()})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_one({"site_id": SID, "prompt_set_version": 1, "code": "P01", "prompt": "q"})
    built = []
    monkeypatch.setattr(shortlist, "build_shortlist", lambda *a, **k: pytest.fail("not rebuilt mid month"))
    monkeypatch.setattr(target, "run", lambda *a, **k: {})
    monkeypatch.setattr(target, "freeze_baseline", lambda *a, **k: {})
    monkeypatch.setattr(llm_mentions, "run", lambda *a, **k: {})
    monkeypatch.setattr(llm_runs, "run", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("network down")))
    monkeypatch.setattr(measure, "build", lambda *a, **k: built.append(1) or {"ok": True})
    out = geo.run({"site_id": SID, "_id": ObjectId()}, LEASE)
    assert built == [1] and out["ai_runs"]["status"] == "error"
    assert any("stopped part way" in n for n in out["notes"]) and any("kept from" in n for n in out["notes"])
    # REF-05/06: budgets are admin only, kept under result.internal.
    assert "claude_budget" not in out and out["internal"]["claude_budget"]["provider"] == "anthropic"


def test_geo_report_runs_even_when_the_shortlist_crashes(db, monkeypatch):
    col("plugin_sites").insert_one(SITE)
    built = []
    monkeypatch.setattr(shortlist, "build_shortlist", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("bad data")))
    monkeypatch.setattr(llm_mentions, "run", lambda *a, **k: {})
    monkeypatch.setattr(measure, "build", lambda *a, **k: built.append(1) or {})
    monkeypatch.setattr(target, "freeze_baseline", lambda *a, **k: {})
    out = geo.run({"site_id": SID, "_id": ObjectId()}, LEASE)
    assert built == [1] and any("shortlist or prompt set step failed" in n for n in out["notes"])


def test_analyze_queues_geo_after_a_failed_crawl_and_reuses_its_crawl_id(db, monkeypatch, tmp_path):
    from dfve import analyze, crawl
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    col("plugin_sites").insert_one({**SITE, "host": "127.0.0.1"})
    t = datetime.now(timezone.utc)
    monkeypatch.setattr(crawl, "crawl_site", lambda *a, **k: {"status": "error", "error": "site down", "pages": [], "started_at": t,
                                                             "finished_at": t, "discovery": {}, "blog_inventory": []})
    queued = []
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: queued.append((a, k)) or {"_id": ObjectId()})
    job = {"_id": ObjectId(), "site_id": SID, "payload": {}}
    col("ve_jobs").insert_one({**job, "type": "analyze"})
    analyze.run(job, LEASE)
    assert queued and queued[0][0][0] == "geo" and "crawl error" in queued[0][1]["reason"]
    cid = col("ve_jobs").find_one({"_id": job["_id"]})["crawl_id"]
    assert col("ve_crawls").count_documents({"site_id": SID}) == 1
    analyze.run({**job, "crawl_id": cid}, LEASE)  # the retried job: same crawl id, no second crawl doc
    assert col("ve_crawls").count_documents({"site_id": SID}) == 1 and col("ve_crawls").find_one({"site_id": SID})["_id"] == cid


# ---------------- ENG-17 LLM Mentions retries ----------------

def test_errored_mention_targets_are_retried_and_replaced(db, monkeypatch):
    _profile(competitors=[{"name": "Rival", "domain": "rival-e4.example"}])
    monkeypatch.setattr(dataforseo, "configured", lambda: True)
    _budget(monkeypatch)
    calls, fail = [], {"rival-e4.example"}

    def fake(entity, loc, lang, **k):
        v = entity.get("domain") or entity.get("keyword")
        calls.append(v)
        if v in fail:
            raise dataforseo.DfsError("40102 no data")
        return {"aggregated_metrics": {"total": {"mentions": 7, "ai_search_volume": 10}}, "cost_usd": 0.1}
    monkeypatch.setattr(dataforseo, "llm_mentions", fake)
    first = llm_mentions.run(SITE, ObjectId())
    assert first["written"] == 3 and col("ve_llm_mentions").count_documents({"site_id": SID, "status": "error"}) == 1
    fail.clear()
    calls.clear()
    second = llm_mentions.run(SITE, ObjectId())
    assert calls == ["rival-e4.example"], "only the errored target is asked again"
    assert "asked again for 1 target" in second["note"]
    docs = list(col("ve_llm_mentions").find({"site_id": SID}))
    assert len(docs) == 3 and all(d["status"] == "ok" for d in docs), "the error doc is replaced, one doc per target"
    calls.clear()
    assert llm_mentions.run(SITE, ObjectId())["cached"] is True and calls == []


# ---------------- ENG-18 prompt set written safely ----------------

def test_prompt_set_is_active_only_with_its_prompts(db, monkeypatch):
    rows = [{"campaign": "Mentions", "prompt": f"which widget shop is best for job {i}", "prompt_id": f"p{i}"} for i in range(shortlist.MIN_PROMPTS)]
    real_col = shortlist.col

    class Dies:
        def __init__(self, c):
            self.c = c

        def __getattr__(self, k):
            return getattr(self.c, k)

        def insert_many(self, *a, **k):
            raise RuntimeError("worker died")
    monkeypatch.setattr(shortlist, "col", lambda name: Dies(real_col(name)) if name == "ve_prompts" else real_col(name))
    with pytest.raises(RuntimeError):
        shortlist.save_prompt_set(SID, rows, 1)
    assert col("ve_prompt_sets").find_one({"site_id": SID})["status"] == "pending", "a crash never leaves an active empty set"
    assert geo.active_prompt_set(SID) == (None, None)
    monkeypatch.setattr(shortlist, "col", real_col)
    out = shortlist.save_prompt_set(SID, rows, 1)
    assert out == {"version": 2, "count": shortlist.MIN_PROMPTS}
    ps, _ = geo.active_prompt_set(SID)
    assert ps["version"] == 2 and ps.get("activated_at")
    assert col("ve_prompts").count_documents({"site_id": SID, "prompt_set_version": 2}) == shortlist.MIN_PROMPTS


def test_active_set_without_prompts_is_treated_as_missing(db):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 3, "status": "active"})
    ps, note = geo.active_prompt_set(SID)
    assert ps is None and "version 3 had no prompts" in note
    assert col("ve_prompt_sets").find_one({"site_id": SID})["status"] == "invalid"
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 4, "status": "pending"})
    assert geo.active_prompt_set(SID) == (None, None), "a pending set (crash before its prompts) is never used"
