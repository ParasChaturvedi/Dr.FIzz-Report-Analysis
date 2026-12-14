"""Citation gap family (TODO 5.9) and rec enrichment with query and competitor source (TODO 5.10)."""
import re
from datetime import datetime, timezone

import pytest
from bson import ObjectId

from dfve import analyze, families, ruleset
from dfve.db import col
from dfve.families import citation_gap as cg

DASH = re.compile("[\u2013\u2014]")
WEEK = datetime(2026, 11, 30, tzinfo=timezone.utc)
P1, P2 = ObjectId(), ObjectId()

PRICE_ANSWER = ("Bookkeeping for a small firm usually costs between options.\n"
                "- Wise lists bookkeeping at £100 to £300 a month ([wise.com](https://wise.com/gb/bookkeeping-cost))\n"
                "- Freelancers charge less\n- Agencies charge more\n"
                "A survey of 131 bookkeepers found most bill monthly.")


def _run(pid, prompt, engine, cited_urls, *, cited=False, answer=PRICE_ANSWER, brands=None, code="P01"):
    return {"prompt_id": pid, "prompt_code": code, "prompt": prompt, "engine": engine, "cited_urls": cited_urls, "cited": cited,
            "has_answer": bool(answer), "answer": answer, "brands_named": brands or [], "cited_names": [], "captured_at": WEEK, "week_start": WEEK}


def _ctx(runs, *, targets=None, prompts=None, profile=None, gsc=None, dfs=None):
    rs = ruleset.load()
    prompts = prompts if prompts is not None else [
        {"_id": P1, "prompt_id": "pA", "code": "P01", "prompt": "how much does bookkeeping cost for a small business", "source_query": "bookkeeping cost"},
        {"_id": P2, "prompt_id": "pB", "code": "P02", "prompt": "best bookkeeping service in leeds", "source_query": "bookkeeping leeds"}]
    return {"site": {"site_id": "x", "host": "acme.co.uk"}, "host": "acme.co.uk", "ruleset": rs, "ruleset_version": rs["version"],
            "platform_runs": runs, "platform_runs_week": WEEK, "prompts": prompts, "targets": targets or [], "profile": profile,
            "gsc": gsc, "dfs": dfs or {}, "missing": [] if targets else ["targets"]}


TARGETS = [
    {"kind": "prompt", "key": "pA", "target_url": "https://acme.co.uk/pricing/", "action": "optimise", "source_query": "bookkeeping cost", "text": "how much"},
    {"kind": "prompt", "key": "pB", "target_url": None, "action": "create", "source_query": "bookkeeping leeds", "text": "best"},
    {"kind": "keyword", "key": "bookkeeping cost", "target_url": "https://acme.co.uk/pricing/", "metrics": {"volume": 900}},
    {"kind": "keyword", "key": "bookkeeping fees", "target_url": "https://acme.co.uk/pricing/", "metrics": {"volume": 40}},
]
PROFILE = {"competitors": [{"name": "Wise", "domain": "wise.com"}]}


def _base_runs():
    q1, q2 = "how much does bookkeeping cost for a small business", "best bookkeeping service in leeds"
    return [
        _run(P1, q1, "chatgpt", ["https://wise.com/gb/bookkeeping-cost", "https://www.reddit.com/r/smallbusiness/x"]),
        _run(P1, q1, "perplexity", ["https://wise.com/gb/bookkeeping-cost", "https://acme-rival.com/fees"]),
        _run(P1, q1, "gemini", ["https://www.gov.uk/hmrc-rates"], answer="HMRC sets the rules."),
        _run(P2, q2, "chatgpt", ["https://acme.co.uk/leeds/"], cited=True, answer="Acme is good.", code="P02"),
        _run(P2, q2, "claude", ["https://www.acme.co.uk/leeds/"], cited=True, answer="Acme again.", code="P02"),
    ]


# ---------------- 5.9 citation gap ----------------

def test_prompt_not_cited_finding_with_sources_type_and_what_won():
    res = cg.evaluate(_ctx(_base_runs(), targets=TARGETS, profile=PROFILE))
    assert res["checked"] is None, "every prompt ran, so open recs may resolve"
    assert len(res["findings"]) == 1, "the prompt the site is cited for raises nothing"
    f = res["findings"][0]
    assert f["rule_id"] == "citation_gap.prompt_not_cited" and f["family"] == "GEO" and f["priority"] == 1
    assert f["url"] == "https://acme.co.uk/pricing/" and f["prompt_id"] == "pA" and f["query"] == "bookkeeping cost"
    assert f["competitor_source"] == "https://wise.com/gb/bookkeeping-cost"
    m = f["evidence"]["metrics"]
    assert m["prompt"].startswith("how much") and m["engines_not_citing_site"] == ["chatgpt", "gemini", "perplexity"]
    assert m["top_source"]["engines"] == ["chatgpt", "perplexity"] and m["top_source"]["type"] == "competitor"
    assert m["top_source"]["type_basis"] == "business profile competitor domain"
    types = {s["domain"]: s["type"] for s in m["sources"]}
    assert types == {"wise.com": "competitor", "reddit.com": "forum", "acme-rival.com": "other", "gov.uk": "official"}
    assert m["per_engine"]["gemini"] == ["https://www.gov.uk/hmrc-rates"]
    assert m["won"]["basis"] == "answer lines that mention the winning source"
    assert "price_range" in m["won"]["formats"] and any("£100 to £300" in e for e in m["won"]["examples"])
    assert "wise.com" in f["problem"] and "a price range" in f["problem"] and "Update the target page https://acme.co.uk/pricing/" in f["fix"]
    assert not DASH.search(f["problem"] + f["fix"])


def test_what_won_falls_back_and_says_not_determinable():
    runs = [_run(P1, "q", "chatgpt", ["https://example.org/a"], answer="Plain prose without any pattern at all."),
            _run(P2, "q2", "chatgpt", ["https://example.org/b"], answer="It depends on the firm.", code="P02")]
    res = cg.evaluate(_ctx(runs))
    assert len(res["findings"]) == 2
    f = res["findings"][0]
    assert f["evidence"]["metrics"]["won"] == {"basis": cg.NOT_DETERMINABLE, "formats": [], "examples": []}
    assert "not determinable from stored data" in f["problem"]
    assert f["url"] is None and f["evidence"]["metrics"]["data_missing"] == ["targets"] and f["priority"] == 2
    assert "no target page for this prompt yet" in f["fix"]

    # Formats found in the whole answer, not on a line naming the source.
    runs[0]["answer"] = "| Plan | Price |\n|---|---|\n| Basic | x |\n| Pro | y |\nAbout 45% of firms pick Pro."
    won = cg.evaluate(_ctx(runs))["findings"][0]["evidence"]["metrics"]["won"]
    assert won["basis"].startswith("answer text of the engines") and won["formats"] == ["stats", "table"]


def test_classify_source_types():
    th = families.section({"ruleset": ruleset.load()}, "citation_gap")["thresholds"]
    comp = cg.competitor_index({"competitors": [{"name": "Rival Books", "domain": "https://www.rivalbooks.co.uk/"}, {"name": "Xero"}]})
    c = lambda h, brands=(): cg.classify(h, th, comp, set(brands))[0]  # noqa: E731
    assert c("rivalbooks.co.uk") == "competitor" and c("uk.xero.com") == "competitor"
    assert c("en.wikipedia.org") == "wiki" and c("reddit.com") == "forum" and c("community.intuit.com") == "forum"
    assert c("g2.com") == "review" and c("clutch.co") == "directory" and c("forbes.com") == "media" and c("youtube.com") == "social"
    assert c("gov.uk") == "official" and c("mit.edu") == "official"
    assert c("freeagent.com", ["FreeAgent"]) == "competitor" and c("freeagent.com") == "other"


def test_partial_month_does_not_resolve_and_no_runs_skips():
    runs = [r for r in _base_runs() if r["prompt_id"] == P1]
    res = cg.evaluate(_ctx(runs, targets=TARGETS))
    assert res["checked"] == [] and any("no AI answer runs this month" in n for n in res["notes"])
    with pytest.raises(families.Skip):
        cg.evaluate(_ctx([]))


def test_cited_everywhere_or_no_sources_raises_nothing():
    runs = [_run(P1, "q", "chatgpt", ["https://acme.co.uk/x"], cited=True), _run(P2, "q2", "chatgpt", [], code="P02")]
    res = cg.evaluate(_ctx(runs))
    assert res["findings"] == [] and any("no other cited source" in n for n in res["notes"])


def test_partly_cited_is_low_priority():
    runs = _base_runs()
    runs[2] = _run(P1, runs[2]["prompt"], "gemini", ["https://acme.co.uk/pricing/"], cited=True)
    f = cg.evaluate(_ctx(runs, targets=TARGETS, profile=PROFILE))["findings"][0]
    assert f["priority"] == 3 and f["evidence"]["metrics"]["engines_citing_site"] == ["gemini"]


# ---------------- 5.10 enrichment ----------------

def test_enrich_adds_query_and_competitor_without_changing_the_key():
    ctx = _ctx(_base_runs(), targets=TARGETS, profile=PROFILE,
               gsc={"top_queries": [{"query": "acme blog", "page": "https://acme.co.uk/blog/", "impressions": 50}]})
    page = families.make_finding("title.too_long", "Meta", "https://acme.co.uk/pricing/", severity=2, problem="p", fix="f")
    blog = families.make_finding("meta.missing", "Meta", "https://acme.co.uk/blog/", severity=2, problem="p", fix="f")
    site = families.make_finding("site.no_sitemap", "Indexing", None, severity=2, problem="p", fix="f")
    keys = [families.rec_key(x) for x in (page, blog, site)]
    notes = families.enrich([page, blog, site], ctx)
    assert notes and [families.rec_key(x) for x in (page, blog, site)] == keys, "enrichment never changes dedupe"
    assert page["query"] == "bookkeeping cost" and page["enrichment"]["query_from"] == "target keyword"
    assert page["competitor_source"] == "https://wise.com/gb/bookkeeping-cost"
    assert page["enrichment"]["competitor_source_from"] == "AI answers, top cited competitor"
    assert blog["query"] == "acme blog" and blog["enrichment"]["query_from"] == "top Search Console query for the page"
    assert blog["competitor_source"] is None and "no AI prompt targets" in blog["enrichment"]["competitor_source_note"]
    assert site["query"] is None and site["enrichment"]["query_note"] == "site wide finding, no page" and site["enrichment"]["fields"] == []


def test_enrich_keeps_own_values_and_uses_serp_fallback():
    own = families.make_finding("citation_gap.prompt_not_cited", "GEO", None, severity=2, problem="p", fix="f",
                                query="q", prompt_id="pB", competitor_source="https://rival.com/")
    serp = {"serp": {"items": [{"keyword": "bookkeeping fees", "url": "https://acme.co.uk/fees/", "rank_absolute": 1},
                               {"keyword": "bookkeeping fees", "url": "https://rival.com/fees", "rank_absolute": 2}]}}
    page = families.make_finding("h1.missing", "Content", "https://acme.co.uk/fees/", severity=2, problem="p", fix="f", query="bookkeeping fees")
    families.enrich([own, page], _ctx([], dfs=serp))
    assert own["competitor_source"] == "https://rival.com/" and own["enrichment"]["fields"] == []
    assert page["competitor_source"] == "https://rival.com/fees" and page["enrichment"]["competitor_source_from"].startswith("DataForSEO SERP")
    none = families.make_finding("h1.missing", "Content", "https://acme.co.uk/x/", severity=2, problem="p", fix="f")
    families.enrich([none], _ctx([]))
    assert none["competitor_source"] is None and none["enrichment"]["competitor_source_note"].startswith("no AI answer runs yet")


# ---------------- end to end through analyze ----------------

SID = "engine-test-citation-gap"
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots",
        "ve_targets", "ve_weekly_reports", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_business_profiles")


class FakeLease:
    def progress(self, step, detail=""):
        pass


@pytest.fixture
def site_db():
    for c in COLS:
        col(c).delete_many({"site_id": SID})
    yield SID
    for c in COLS:
        col(c).delete_many({"site_id": SID})


def test_analyze_writes_citation_gap_and_enriched_recs(site_db, fake_site, monkeypatch, tmp_path):
    from dfve import config, copywriter, jobs
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(copywriter, "write", lambda items: ({}, None))  # no Claude in tests
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: None)
    page_a = fake_site + "/a/"
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "UTC", "locale": "en"}})
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "competitors": [{"name": "Wise", "domain": "wise.com"}]})
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": 1, "status": "active"})
    col("ve_prompts").insert_many([{**p, "site_id": SID, "prompt_set_version": 1} for p in _ctx([])["prompts"]])
    col("ve_platform_runs").insert_many([{**r, "site_id": SID, "prompt_set_version": 1} for r in _base_runs()])
    run_id = ObjectId()
    col("ve_targets").insert_many([{**t, "target_url": page_a if t["target_url"] else None, "site_id": SID, "run_id": run_id,
                                    "created_at": datetime.now(timezone.utc)} for t in TARGETS])
    job = {"_id": ObjectId(), "site_id": SID, "payload": {}}
    r = analyze.run(job, FakeLease())
    assert r["families"]["citation_gap"]["status"] == "ok" and r["families"]["citation_gap"]["findings"] == 1
    rec = col("ve_recommendations").find_one({"site_id": SID, "rule_id": "citation_gap.prompt_not_cited"})
    assert rec["prompt_id"] == "pA" and rec["competitor_source"] == "https://wise.com/gb/bookkeeping-cost" and rec["url"] == page_a
    assert rec["evidence"]["metrics"]["prompt"].startswith("how much") and rec["rule_family"] == "citation_gap"
    core = col("ve_recommendations").find_one({"site_id": SID, "rule_id": "h1.multiple", "url": page_a})
    assert core["query"] == "bookkeeping cost" and core["competitor_source"] == "https://wise.com/gb/bookkeeping-cost"
    assert core["enrichment"]["fields"] == ["query", "competitor_source", "target"]
    assert core["target"]["target_url"].rstrip("/") == page_a.rstrip("/") and core["target"]["prompt_ids"]  # Stage 3 map feeds the rec
    home = col("ve_recommendations").find_one({"site_id": SID, "url": fake_site + "/", "query": None})
    assert home is None or home["enrichment"]["query_note"]
    n = col("ve_recommendations").count_documents({"site_id": SID})

    # Second run, the winning competitor changed: no new recs, the open core rec gets the new source in place.
    col("ve_platform_runs").update_many({"site_id": SID, "prompt_id": P1, "engine": "perplexity"},
                                        {"$set": {"cited_urls": ["https://acme-rival.com/fees"]}})
    col("ve_platform_runs").update_many({"site_id": SID, "prompt_id": P1, "engine": "chatgpt"},
                                        {"$set": {"cited_urls": ["https://acme-rival.com/fees"]}})
    r2 = analyze.run({**job, "_id": ObjectId()}, FakeLease())
    core2 = col("ve_recommendations").find_one({"_id": core["_id"]})
    assert core2["status"] == "proposed" and core2["competitor_source"] == "https://acme-rival.com/fees"
    # One citation gap rec per prompt: the new winner refreshes the open rec in place, no second rec for the same prompt.
    rec2 = col("ve_recommendations").find_one({"_id": rec["_id"]})
    assert rec2["status"] == "proposed" and rec2["competitor_source"] == "https://acme-rival.com/fees"
    assert "acme-rival.com" in rec2["problem"] and rec2["evidence"]["metrics"]["top_source"]["url"] == "https://acme-rival.com/fees"
    assert col("ve_recommendations").count_documents({"site_id": SID, "rule_id": "citation_gap.prompt_not_cited"}) == 1
    assert col("ve_recommendations").count_documents({"site_id": SID, "status": {"$ne": "resolved"}}) == n
    assert r2["new_recommendations"] == 0


def test_citation_gap_key_is_the_prompt_not_the_page_or_winner():
    a = cg.evaluate(_ctx(_base_runs(), profile=PROFILE))["findings"][0]  # no targets yet: url None
    b = cg.evaluate(_ctx(_base_runs(), targets=TARGETS, profile=PROFILE))["findings"][0]
    b2 = {**b, "competitor_source": "https://other.com/"}
    assert a["url"] is None and b["url"] == "https://acme.co.uk/pricing/"
    assert families.rec_key(a) == families.rec_key(b) == families.rec_key(b2)
