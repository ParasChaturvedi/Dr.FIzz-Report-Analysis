"""Client credits on the engine (dfve/credits.py): holds from the app settle when the job finishes, are refunded when
the job fails or the worker dies, a repeat does nothing, two reserves at once with credits for one cannot both pass,
and the scheduler skips a site short of credits when CREDITS_ENFORCE=1. Mongo is the test database (conftest)."""
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import config, credits, jobs
from dfve.db import col

SID = "engine-test-credits"
UID = "engine-test-credits-user"


@pytest.fixture
def db(monkeypatch):
    def wipe():
        col(credits.ACCOUNTS).delete_many({"user_id": UID})
        col(credits.HOLDS).delete_many({"user_id": UID})
        col(credits.LEDGER).delete_many({"user_id": UID})
        col(credits.PRICES).delete_many({})
        col("ve_jobs").delete_many({"site_id": SID})
    wipe()
    monkeypatch.setenv("CREDITS_ENFORCE", "1")
    col(credits.HOLDS).create_index("hold_id", unique=True)
    col(credits.LEDGER).create_index([("hold_id", 1), ("kind", 1)], unique=True, partialFilterExpression={"hold_id": {"$type": "string"}})
    yield
    wipe()


def account(allowance=0, topup=0):
    col(credits.ACCOUNTS).insert_one({"user_id": UID, "allowance_monthly": allowance, "allowance_left": allowance,
                                      "allowance_month": credits.month_key(), "topup_left": topup})


def bal():
    a = col(credits.ACCOUNTS).find_one({"user_id": UID})
    return a["allowance_left"], a["topup_left"]


def price(action, c):
    col(credits.PRICES).update_one({"action": action}, {"$set": {"credits": c}}, upsert=True)


def job_with(hold_id, attempts=1):
    t = datetime.now(timezone.utc)
    doc = {"type": "analyze", "site_id": SID, "host": "c.example", "payload": {"credit_hold_id": hold_id}, "status": "running",
           "attempts": attempts, "worker_id": "w1", "lease_until": t + timedelta(minutes=5), "created_at": t}
    doc["_id"] = col("ve_jobs").insert_one(doc).inserted_id
    return doc


def test_price_not_set_blocks(db):
    account(topup=100)
    assert credits.reserve(UID, "plugin_refresh")["code"] == "PRICE_NOT_SET"


def test_allowance_first_then_topup_and_settle_on_finish(db):
    account(allowance=30, topup=50)
    price("plugin_refresh", 40)
    r = credits.reserve(UID, "plugin_refresh", site_id=SID)
    assert r["ok"] and r["credits"] == 40 and bal() == (0, 40)
    j = job_with(r["hold_id"])
    assert jobs.finish(j, "w1", {"ok": True})
    h = col(credits.HOLDS).find_one({"hold_id": r["hold_id"]})
    assert h["status"] == "settled" and bal() == (0, 40)
    assert not credits.settle(r["hold_id"]) and not credits.release(r["hold_id"])  # repeat is a no op
    assert bal() == (0, 40)


def test_refund_on_failed_job(db):
    account(topup=100)
    price("plugin_refresh", 60)
    r = credits.reserve(UID, "plugin_refresh", site_id=SID)
    assert bal() == (0, 40)
    j = job_with(r["hold_id"], attempts=config.MAX_ATTEMPTS)
    jobs.fail(j, "w1", "boom", retry=True)  # last attempt: failed for good
    assert col("ve_jobs").find_one({"_id": j["_id"]})["status"] == "failed"
    assert bal() == (0, 100)
    kinds = [x["kind"] for x in col(credits.LEDGER).find({"hold_id": r["hold_id"]})]
    assert sorted(kinds) == ["hold", "release"]


def test_retry_keeps_hold(db):
    account(topup=100)
    price("plugin_refresh", 60)
    r = credits.reserve(UID, "plugin_refresh", site_id=SID)
    j = job_with(r["hold_id"], attempts=1)
    jobs.fail(j, "w1", "transient", retry=True)
    assert col(credits.HOLDS).find_one({"hold_id": r["hold_id"]})["status"] == "open"


def test_reap_refunds(db):
    account(topup=10)
    price("plugin_refresh", 10)
    r = credits.reserve(UID, "plugin_refresh", site_id=SID)
    j = job_with(r["hold_id"], attempts=config.MAX_ATTEMPTS)
    col("ve_jobs").update_one({"_id": j["_id"]}, {"$set": {"lease_until": datetime.now(timezone.utc) - timedelta(minutes=1)}})
    assert jobs.reap() >= 1
    assert bal() == (0, 10)


def test_two_at_once_with_credits_for_one(db):
    account(topup=50)
    price("plugin_refresh", 50)
    with ThreadPoolExecutor(8) as ex:
        out = list(ex.map(lambda _: credits.reserve(UID, "plugin_refresh", site_id=SID), range(8)))
    assert sum(1 for o in out if o["ok"]) == 1
    assert all(o.get("code") == "OUT_OF_CREDITS" for o in out if not o["ok"])
    assert bal() == (0, 0)


def test_zero_balance_blocks_and_shadow_lets_through(db, monkeypatch):
    account()
    price("plugin_refresh", 5)
    assert credits.reserve(UID, "plugin_refresh")["code"] == "OUT_OF_CREDITS"
    monkeypatch.setenv("CREDITS_ENFORCE", "0")
    r = credits.reserve(UID, "plugin_refresh")
    assert r["ok"] and r["shadow"] and r["hold_id"] is None
    assert col(credits.LEDGER).find_one({"user_id": UID, "kind": "shadow_block"})


def test_monthly_reset_is_lazy_and_idempotent(db):
    col(credits.ACCOUNTS).insert_one({"user_id": UID, "allowance_monthly": 20, "allowance_left": 3, "allowance_month": "2000-01", "topup_left": 0})
    price("plugin_refresh", 1)
    credits.reserve(UID, "plugin_refresh")
    credits.reserve(UID, "plugin_refresh")
    assert bal() == (18, 0)
    assert col(credits.LEDGER).count_documents({"user_id": UID, "kind": "allowance_reset"}) == 1


def test_sweep_releases_expired(db):
    account(topup=10)
    price("plugin_refresh", 10)
    r = credits.reserve(UID, "plugin_refresh")
    col(credits.HOLDS).update_one({"hold_id": r["hold_id"]}, {"$set": {"expires_at": datetime.now(timezone.utc) - timedelta(seconds=1)}})
    assert credits.sweep() >= 1 and bal() == (0, 10)


def test_scheduled_cycle_once_a_month(db, monkeypatch):
    account(topup=10)
    price(credits.SCHEDULED, 4)
    monkeypatch.setattr(credits, "user_for_site", lambda sid: UID)
    a = credits.reserve_scheduled_cycle({"site_id": SID, "host": "c.example"})
    b = credits.reserve_scheduled_cycle({"site_id": SID, "host": "c.example"})
    assert a["ok"] and a["hold_id"] and b.get("already") and bal() == (0, 6)


def test_covered_needs_paid_cycle_this_month(db, monkeypatch):
    assert credits.covered(SID) is False
    col(credits.HOLDS).insert_one({"hold_id": "ch_cov_" + SID, "user_id": UID, "site_id": SID, "action": "plugin_scheduled_cycle",
                                   "credits": 1, "status": "settled", "month": credits.month_key()})
    assert credits.covered(SID) is True
    col(credits.HOLDS).update_one({"hold_id": "ch_cov_" + SID}, {"$set": {"status": "released"}})
    assert credits.covered(SID) is False
    monkeypatch.delenv("CREDITS_ENFORCE")
    assert credits.covered(SID) is True
