"""QA batch E3 "Rec lifecycle and copy": G05 (approved copy passes the crawl's own checks; one text per URL and
field), G06 (applied recs are not re-created; each crawl verifies them or marks them applied_not_fixed; approved recs
that no longer fire resolve), ENG-08 (kw.* recs stay open when the DataForSEO pull did not happen), ENG-15 (copy runs
sized by the Claude budget, highest score impact first, a second run while a backlog and budget remain) and CONN-06
(the first analysis waits for the WordPress inventory; open recs get post_id and apply once it is in).
DataForSEO and Claude are always mocked; Mongo is the test database."""
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from bson import ObjectId

from dfve import analyze, budget, config, copywriter, dataforseo, jobs, paid_cache, ruleset
from dfve.db import col

SID = "engine-test-e3-lifecycle"
HOST = "engine-test-e3.example"
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots",
        "ve_paid_cache", "ve_jobs", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots", "ve_keyword_sets", "ve_prompt_sets")
DASH = re.compile("[–—]")


class Lease:
    def progress(self, *a, **k):
        pass


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"site_id": SID})
        col("ve_cost_caps").delete_many({"host": HOST})
    wipe()
    yield SID
    wipe()


def _text(it):
    """Mock Claude text that passes the deterministic checks."""
    if it.get("field") == "seo_title":
        return ((it.get("keyword") or "Handmade widgets") + " | Acme workshop tools for every home studio")[:60]
    if it.get("field") == "seo_description":
        return ("Handmade widgets for workshops and studios, built to last for decades and repaired for free "
                "whenever they break, so you buy once.")
    return "A clear new opening for this page."


def _site(fake_site, **extra):
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "Asia/Kolkata", "locale": "en_IN"}, **extra})


def _env(monkeypatch, tmp_path, calls):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)

    def write(items):
        calls.append(list(items))
        return {it["key"]: _text(it) for it in items}, None
    monkeypatch.setattr(copywriter, "write", write)
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: {"_id": ObjectId()})


def _run(**payload):
    return analyze.run({"_id": ObjectId(), "site_id": SID, "payload": payload}, Lease())


# ---------------- G05: the copy gate runs the crawl's own checks ----------------

def test_copy_check_uses_the_crawl_predicates():
    t = ruleset.load()["families"]["meta_rules"]["thresholds"]
    assert t["keyword_first_max_offset"] == 3
    it = {"key": "1", "field": "seo_title", "url": "https://s.com/p/", "title": "Payroll", "keyword": "payroll services", "now_year": 2027}
    ok = "Payroll services for small firms and startups | Acme Ltd"
    assert copywriter.check(it, ok)[0] == ok
    assert copywriter.check(it, "An payroll services firm for small firms and startups")[0], "3 characters before the keyword still counts"
    v, why = copywriter.check(it, "Our payroll services for small firms and startups | Acme")
    assert v is None and "keyword" in why, "4 characters before the keyword: the crawl rule would fire (the old 40 percent rule passed it)"
    v, why = copywriter.check(it, "Payroll services for small firms and startups | 2025 guide")
    assert v is None and "past year 2025" in why
    v, why = copywriter.check({**it, "title": "Payroll"}, "Payroll services from the leading UK firm | Acme Ltd")
    assert v is None and "claim" in why, "a claim the current title does not make is not added"
    v, why = copywriter.check({**it, "include": ["outsourced payroll"]}, ok)
    assert v is None and "outsourced payroll" in why, "a striking distance keyword must appear (kw.striking_distance_title)"
    v, why = copywriter.check(it, "Payroll services for small firms and startups today -")
    assert v is None and "dash" in why, "the same separator pattern as meta_rules.dash_separator"
    d = {"key": "2", "field": "seo_description", "url": "https://s.com/p/", "brands": ["Acme"], "now_year": 2027}
    good = "Payroll services for small firms: pay runs, payslips and filings handled for you each month, on time, by a named payroll team."
    assert copywriter.check(d, good)[0] == good
    v, why = copywriter.check(d, "Welcome to " + good[:110])
    assert v is None and "filler" in why
    v, why = copywriter.check(d, "Acme runs " + good[:115])
    assert v is None and "brand" in why
    req = copywriter._request(it)
    assert 'start with "payroll services"' in req["must"] and not any(DASH.search(m) for m in req["must"])


def test_one_title_item_per_url_covers_every_rule():
    fs = [{"rule_id": "title.too_short", "url": "https://s.com/a/", "apply_field": "seo_title", "evidence": {"metrics": {}}},
          {"rule_id": "kw.striking_distance_title", "url": "https://s.com/a/", "apply_field": "seo_title",
           "evidence": {"metrics": {"keyword": "handmade widgets"}}},
          {"rule_id": "meta_rules.keyword_first", "url": "https://s.com/a/", "apply_field": "seo_title",
           "evidence": {"metrics": {"keyword": "widget repair"}}}]
    it = copywriter.build_meta_item("0", fs, {"title": "Same"})
    assert it["keyword"] == "widget repair" and it["include"] == ["handmade widgets"]
    assert it["rules"] == ["kw.striking_distance_title", "meta_rules.keyword_first", "title.too_short"]
    it2 = copywriter.build_meta_item("0", fs, {"title": "Same"}, target_keyword="widget repair london")
    assert it2["keyword"] == "widget repair london", "the page's target keyword leads, as the crawl rule wants"


# ---------------- G06 + CONN-06 + G05 in analyze ----------------

def test_applied_recs_are_verified_or_not_fixed_and_never_duplicated(db, fake_site, monkeypatch, tmp_path):
    calls = []
    _env(monkeypatch, tmp_path, calls)
    _site(fake_site)
    a, b, home = fake_site + "/a/", fake_site + "/b/", fake_site + "/"
    r1 = _run()
    assert r1["crawl_status"] == "ok" and r1["new_recommendations"] > 0
    rc = col("ve_recommendations")
    # G05: /a/ has two title findings (too short, duplicate); one text is written for both, and the two recs with that
    # same text are merged into one rec (owner decision 2026-12-10); the other doc is kept as status "merged".
    a_titles = list(rc.find({"site_id": SID, "url": a, "copy_kind": "seo_title", "status": {"$ne": "merged"}}))
    assert len(a_titles) == 1 and set(a_titles[0]["rule_ids"]) == {"title.too_short", "title.duplicate"}
    assert a_titles[0]["merged_from"] == 2 and len(a_titles[0]["finding_ids"]) == 2
    assert rc.count_documents({"site_id": SID, "url": a, "status": "merged", "merged_into": a_titles[0]["_id"]}) == 1
    assert sum(1 for it in calls[0] if it.get("field") == "seo_title" and it["url"] == a) == 1
    assert all(x["post_id"] is None and x["apply"] is None for x in rc.find({"site_id": SID})), "no inventory yet"

    now = datetime.now(timezone.utc)
    ra = a_titles[0]
    rb = rc.find_one({"site_id": SID, "rule_ids": "title.too_short", "url": b, "status": "proposed"})
    old_copy = ra["copy"]
    rc.update_one({"_id": ra["_id"]}, {"$set": {"status": "applied", "applied_at": now - timedelta(hours=2)}})
    rc.update_one({"_id": rb["_id"]}, {"$set": {"status": "applied", "applied_at": now}})
    rc.insert_many([
        {"site_id": SID, "rule_id": "title.too_long", "url": home, "status": "applied", "applied_at": now - timedelta(hours=3),
         "copy": "x", "copy_kind": "seo_title", "apply": {"field": "seo_title", "value": "x"}, "family": "Titles", "priority": 3},
        {"site_id": SID, "rule_id": "meta.too_long", "url": home, "status": "approved", "family": "Meta descriptions", "priority": 3},
    ])
    firing = rc.find_one({"site_id": SID, "url": a, "copy_kind": None, "rule_family": {"$exists": False},
                          "rule_id": {"$not": re.compile(r"^(gsc|ga4|wp|bing|kw|target)\.")}})
    rc.update_one({"_id": firing["_id"]}, {"$set": {"status": "approved"}})
    dup_b = rc.find_one({"site_id": SID, "rule_id": "meta.missing", "url": b})
    # CONN-06: the WordPress inventory arrives after the first analysis.
    col("plugin_sites").update_one({"site_id": SID}, {"$set": {"last_inventory": {"sync_id": "s1", "completed_at": now}}})
    col("plugin_inventory").insert_one({"site_id": SID, "sync_id": "s1", "batch": 1, "items": [{"id": 42, "url": b, "type": "post"}]})
    col("ve_paid_cache").delete_many({"site_id": SID, "kind": "claude_copy_run"})  # a new copy run is allowed (as next month)
    before = rc.count_documents({"site_id": SID})

    r2 = _run()
    assert r2["new_recommendations"] == 0, "applied and approved recs keep their key: no second rec while the fix is live"
    assert rc.count_documents({"site_id": SID}) == before
    assert rc.count_documents({"site_id": SID, "url": a, "status": {"$ne": "merged"},
                               "$or": [{"rule_id": "title.too_short"}, {"rule_ids": "title.too_short"}]}) == 1
    na = rc.find_one({"_id": ra["_id"]})
    assert na["status"] == "applied_not_fixed" and na["applied_copy"] == old_copy and na["not_fixed_at"]
    assert na["evidence"]["metrics"] and na["live_value"] == "Same" and not DASH.search(na["reraised_note"])
    assert na["copy"] and set(na["rule_ids"]) == {"title.too_short", "title.duplicate"}, \
        "new text is written for the page, for both title rules of the one merged rec"
    assert rc.count_documents({"site_id": SID, "url": a, "copy_kind": "seo_title", "status": {"$ne": "merged"}}) == 1
    assert rc.find_one({"_id": rb["_id"]})["status"] == "applied", "applied minutes before the crawl: a page cache may still serve the old title"
    hv = rc.find_one({"site_id": SID, "rule_id": "title.too_long", "url": home})
    assert hv["status"] == "verified" and hv["verified_at"] and hv["live_value"].startswith("Acme Widgets")
    ap = rc.find_one({"site_id": SID, "rule_id": "meta.too_long", "url": home})
    assert ap["status"] == "resolved" and ap["resolved_from"] == "approved"
    assert rc.find_one({"_id": firing["_id"]})["status"] == "approved", "approved and still firing: waits for the plugin"
    nb = rc.find_one({"_id": dup_b["_id"]})
    assert nb["post_id"] == 42 and nb["apply"] == {"field": "seo_description", "value": nb["copy"]}, "linked to the inventory (CONN-06)"
    assert r2["verified"] == 1 and r2["applied_not_fixed"] == 1 and r2["linked_to_inventory"] >= 1

    # The applied_not_fixed rec is decided again; once applied and no longer firing it is verified.
    r3 = _run()
    assert r3["new_recommendations"] == 0
    assert rc.find_one({"_id": ra["_id"]})["status"] == "applied_not_fixed"


# ---------------- ENG-08 ----------------

def test_kw_recs_stay_open_when_the_keyword_pull_did_not_happen(db, fake_site, monkeypatch, tmp_path):
    _env(monkeypatch, tmp_path, [])
    _site(fake_site)
    rc = col("ve_recommendations")
    rid = rc.insert_one({"site_id": SID, "rule_id": "kw.striking_distance_title", "url": fake_site + "/b/", "status": "proposed",
                         "family": "Keywords", "priority": 2}).inserted_id
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "")
    r = _run()
    assert r["dataforseo"]["status"] == "skipped" and rc.find_one({"_id": rid})["status"] == "proposed"
    crawl = col("ve_crawls").find_one({"site_id": SID}, sort=[("created_at", -1)])
    assert "dataforseo" not in crawl["scoring_inputs"]["sources"]

    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "x")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "y")

    def capped(*a, **k):
        raise budget.CapReached({"host": "127.0.0.1", "provider": "dataforseo", "spent": 5.0, "cap": 5.0}, 0.05)
    monkeypatch.setattr(dataforseo, "ranked_keywords", capped)
    r = _run()
    assert r["dataforseo"]["status"] == "capped" and rc.find_one({"_id": rid})["status"] == "proposed", "a capped pull checks nothing"

    monkeypatch.setattr(dataforseo, "ranked_keywords", lambda *a, **k: {"total_count": 0, "cost_usd": 0.01, "items": []})
    r = _run()
    assert r["dataforseo"]["status"] == "ok"
    assert rc.find_one({"_id": rid})["status"] == "resolved", "the pull ran and the rule no longer fires"
    crawl = col("ve_crawls").find_one({"site_id": SID}, sort=[("created_at", -1)])
    assert "dataforseo" in crawl["scoring_inputs"]["sources"]


# ---------------- ENG-15 ----------------

def test_impact_orders_scored_findings_first():
    assert analyze.impact({"rule_id": "title.too_long", "family": "Titles", "priority": 1}) > \
        analyze.impact({"rule_id": "title.too_long", "family": "Titles", "priority": 3}) > 0
    assert analyze.impact({"rule_id": "x.unknown", "family": "No such family", "priority": 1}) == 0


def test_copy_runs_are_sized_by_budget_with_a_second_run_for_the_backlog(db, monkeypatch):
    monkeypatch.setattr(copywriter, "chunk_cost", lambda kind, chunk: 1.0)
    monkeypatch.setattr(copywriter, "item_hash", lambda it: "h" + str(it["key"]))
    allowance = [1.5]
    monkeypatch.setattr(analyze, "copy_allowance", lambda host: allowance[0])
    calls = []

    def write(items):
        calls.append([it["key"] for it in items])
        paid_cache.record_claude(type("M", (), {"usage": None})(), config.COPY_MODEL, "copy")
        return {it["key"]: "text " + it["key"] for it in items}, None
    monkeypatch.setattr(copywriter, "write", write)
    want = [{"key": str(i), "field": "seo_title", "url": f"https://s.com/{i}/"} for i in range(30)]
    job = {"_id": ObjectId()}

    # First run: one 25 item chunk fits 1.5 USD, the second chunk would not: 5 wait in the backlog.
    copy, at, deferred, info, note = analyze.monthly_copy(SID, HOST, want, job, Lease())
    assert calls == [[str(i) for i in range(25)]] and len(copy) == 25
    assert deferred == {str(i) for i in range(25, 30)} and info["backlog_keys"] == deferred and info["backlog"] == 5
    assert "next copy run" in note and not DASH.search(note)
    assert paid_cache.get(SID, "claude_copy_run", "month")["data"]["backlog"] == 5

    # A later analysis this month: the cached 25 are reused, the backlog of 5 is written in a second run.
    copy, at, deferred, info, note = analyze.monthly_copy(SID, HOST, want, job, Lease())
    assert calls[1] == [str(i) for i in range(25, 30)] and len(copy) == 30 and info["reused_from_cache"] == 25 and not deferred
    g = paid_cache.get(SID, "claude_copy_run", "month")["data"]
    assert g["backlog"] == 0 and g["runs"] == 2

    # No backlog left: a new item waits for next month, no call.
    copy, at, deferred, info, note = analyze.monthly_copy(SID, HOST, want + [{"key": "new", "field": "seo_title", "url": "u"}], job, Lease())
    assert len(calls) == 2 and deferred == {"new"} and "monthly update" in note


def test_no_copy_call_when_the_claude_budget_is_used_up(db, monkeypatch):
    monkeypatch.setattr(copywriter, "item_hash", lambda it: "h" + str(it["key"]))
    col("ve_cost_caps").insert_one({"host": HOST, "provider": "anthropic", "cost_cap_usd": 0.0})
    monkeypatch.setattr(copywriter, "write", lambda items: pytest.fail("no Claude call without budget"))
    want = [{"key": "0", "field": "seo_title", "url": "https://s.com/0/", "title": "Old"}]
    copy, at, deferred, info, note = analyze.monthly_copy(SID, HOST, want, {"_id": ObjectId()}, Lease())
    assert copy == {} and deferred == {"0"} and "budget is used up" in note and not DASH.search(note)
    assert paid_cache.get(SID, "claude_copy_run", "month") is None, "nothing was paid: the month's run is not used up"


def test_plan_takes_the_highest_impact_items_first(monkeypatch):
    monkeypatch.setattr(copywriter, "chunk_cost", lambda kind, chunk: 1.0)
    items = [{"key": "t", "field": "seo_title"}, {"key": "a", "kind": "answer_first"}, {"key": "f", "kind": "faq"}]
    take, later = copywriter.plan(items, 2.0)
    assert [x["key"] for x in take] == ["t", "a"] and [x["key"] for x in later] == ["f"]


# ---------------- CONN-06 ----------------

def test_first_analysis_waits_for_the_inventory(db, fake_site, monkeypatch):
    _site(fake_site)
    job = {"_id": ObjectId(), "site_id": SID, "payload": {"wait_for_inventory": True}, "reason": "first", "requested_by": "plugin_connect"}
    col("ve_jobs").insert_one({**job, "type": "analyze", "status": "running"})
    t0 = datetime.now(timezone.utc)
    r = analyze.run(job, Lease())
    assert "Waiting for the WordPress page list" in r["skipped"] and r["inventory_waits"] == 1 and not DASH.search(r["skipped"])
    nxt = col("ve_jobs").find_one({"site_id": SID, "status": "queued"})
    assert nxt and nxt["_id"] != job["_id"] and nxt["payload"]["inventory_waits"] == 1 and nxt["reason"] == "first"
    due = nxt["next_attempt_at"].replace(tzinfo=timezone.utc)
    assert t0 + timedelta(minutes=9) < due < t0 + timedelta(minutes=11)
    assert col("ve_crawls").count_documents({"site_id": SID}) == 0, "no crawl while waiting"
    # After 6 waits it runs anyway; added by URL and sites with an inventory never wait.
    site = col("plugin_sites").find_one({"site_id": SID})
    assert analyze.wait_for_inventory(site, "h", {**job, "payload": {"wait_for_inventory": True, "inventory_waits": 6}}) is None
    assert analyze.wait_for_inventory({**site, "platform": "other"}, "h", job) is None
    assert analyze.wait_for_inventory({**site, "last_inventory": {"sync_id": "s", "completed_at": t0}}, "h", job) is None
    assert analyze.wait_for_inventory(site, "h", {**job, "reason": "weekly", "payload": {}}) is None


# ---------------- G06: the app live check uses the crawl thresholds ----------------

def test_live_check_rules_match_the_ruleset():
    js = (Path(__file__).resolve().parents[2] / "src/lib/plugin/liveCheck.js").read_text()
    m = re.search(r"export const META_RULES = \{([^}]*)\}", js)
    vals = {k: int(v) for k, v in re.findall(r"(\w+): (\d+)", m.group(1))}
    data = ruleset.load()
    th = data["crawl"]["thresholds"]
    assert vals == {"title_min": th["title_min"], "title_max": th["title_max"], "meta_min": th["meta_min"], "meta_max": th["meta_max"],
                    "keyword_first_max_offset": data["families"]["meta_rules"]["thresholds"]["keyword_first_max_offset"]}
