from datetime import datetime, timedelta, timezone

import pytest

from dfve import analyze, budget, crawl, jobs, rules
from dfve.db import col

TEST_HOST = "engine-test.example"


def test_parse_page_measures():
    html = ('<html lang="en"><head><title> T </title><meta name="description" content="D">'
            '<meta name="robots" content="noindex,follow"><link rel="canonical" href="/x/">'
            '<script type="application/ld+json">[{"@type":"Article"},{"@type":["FAQPage"]}]</script></head>'
            '<body><h1>One</h1><h2>Two</h2><a href="/in">i</a><a href="https://other.com">o</a><img src="a"><img src="b" alt="ok"> hello world</body></html>')
    p = crawl.parse_page("https://s.com/p/", "https://s.com/p/", html, "s.com")
    assert p["title"] == "T" and p["meta_description"] == "D" and p["noindex"] is True
    assert p["canonical"] == "https://s.com/x/" and p["h1"] == ["One"]
    assert set(p["schema_types"]) == {"Article", "FAQPage"}
    assert p["internal_links"] == ["https://s.com/in"] and p["external_link_count"] == 1
    assert p["images_no_alt"] == 1 and p["lang"] == "en"


def test_crawl_and_rules_on_fake_site(fake_site):
    c = crawl.crawl_site(fake_site, max_pages=50)
    assert c["status"] == "ok"
    urls = {p["url"] for p in c["pages"]}
    assert f"{fake_site}/a/" in urls and f"{fake_site}/gone/" in urls
    assert f"{fake_site}/private/x/" not in urls, "robots.txt Disallow must be respected"
    assert f"{fake_site}/private/x/" in c["discovery"]["blocked_by_robots"]
    f = rules.evaluate(c)
    ids = {(x["rule_id"], x["url"].replace(fake_site, "")) for x in f}
    assert ("page.http_error", "/gone/") in ids
    assert ("title.duplicate", "/a/") in ids and ("title.duplicate", "/b/") in ids
    assert ("h1.multiple", "/a/") in ids and ("h1.missing", "/b/") in ids
    assert ("meta.missing", "/b/") in ids
    assert ("page.noindex_in_sitemap", "/hidden/") in ids
    assert ("links.broken_internal", "/") in ids
    assert ("img.alt_missing", "/") in ids
    assert not any(u == "/" and r.startswith(("title.", "meta.")) for r, u in ids), "a good home page gets no title/meta finding"
    # every finding has evidence
    assert all(x["evidence"]["metrics"] is not None and x["url"] for x in f)
    # determinism
    assert [(x["rule_id"], x["url"]) for x in rules.evaluate(c)] == [(x["rule_id"], x["url"]) for x in f]


def test_striking_distance_keyword_rule():
    c = {"base": "https://s.com/", "discovery": {"sitemaps": ["x"]}, "link_status": {}, "pages": [
        {"url": "https://s.com/", "final_url": "https://s.com/", "status": 200, "content_type": "text/html", "word_count": 900,
         "title": "Home of things and stuff here", "meta_description": "x" * 100, "h1": ["H"], "lang": "en", "viewport": True,
         "schema_types": ["Organization"], "internal_links": []},
    ]}
    kw = [{"keyword": "blue widgets", "position": 7, "volume": 500, "url": "https://s.com/"},
          {"keyword": "far keyword", "position": 40, "volume": 900, "url": "https://s.com/"}]
    f = [x for x in rules.evaluate(c, kw) if x["rule_id"] == "kw.striking_distance_title"]
    assert len(f) == 1 and f[0]["evidence"]["metrics"]["keyword"] == "blue widgets" and f[0]["apply_field"] == "seo_title"


def test_location_from_wordpress():
    assert analyze.pick_location({}, {"timezone": "Asia/Kolkata"})[0] == "India"
    assert analyze.pick_location({}, {"timezone": "UTC+5", "locale": "en_GB"})[0] == "United Kingdom"
    assert analyze.pick_location({}, {"timezone": "UTC", "locale": "en"})[0] is None
    assert analyze.pick_location({}, {"timezone": "+00:00", "locale": "en_US"})[0] is None
    assert analyze.pick_location({"location_name": "Canada"}, {"timezone": "Asia/Kolkata"})[0] == "Canada"


@pytest.fixture
def clean():
    def wipe():
        for c in ("ve_cost_caps", "ve_cost_ledger"):
            col(c).delete_many({"host": TEST_HOST})
        col("ve_jobs").delete_many({"site_id": {"$regex": "^engine-test"}})
    wipe()
    yield
    wipe()


def test_budget_cap(clean):
    b = budget.get_budget(TEST_HOST)
    assert b["cap"] == 10.0 and b["spent"] == 0
    budget.record(TEST_HOST, "engine-test-site", 9.95, "x", None)
    budget.check(TEST_HOST, 0.04)
    with pytest.raises(budget.CapReached):
        budget.check(TEST_HOST, 0.06)
    col("ve_cost_caps").insert_one({"host": TEST_HOST, "provider": "dataforseo", "cost_cap_usd": 20})
    budget.check(TEST_HOST, 5)
    # last month's spend does not count
    col("ve_cost_ledger").insert_one({"host": TEST_HOST, "provider": "dataforseo", "usd": 100.0, "at": budget.month_start() - timedelta(days=2)})
    assert budget.get_budget(TEST_HOST)["spent"] == 9.95


def test_jobs_claim_lease_retry(clean):
    j = jobs.enqueue("analyze", "engine-test-1", TEST_HOST)
    assert jobs.enqueue("analyze", "engine-test-1", TEST_HOST)["_id"] == j["_id"], "no duplicate open job"
    a = jobs.claim("w1", ["analyze"])
    assert a and a["_id"] == j["_id"] and a["attempts"] == 1
    assert jobs.claim("w2", ["analyze"]) is None, "a running job is not claimed twice"
    col("ve_jobs").update_one({"_id": j["_id"]}, {"$set": {"lease_until": datetime.now(timezone.utc) - timedelta(seconds=1)}})
    b = jobs.claim("w2", ["analyze"])
    assert b and b["_id"] == j["_id"] and b["attempts"] == 2, "expired lease is picked up again"
    assert jobs.finish(a, "w1", {}) is False, "the old worker can no longer finish it"
    assert jobs.finish(b, "w2", {"ok": 1}) is True
    assert col("ve_jobs").find_one({"_id": j["_id"]})["status"] == "done"
    k = jobs.enqueue("analyze", "engine-test-2", TEST_HOST)
    col("ve_jobs").update_one({"_id": k["_id"]}, {"$set": {"status": "running", "attempts": 3, "lease_until": datetime.now(timezone.utc) - timedelta(seconds=1)}})
    assert jobs.claim("w3", ["analyze"]) is None
    assert jobs.reap() >= 1 and col("ve_jobs").find_one({"_id": k["_id"]})["status"] == "failed"


class FakeLease:
    def __init__(self):
        self.steps = []

    def progress(self, step, detail=""):
        self.steps.append(step)


def test_analyze_end_to_end(fake_site, monkeypatch, tmp_path):
    from dfve import config, copywriter
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    sid = "engine-test-e2e"
    for c in ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots", "ve_paid_cache"):
        col(c).delete_many({"site_id": sid})
    col("plugin_sites").insert_one({"site_id": sid, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "UTC", "locale": "en"}, "last_inventory": {"sync_id": "s1"}})
    col("plugin_inventory").insert_one({"site_id": sid, "sync_id": "s1", "batch": 1, "items": [{"id": 42, "url": fake_site + "/b/", "type": "post"}]})
    # pretend Claude wrote text for the first title/meta item
    monkeypatch.setattr(copywriter, "write", lambda items: ({it["key"]: "A clear new title for this page, 40 chars" for it in items}, None))
    try:
        job = {"_id": __import__("bson").ObjectId(), "site_id": sid, "payload": {}}
        r = analyze.run(job, FakeLease())
        assert r["crawl_status"] == "ok" and r["pages"] >= 4 and r["new_recommendations"] > 5
        assert r["dataforseo"]["status"] == "skipped" and "do not name a country" in col("ve_dfs_snapshots").find_one({"site_id": sid})["error"]
        crawl_doc = col("ve_crawls").find_one({"site_id": sid})
        assert crawl_doc["issues"] and crawl_doc["page_count"] == r["pages"]
        assert (tmp_path / "crawls" / sid / f"{crawl_doc['_id']}.jsonl").is_file()
        # G05: recs on one URL and field with the same text are merged; the merged-away docs keep status "merged".
        recs = list(col("ve_recommendations").find({"site_id": sid, "status": {"$ne": "merged"}}))
        total = col("ve_recommendations").count_documents({"site_id": sid})
        assert all(x["status"] == "proposed" and x["evidence"] and x["fix"] for x in recs)
        applyable = [x for x in recs if x["apply"]]
        # apply only when there is text AND the page is a WordPress post we can write to
        assert all(x["apply"]["value"] and x["post_id"] == 42 for x in applyable)
        assert {x["url"].replace(fake_site, "") for x in applyable} == {"/b/"} and len(applyable) >= 2
        assert all(x["apply"] is None for x in recs if x["post_id"] is None)
        # second run: nothing duplicated
        r2 = analyze.run({**job, "_id": __import__("bson").ObjectId()}, FakeLease())
        assert r2["new_recommendations"] == 0
        assert col("ve_recommendations").count_documents({"site_id": sid}) == total
        # a fixed problem resolves its open recommendation
        col("ve_recommendations").insert_one({"site_id": sid, "rule_id": "h1.missing", "url": fake_site + "/a/", "status": "proposed"})
        r3 = analyze.run({**job, "_id": __import__("bson").ObjectId()}, FakeLease())
        assert r3["resolved"] == 1
    finally:
        for c in ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots", "ve_paid_cache"):
            col(c).delete_many({"site_id": sid})


def test_signals_from_google_wp_and_geo():
    from dfve import signals
    # G10: GPTBot is a training crawler (informational); OAI-SearchBot is a search agent and fails readiness.
    crawl = {"base": "https://ex.com/", "discovery": {"ai_bots": {"GPTBot": False, "OAI-SearchBot": False, "ClaudeBot": True}, "llms_txt": "missing"},
             "pages": [{"url": "https://ex.com/", "status": 200, "word_count": 500, "in_sitemap": True, "schema_types": [],
                        "h2": ["How much does it cost?", "What is included?"], "h3": []},
                       {"url": "https://ex.com/a/", "status": 200, "word_count": 400, "in_sitemap": True, "schema_types": []}]}
    gsc = {"status": "ok", "window": "w", "totals": {"impressions": 500},
           "top_pages": [{"page": "https://ex.com/", "clicks": 1, "impressions": 400, "position": 3.0}],
           "top_queries": [{"query": "widget price", "page": "https://ex.com/", "clicks": 1, "impressions": 300, "position": 7.0,
                            "pages": [{"page": "https://ex.com/", "impressions": 200, "position": 7}, {"page": "https://ex.com/b/", "impressions": 100, "position": 30}]}]}
    ga4 = {"status": "ok", "window": "w", "totals": {"sessions": 300}, "ai_referrals": [],
           "landing_pages": [{"page": "/", "sessions": 200, "engaged": 40, "key_events": 0}]}
    inv = [{"id": 9, "type": "page", "status": "publish", "url": "https://ex.com/orphan/", "title": "Orphan", "seo": {}},
           {"id": 10, "type": "page", "status": "publish", "url": "https://ex.com/thank-you/", "title": "Thanks", "seo": {}}]
    ids = {f["rule_id"] for f in signals.evaluate(crawl, gsc, ga4, inv)}
    for r in ["gsc.low_ctr", "gsc.striking_distance", "gsc.competing_pages", "gsc.no_impressions", "ga4.low_engagement",
              "ga4.no_ai_referrals", "wp.not_crawlable", "geo.ai_bots_blocked", "geo.llms_txt_missing", "geo.org_schema_missing", "geo.faq_schema_missing"]:
        assert r in ids, r
    urls = [f["url"] for f in signals.evaluate(crawl, gsc, ga4, inv) if f["rule_id"] == "wp.not_crawlable"]
    assert urls == ["https://ex.com/orphan/"]


def test_bing_crawl_issue_signal():
    from dfve import signals
    crawl = {"base": "https://ex.com/", "discovery": {}, "pages": []}
    bing = {"status": "ok", "top_queries": [], "crawl_issues": [
        {"url": "https://ex.com/gone/", "issues": ["Code4xx"], "http_code": 404},
        {"url": "https://ex.com/moved/", "issues": ["Code301"], "http_code": 301},
        {"url": "https://ex.com/blocked/", "issues": ["BlockedByRobotsTxt", "Code302"], "http_code": None},
        {"url": "https://ex.com/none/", "issues": [], "http_code": 200}]}
    found = [f for f in signals.evaluate(crawl, None, None, None, bing) if f["rule_id"] == "bing.crawl_issue"]
    assert [f["url"] for f in found] == ["https://ex.com/gone/", "https://ex.com/blocked/"]
    assert all(f["priority"] == 2 for f in found)
    assert found[0]["evidence"]["metrics"] == {"issues": ["Code4xx"], "http_code": 404}
    assert "HTTP 404" in found[0]["problem"] and "Code4xx" in found[0]["problem"]
    assert "bing.crawl_issue" in signals.SIGNAL_NAMES
    # crawl issues call failed (None) or a CSV snapshot: nothing raised
    assert not [f for f in signals.evaluate(crawl, None, None, None, {"status": "ok", "crawl_issues": None}) if f["rule_id"] == "bing.crawl_issue"]
