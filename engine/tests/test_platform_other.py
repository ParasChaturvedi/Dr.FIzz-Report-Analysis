"""Websites added by URL (platform "other", spec decision 8): no WordPress plugin,
no plugin inventory, no WordPress meta. Analysis must still run, nothing is
marked applyable, and the scheduler treats a verified site as live."""
from datetime import datetime, timedelta, timezone

from bson import ObjectId

from dfve import analyze, worker
from dfve.db import col

SID = "engine-test-other"
KEY = "engine-test-key-other"
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots", "ve_paid_cache")


class FakeLease:
    def progress(self, step, detail=""):
        pass


def _wipe():
    for c in COLS:
        col(c).delete_many({"site_id": {"$regex": f"^{SID}"}})
    col("plugin_api_keys").delete_many({"key_id": KEY})


def test_location_message_for_other_platform():
    loc, why = analyze.pick_location({}, {}, None, platform="other")
    assert loc is None and "WordPress" not in why and "Choose one when you run the analysis" in why
    assert analyze.pick_location({"location_name": "India"}, {}, None, platform="other")[0] == "India"
    # WordPress sites keep the old reason
    assert "WordPress timezone" in analyze.pick_location({}, {}, None)[1]


def test_analyze_without_plugin_inventory(fake_site, monkeypatch, tmp_path):
    from dfve import config, copywriter
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(copywriter, "write", lambda items: ({it["key"]: "A clear new title for this page, 40 chars" for it in items}, None))
    _wipe()
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "platform": "other", "cms": "other", "verified": True,
                                    "host": "127.0.0.1", "site_url": fake_site + "/", "meta": {}})
    try:
        r = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {}}, FakeLease())
        assert r["crawl_status"] == "ok" and r["pages"] >= 4 and r["new_recommendations"] > 5
        snap = col("ve_dfs_snapshots").find_one({"site_id": SID})
        assert snap["status"] == "skipped" and "No country is set" in snap["error"]
        recs = list(col("ve_recommendations").find({"site_id": SID, "status": {"$ne": "merged"}}))  # G05: merged-away docs
        assert recs and all(x["status"] == "proposed" and x["fix"] for x in recs)
        # nothing can be applied without the plugin, but suggested text is still written
        assert all(x.get("apply") is None and x.get("post_id") is None for x in recs)
        assert any(x.get("copy") for x in recs)
    finally:
        _wipe()


def test_scheduler_sees_verified_other_sites():
    _wipe()
    now = datetime.now(timezone.utc)
    col("plugin_api_keys").insert_one({"key_id": KEY, "status": "active", "expires_at": now + timedelta(days=30)})
    col("plugin_sites").insert_many([
        {"site_id": SID + "-ok", "key_id": KEY, "status": "connected", "platform": "other", "verified": True, "host": "a.example"},
        {"site_id": SID + "-pending", "key_id": KEY, "status": "pending_verification", "platform": "other", "verified": False, "host": "b.example"},
        {"site_id": SID + "-wp-silent", "key_id": KEY, "status": "connected", "host": "c.example", "last_seen_at": now - timedelta(days=9)},
        {"site_id": SID + "-wp-live", "key_id": KEY, "status": "connected", "host": "d.example", "last_seen_at": now},
    ])
    try:
        ids = {s["site_id"] for s in worker.live_sites() if s["site_id"].startswith(SID)}
        assert ids == {SID + "-ok", SID + "-wp-live"}
        col("plugin_api_keys").update_one({"key_id": KEY}, {"$set": {"expires_at": now - timedelta(days=1)}})
        assert not {s["site_id"] for s in worker.live_sites() if s["site_id"].startswith(SID)}, "an expired plan stops verified sites too"
    finally:
        _wipe()
