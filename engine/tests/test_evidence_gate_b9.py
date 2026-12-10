"""B9-05: a finding is saved, and turned into a recommendation, only with evidence (rules.has_evidence)."""
import pytest
from bson import ObjectId

from dfve import analyze, config, copywriter, crawl, rules, target
from dfve.db import col

SID = "engine-test-evidence-b9"
COLS = ("plugin_sites", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots", "ve_paid_cache")


class Lease:
    def progress(self, *a, **k):
        pass


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    yield SID
    wipe()


@pytest.mark.parametrize("f,ok", [
    ({"url": "u", "evidence": {"metrics": {"title_length": 0}, "selector": "title"}}, True),
    ({"url": "u", "evidence": {"metrics": {"schema_types": []}, "selector": None}}, True),   # [] is a measured result
    ({"url": "u", "evidence": {"metrics": {"lang": None}, "selector": "html"}}, True),       # selector alone is enough
    ({"url": "u", "evidence": {"metrics": {}, "snippet": "<h1>Hi</h1>"}}, True),
    ({"url": "u", "evidence": {"value": 72}}, True),                                          # URL plus a measured value
    ({"url": None, "evidence": {"value": 72}}, False),                                       # a value with no URL
    ({"url": "u", "evidence": {"metrics": {}, "selector": None}}, False),
    ({"url": "u", "evidence": {"metrics": {"error": None}, "selector": " "}}, False),
    ({"url": "u", "evidence": {}}, False),
    ({"url": "u", "evidence": None}, False),
    ({"url": "u"}, False),
])
def test_has_evidence(f, ok):
    assert rules.has_evidence(f) is ok


def test_every_core_rule_on_the_fake_site_carries_evidence(fake_site):
    c = crawl.crawl_site(fake_site + "/")
    kws = [{"keyword": "handmade widgets", "volume": 900, "position": 7, "url": fake_site + "/b/"}]
    fs = rules.evaluate(c, kws)
    assert fs and all(rules.has_evidence(f) for f in fs), [f["rule_id"] for f in fs if not rules.has_evidence(f)]


def test_analyze_drops_findings_without_evidence(db, fake_site, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {}, "platform": "other"})
    from dfve import jobs
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: {"_id": ObjectId()})
    monkeypatch.setattr(copywriter, "write", lambda items: ({}, None))
    real = rules.evaluate

    def evaluate(c, kws=None):
        out = real(c, kws)
        out.append({"rule_id": "page.unreachable", "family": "Indexing", "priority": 1, "url": fake_site + "/x/", "problem": "p",
                    "fix": "f", "evidence": {"metrics": {"error": None}, "selector": None}, "apply_field": None})
        return out
    monkeypatch.setattr(rules, "evaluate", evaluate)
    r = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {}}, Lease())
    assert r["findings_dropped_no_evidence"].get("page.unreachable") == 1
    assert any("carried no evidence" in n and "page.unreachable (1)" in n for n in r["notes"])
    assert col("ve_findings").count_documents({"site_id": SID, "url": fake_site + "/x/"}) == 0
    assert col("ve_recommendations").count_documents({"site_id": SID, "url": fake_site + "/x/"}) == 0
    assert col("ve_findings").count_documents({"site_id": SID}) == r["findings"] > 0
    assert all(rules.has_evidence(f) for f in col("ve_findings").find({"site_id": SID}))


def test_every_signal_rule_on_the_fake_site_carries_evidence(fake_site):
    from dfve import signals
    c = crawl.crawl_site(fake_site + "/")
    fs = signals.evaluate(c, None, None, [], None)
    assert all(rules.has_evidence(f) for f in fs), [f["rule_id"] for f in fs if not rules.has_evidence(f)]


def test_target_write_recs_skips_cannibalisation_without_evidence(db, monkeypatch):
    crawl_id = ObjectId()
    tg = [{"kind": "keyword", "key": "widgets", "target_url": "https://s.example/a/", "action": "optimise",
           "cannibal": {"urls": ["https://s.example/a/", "https://s.example/b/"], "method": "crawl_title_h1"}}]
    real_rec = target._rec
    monkeypatch.setattr(target, "_rec", lambda *a, **k: {**real_rec(*a, **k), "evidence": {"metrics": {}, "selector": None}})
    monkeypatch.setattr(target, "_create_recs", lambda targets: {})
    out = target.write_recs(SID, crawl_id, tg, "run1")
    assert out["new"] == 0 and out["dropped_no_evidence"] == {"target.cannibalisation": 1}
    assert col("ve_recommendations").count_documents({"site_id": SID}) == 0
    # With evidence (the normal case) the rec and finding are saved.
    monkeypatch.setattr(target, "_rec", real_rec)
    out = target.write_recs(SID, crawl_id, tg, "run2")
    assert out["new"] == 1 and out["dropped_no_evidence"] == {}
    assert col("ve_findings").count_documents({"site_id": SID, "rule_id": "target.cannibalisation"}) == 1
