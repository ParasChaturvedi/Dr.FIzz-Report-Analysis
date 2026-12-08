"""Ruleset file, version stamps and the rule family plug-in framework (TODO 5.1)."""
import re
import sys
import textwrap

import pytest
from bson import ObjectId

from dfve import analyze, families, measure, rules, ruleset, signals
from dfve.db import col

SID = "engine-test-families"
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots",
        "ve_targets", "ve_weekly_reports", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles")
DASH = re.compile("[\u2013\u2014]")


# ---------------- ruleset ----------------

def test_ruleset_yaml_loads_and_is_versioned():
    rs = ruleset.load(force=True)
    assert rs["ruleset_version"] == "v1"
    assert re.fullmatch(r"v1\+[0-9a-f]{8}", rs["version"])
    assert rules.ruleset_version() == ruleset.version() == rs["version"]
    raw = ruleset.path().read_bytes()
    assert ruleset.parse(raw)["version"] == rs["version"], "same bytes, same stamp"
    assert ruleset.parse(raw + b"\n# edited\n")["version"] != rs["version"], "any edit changes the stamp"
    with pytest.raises(ruleset.RulesetError):
        ruleset.parse(b"crawl: {rules: {}}\nsignals: {rules: {}}\n")
    with pytest.raises(ruleset.RulesetError):
        ruleset.parse(b"ruleset_version: v1\n")
    assert isinstance(rs["families"], dict)


def test_every_rule_has_copy_and_no_dashes():
    rs = ruleset.load()
    for sec in ("crawl", "signals"):
        for rid, r in rs[sec]["rules"].items():
            assert {"name", "family", "priority", "problem", "fix"} <= set(r), rid
            assert r["priority"] in (1, 2, 3), rid
    assert "title.too_long" in rules.RULE_NAMES and rules.RULE_NAMES["title.too_long"] == "Title too long (over 60 characters)"
    assert "bing.crawl_issue" in signals.SIGNAL_NAMES
    assert not DASH.search(ruleset.path().read_text(encoding="utf-8")), "no em or en dashes in the ruleset copy"


def test_thresholds_come_from_the_ruleset(monkeypatch):
    """Changing a yaml threshold changes what fires (the code holds no copy of it)."""
    page = {"url": "https://s.com/x/", "final_url": "https://s.com/x/", "status": 200, "content_type": "text/html", "word_count": 900,
            "title": "A title that is exactly forty-five characters", "meta_description": "m" * 100, "h1": ["H"], "schema_types": ["Article"],
            "internal_links": [], "lang": "en", "viewport": True}
    crawl = {"base": "https://s.com/", "discovery": {"sitemaps": ["x"]}, "link_status": {}, "pages": [page]}
    assert not [f for f in rules.evaluate(crawl) if f["rule_id"] == "title.too_long"]
    rs = ruleset.load()
    tweaked = {**rs, "crawl": {**rs["crawl"], "thresholds": {**rs["crawl"]["thresholds"], "title_max": 40}}}
    monkeypatch.setattr(ruleset, "load", lambda force=False: tweaked)
    f = [f for f in rules.evaluate(crawl) if f["rule_id"] == "title.too_long"]
    assert len(f) == 1 and "40 characters or fewer" in f[0]["fix"]


# ---------------- make_finding / run_families ----------------

class _Mod:
    def __init__(self, fn):
        self.evaluate = fn


def _ctx():
    return {"ruleset": ruleset.load(), "ruleset_version": ruleset.version()}


def test_make_finding_shape_and_dash_cleanup():
    f = families.make_finding("demo.x", "GEO", "https://s.com/", severity="high", problem="Positions 4\u201320 \u2014 low", fix="Do it.",
                              metrics={"position": 7}, query="blue widgets", prompt_id="P01", competitor_source="rival.com", data_missing=["GA4"])
    assert f["priority"] == 1 and f["problem"] == "Positions 4 to 20, low"
    assert f["evidence"] == {"metrics": {"position": 7, "data_missing": ["GA4"]}, "selector": None}
    assert (f["query"], f["prompt_id"], f["competitor_source"], f["apply_field"]) == ("blue widgets", "P01", "rival.com", None)
    assert families.make_finding("demo.y", "GEO", None, severity=3, problem="p", fix="f")["priority"] == 3
    with pytest.raises(ValueError):
        families.make_finding("demo.y", "GEO", None, severity="urgent", problem="p", fix="f")
    with pytest.raises(ValueError):
        families.make_finding("nodot", "GEO", None, severity=1, problem="p", fix="f")


def test_run_families_isolates_failures_and_checks_prefix():
    def good(ctx):
        return {"findings": [families.make_finding("good.a", "GEO", "https://s.com/", severity=2, problem="p", fix="f"),
                             families.make_finding("good.a", "GEO", "https://s.com/", severity=2, problem="p", fix="f"),  # duplicate
                             families.make_finding("other.b", "GEO", "https://s.com/", severity=2, problem="p", fix="f")],  # wrong prefix
                "checked": ["good.a", "good.z"], "notes": ["hello"]}

    def boom(ctx):
        raise RuntimeError("kaput")

    def skip(ctx):
        raise families.Skip("no data")

    r = families.run_families(_ctx(), [("boom", _Mod(boom)), ("good", _Mod(good)), ("skip", _Mod(skip))])
    assert [f["rule_id"] for f in r["findings"]] == ["good.a"]
    f = r["findings"][0]
    assert f["rule_family"] == "good" and f["ruleset_version"] == ruleset.version()
    assert r["status"]["boom"]["status"] == "error" and r["status"]["skip"]["status"] == "skipped" and r["status"]["good"]["status"] == "ok"
    assert r["checked"] == {"good": {"good.a", "good.z"}}, "only families that ran fine can resolve recs"
    assert any("boom failed" in n for n in r["notes"]) and any("dropped" in n for n in r["notes"])
    assert families.can_resolve({"rule_id": "good.z", "rule_family": "good"}, r)
    assert not families.can_resolve({"rule_id": "boom.a", "rule_family": "boom"}, r)


# ---------------- end to end through analyze ----------------

FAMILY_SRC = '''
from dfve import families

def evaluate(ctx):
    if not ctx.get("pages"):
        raise families.Skip("no pages")
    home = ctx["ok_pages"][0]
    out = [families.make_finding("{name}.home_check", "GEO", home["url"], severity="medium",
                                 problem="Home has " + str(home.get("word_count")) + " words.", fix="Keep it.",
                                 metrics={{"word_count": home.get("word_count"), "targets": len(ctx["targets"])}},
                                 query="acme widgets", prompt_id="P01", competitor_source="rival.example")]
    return out if ctx["site"].get("{name}_fire", True) else []
'''

CRASH_SRC = '''
def evaluate(ctx):
    raise ValueError("this family is broken")
'''


@pytest.fixture
def plugin_dir(tmp_path, monkeypatch):
    d = tmp_path / "fams"
    d.mkdir()
    (d / "zzdummy.py").write_text(textwrap.dedent(FAMILY_SRC.format(name="zzdummy")))
    (d / "zzcrash.py").write_text(CRASH_SRC)
    (d / "geo.py").write_text("def evaluate(ctx):\n    return []\n")  # reserved name: must be ignored
    monkeypatch.setattr(families, "__path__", list(families.__path__) + [str(d)])
    yield d
    for m in ("dfve.families.zzdummy", "dfve.families.zzcrash", "dfve.families.geo"):
        sys.modules.pop(m, None)


@pytest.fixture
def site_db():
    for c in COLS:
        col(c).delete_many({"site_id": SID})
    yield SID
    for c in COLS:
        col(c).delete_many({"site_id": SID})


class FakeLease:
    def progress(self, step, detail=""):
        pass


def test_discover_finds_plugin_modules(plugin_dir):
    mods, notes = families.discover()
    names = [n for n, _ in mods]
    assert "zzdummy" in names and "zzcrash" in names and "geo" not in names
    assert any("geo was not loaded" in n for n in notes)


def test_build_ctx_without_targets(site_db, fake_site):
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1"})
    site = col("plugin_sites").find_one({"site_id": SID})
    crawl = {"base": fake_site + "/", "pages": [{"url": fake_site + "/", "status": 200, "content_type": "text/html", "word_count": 400}]}
    ctx = families.build_ctx(site, crawl, crawl_id=ObjectId(), gsc=None, ga4=None, bing=None)
    for k in ("site", "crawl", "pages", "ok_pages", "pages_by_url", "profile", "targets", "keyword_set", "keywords", "prompt_set", "prompts",
              "gsc", "ga4", "bing", "dfs", "ranked_keywords", "platform_runs", "platform_runs_week", "inventory", "ruleset", "ruleset_version", "missing"):
        assert k in ctx, k
    assert ctx["targets"] == [] and ctx["targets_run_id"] is None and "targets" in ctx["missing"]
    assert ctx["ruleset_version"] == ruleset.version() and len(ctx["ok_pages"]) == 1


def test_analyze_runs_families_into_recs(plugin_dir, site_db, fake_site, monkeypatch, tmp_path):
    from dfve import config, copywriter
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(copywriter, "write", lambda items: ({}, None))  # no Claude in tests
    from dfve import jobs
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: None)  # the geo job is not part of this test
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "UTC", "locale": "en"}})
    # An older rec of the crashing family must survive (its family did not run fine).
    col("ve_recommendations").insert_one({"site_id": SID, "rule_id": "zzcrash.x", "rule_family": "zzcrash", "url": fake_site + "/", "status": "proposed"})
    job = {"_id": ObjectId(), "site_id": SID, "payload": {}}
    r = analyze.run(job, FakeLease())
    assert r["crawl_status"] == "ok", "a crashing family never breaks analyze"
    assert r["families"]["zzdummy"]["status"] == "ok" and r["families"]["zzcrash"]["status"] == "error"
    assert any("zzcrash failed" in n for n in r["notes"])
    rv = ruleset.version()
    fam_recs = list(col("ve_recommendations").find({"site_id": SID, "rule_id": "zzdummy.home_check"}))
    assert len(fam_recs) == 1
    rec = fam_recs[0]
    assert rec["rule_family"] == "zzdummy" and rec["ruleset_version"] == rv and rec["status"] == "proposed"
    assert (rec["query"], rec["prompt_id"], rec["competitor_source"]) == ("acme widgets", "P01", "rival.example")
    assert rec["evidence"]["metrics"]["targets"] == 0, "no targets yet: handled, not invented"
    core = col("ve_recommendations").find_one({"site_id": SID, "rule_id": "h1.multiple"})
    assert core and core["ruleset_version"] == rv and core["query"] is None
    f = col("ve_findings").find_one({"site_id": SID, "rule_id": "zzdummy.home_check"})
    assert f and f["ruleset_version"] == rv and f["rule_family"] == "zzdummy"
    crawl_doc = col("ve_crawls").find_one({"site_id": SID})
    assert crawl_doc["ruleset_version"] == rv and crawl_doc["families"]["zzdummy"]["findings"] == 1

    # Second run: the same finding is not duplicated.
    r2 = analyze.run({**job, "_id": ObjectId()}, FakeLease())
    assert col("ve_recommendations").count_documents({"site_id": SID, "rule_id": "zzdummy.home_check"}) == 1
    assert r2["new_recommendations"] == 0

    # Third run: the family stops firing, so its rec resolves; the crashing family's rec stays open.
    col("plugin_sites").update_one({"site_id": SID}, {"$set": {"zzdummy_fire": False}})
    analyze.run({**job, "_id": ObjectId()}, FakeLease())
    assert col("ve_recommendations").find_one({"site_id": SID, "rule_id": "zzdummy.home_check"})["status"] == "resolved"
    assert col("ve_recommendations").find_one({"site_id": SID, "rule_id": "zzcrash.x"})["status"] == "proposed"


def test_weekly_report_and_scores_are_stamped(site_db):
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1"})
    out = measure.build(col("plugin_sites").find_one({"site_id": SID}))
    assert out["ruleset_version"] == ruleset.version()
    doc = col("ve_weekly_reports").find_one({"site_id": SID})
    assert doc["ruleset_version"] == ruleset.version() and doc["seo_score"] is None, "no data, no score"


def test_capped_findings_still_count_as_fired(monkeypatch):
    """A family with more findings than the cap keeps the most urgent ones and reports every key as fired,
    so an open rec past the cap is not resolved."""
    import types
    from dfve import families as fw
    monkeypatch.setattr(fw, "MAX_FINDINGS_PER_FAMILY", 3)
    mod = types.SimpleNamespace(evaluate=lambda ctx: [
        fw.make_finding("big.x", "Content", f"https://a.test/{i}", severity=3 if i < 4 else 1, problem="p", fix="f") for i in range(6)])
    res = fw.run_families({"ruleset_version": "v1+test"}, [("big", mod)])
    assert len(res["findings"]) == 3 and all(f["priority"] == 1 for f in res["findings"][:2])
    assert len(res["fired"]) == 6 and ("big.x", "https://a.test/0", None, None, None) in res["fired"]
    assert "only the first 3" in res["status"]["big"]["note"]
