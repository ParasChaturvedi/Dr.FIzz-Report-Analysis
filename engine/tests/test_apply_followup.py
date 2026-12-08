"""After-apply follow ups: the worker asks the app only when something is due (no network in tests)."""
from datetime import datetime, timedelta, timezone

import httpx

from dfve import apply_followup
from dfve.db import col

SID = "engine-test-apply-followup"


class Resp:
    status_code = 200

    def json(self):
        return {"ok": True, "result": {"live_checks": 1, "sitemaps": 0, "errors": []}}


def _clean():
    col("ve_live_checks").delete_many({"site_id": SID})
    col("ve_apply_sitemap").delete_many({"site_id": SID})


def _other_due(now):
    # Rows of other sites in the shared test db would make due() true on their own.
    return col("ve_live_checks").find_one({"site_id": {"$ne": SID}, "status": "pending", "next_due_at": {"$lte": now}}) or \
        col("ve_apply_sitemap").find_one({"site_id": {"$ne": SID}, "pending": True})


def test_tick_idle_and_due(monkeypatch):
    _clean()
    calls = []
    monkeypatch.setattr(apply_followup.httpx, "post", lambda url, **kw: calls.append((url, kw)) or Resp())
    monkeypatch.setattr(apply_followup, "engine_secret", lambda: "s" * 64)
    now = datetime.now(timezone.utc)
    if not _other_due(now):
        assert apply_followup.tick(now) == {"status": "idle"}
        assert calls == []
    # A live check not yet due (+10 min) does not call the app.
    col("ve_live_checks").insert_one({"site_id": SID, "status": "pending", "next_due_at": now + timedelta(minutes=10), "claimed_until": None})
    if not _other_due(now):
        assert apply_followup.tick(now)["status"] == "idle"
    # Due: one call to the app with the engine secret header.
    col("ve_live_checks").update_one({"site_id": SID}, {"$set": {"next_due_at": now - timedelta(seconds=5)}})
    r = apply_followup.tick(now)
    assert r["status"] == "ok" and r["live_checks"] == 1
    assert calls[-1][0].endswith("/api/engine/apply-followup")
    assert calls[-1][1]["headers"]["x-dfve-engine"] == "s" * 64
    _clean()


def test_sitemap_due_only_after_the_hour(monkeypatch):
    _clean()
    now = datetime.now(timezone.utc)
    col("ve_apply_sitemap").insert_one({"site_id": SID, "pending": True, "last_submit_at": now - timedelta(minutes=20)})
    if not _other_due(now):
        assert apply_followup.due(now) is False
    col("ve_apply_sitemap").update_one({"site_id": SID}, {"$set": {"last_submit_at": now - timedelta(minutes=61)}})
    assert apply_followup.due(now) is True
    _clean()


def test_tick_network_error(monkeypatch):
    _clean()
    now = datetime.now(timezone.utc)
    col("ve_live_checks").insert_one({"site_id": SID, "status": "pending", "next_due_at": now - timedelta(seconds=1), "claimed_until": None})

    def boom(*a, **kw):
        raise httpx.ConnectError("down")
    monkeypatch.setattr(apply_followup.httpx, "post", boom)
    monkeypatch.setattr(apply_followup, "engine_secret", lambda: "s" * 64)
    assert apply_followup.tick(now)["status"] == "error"
    _clean()
