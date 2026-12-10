"""QA G05 (owner decision 2026-12-10): recs on the same site, URL and field with the same proposed text are merged into
ONE rec (dfve/rec_merge.py). Different text or a different URL stays separate; decisions survive re-analysis; scores
and points are the same before and after a merge; the one-off migration is a dry run unless --write.
Claude is always mocked; Mongo is the test database."""
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import analyze, families, rec_merge, scoring
from dfve.db import col

from test_rec_lifecycle_e3 import _env, _site, _run, SID as E3_SID  # noqa: F401  (reuses the E3 fake site helpers)

SID = E3_SID
URL = "https://s.example/a/"
T0 = datetime(2026, 12, 1, tzinfo=timezone.utc)


@pytest.fixture
def db():
    def wipe():
        for c in ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations",
                  "ve_dfs_snapshots", "ve_paid_cache", "ve_jobs"):
            col(c).delete_many({"site_id": SID})
    wipe()
    yield SID
    wipe()


def _rec(rule_id, copy="Handmade widgets | Acme", url=URL, kind="seo_title", status="proposed", priority=3, at=T0, **extra):
    d = {"_id": ObjectId(), "site_id": SID, "rule_id": rule_id, "url": url, "copy": copy, "copy_kind": kind if copy else None,
         "apply": {"field": kind, "value": copy} if copy else None, "status": status, "priority": priority, "family": "Titles",
         "problem": f"{rule_id} fails", "fix": "fix it", "evidence": {"metrics": {"rule": rule_id}, "selector": None},
         "created_at": at, **extra}
    col("ve_recommendations").insert_one(d)
    return d


def _open(**q):
    return list(col("ve_recommendations").find({"site_id": SID, "status": {"$ne": "merged"}, **q}))


# ---------------- the merge rule ----------------

def test_identical_text_on_one_url_and_field_merges_into_one(db):
    a = _rec("title.too_short", priority=3, at=T0)
    b = _rec("title.duplicate", copy="  handmade   WIDGETS | Acme ", priority=1, at=T0 + timedelta(minutes=1))
    c = _rec("meta_rules.keyword_first", priority=2, at=T0 + timedelta(minutes=2))
    out = rec_merge.merge_site(SID, fired={})
    assert out["groups"] == 1 and out["absorbed"] == 2
    recs = _open()
    assert len(recs) == 1
    m = recs[0]
    assert m["_id"] == a["_id"], "the earliest rec keeps its id"
    assert m["rule_id"] == "title.too_short" and m["rule_ids"] == ["title.too_short", "title.duplicate", "meta_rules.keyword_first"]
    assert m["merged_from"] == 3 and m["priority"] == 1, "the highest priority of the group"
    assert [x["rec_id"] for x in m["members"]] == [str(a["_id"]), str(b["_id"]), str(c["_id"])]
    assert all(x["evidence"]["metrics"]["rule"] == x["rule_id"] for x in m["members"]), "evidence from every rule"
    assert m["merge_key"].startswith("s.example/a|seo_title|")
    for x in (b, c):
        d = col("ve_recommendations").find_one({"_id": x["_id"]})
        assert d["status"] == "merged" and d["merged_into"] == a["_id"] and d["merged_from_status"] == "proposed"
    # Stable: merging again changes nothing.
    again = rec_merge.merge_site(SID, fired={})
    assert again["absorbed"] == 0 and again["updated"] == 0


def test_different_text_or_url_or_field_stays_separate(db):
    _rec("title.too_short", copy="Handmade widgets | Acme")
    _rec("title.duplicate", copy="Handmade widgets for every workshop | Acme")
    _rec("title.too_short", copy="Handmade widgets | Acme", url="https://s.example/b/")
    _rec("meta.missing", copy="Handmade widgets | Acme", kind="seo_description")
    _rec("content.thin", copy=None)
    _rec("h1.missing", copy=None)
    out = rec_merge.merge_site(SID, fired={})
    assert out["groups"] == 0 and out["absorbed"] == 0
    assert len(_open()) == 6 and not any(r.get("members") for r in _open())


def test_decision_state_of_a_merged_rec():
    def d(status, reason=None):
        r = {"_id": ObjectId(), "status": status, "evidence": {"metrics": {"x": status}}}
        if reason:
            r["exception"] = {"reason": reason, "evidence": r["evidence"]}
        return r
    ms = rec_merge.merged_status
    assert ms([d("proposed"), d("applied")]) == "applied"
    assert ms([d("proposed"), d("approved")]) == "approved"
    assert ms([d("applied_not_fixed"), d("proposed")]) == "applied_not_fixed"
    assert ms([d("not_applicable", "contact page, short on purpose"), d("proposed")]) == "proposed", "the exception did not cover every rule"
    assert ms([d("rejected"), d("proposed")]) == "proposed"
    assert ms([d("not_applicable", "contact page, short on purpose"), d("rejected", "we keep the brand title")]) == "not_applicable"
    assert ms([d("rejected", "we keep the brand title"), d("rejected")]) == "rejected"


def test_approved_member_is_not_reset_and_keeps_its_id(db):
    p = _rec("title.too_short", at=T0)
    ap = _rec("title.duplicate", status="approved", at=T0 + timedelta(hours=1), decided_at=T0 + timedelta(hours=1))
    rec_merge.merge_site(SID, fired={})
    (m,) = _open()
    assert m["_id"] == ap["_id"] and m["status"] == "approved", "the plugin may hold the approved id: it stays the rec"
    assert set(m["rule_ids"]) == {"title.too_short", "title.duplicate"}
    assert col("ve_recommendations").find_one({"_id": p["_id"]})["status"] == "merged"


def test_partial_exception_keeps_proposed_and_the_rule_keeps_its_exception(db):
    na = _rec("title.too_short", status="not_applicable", at=T0,
              exception={"reason": "Brand title kept short on purpose", "evidence": {"metrics": {"rule": "title.too_short"}, "selector": None}})
    _rec("title.duplicate", at=T0 + timedelta(minutes=1))
    rec_merge.merge_site(SID, fired={})
    (m,) = _open()
    assert m["status"] == "proposed" and m.get("exception") is None
    ex = scoring.exceptions_of(col("ve_recommendations").find(scoring.exception_filter(SID), scoring.EXCEPTION_PROJECTION))
    key = ("title.too_short", scoring.norm_url(URL))
    assert list(ex) == [key] and ex[key]["reason"] == "Brand title kept short on purpose"
    assert ex[key]["evidence_hash"] == scoring.exception_hash(na), "decided on the same evidence as before the merge"
    assert scoring.open_recs_by_rule([m]) == {"title.duplicate": {"open": 1, "apply": True}}, "the excepted rule is not open"


def test_full_exception_covers_every_rule_and_reopens_when_one_rules_evidence_changes(db):
    a = _rec("title.too_short", at=T0)
    b = _rec("title.duplicate", at=T0 + timedelta(minutes=1))
    rec_merge.merge_site(SID, fired={})
    (m,) = _open()
    # The app decides on the merged rec (recDecision.js keeps each rule's evidence).
    col("ve_recommendations").update_one({"_id": m["_id"]}, {"$set": {"status": "not_applicable", "decided_at": T0, "exception": {
        "reason": "Brand title kept on purpose", "evidence": m["evidence"], "rule_ids": m["rule_ids"],
        "member_evidence": [{"rule_id": x["rule_id"], "key": x["key"], "evidence": x["evidence"]} for x in m["members"]]}}})
    m = col("ve_recommendations").find_one({"_id": m["_id"]})
    ex = scoring.exceptions_of([m])
    assert set(ex) == {("title.too_short", "s.example/a"), ("title.duplicate", "s.example/a")}
    fired = {families.rec_key(x): {"evidence": x["evidence"]} for x in (a, b)}
    assert rec_merge.reraise(col("ve_recommendations"), m, fired, T0) == 0, "same evidence: stays an exception"
    fired[families.rec_key(b)] = {"evidence": {"metrics": {"rule": "changed"}}}
    assert rec_merge.reraise(col("ve_recommendations"), m, fired, T0) == 1
    m = col("ve_recommendations").find_one({"_id": m["_id"]})
    assert m["status"] == "proposed" and m["exception"] is None and m["reraised_from"] == "not_applicable"
    still = {x["rule_id"]: x.get("exception") for x in m["members"]}
    assert still["title.duplicate"] is None and still["title.too_short"]["reason"] == "Brand title kept on purpose", \
        "the rule whose evidence did not change keeps its exception"


# ---------------- in analyze: stable over re-analysis ----------------

def _merged_title(url):
    return col("ve_recommendations").find_one({"site_id": SID, "url": url, "copy_kind": "seo_title", "status": {"$ne": "merged"}})


def test_reanalysis_keeps_one_merged_rec_and_its_decisions(db, fake_site, monkeypatch, tmp_path):
    _env(monkeypatch, tmp_path, [])
    _site(fake_site)
    a, b = fake_site + "/a/", fake_site + "/b/"
    r1 = _run()
    assert r1["merged"]["groups"] >= 2
    ma, mb = _merged_title(a), _merged_title(b)
    assert set(ma["rule_ids"]) == {"title.too_short", "title.duplicate"}
    rc = col("ve_recommendations")
    rc.update_one({"_id": ma["_id"]}, {"$set": {"status": "approved", "decided_at": T0}})
    rc.update_one({"_id": mb["_id"]}, {"$set": {"status": "not_applicable", "decided_at": T0, "exception": {
        "reason": "Both pages share the brand title on purpose", "evidence": mb["evidence"], "rule_ids": mb["rule_ids"],
        "member_evidence": [{"rule_id": x["rule_id"], "key": x["key"], "evidence": x["evidence"]} for x in mb["members"]]}}})
    count = rc.count_documents({"site_id": SID})
    col("ve_paid_cache").delete_many({"site_id": SID, "kind": "claude_copy_run"})

    for _ in range(2):
        r = _run()
        assert r["new_recommendations"] == 0 and r["merged"]["absorbed"] == 0 and r["reraised"] == 0
        assert rc.count_documents({"site_id": SID}) == count, "no duplicates, no new docs"
        na, nb = rc.find_one({"_id": ma["_id"]}), rc.find_one({"_id": mb["_id"]})
        assert na["status"] == "approved" and na["copy"] == ma["copy"], "an approved merged rec is never reset"
        assert nb["status"] == "not_applicable" and nb["exception"]["reason"].startswith("Both pages")
        assert set(na["rule_ids"]) == set(ma["rule_ids"]) and len(na["finding_ids"]) == 2
        assert len(_open(url=a, copy_kind="seo_title")) == 1


def test_scores_and_points_are_the_same_before_and_after_the_merge(db, fake_site, monkeypatch, tmp_path):
    _env(monkeypatch, tmp_path, [])
    _site(fake_site)
    a = fake_site + "/a/"
    monkeypatch.setattr(rec_merge, "merge_site", lambda *a, **k: {"groups": 0, "absorbed": 0})  # the old engine: no merge
    _run()
    monkeypatch.undo()
    rc = col("ve_recommendations")
    dups = list(rc.find({"site_id": SID, "url": a, "copy_kind": "seo_title"}))
    assert len(dups) == 2 and len({d["copy"] for d in dups}) == 1, "duplicates as left by the old engine"
    short = next(d for d in dups if d["rule_id"] == "title.too_short")
    rc.update_one({"_id": short["_id"]}, {"$set": {"status": "not_applicable", "decided_at": T0, "exception": {
        "reason": "A short title is the brand style here", "evidence": short["evidence"]}}})

    def score():
        crawl = col("ve_crawls").find_one({"site_id": SID}, sort=[("created_at", -1)])
        findings = list(col("ve_findings").find({"crawl_id": crawl["_id"]}))
        crawled = {scoring.norm_url(p["url"]) for p in col("ve_crawl_pages").find({"crawl_id": crawl["_id"]})}
        ex = scoring.exceptions_of(rc.find(scoring.exception_filter(SID), scoring.EXCEPTION_PROJECTION))
        recs = scoring.open_recs_by_rule(rc.find({"site_id": SID, "status": {"$in": list(scoring.OPEN_REC_STATUSES)}}))
        sc = scoring.compute(crawl, findings, exceptions=ex, crawled_urls=crawled, recs=recs)
        return ({s: (sc[s]["value"], sc[s]["coverage"], sorted((b["rule_id"], b["points"], b["failing"], b["open_recs"]) for b in sc[s]["blockers"]))
                 for s in ("seo", "geo")}, sorted((x["rule_id"], x["url"]) for x in sc["accepted_exceptions"]))

    before = score()
    assert ("title.too_short", a) in before[1]
    out = rec_merge.migrate(SID, write=True)
    assert out["absorbed"] >= 1
    (m,) = _open(url=a, copy_kind="seo_title")
    assert m["status"] == "proposed" and set(m["rule_ids"]) == {"title.too_short", "title.duplicate"}
    assert score() == before, "points still count per rule: the merge changes no score, point or exception"


# ---------------- the one-off migration ----------------

def test_migration_is_a_dry_run_unless_write(db, capsys):
    a = _rec("title.too_short", at=T0)
    b = _rec("title.duplicate", at=T0 + timedelta(minutes=1))
    _rec("meta.missing", copy="Different text", kind="seo_description")
    snap = sorted((str(d["_id"]), d["status"]) for d in col("ve_recommendations").find({"site_id": SID}))
    dry = rec_merge.migrate(SID)
    assert dry["write"] is False and dry["groups"] == 1 and dry["absorbed"] == 1
    assert dry["results"][0]["merged_recs"][0]["absorbed"] == [str(b["_id"])]
    assert sorted((str(d["_id"]), d["status"]) for d in col("ve_recommendations").find({"site_id": SID})) == snap, "dry run writes nothing"
    assert not col("ve_recommendations").find_one({"_id": a["_id"]}).get("members")

    assert rec_merge.main(["--site", SID, "--write"]) == 2, "a write must name the database"
    assert rec_merge.main(["--site", SID]) == 0 and '"write": false' in capsys.readouterr().out
    from dfve import config
    assert rec_merge.main(["--site", SID, "--write", "--db-name", config.MONGODB_DB]) == 0
    assert col("ve_recommendations").find_one({"_id": b["_id"]})["status"] == "merged"
    assert col("ve_recommendations").find_one({"_id": a["_id"]})["merged_from"] == 2
    assert rec_merge.migrate(SID, write=True)["absorbed"] == 0, "running it again changes nothing"
