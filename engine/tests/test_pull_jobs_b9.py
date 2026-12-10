"""B9-01: Search Console + GA4 and Bing Webmaster pulls a person queues from the app run as engine jobs.
The app inserts google_pull / bing_pull jobs (src/lib/plugin/engineJobs.js enqueuePull); the worker claims
them and calls the app's engine routes. Mongo is the session's own test database; the HTTP call to the app
is replaced by a fake (no network)."""
import re

import httpx
import pytest

from dfve import google_pull, jobs, worker
from dfve.db import col

SID = "engine-test-pull-b9"
HOST = "b9.example"
DASH = re.compile("[–—]")


@pytest.fixture
def db():
    def wipe():
        col("ve_jobs").delete_many({"site_id": SID})
        col("ve_connections").delete_many({"site_id": SID})
    wipe()
    yield
    wipe()


class FakeResp:
    def __init__(self, status, data):
        self.status_code = status
        self._data = data

    def json(self):
        return self._data


@pytest.fixture
def calls(monkeypatch):
    seen = []
    state = {"status": 200, "data": {"ok": True, "result": {"gsc": {"status": "ok", "rows": 12}}, "skipped": None}, "raise": None}

    def fake_post(url, json=None, headers=None, timeout=None):
        seen.append({"url": url, "json": json, "secret": bool((headers or {}).get("x-dfve-engine"))})
        if state["raise"]:
            raise state["raise"]
        return FakeResp(state["status"], state["data"])
    monkeypatch.setattr(google_pull.httpx, "post", fake_post)
    # Only the pull jobs of this test are claimed, whatever else the session database holds.
    real = jobs.claim
    monkeypatch.setattr(jobs, "claim", lambda wid, types: real(wid, [t for t in types if t in jobs.PULL_TYPES]))
    return seen, state


def app_queue(job_type):
    """The same document the app's enqueuePull inserts."""
    return col("ve_jobs").insert_one({
        "type": job_type, "site_id": SID, "host": HOST, "payload": {}, "status": "queued", "attempts": 0,
        "lease_until": None, "worker_id": None, "heartbeat_at": None, "progress": None, "result": None, "error": None,
        "created_at": jobs.now(), "started_at": None, "finished_at": None, "requested_by": "app:a@b.c", "reason": "manual",
        "priority": jobs.PRIORITY_HIGH}).inserted_id


def test_worker_handles_both_pull_types():
    assert jobs.PULL_TYPES == ("google_pull", "bing_pull")
    assert worker.HANDLERS["google_pull"] is google_pull.google_job
    assert worker.HANDLERS["bing_pull"] is google_pull.bing_job


def test_one_open_pull_job_per_site_and_kind(db):
    a = jobs.enqueue("google_pull", SID, HOST, requested_by="app:a@b.c", reason="manual")
    b = jobs.enqueue("google_pull", SID, HOST, requested_by="app:a@b.c", reason="manual")
    c = jobs.enqueue("bing_pull", SID, HOST, requested_by="app:a@b.c", reason="manual")
    assert a["_id"] == b["_id"] and c["_id"] != a["_id"]
    assert a["priority"] == jobs.PRIORITY_HIGH


def test_google_pull_job_calls_the_app_route_without_bing(db, calls):
    seen, _ = calls
    col("ve_connections").insert_one({"site_id": SID, "provider": "google", "status": "connected"})
    jid = app_queue("google_pull")
    assert worker.work_one("w-b9") is True
    j = col("ve_jobs").find_one({"_id": jid})
    assert j["status"] == "done"
    assert j["result"]["status"] == "ok" and j["result"]["gsc"]["rows"] == 12
    assert len(seen) == 1
    assert seen[0]["url"].endswith("/api/engine/google-pull")
    assert seen[0]["json"] == {"site_id": SID, "only": "google"}
    assert seen[0]["secret"]


def test_bing_pull_job_calls_the_bing_route(db, calls):
    seen, state = calls
    state["data"] = {"ok": True, "result": {"bing": {"status": "ok", "rows": 40, "error": None}}, "skipped": None}
    col("ve_connections").insert_one({"site_id": SID, "provider": "bing", "status": "connected"})
    jid = app_queue("bing_pull")
    assert worker.work_one("w-b9") is True
    j = col("ve_jobs").find_one({"_id": jid})
    assert j["status"] == "done" and j["result"]["bing"]["rows"] == 40
    assert seen[0]["url"].endswith("/api/engine/bing-pull") and seen[0]["json"] == {"site_id": SID}


def test_not_connected_is_skipped_without_a_call(db, calls):
    seen, _ = calls
    jid = app_queue("bing_pull")
    assert worker.work_one("w-b9") is True
    j = col("ve_jobs").find_one({"_id": jid})
    assert j["status"] == "done" and j["result"]["status"] == "skipped"
    assert "not connected" in j["result"]["note"] and not DASH.search(j["result"]["note"])
    assert seen == []


def test_failed_pull_is_reported_on_the_job(db, calls):
    seen, state = calls
    col("ve_connections").insert_one({"site_id": SID, "provider": "google", "status": "connected"})
    state["status"], state["data"] = 502, {"error": "Search Console: quota exceeded"}
    jid = app_queue("google_pull")
    worker.work_one("w-b9")
    r = col("ve_jobs").find_one({"_id": jid})["result"]
    assert r["status"] == "error" and "quota exceeded" in r["note"]
    # the app could not be reached at all
    state["raise"] = httpx.ConnectError("down")
    jid2 = app_queue("google_pull")
    worker.work_one("w-b9")
    r2 = col("ve_jobs").find_one({"_id": jid2})["result"]
    assert r2["status"] == "error" and r2["note"] == "Google pull did not run (ConnectError)."


def test_weekly_pull_still_asks_for_both(db, calls):
    seen, _ = calls
    col("ve_connections").insert_one({"site_id": SID, "provider": "bing", "status": "connected"})
    out = google_pull.pull(SID)
    assert out["status"] == "ok"
    assert seen[0]["json"] == {"site_id": SID}  # no "only": Google, Tag Manager and Bing together
