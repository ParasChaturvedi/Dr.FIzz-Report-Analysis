"""Fix batch E5: worker and tests (QA-ISSUES ENG-16, ENG-21, ENG-22, ENG-23).
ENG-16 provisional score after applied fixes are confirmed live; ENG-22 several workers (job priority,
scheduler lock, paid-call holds in Mongo); ENG-23 a test database per session. Mongo is the session's own
test database; no external calls (pages are parsed from HTML in the test)."""
import re
from datetime import datetime, timedelta, timezone

from pathlib import Path

import pytest
from bson import ObjectId

from dfve import budget, config, crawl as crawl_mod, jobs, recheck, rules, ruleset, scoring, worker
from dfve.db import col

SID = "engine-test-worker-e5"
HOST = "e5.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "meta": {"site_name": "Acme"}}
COLS = ("plugin_sites", "ve_jobs", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_live_checks", "ve_delta_checks",
        "ve_weekly_reports", "ve_recommendations", "ve_dfs_snapshots")
UTC = timezone.utc
DASH = re.compile("[–—]")
LONG = "word " * 400
DESC = "Acme makes handmade widgets for workshops and studios, built to last for decades and repaired for free."


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_budget_holds").delete_many({"host": {"$in": [HOST, "other.example"]}})
        col("ve_locks").delete_many({"_id": {"$regex": "^e5-test"}})
    wipe()
    yield
    wipe()


# ---------------- ENG-23: a database per test session ----------------

def test_tests_use_their_own_session_database():
    assert config.MONGODB_DB.startswith("drfizz_paritytest_") and config.MONGODB_DB != "drfizz"
    assert col("ve_jobs").database.name == config.MONGODB_DB


# ---------------- ENG-22: priority, scheduler lock, holds shared across workers ----------------

def test_priority_for():
    assert jobs.priority_for("engine", "weekly") == jobs.PRIORITY_NORMAL
    assert jobs.priority_for("engine", "first") == jobs.PRIORITY_HIGH
    assert jobs.priority_for("app:a@b.c", "manual") == jobs.PRIORITY_HIGH
    assert jobs.priority_for("plugin_connect", "first") == jobs.PRIORITY_HIGH


def test_manual_and_first_jobs_are_claimed_before_older_scheduled_jobs(db):
    weekly = jobs.enqueue("ranks", SID, HOST, requested_by="engine", reason="weekly")
    manual = jobs.enqueue("analyze", SID, HOST, requested_by="app:x@y.z", reason="manual")
    assert weekly["priority"] == jobs.PRIORITY_NORMAL and manual["priority"] == jobs.PRIORITY_HIGH
    got = jobs.claim("w1", ["analyze", "ranks"])
    assert got["_id"] == manual["_id"]
    assert jobs.claim("w1", ["analyze", "ranks"])["_id"] == weekly["_id"]


def test_job_without_priority_from_older_app_code_counts_as_high(db):
    weekly = jobs.enqueue("ranks", SID, HOST, requested_by="engine", reason="weekly")
    raw = col("ve_jobs").insert_one({"type": "analyze", "site_id": SID, "host": HOST, "payload": {}, "status": "queued", "attempts": 0,
                                     "created_at": datetime.now(UTC) + timedelta(seconds=5), "requested_by": "app", "reason": "manual"}).inserted_id
    assert jobs.claim("w1", ["analyze", "ranks"])["_id"] == raw
    assert col("ve_jobs").find_one({"_id": raw})["priority"] == jobs.PRIORITY_HIGH
    assert jobs.claim("w1", ["analyze", "ranks"])["_id"] == weekly["_id"]


def test_two_workers_never_claim_the_same_job(db):
    jobs.enqueue("analyze", SID, HOST, requested_by="engine", reason="weekly")
    a, b = jobs.claim("w1", ["analyze"]), jobs.claim("w2", ["analyze"])
    assert a and b is None


def test_scheduler_lock_is_held_by_one_worker_at_a_time(db):
    assert jobs.try_lock("e5-test-lock", "w1", 60)
    assert not jobs.try_lock("e5-test-lock", "w2", 60)
    assert jobs.try_lock("e5-test-lock", "w1", 60)  # the holder renews
    col("ve_locks").update_one({"_id": "e5-test-lock"}, {"$set": {"until": datetime.now(UTC) - timedelta(seconds=1)}})
    assert jobs.try_lock("e5-test-lock", "w2", 60)  # the holder's lease ran out
    assert not jobs.try_lock("e5-test-lock", "w1", 60)


def _fixed_budget(monkeypatch, spent=0.9, cap=1.0):
    monkeypatch.setattr(budget, "get_budget", lambda host, provider="dataforseo": {"host": budget.bare_host(host), "provider": provider,
                                                                                 "cap": cap, "spent": spent, "left": cap - spent})


def test_holds_of_another_worker_process_count(db, monkeypatch):
    _fixed_budget(monkeypatch)
    now = datetime.now(UTC)
    col("ve_budget_holds").insert_one({"host": HOST, "provider": "dataforseo", "usd": 0.06, "owner": "other-host:1",
                                       "at": now, "expires_at": now + budget.HOLD_TTL})
    with pytest.raises(budget.CapReached) as ex:
        budget.reserve(HOST, 0.06)
    assert "0.96" in str(ex.value)  # spent plus the other worker's call in flight
    # the refused call leaves no hold behind
    assert col("ve_budget_holds").count_documents({"host": HOST, "owner": budget.OWNER}) == 0
    # another host's hold does not count
    col("ve_budget_holds").delete_many({"host": HOST})
    col("ve_budget_holds").insert_one({"host": "other.example", "provider": "dataforseo", "usd": 0.5, "owner": "x:1",
                                       "at": now, "expires_at": now + budget.HOLD_TTL})
    budget.reserve(HOST, 0.06)
    assert col("ve_budget_holds").count_documents({"host": HOST, "owner": budget.OWNER}) == 1
    budget.release(HOST, 0.06)
    assert col("ve_budget_holds").count_documents({"host": HOST}) == 0 and HOST not in budget._held


def test_expired_hold_of_a_dead_worker_is_not_counted(db, monkeypatch):
    _fixed_budget(monkeypatch)
    old = datetime.now(UTC) - timedelta(hours=2)
    col("ve_budget_holds").insert_one({"host": HOST, "provider": "dataforseo", "usd": 0.06, "owner": "dead:1",
                                       "at": old, "expires_at": old + budget.HOLD_TTL})
    budget.reserve(HOST, 0.06)
    budget.release(HOST, 0.06)


def test_claude_global_limit_counts_holds_of_every_site(db, monkeypatch):
    _fixed_budget(monkeypatch, spent=0.0, cap=10.0)
    monkeypatch.setattr(budget, "get_global_budget", lambda provider="anthropic": {"host": "*", "provider": provider, "cap": 1.0,
                                                                                   "spent": 0.5, "left": 0.5})
    now = datetime.now(UTC)
    col("ve_budget_holds").insert_one({"host": "other.example", "provider": "anthropic", "usd": 0.4, "owner": "w2:2",
                                       "at": now, "expires_at": now + budget.HOLD_TTL})
    with pytest.raises(budget.CapReached) as ex:
        budget.reserve(HOST, 0.2, provider="anthropic")
    assert "all websites" in str(ex.value)
    budget.reserve(HOST, 0.05, provider="anthropic")
    budget.release(HOST, 0.05, provider="anthropic")
    assert not col("ve_budget_holds").find_one({"host": HOST})


# ---------------- ENG-21: Clarity stays daily, recorded as the exception ----------------

def test_clarity_daily_exception_is_recorded():
    assert "ENG-21" in worker.schedule_clarity.__doc__
    todo = Path(__file__).resolve().parents[2] / "docs" / "visibility-engine" / "TODO-NEXT.md"
    text = todo.read_text()
    assert "ENG-21" in text and "Clarity" in text


# ---------------- ENG-16: provisional score after applied fixes ----------------

def _html(title, desc=DESC):
    return (f'<html lang="en"><head><title>{title}</title><meta name="viewport" content="width=device-width">'
            f'<meta name="description" content="{desc}">'
            '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme"}</script></head>'
            f"<body><h1>Heading</h1>{LONG}</body></html>")


def _page(path, title, desc=None):
    desc = desc or f"{DESC} Page {path.strip('/') or 'home'}."  # one description per page (no meta.duplicate)
    url = f"https://{HOST}{path}"
    p = {"url": url, "status": 200, "final_url": url, "redirects": 0, "content_type": "text/html", "error": None, "in_sitemap": True}
    p.update(crawl_mod.parse_page(url, url, _html(title, desc), HOST))
    return p


GOOD = "Acme Widgets: handmade widgets for every home workshop"
TOO_LONG = "Acme Widgets " + "and very long words " * 6


def _seed(crawl_started=None):
    """A full crawl of 3 pages: /a/ has a title that is too long, /b/ and /c/ share one title."""
    col("plugin_sites").insert_one(dict(SITE))
    t = crawl_started or datetime.now(UTC) - timedelta(days=2)
    pages = [_page("/", GOOD), _page("/a/", TOO_LONG), _page("/b/", "Shared widget title for two pages here"),
             _page("/c/", "Shared widget title for two pages here")]
    cid = ObjectId()
    col("ve_crawl_pages").insert_many([{**p, "crawl_id": cid, "site_id": SID, "created_at": t} for p in pages])
    found = rules.evaluate({"pages": pages, "discovery": {"sitemaps": ["s"]}, "link_status": {}, "base": None}, None)
    assert {f["rule_id"] for f in found} >= {"title.too_long", "title.duplicate"}
    col("ve_findings").insert_many([{**{k: v for k, v in f.items() if k != "apply_field"}, "site_id": SID, "crawl_id": cid} for f in found])
    col("ve_crawls").insert_one({"_id": cid, "site_id": SID, "host": HOST, "status": "ok", "started_at": t, "created_at": t + timedelta(minutes=5),
                                 "page_count": len(pages), "fetched": len(pages), "ruleset_version": ruleset.version(),
                                 "discovery": {"ai_bots": {"GPTBot": True}, "llms_txt": "found"}, "sitemap_files": ["s"],
                                 "scoring_inputs": {"sources": [], "unchecked_rules": [], "family_checked": {}, "denominators": {}}})
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": t, "crawl_id": cid, "seo_score": 50})
    return cid, t


def _live(url, at, field="seo_title"):
    return col("ve_live_checks").insert_one({"site_id": SID, "host": HOST, "url": url, "field": field, "status": "done",
                                             "last": {"status": "live"}, "updated_at": at, "created_at": at}).inserted_id


class _Lease:
    def progress(self, *a):
        pass


def _fetch(titles):
    def f(url, host):
        path = "/" + url.split(HOST, 1)[1].lstrip("/")
        if path in titles and titles[path] is None:
            return {"url": url, "status": None, "error": "ConnectTimeout"}
        return _page(path, titles.get(path, GOOD))
    return f


def test_recheck_due_only_after_a_change_confirmed_live_after_the_crawl(db):
    cid, t = _seed()
    assert not recheck.due(SID)
    _live(f"https://{HOST}/a/", t - timedelta(hours=1))  # confirmed before the crawl started: the crawl already saw it
    assert not recheck.due(SID)
    col("ve_live_checks").insert_one({"site_id": SID, "url": f"https://{HOST}/a/", "status": "done", "last": {"status": "not_live"},
                                      "updated_at": t + timedelta(days=1)})
    assert not recheck.due(SID)  # not confirmed live
    _live(f"https://{HOST}/a/", t + timedelta(days=1))
    assert recheck.due(SID)


def test_recheck_publishes_a_provisional_score_from_delta_findings(db):
    cid, t = _seed()
    _live(f"https://{HOST}/a/", t + timedelta(days=1))
    _live(f"https://{HOST}/c/", t + timedelta(days=1))
    out = recheck.run({"_id": ObjectId(), "site_id": SID}, _Lease(),
                      fetch=_fetch({"/a/": "Acme handmade widgets, built to last for many decades", "/c/": "Page C: a different widget title of the right length"}))
    assert out["status"] == "ok" and out["urls_rechecked"] == 2 and out["findings_fixed"] >= 3
    d = col("ve_delta_checks").find_one({"site_id": SID})
    removed = {(r["rule_id"], r["url"].rstrip("/").split("/")[-1]) for r in d["findings_removed"]}
    assert ("title.too_long", "a") in removed and ("title.duplicate", "b") in removed and ("title.duplicate", "c") in removed
    assert d["findings_added"] == []
    prov = d["provisional"]
    assert prov["provisional"] is True and prov["label"].startswith("Provisional: 2 changed pages")
    assert not DASH.search(prov["label"] + prov["note"])
    assert prov["seo_score_value"] > prov["weekly"]["seo_score_value"]
    # the weekly report that read this crawl shows it beside the score, never as the score
    rep = col("ve_weekly_reports").find_one({"site_id": SID})
    assert rep["provisional"]["seo_score_value"] == prov["seo_score_value"] and rep["seo_score"] == 50
    assert recheck.latest_for(SID, cid)["seo_score_value"] == prov["seo_score_value"]
    # the stored crawl findings are untouched: the next full crawl replaces the provisional result
    assert col("ve_findings").count_documents({"crawl_id": cid, "rule_id": "title.too_long"}) == 1
    assert not recheck.due(SID)


def test_a_second_recheck_keeps_the_first_ones_changes(db):
    cid, t = _seed()
    _live(f"https://{HOST}/a/", t + timedelta(days=1))
    fixed = {"/a/": "Acme handmade widgets, built to last for many decades"}
    recheck.run({"_id": ObjectId(), "site_id": SID}, _Lease(), fetch=_fetch(fixed))
    _live(f"https://{HOST}/c/", t + timedelta(days=2))
    assert recheck.due(SID)
    recheck.run({"_id": ObjectId(), "site_id": SID}, _Lease(), fetch=_fetch({**fixed, "/c/": "Page C: a different widget title of the right length"}))
    last = col("ve_delta_checks").find_one({"site_id": SID}, sort=[("created_at", -1)])
    removed = {r["rule_id"] for r in last["findings_removed"]}
    assert {"title.too_long", "title.duplicate"} <= removed and len(last["urls_rechecked"]) == 2


def test_recheck_skips_pages_it_cannot_read_honestly(db):
    cid, t = _seed()
    _live(f"https://{HOST}/a/", t + timedelta(days=1))
    _live(f"https://{HOST}/not-crawled/", t + timedelta(days=1))
    out = recheck.run({"_id": ObjectId(), "site_id": SID}, _Lease(), fetch=_fetch({"/a/": None}))
    assert out["status"] == "no_pages"
    d = col("ve_delta_checks").find_one({"site_id": SID})
    reasons = {s["url"].split(HOST)[1]: s["reason"] for s in d["urls_skipped"]}
    assert "did not answer" in reasons["/a/"] and "not read by the latest crawl" in reasons["/not-crawled/"]
    assert "provisional" not in d and "provisional" not in col("ve_weekly_reports").find_one({"site_id": SID})
    assert not recheck.due(SID)


def test_merge_findings_swaps_only_rechecked_rules_on_changed_pages():
    base = [{"rule_id": "title.too_long", "url": "https://x/a/"}, {"rule_id": "title.too_long", "url": "https://x/z/"},
            {"rule_id": "links.broken_internal", "url": "https://x/a/"}, {"rule_id": "site.lang_missing", "url": "https://x/"}]
    new = [{"rule_id": "meta.missing", "url": "https://x/a/"}, {"rule_id": "title.too_long", "url": "https://x/z/"}]
    ids = recheck.page_rule_ids(False)
    assert "links.broken_internal" not in ids and not any(r.startswith(("site.", "kw.")) for r in ids)
    out, removed, added = recheck.merge_findings(base, new, {scoring.norm_url("https://x/a/")}, ids)
    keys = {(f["rule_id"], f["url"]) for f in out}
    assert ("title.too_long", "https://x/a/") not in keys and ("title.too_long", "https://x/z/") in keys
    assert ("links.broken_internal", "https://x/a/") in keys and ("site.lang_missing", "https://x/") in keys
    assert ("meta.missing", "https://x/a/") in keys
    assert removed == [{"rule_id": "title.too_long", "url": "x/a"}] and [a["rule_id"] for a in added] == ["meta.missing"]


def test_worker_queues_one_high_priority_recheck(db, monkeypatch):
    cid, t = _seed()
    _live(f"https://{HOST}/a/", t + timedelta(days=1))
    assert worker.schedule_recheck({"site_id": SID, "host": HOST}) == 1
    assert worker.schedule_recheck({"site_id": SID, "host": HOST}) == 0  # one open recheck at a time
    j = col("ve_jobs").find_one({"site_id": SID, "type": "recheck"})
    assert j["priority"] == jobs.PRIORITY_HIGH and "recheck" in worker.HANDLERS
