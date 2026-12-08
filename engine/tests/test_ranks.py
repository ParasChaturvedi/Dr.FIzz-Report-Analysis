"""Weekly ranks from the Itzfizz rank checker. The HTTP layer is mocked: no real
rank checker, Google or paid API is called."""
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from dfve import config, jobs, ranks, worker
from dfve.db import col

SID = "engine-test-ranks"
COLS = ("plugin_sites", "plugin_api_keys", "ve_keyword_sets", "ve_business_profiles", "ve_rank_checks", "ve_jobs")


class Resp:
    def __init__(self, status, data):
        self.status_code, self._d = status, data

    def json(self):
        if self._d is None:
            raise ValueError("no json")
        return self._d


@pytest.fixture
def site(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("plugin_api_keys").delete_many({"key_id": SID})
    wipe()
    monkeypatch.setattr(config, "RANK_WORKER_URL", "https://rank.test")
    monkeypatch.setattr(config, "RANK_WORKER_SECRET", "test-secret")
    monkeypatch.setattr(config, "RANK_PACE_SECONDS", 1)
    monkeypatch.setattr(config, "RANK_BATCH_PAUSE_SECONDS", 5)
    monkeypatch.setattr(config, "RANK_BATCH_SIZE", 2)
    now = datetime.now(timezone.utc)
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "www.acme-ranks.test", "key_id": SID, "last_seen_at": now})
    col("plugin_api_keys").insert_one({"key_id": SID, "site_id": SID, "status": "active"})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "language_code": "en",
                                            "locations": [{"country": "India", "cities": ["Pune"]}, {"country": "United Kingdom", "cities": []}]})
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 3, "locations": ["India", "United Kingdom"], "items": [
        {"keyword": "blue widgets", "location": "United Kingdom"},
        {"keyword": "blue widgets", "location": "India"},
        {"keyword": "red widgets", "location": "India"},
        {"keyword": "red widgets", "location": "United Kingdom"},
    ]})
    yield
    wipe()


def fake_worker(answers, calls):
    def post(url, json=None, headers=None, timeout=None):
        calls.append({"url": url, "json": json, "headers": headers})
        a = answers[min(len(calls) - 1, len(answers) - 1)]
        if isinstance(a, Exception):
            raise a
        return Resp(*a) if isinstance(a, tuple) else a(json)
    return post


def test_disabled_without_env(site, monkeypatch):
    monkeypatch.setattr(config, "RANK_WORKER_URL", "")
    r = ranks.check_site(SID)
    assert "not set up" in r["skipped"] and col("ve_rank_checks").count_documents({"site_id": SID}) == 0


def test_check_site_stores_contract_and_order(site, monkeypatch):
    calls, sleeps = [], []
    ok = lambda j: Resp(200, {"ok": True, "found": j["keyword"] == "blue widgets", "position": 4 if j["keyword"] == "blue widgets" else None,
                              "ranking_url": "https://acme-ranks.test/blue/" if j["keyword"] == "blue widgets" else None, "scanned": 30})
    monkeypatch.setattr(ranks.httpx, "post", fake_worker([ok], calls))
    r = ranks.check_site(SID, run_id="run-1", sleep=sleeps.append)
    assert r["checked"] == 4 and r["ranked"] == 2 and r["errors"] == 0 and r["keyword_set_version"] == 3
    # request matches the rank checker contract; main location (India) first
    assert calls[0]["url"] == "https://rank.test/rank"
    assert calls[0]["headers"]["Authorization"] == "Bearer test-secret"
    assert calls[0]["json"] == {"keyword": "blue widgets", "domain": "acme-ranks.test", "country": "in", "language": "en", "depth": config.RANK_DEPTH_PAGES}
    assert [c["json"]["country"] for c in calls] == ["in", "in", "uk", "uk"]
    # polite pacing: pace between calls, a longer pause after every batch
    assert sleeps == [1, 5, 1]
    docs = list(col("ve_rank_checks").find({"site_id": SID}))
    assert len(docs) == 4
    d = next(x for x in docs if x["keyword"] == "blue widgets" and x["location"] == "India")
    assert d["rank"] == 4 and d["url"] == "https://acme-ranks.test/blue/" and d["source"] == "itzfizz_rank_checker" and d["error"] is None
    assert isinstance(d["checked_at"], datetime)
    miss = next(x for x in docs if x["keyword"] == "red widgets" and x["location"] == "India")
    assert miss["rank"] is None and miss["url"] is None and miss["error"] is None and miss["found"] is False
    # at most once a week
    assert "already" in ranks.check_site(SID, run_id="run-2", sleep=sleeps.append)["skipped"]


def test_challenge_stops_run_and_stores_errors(site, monkeypatch):
    calls = []
    answers = [(200, {"ok": True, "found": True, "position": 2, "ranking_url": "https://acme-ranks.test/"}),
               (503, {"ok": False, "code": "google_blocked", "error": "Google challenged this browser session."})]
    monkeypatch.setattr(ranks.httpx, "post", fake_worker(answers, calls))
    r = ranks.check_site(SID, run_id="run-c", sleep=lambda s: None)
    assert len(calls) == 2, "no more requests after a Google challenge"
    assert r["checked"] == 1 and r["errors"] == 3 and "google_blocked" in r["stopped"]
    errs = list(col("ve_rank_checks").find({"site_id": SID, "rank": None}))
    assert len(errs) == 3 and all(e["error"] for e in errs)
    assert next(e for e in errs if e.get("worker_code") == "google_blocked")["error"].startswith("Google challenged")
    # a retry of the same run checks only the skipped keywords again
    calls2 = []
    monkeypatch.setattr(ranks.httpx, "post", fake_worker([(200, {"ok": True, "found": False, "position": None})], calls2))
    r2 = ranks.check_site(SID, run_id="run-c", sleep=lambda s: None)
    assert len(calls2) == 2 and r2["checked"] == 2
    assert col("ve_rank_checks").count_documents({"site_id": SID}) == 6 - 2


def test_transport_errors_and_busy_retry(site, monkeypatch):
    calls = []
    answers = [(503, {"ok": False, "code": "worker_busy", "error": "busy"}),
               (200, {"ok": True, "found": True, "position": 9, "ranking_url": "https://acme-ranks.test/x"}),
               httpx.ConnectError("down"), httpx.ConnectError("down")]
    monkeypatch.setattr(ranks.httpx, "post", fake_worker(answers, calls))
    r = ranks.check_site(SID, run_id="run-t", sleep=lambda s: None)
    assert r["checked"] == 1 and r["errors"] == 3 and "could not be reached" in r["stopped"]
    assert col("ve_rank_checks").count_documents({"site_id": SID, "rank": None, "error": {"$ne": None}}) == 3


def test_unknown_country_and_unreadable(site, monkeypatch):
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 4, "locations": ["Atlantis"], "items": [{"keyword": "x", "location": "Atlantis"},
                                                                                                         {"keyword": "y", "location": "India"}]})
    monkeypatch.setattr(ranks.httpx, "post", fake_worker([(502, None)], []))
    ranks.check_site(SID, run_id="run-u", sleep=lambda s: None)
    docs = {d["keyword"]: d for d in col("ve_rank_checks").find({"site_id": SID})}
    assert "no Google country code" in docs["x"]["error"] and docs["x"]["rank"] is None
    assert "no JSON" in docs["y"]["error"] and docs["y"]["rank"] is None


def test_weekly_job_scheduled_once(site):
    assert worker.schedule_ranks(col("plugin_sites").find_one({"site_id": SID}), datetime.now(timezone.utc) - timedelta(days=7)) == 1
    s = col("plugin_sites").find_one({"site_id": SID})
    due = datetime.now(timezone.utc) - timedelta(days=7)
    assert worker.schedule_ranks(s, due) == 0, "open job: not queued again"
    col("ve_jobs").update_many({"site_id": SID, "type": "ranks"}, {"$set": {"status": "done"}})
    assert worker.schedule_ranks(s, due) == 0, "done this week: not queued again"
    col("ve_jobs").update_many({"site_id": SID, "type": "ranks"}, {"$set": {"created_at": due - timedelta(hours=1)}})
    assert worker.schedule_ranks(s, due) == 1, "a week later: queued again"
    assert "ranks" in worker.HANDLERS


def test_no_schedule_without_config(site, monkeypatch):
    monkeypatch.setattr(config, "RANK_WORKER_SECRET", "")
    s = col("plugin_sites").find_one({"site_id": SID})
    assert worker.schedule_ranks(s, datetime.now(timezone.utc) - timedelta(days=7)) == 0


def test_proxy_pages_and_bare_401_stop_the_run(site, monkeypatch):
    calls = []
    monkeypatch.setattr(ranks.httpx, "post", fake_worker([(502, None)], calls))
    r = ranks.check_site(SID, run_id="run-p", sleep=lambda s: None)
    assert "could not be reached" in r["stopped"] and r["calls"] == 2, "two proxy error pages in a row stop the run"
    calls2 = []
    monkeypatch.setattr(ranks.httpx, "post", fake_worker([(401, None)], calls2))
    r2 = ranks.check_site(SID, run_id="run-q", sleep=lambda s: None, force=True)
    assert "unauthorized" in r2["stopped"] and len(calls2) == 1
