"""REF-06 engine cost ledger: ve_cost_events (one doc per paid call) grouped by ve_cost_pulls. DataForSEO and Claude
are always mocked; Mongo is the test database (drfizz_paritytest_<pid>, see conftest)."""
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from bson import ObjectId

from dfve import budget, config, cost_events, dataforseo, jobs, paid_cache, worker
from dfve.db import col

SID = "engine-test-cost-events"
HOST = "costs.example"


@pytest.fixture
def db():
    def wipe():
        col(cost_events.EVENTS).delete_many({"$or": [{"site_id": SID}, {"host": HOST}, {"pull_id": {"$regex": "^(test:|sys:-)"}}]})
        col(cost_events.PULLS).delete_many({"$or": [{"site_id": SID}, {"host": HOST}, {"_id": {"$regex": "^(test:|sys:-)"}}]})
        col("ve_cost_ledger").delete_many({"$or": [{"site_id": SID}, {"host": HOST}, {"endpoint": {"$regex": ":cost_test$"}}]})
        col("ve_budget_holds").delete_many({"host": HOST})
        col("ve_jobs").delete_many({"site_id": SID})
        col("plugin_sites").delete_many({"site_id": SID})
        col("plugin_api_keys").delete_many({"key_id": "engine-test-cost-key"})
        col("users").delete_many({"email": {"$regex": "@cost-test\\.example$"}})
    # Other tests' DataForSEO fakes reuse task ids (e.g. "t") on purpose: this file starts from an empty event
    # collection (in the session's own test database) so the unique request id index can be built.
    col(cost_events.EVENTS).delete_many({})
    cost_events.ensure_indexes()
    assert "uniq_provider_request" in col(cost_events.EVENTS).index_information()
    wipe()
    yield SID
    wipe()
    # The unique provider_request_id index is this file's: other tests' fakes reuse task ids on purpose.
    try:
        col(cost_events.EVENTS).drop_index("uniq_provider_request")
    except Exception:  # noqa: BLE001
        pass


def _scope(pull_id=None, **kw):
    return {"pull_id": pull_id or f"test:{uuid.uuid4().hex[:8]}", "product": "plugin", "trigger": "refresh",
            "user_id": "u1", "user_email": "owner@cost-test.example", "user_source": "payload", "site_id": SID,
            "host": HOST, "report_id": None, "refresh_id": "r1", "job_id": "j1", **kw}


class Resp:
    def __init__(self, status, data):
        self.status_code, self._data = status, data

    def json(self):
        if self._data is None:
            raise ValueError("no json")
        return self._data


def _dfs_ok(cost, task_id, result_count=3):
    return {"status_code": 20000, "cost": cost, "tasks": [{"id": task_id, "status_code": 20000, "cost": cost,
                                                           "result_count": result_count, "result": [{"items": []}]}]}


@pytest.fixture
def dfs(monkeypatch):
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "x")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "y")
    answers = []
    monkeypatch.setattr(dataforseo.httpx, "post", lambda url, **k: answers.pop(0))
    return answers


class FakeClaude:
    def __init__(self, usage, mid=None):
        self.usage, self.mid = usage, mid
        self.messages = self

    def create(self, **kw):
        return SimpleNamespace(id=self.mid or f"msg_{uuid.uuid4().hex[:10]}", usage=dict(self.usage), content=[])


# ---------------- DataForSEO ----------------

def test_dfs_event_has_the_response_cost_task_id_and_units(db, dfs):
    tid = f"12111200-{uuid.uuid4().hex[:8]}"
    dfs.append(Resp(200, _dfs_ok(0.0123, tid, result_count=7)))
    sc = _scope()
    with cost_events.cost_scope(sc):
        dataforseo.keyword_ideas(["bookkeeping", "payroll"], "India", "en", host=HOST, site_id=SID, job_id="j1", limit=50)
    ev = col(cost_events.EVENTS).find_one({"pull_id": sc["pull_id"]})
    assert ev["part"] == "keyword_ideas" and ev["provider"] == "dataforseo"
    assert ev["endpoint"] == "dataforseo_labs/google/keyword_ideas/live"
    assert ev["real_cost_usd"] == 0.0123 and ev["cost_source"] == "provider_reported" and ev["exact"] is True
    assert ev["provider_request_id"] == tid and ev["ok"] is True and ev["http_status"] == 200
    assert ev["units"] == {"tasks": 1, "keywords": 2, "limit": 50, "items_returned": 7}
    assert ev["user_id"] == "u1" and ev["user_email"] == "owner@cost-test.example" and ev["trigger"] == "refresh"
    p = col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})
    assert p["total_usd"] == pytest.approx(0.0123) and p["by_provider"]["dataforseo"] == {"usd": pytest.approx(0.0123), "calls": 1}
    assert p["by_part"]["keyword_ideas"]["calls"] == 1 and p["status"] == "open" and p["refresh_id"] == "r1"
    # The caps ledger keeps working (dual write).
    assert col("ve_cost_ledger").find_one({"host": HOST, "provider": "dataforseo"})["usd"] == pytest.approx(0.0123)


def test_dfs_without_json_is_recorded_with_unknown_cost_never_a_guess(db, dfs):
    dfs.append(Resp(502, None))
    sc = _scope()
    with cost_events.cost_scope(sc), pytest.raises(dataforseo.DfsError):
        dataforseo.bing_organic("best payroll", "India", "en", host=HOST, site_id=SID, job_id="j1")
    ev = col(cost_events.EVENTS).find_one({"pull_id": sc["pull_id"]})
    assert ev["part"] == "bing_ranks" and ev["real_cost_usd"] is None and ev["cost_source"] == "unmetered"
    assert ev["exact"] is False and ev["ok"] is False and ev["http_status"] == 502 and ev["error"] == "no_json"
    p = col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})
    assert p["unknown_cost_events"] == 1 and "total_usd" not in p


def test_dfs_country_retry_is_labelled_and_both_calls_are_ledgered(db, dfs):
    from dfve import llm_runs
    dfs.append(Resp(200, {"status_code": 20000, "cost": 0, "tasks": [{"id": f"t-{uuid.uuid4().hex}", "status_code": 40501,
                                                                       "status_message": "Invalid Field: country", "cost": 0}]}))
    ok = _dfs_ok(0.02, f"t-{uuid.uuid4().hex}")
    ok["tasks"][0]["result"] = [{"items": []}]
    dfs.append(Resp(200, ok))
    sc = _scope()
    with cost_events.cost_scope(sc):
        llm_runs.ask("claude", "best payroll app", host=HOST, site_id=SID, job_id="j1", location={"location_name": "India", "country_iso": "IN"})
    evs = list(col(cost_events.EVENTS).find({"pull_id": sc["pull_id"]}).sort("at", 1))
    assert [e["part"] for e in evs] == ["ai_answers_claude", "ai_answers_claude"]
    assert evs[0]["ok"] is False and evs[1]["units"]["retry"] is True and evs[1]["real_cost_usd"] == 0.02


def test_same_provider_request_id_is_counted_once(db):
    sc = _scope()
    with cost_events.cost_scope(sc):
        a = cost_events.record_event(part="ranked_keywords", provider="dataforseo", provider_request_id="dup-1",
                                     real_cost_usd=0.5, cost_source="provider_reported")
        b = cost_events.record_event(part="ranked_keywords", provider="dataforseo", provider_request_id="dup-1",
                                     real_cost_usd=0.5, cost_source="provider_reported")
    assert a and b is None
    assert col(cost_events.EVENTS).count_documents({"pull_id": sc["pull_id"]}) == 1
    assert col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})["total_usd"] == pytest.approx(0.5)


def test_pull_totals_stay_right_under_concurrent_events(db):
    sc = _scope()
    costs = [round(0.001 * (i + 1), 4) for i in range(40)]

    def one(c):
        cost_events.record_event(part="bing_ranks", provider="dataforseo", real_cost_usd=c, cost_source="provider_reported")
    with cost_events.cost_scope(sc), ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(cost_events.run_in_scope(one), costs))
    p = col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})
    rows = list(col(cost_events.EVENTS).find({"pull_id": sc["pull_id"]}))
    assert len(rows) == 40 and p["events"] == 40 and p["by_part"]["bing_ranks"]["calls"] == 40
    assert p["total_usd"] == pytest.approx(sum(costs)) == pytest.approx(sum(r["real_cost_usd"] for r in rows))


def test_units_only_provider_without_a_rate_is_unknown():
    rate, version = cost_events.unit_rate("proxy")
    assert rate is None and version  # D8: units.json is empty until the owner sets the contract rates
    for p in ("moz", "apyhub", "proxy"):
        assert cost_events.unit_rate(p)[0] is None


# ---------------- Claude ----------------

USAGE = {"input_tokens": 12_000, "output_tokens": 1_500, "cache_creation_input_tokens": 3_000, "cache_read_input_tokens": 40_000,
         "server_tool_use": {"web_search_requests": 2}}


def test_claude_event_prices_every_token_class_like_the_caps(db):
    sc = _scope()
    with cost_events.cost_scope(sc), paid_cache.claude_context(SID, HOST, "j1"):
        paid_cache.claude_create(FakeClaude(USAGE, "msg_cost_1"), "copy", model="claude-opus-5-5", max_tokens=100,
                                 messages=[{"role": "user", "content": "hi"}])
    ev = col(cost_events.EVENTS).find_one({"pull_id": sc["pull_id"]})
    want = (12_000 * 4.0 + 1_500 * 20.0 + 3_000 * 5.0 + 40_000 * 0.20) / 1e6 + 2 * 0.01
    assert ev["part"] == "claude_copy" and ev["provider"] == "anthropic" and ev["cost_source"] == "token_usage_x_price"
    assert ev["real_cost_usd"] == pytest.approx(want) == pytest.approx(paid_cache.claude_usd("claude-opus-5-5", USAGE))
    assert ev["units"]["tokens"] == {"input": 12_000, "output": 1_500, "cache_write": 3_000, "cache_read": 40_000, "web_search_requests": 2}
    assert ev["provider_request_id"] == "msg_cost_1" and ev["exact"] is True
    assert ev["price_ref"] == cost_events.anthropic_card()["version"]
    led = col("ve_cost_ledger").find_one({"host": HOST, "provider": "anthropic"})
    assert led["usd"] == pytest.approx(want)


def test_price_table_is_the_shared_json():
    card = cost_events.anthropic_card()
    assert paid_cache.CLAUDE_PRICES is card["models"] and paid_cache.SERVER_TOOL_USD is card["server_tools_usd_per_request"]
    assert {"claude-opus-5-5", "claude-haiku-5-5"} <= set(card["models"])


def test_unknown_claude_model_is_unknown_in_the_ledger_but_still_capped(db):
    sc = _scope()
    with cost_events.cost_scope(sc), paid_cache.claude_context(SID, HOST, "j1"):
        paid_cache.record_claude(SimpleNamespace(id="msg_unknown_model", usage={"input_tokens": 1000, "output_tokens": 10}),
                                 "claude-future-9", "cost_test")
    ev = col(cost_events.EVENTS).find_one({"pull_id": sc["pull_id"]})
    assert ev["real_cost_usd"] is None and ev["cost_source"] == "unmetered" and ev["units"]["tokens"]["input"] == 1000
    # The caps still count it at the dearest rate, so no spend escapes them.
    assert col("ve_cost_ledger").find_one({"host": HOST, "endpoint": "claude-future-9:cost_test"})["usd"] > 0


def test_claude_call_with_no_context_is_recorded_as_system(db):
    assert cost_events.current() is None
    paid_cache.record_claude(SimpleNamespace(id=f"msg_{uuid.uuid4().hex}", usage={"input_tokens": 100, "output_tokens": 100}),
                             "claude-haiku-5-5", "cost_test")
    ev = col(cost_events.EVENTS).find_one({"pull_id": {"$regex": "^sys:-:"}, "units.tokens.input": 100})
    assert ev and ev["trigger"] == "system" and ev["real_cost_usd"] == pytest.approx((100 * 0.10 + 100 * 0.50) / 1e6)
    # Also in the caps ledger (no host): it counts against the global Claude limit.
    assert col("ve_cost_ledger").find_one({"endpoint": "claude-haiku-5-5:cost_test", "host": ""})


def test_pool_thread_claude_call_is_ledgered_and_capped(db, monkeypatch):
    """Regression for the thread-context leak: contextvars are not inherited by ThreadPoolExecutor threads. A Claude call
    in a pool task wrapped with run_in_scope is recorded against the job's pull and held against the site's cap."""
    reserved = []
    real_reserve = budget.reserve
    monkeypatch.setattr(budget, "reserve", lambda host, est, provider="dataforseo": reserved.append((host, provider)) or real_reserve(host, est, provider))
    sc = _scope()

    def task(i):
        paid_cache.claude_create(FakeClaude({"input_tokens": 10, "output_tokens": 10}), "brand_extraction",
                                 model="claude-haiku-5-5", max_tokens=10, messages=[{"role": "user", "content": str(i)}])
        return threading.get_ident()

    with cost_events.cost_scope(sc), paid_cache.claude_context(SID, HOST, "j1"):
        with ThreadPoolExecutor(max_workers=3) as pool:
            idents = list(pool.map(cost_events.run_in_scope(task), range(6)))
        assert threading.get_ident() not in idents  # really other threads
        with ThreadPoolExecutor(max_workers=2) as pool:  # without the wrapper the context is lost (the old leak)
            list(pool.map(lambda i: paid_cache.claude_create(FakeClaude({"input_tokens": 10, "output_tokens": 10}), "brand_extraction",
                                                             model="claude-haiku-5-5", max_tokens=10, messages=[]), range(1)))
    evs = list(col(cost_events.EVENTS).find({"pull_id": sc["pull_id"]}))
    assert len(evs) == 6 and {e["part"] for e in evs} == {"claude_brand_extract"} and all(e["site_id"] == SID for e in evs)
    assert reserved.count((HOST, "anthropic")) == 6
    assert col("ve_cost_ledger").count_documents({"host": HOST, "provider": "anthropic"}) == 6


def test_vps_claude_usage_is_recorded(db):
    from dfve import vps_runs
    sc = _scope()
    with cost_events.cost_scope(sc), paid_cache.claude_context(SID, HOST, "j1"):
        usd = vps_runs.record_claude_usage("claude", {"ok": True, "model": "claude-haiku-5-5", "request_id": f"msg_{uuid.uuid4().hex}",
                                                      "usage": {"input_tokens": 2000, "output_tokens": 500,
                                                                "server_tool_use": {"web_search_requests": 3}}})
        none = vps_runs.record_claude_usage("claude", {"ok": True, "model": "claude-haiku-5-5"})  # usage not printed yet
        skip = vps_runs.record_claude_usage("claude", {"ok": False, "error": "lock busy"})
    assert usd == pytest.approx((2000 * 0.10 + 500 * 0.50) / 1e6 + 0.03) and none is None and skip is None
    evs = list(col(cost_events.EVENTS).find({"pull_id": sc["pull_id"]}).sort("at", 1))
    assert [e["part"] for e in evs] == ["claude_geo_answer", "claude_geo_answer"]
    assert evs[0]["cost_source"] == "token_usage_x_price" and evs[1]["cost_source"] == "unmetered" and evs[1]["real_cost_usd"] is None


def test_vps_proxy_bytes_are_recorded_with_unknown_cost_until_a_rate_is_set(db):
    from dfve import vps_runs
    sc = _scope()
    with cost_events.cost_scope(sc), paid_cache.claude_context(SID, HOST, "j1"):
        ev = vps_runs.record_proxy_bytes("perplexity", {"ok": True, "proxy_bytes": 734512})
        direct = vps_runs.record_proxy_bytes("gemini", {"ok": True, "proxy_bytes": None})  # direct engine: nothing
        zero = vps_runs.record_proxy_bytes("google_aio", {"ok": True})
    assert direct is None and zero is None
    rate, _ = cost_events.unit_rate("proxy")
    evs = list(col(cost_events.EVENTS).find({"pull_id": sc["pull_id"]}))
    assert len(evs) == 1 and evs[0]["provider"] == "proxy" and evs[0]["part"] == "proxy_bandwidth"
    assert evs[0]["units"]["bytes"] == 734512 and evs[0]["endpoint"] == "geo:perplexity"
    if rate is None:  # no contract rate yet: never a guessed number
        assert evs[0]["real_cost_usd"] is None and ev["cost_source"] == "unmetered"
    else:
        assert evs[0]["real_cost_usd"] == pytest.approx(round(734512 / 1e9 * rate, 6))


# ---------------- cache markers ----------------

def test_cache_hit_is_a_zero_dollar_served_from_cache_part(db):
    site = {"site_id": SID, "host": HOST}
    paid_cache.get_or_fetch(site, "bing_serp", {"k": "x"}, lambda: ("ok", {"a": 1}, 0.006))
    sc = _scope()
    with cost_events.cost_scope(sc):
        data, meta = paid_cache.get_or_fetch(site, "bing_serp", {"k": "x"}, lambda: pytest.fail("cached"))
    assert meta["cached"] is True
    p = col(cost_events.PULLS).find_one({"_id": sc["pull_id"]})
    assert p["cached_parts"] == ["bing_ranks"] and p["cached"]["bing_ranks"]["hits"] == 1 and p["cached"]["bing_ranks"]["fetched_at"]
    assert p["by_part"]["bing_ranks"] == {"usd": 0.0, "cached_hits": 1} and "total_usd" not in p
    assert col(cost_events.EVENTS).count_documents({"pull_id": sc["pull_id"]}) == 0
    col("ve_paid_cache").delete_many({"site_id": SID})


# ---------------- pull ids and attribution ----------------

def test_pull_ids_and_triggers():
    now = datetime(2026, 12, 31, 19, 0, tzinfo=timezone.utc)  # 1 Jan 2027 00:30 IST
    j = {"_id": ObjectId(), "site_id": SID, "host": HOST, "payload": {}, "reason": "weekly", "requested_by": "engine", "created_at": now}
    s = cost_events.pull_for_job(j, site={})
    assert s["trigger"] == "scheduled" and s["pull_id"] == f"sched:{SID}:2027-01", "IST month"
    assert cost_events.pull_for_job({**j, "_id": ObjectId()}, site={})["pull_id"] == s["pull_id"], "deterministic per IST month"
    r = cost_events.pull_for_job({**j, "payload": {"refresh": True}, "requested_by": "app:a@b.c"}, site={})
    assert r["trigger"] == "refresh" and r["pull_id"] == f"refresh:{j['_id']}" and r["refresh_id"] == str(j["_id"])
    g = cost_events.pull_for_job({**j, "_id": ObjectId(), "payload": {"refresh": True, "refresh_job_id": str(j["_id"])}}, site={})
    assert g["pull_id"] == r["pull_id"], "the geo job of a refresh joins its pull"
    assert cost_events.pull_for_job({**j, "reason": "first"}, site={})["pull_id"] == f"first:{SID}"
    m = cost_events.pull_for_job({**j, "reason": "manual", "requested_by": "app:admin@x.y"}, site={})
    assert m["trigger"] == "admin_manual" and m["pull_id"] == f"admin:{j['_id']}"
    a = cost_events.pull_for_job({**j, "payload": {"pull_id": "abc", "trigger": "first_pull", "user_id": "u9", "user_email": "x@y.z"}}, site={})
    assert (a["pull_id"], a["trigger"], a["user_id"], a["user_email"], a["user_source"]) == ("abc", "first_pull", "u9", "x@y.z", "payload")
    assert set(cost_events.TRIGGERS) == {"first_pull", "refresh", "scheduled", "rerun", "admin_manual", "system"}


def test_user_from_linked_user_then_key_admin(db):
    uid = col("users").insert_one({"email": "client@cost-test.example", "password_hash": "x"}).inserted_id
    adm = col("users").insert_one({"email": "keyadmin@cost-test.example"}).inserted_id
    col("plugin_api_keys").insert_one({"key_id": "engine-test-cost-key", "created_by": "keyadmin@cost-test.example"})
    linked = cost_events.resolve_user({"linked_user_id": str(uid), "key_id": "engine-test-cost-key"})
    assert linked == {"user_id": str(uid), "user_email": "client@cost-test.example", "user_source": "linked_user"}
    unlinked = cost_events.resolve_user({"key_id": "engine-test-cost-key"})
    assert unlinked == {"user_id": str(adm), "user_email": "keyadmin@cost-test.example", "user_source": "key_admin"}  # D7
    assert cost_events.resolve_user({})["user_id"] is None


# ---------------- worker: scope, stamping, closing ----------------

def test_worker_records_a_refresh_pull_across_two_jobs_and_closes_it(db, monkeypatch, dfs):
    uid = col("users").insert_one({"email": "client@cost-test.example"}).inserted_id
    col("plugin_sites").insert_one({"site_id": SID, "host": HOST, "status": "connected", "linked_user_id": str(uid)})

    def first(job, lease):
        dfs.append(Resp(200, _dfs_ok(0.03, f"t-{uuid.uuid4().hex}")))
        dataforseo.ranked_keywords(HOST, "India", "en", host=HOST, site_id=SID, job_id=job["_id"], limit=10)
        jobs.enqueue("costtest_b", SID, HOST, payload={**cost_events.payload_fields(), "refresh": True,
                                                       "refresh_job_id": str(job["_id"])})
        return {"notes": ["This month's DataForSEO limit for x is reached: spent $9.00 of $10.00."], "dataforseo": {"cost_usd": 0.03}}

    def second(job, lease):
        dfs.append(Resp(200, _dfs_ok(0.05, f"t-{uuid.uuid4().hex}")))
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(cost_events.run_in_scope(lambda i: dataforseo.bing_organic(f"kw {i}", "India", "en", host=HOST, site_id=SID,
                                                                                    job_id=job["_id"])), range(1)))
        return {"ok": True}

    monkeypatch.setattr(worker, "HANDLERS", {"costtest_a": first, "costtest_b": second})
    a = jobs.enqueue("costtest_a", SID, HOST, payload={"refresh": True}, requested_by="app:client@cost-test.example")
    assert worker.work_one("test-worker") is True
    ja = col("ve_jobs").find_one({"_id": a["_id"]})
    pid = f"refresh:{a['_id']}"
    assert ja["payload"]["pull_id"] == pid and ja["payload"]["trigger"] == "refresh"
    assert ja["payload"]["user_id"] == str(uid) and ja["payload"]["user_email"] == "client@cost-test.example"
    # The stored result is client safe: no money in notes or fields, the admin copy is under internal.
    assert not any("$" in n for n in ja["result"]["notes"]) and "cost_usd" not in ja["result"]["dataforseo"]
    assert ja["result"]["internal"]["dataforseo.cost_usd"] == 0.03
    assert col(cost_events.PULLS).find_one({"_id": pid})["status"] == "open", "the geo-like job is still queued"
    assert worker.work_one("test-worker") is True
    p = col(cost_events.PULLS).find_one({"_id": pid})
    evs = list(col(cost_events.EVENTS).find({"pull_id": pid}))
    assert len(evs) == 2 and p["total_usd"] == pytest.approx(sum(e["real_cost_usd"] for e in evs)) == pytest.approx(0.08)
    assert {e["user_id"] for e in evs} == {str(uid)} and {e["trigger"] for e in evs} == {"refresh"}
    assert len(p["job_ids"]) == 2 and p["status"] == "closed" and p["closed_at"]
    assert p["user_source"] == "linked_user" and p["product"] == "plugin"


def test_close_stale_closes_last_months_scheduled_pulls(db):
    old = datetime.now(timezone.utc) - timedelta(days=40)
    col(cost_events.PULLS).insert_one({"_id": f"sched:{SID}:old", "trigger": "scheduled", "status": "open", "started_at": old,
                                       "site_id": SID, "last_event_at": old})
    col(cost_events.PULLS).insert_one({"_id": f"sched:{SID}:now", "trigger": "scheduled", "status": "open",
                                       "started_at": datetime.now(timezone.utc), "site_id": SID})
    col(cost_events.PULLS).insert_one({"_id": "test:idle", "trigger": "refresh", "status": "open", "started_at": old,
                                       "site_id": SID, "last_event_at": old, "last_seen_at": old})
    cost_events.close_stale()
    st = {p["_id"]: p["status"] for p in col(cost_events.PULLS).find({"site_id": SID})}
    assert st == {f"sched:{SID}:old": "closed", f"sched:{SID}:now": "open", "test:idle": "closed"}


def test_client_safe_moves_money_to_internal():
    r = cost_events.client_safe({"notes": ["LLM mentions skipped: USD 0.20 left", "fine"], "budget": {"cap": 10},
                                 "refresh": {"skipped": [{"key": "k", "usd": 1.2}]}, "report": {"cost": 1}})
    assert r["notes"] == [cost_events.CLIENT_GENERIC_NOTE, "fine"] and "budget" not in r
    assert r["report"] == {"cost": 1}, "the weekly report is not touched"
    assert r["internal"] == {"notes[0]": "LLM mentions skipped: USD 0.20 left", "budget": {"cap": 10}, "refresh.skipped[0].usd": 1.2}
    assert cost_events.client_safe(r) == r
