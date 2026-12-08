"""Stage 3 Target tests: matching order, optimise/create, create rec dedupe,
crawl based cannibalisation, baseline freeze and no overwrite. Mongo is the test database; no external calls."""
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import target
from dfve.db import col
from dfve.llm_runs import ENGINES, month_start, week_start

SID = "engine-test-target"
HOST = "tgt.example"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected"}
COLS = ("ve_crawls", "ve_crawl_pages", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_gsc_snapshots", "ve_dfs_snapshots",
        "ve_targets", "ve_recommendations", "ve_findings", "ve_platform_runs", "ve_baselines", "ve_rank_checks", "ve_llm_month_plans")


@pytest.fixture
def env():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    yield
    wipe()


def page(path, title=None, h1=None, status=200, noindex=False, canonical=None):
    u = f"http://www.{HOST}{path}"
    return {"url": u, "final_url": u, "status": status, "content_type": "text/html", "word_count": 500, "title": title,
            "h1": [h1] if h1 else [], "noindex": noindex, "canonical": canonical}


def crawl(pages):
    cid = ObjectId()
    col("ve_crawls").insert_one({"_id": cid, "site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc)})
    col("ve_crawl_pages").insert_many([{**p, "crawl_id": cid, "site_id": SID} for p in pages])
    return cid


def kwset(items, version=1, locations=("India",)):
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": version, "locations": list(locations), "items": items,
                                       "created_at": datetime.now(timezone.utc)})


def promptset(prompts, version=1):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": version, "status": "active", "created_at": datetime.now(timezone.utc)})
    col("ve_prompts").insert_many([{**p, "site_id": SID, "prompt_set_version": version, "code": f"P{i + 1:02d}"} for i, p in enumerate(prompts)])


def kwi(keyword, location="India", url=None, sources=("dataforseo",), volume=100, impressions=None):
    return {"keyword": keyword, "location": location, "url": url, "sources": list(sources), "volume": volume, "impressions": impressions, "position": 9}


def latest_targets():
    t = col("ve_targets").find_one({"site_id": SID}, sort=[("run_id", -1)])
    return {(x["kind"], x["key"], x["location"]): x for x in col("ve_targets").find({"site_id": SID, "run_id": t["run_id"]})}


def test_match_order_and_inventory_rule(env):
    crawl([page("/", "Acme home", "Acme"),
           page("/seo-audit/", "SEO audit for small firms", "SEO audit"),
           page("/audit-pricing/", "Pricing", "Pricing"),
           page("/local-seo/", "Local SEO", "Local SEO"),
           page("/hidden-seo-audit/", "SEO audit hidden", "SEO audit", noindex=True),
           page("/old/", "Old", "Old", canonical=f"https://{HOST}/local-seo/")])
    # GSC says /audit-pricing/ for "seo audit" (wins over the slug match); for "local seo" GSC points at a noindex page.
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc), "top_queries": [
        {"query": "seo audit", "page": f"https://{HOST}/audit-pricing/", "impressions": 50, "clicks": 2, "position": 8},
        {"query": "local seo", "page": f"https://{HOST}/hidden-seo-audit/", "impressions": 20, "clicks": 0, "position": 30}]})
    # DataForSEO ranks /local-seo/ for "local seo" and a 404 URL for "seo pricing guide".
    col("ve_dfs_snapshots").insert_one({"site_id": SID, "status": "ok", "kind": "ranked_keywords", "location_name": "India", "created_at": datetime.now(timezone.utc),
                                        "items": [{"keyword": "local seo", "url": f"https://{HOST}/local-seo/", "position": 12},
                                                  {"keyword": "seo pricing guide", "url": f"https://{HOST}/gone/", "position": 40}]})
    kwset([kwi("seo audit"), kwi("local seo"), kwi("seo pricing guide"), kwi("audit small firms", sources=("search_console",)), kwi("wordpress hosting")])
    promptset([{"prompt": "Which firm does an SEO audit for a small business?", "prompt_id": "p_a", "source_query": "seo audit"},
               {"prompt": "How do I host a WordPress site cheaply?", "prompt_id": "p_b", "source_query": "wordpress hosting"},
               {"prompt": "What does local SEO cost?", "prompt_id": "p_c", "source_query": None, "topic": "local seo"}])
    out = target.run(SITE)
    assert out["status"] == "ok"
    t = latest_targets()
    a = t[("keyword", "seo audit", "India")]
    assert a["match"]["method"] == "gsc_page" and a["target_url"] == f"https://www.{HOST}/audit-pricing/" and a["action"] == "optimise"
    assert a["page"] == {"title": "Pricing", "h1": "Pricing", "status": 200}
    b = t[("keyword", "local seo", "India")]
    assert b["match"]["method"] == "ranked_url" and b["target_url"].endswith("/local-seo/")
    c = t[("keyword", "seo pricing guide", "India")]
    assert c["action"] == "create" and c["target_url"] is None and c["match"]["method"] == "none"
    assert any("not an indexable 200 page" in r for r in c["match"]["notes"])
    d = t[("keyword", "audit small firms", "India")]
    assert d["match"]["method"] == "slug_title_match" and d["target_url"].endswith("/seo-audit/") and d["match"]["score"] >= target.MATCH_SHARE
    assert t[("keyword", "wordpress hosting", "India")]["action"] == "create"
    # prompts: source keyword target, then token match on the topic
    assert t[("prompt", "p_a", "India")]["match"]["method"] == "source_query" and t[("prompt", "p_a", "India")]["target_url"].endswith("/audit-pricing/")
    assert t[("prompt", "p_b", "India")]["action"] == "create"
    assert t[("prompt", "p_c", "India")]["match"]["method"] in ("gsc_page", "ranked_url", "slug_title_match")
    assert t[("prompt", "p_c", "India")]["target_url"].endswith("/local-seo/")
    # exactly one target per keyword and per prompt in a run
    assert len(t) == 8 and col("ve_targets").count_documents({"site_id": SID}) == 8
    # a second run inserts a new batch (immutable), the first stays
    target.run(SITE)
    assert col("ve_targets").count_documents({"site_id": SID}) == 16


def test_create_recs_deduped_by_topic_and_resolved(env):
    crawl([page("/", "Acme home", "Acme")])
    kwset([kwi("wordpress hosting", volume=300), kwi("hosting wordpress", volume=200), kwi("wordpress hosting", location="United Kingdom", volume=90),
           kwi("seo audit", volume=50)], locations=("India", "United Kingdom"))
    promptset([{"prompt": "Where should I host WordPress?", "prompt_id": "p_h", "source_query": "wordpress hosting"}])
    target.run(SITE)
    recs = list(col("ve_recommendations").find({"site_id": SID, "rule_id": target.CREATE_RULE}))
    assert len(recs) == 2  # "wordpress hosting" + "hosting wordpress" + the prompt are one topic
    wp = next(r for r in recs if "host" in r["cluster_key"].split())
    m = wp["evidence"]["metrics"]
    assert {k["keyword"] for k in m["keywords"]} == {"wordpress hosting", "hosting wordpress"}
    assert m["volume"] == 300 and m["locations"] == ["India", "United Kingdom"] and m["prompts"][0]["prompt_id"] == "p_h"
    assert wp["status"] == "proposed" and wp["apply"] is None and wp["kind"] == target.CREATE_RULE and m["why"]
    assert "\u2014" not in wp["problem"] and "\u2013" not in wp["problem"]
    # same run again: no duplicates
    target.run(SITE)
    assert col("ve_recommendations").count_documents({"site_id": SID, "rule_id": target.CREATE_RULE}) == 2
    # a page for the topic appears: its create rec is resolved
    crawl([page("/", "Acme home", "Acme"), page("/wordpress-hosting/", "WordPress hosting plans", "WordPress hosting")])
    target.run(SITE)
    assert col("ve_recommendations").find_one({"_id": wp["_id"]})["status"] == "resolved"


def test_crawl_cannibalisation_without_gsc(env):
    cid = crawl([page("/seo-audit/", "SEO audit service", "SEO audit"), page("/blog/seo-audit-guide/", "Blog", "The SEO audit checklist"),
                 page("/contact/", "Contact", "Contact"), page("/x/", "Audit", "Audit", noindex=True)])
    kwset([kwi("seo audit"), kwi("contact")])
    target.run(SITE)
    t = latest_targets()
    c = t[("keyword", "seo audit", "India")]["cannibal"]
    assert c["method"] == "crawl_title_h1" and len(c["urls"]) == 2 and all("/x/" not in u for u in c["urls"])
    assert t[("keyword", "contact", "India")]["cannibal"] is None  # one word keywords are not checked
    rec = col("ve_recommendations").find_one({"site_id": SID, "rule_id": target.CANNIBAL_RULE})
    assert rec and set(rec["evidence"]["metrics"]["pages"]) == set(c["urls"]) and rec["status"] == "proposed"
    assert col("ve_findings").count_documents({"site_id": SID, "crawl_id": cid, "rule_id": target.CANNIBAL_RULE}) == 1
    # with GSC competing pages, the Search Console method wins
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc), "top_queries": [
        {"query": "seo audit", "page": f"https://{HOST}/seo-audit/", "impressions": 100, "clicks": 3, "position": 7,
         "pages": [{"page": f"https://{HOST}/seo-audit/", "impressions": 60}, {"page": f"https://{HOST}/contact/", "impressions": 40}]}]})
    target.run(SITE)
    c2 = latest_targets()[("keyword", "seo audit", "India")]["cannibal"]
    assert c2["method"] == "gsc_pages" and len(c2["crawl_urls"]) == 2


def _runs(ms, prompts, engines, cited=False, run_numbers=(1, 2, 3)):
    """One monthly pass per run number, a week apart, all stamped with the month."""
    docs = []
    for k in run_numbers:
        at = ms + timedelta(days=7 * (k - 1), hours=1)
        for p in prompts:
            for e in engines:
                docs.append({"site_id": SID, "prompt_set_version": 1, "prompt_id": p["_id"], "prompt": p["prompt"], "engine": e,
                             "week_start": week_start(at), "month_start": ms, "run_number": k,
                             "captured_at": at, "has_answer": True, "cited": cited, "mentioned": cited})
    col("ve_platform_runs").insert_many(docs)


def test_baseline_freeze_and_no_overwrite(env):
    kwset([kwi("seo audit"), kwi("local seo")])
    promptset([{"prompt": "q one", "prompt_id": "p_1"}, {"prompt": "q two", "prompt_id": "p_2"}])
    prompts = list(col("ve_prompts").find({"site_id": SID}))
    m2 = month_start(month_start() - timedelta(days=1))
    m1 = month_start(m2 - timedelta(days=1))
    _runs(m1, prompts[:1], list(ENGINES))  # incomplete month: second prompt has only 2 of its 3 runs
    _runs(m1, prompts[1:], list(ENGINES), run_numbers=(1, 2))
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc),
                                        "top_queries": [{"query": "local seo", "page": "x", "impressions": 200, "clicks": 10, "position": 11.4}]})
    r = target.freeze_baseline(SID)
    assert r["status"] == "incomplete" and any("1 of 2 planned prompts do not have all 3 runs" in m for m in r["missing"])
    assert r["month_start"] == m1
    b = col("ve_baselines").find_one({"site_id": SID})
    kw = {k["keyword"]: k for k in b["per_keyword"]}
    assert kw["local seo"]["rank_source"] == "gsc" and kw["local seo"]["rank"] == 11 and kw["local seo"]["gsc_ctr"] == 0.05
    assert kw["seo audit"]["rank"] is None and kw["seo audit"]["rank_source"] is None  # no fake rank
    # next month complete (all 3 passes), and rank checker results exist: the incomplete one is retaken and becomes complete
    _runs(m2, prompts, list(ENGINES), cited=True)
    now = datetime.now(timezone.utc)
    col("ve_rank_checks").insert_many([{"site_id": SID, "keyword": "seo audit", "location": "India", "rank": 7, "url": "u", "checked_at": now,
                                        "source": "itzfizz_rank_checker", "error": None},
                                       {"site_id": SID, "keyword": "local seo", "location": "India", "rank": None, "url": None, "checked_at": now,
                                        "source": "itzfizz_rank_checker", "error": None}])
    r2 = target.freeze_baseline(SID)
    assert r2["status"] == "frozen" and col("ve_baselines").count_documents({"site_id": SID}) == 1
    b2 = col("ve_baselines").find_one({"site_id": SID})
    assert b2["complete"] is True and b2["month_start"].date() == m2.date() and b2["period"] == f"{m2.year:04d}-{m2.month:02d}"
    assert b2["per_engine"]["chatgpt"] == {"runs": 6, "answered": 6, "cited": 6, "mentioned": 6, "citation_rate": 1.0, "mention_rate": 1.0}
    assert {(p["prompt_id"], p["engine"]) for p in b2["per_prompt"]} == {(pid, e) for pid in ("p_1", "p_2") for e in ENGINES}
    kw2 = {k["keyword"]: k for k in b2["per_keyword"]}
    assert kw2["seo audit"]["rank"] == 7 and kw2["seo audit"]["rank_source"] == "rank_checker"
    assert kw2["local seo"]["rank"] is None and kw2["local seo"]["rank_source"] == "rank_checker"
    # more runs and new ranks later never change a complete baseline
    _runs(month_start(), prompts, list(ENGINES), cited=False)
    col("ve_rank_checks").update_many({"site_id": SID}, {"$set": {"rank": 1}})
    assert target.freeze_baseline(SID)["status"] == "kept"
    b3 = col("ve_baselines").find_one({"site_id": SID})
    assert b3["created_at"] == b2["created_at"] and b3["per_engine"] == b2["per_engine"] and b3["per_keyword"] == b2["per_keyword"]
    # a new prompt set version gets its own baseline
    col("ve_prompt_sets").update_many({"site_id": SID}, {"$set": {"status": "retired"}})
    promptset([{"prompt": "q three", "prompt_id": "p_3"}], version=2)
    assert target.freeze_baseline(SID)["status"] == "incomplete"
    assert col("ve_baselines").count_documents({"site_id": SID}) == 2


def test_retry_of_same_run_keeps_one_target_per_item(env):
    crawl([page("/seo-audit/", "SEO audit")])
    kwset([kwi("seo audit"), kwi("local seo")])
    rid = ObjectId()
    target.run(SITE, rid)
    target.run(SITE, rid)  # the geo job was retried with the same job id
    assert col("ve_targets").count_documents({"site_id": SID, "run_id": rid}) == 2
    target.run(SITE, ObjectId())  # a new run is a new batch; the old one is kept
    assert col("ve_targets").count_documents({"site_id": SID, "run_id": rid}) == 2
    assert col("ve_targets").count_documents({"site_id": SID}) == 4
