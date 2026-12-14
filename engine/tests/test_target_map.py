"""Stage 3 Target map, package A: plugin inventory join, match evidence, proposed page for create
targets, versioned map with a diff, and the baseline per target (provisional, then frozen).
Mongo is the test database; no external calls."""
from datetime import datetime, timedelta, timezone

import pytest
from bson import ObjectId

from dfve import target
from dfve.db import col
from dfve.llm_runs import ENGINES, month_start, week_start

SID = "engine-test-target-map"
HOST = "tmap.example"
SYNC = "sync-1"
SITE = {"site_id": SID, "host": HOST, "site_url": f"https://{HOST}/", "status": "connected", "last_inventory": {"sync_id": SYNC}}
COLS = ("ve_crawls", "ve_crawl_pages", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_gsc_snapshots", "ve_dfs_snapshots",
        "ve_targets", "ve_recommendations", "ve_findings", "ve_platform_runs", "ve_baselines", "ve_rank_checks", "ve_llm_month_plans",
        "plugin_inventory", "ve_business_profiles")
DASHES = ("—", "–")


@pytest.fixture
def env():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
    wipe()
    yield
    wipe()


def page(path, title=None, h1=None):
    u = f"https://{HOST}{path}"
    return {"url": u, "final_url": u, "status": 200, "content_type": "text/html", "word_count": 500, "title": title,
            "h1": [h1] if h1 else [], "noindex": False, "canonical": None}


def crawl(pages):
    cid = ObjectId()
    col("ve_crawls").insert_one({"_id": cid, "site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc)})
    col("ve_crawl_pages").insert_many([{**p, "crawl_id": cid, "site_id": SID} for p in pages])
    return cid


def wp_items(items):
    col("plugin_inventory").insert_one({"site_id": SID, "sync_id": SYNC, "items": items})


def wpi(pid, path, title, status="publish", noindex=None, canonical=None, typ="page"):
    return {"id": pid, "type": typ, "status": status, "url": f"https://{HOST}{path}", "title": title,
            "seo": {"noindex": noindex, "canonical": canonical}}


def kwset(items, version=1, locations=("India",)):
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": version, "locations": list(locations), "items": items,
                                       "created_at": datetime.now(timezone.utc)})


def promptset(prompts, version=1):
    col("ve_prompt_sets").insert_one({"site_id": SID, "version": version, "status": "active", "created_at": datetime.now(timezone.utc)})
    col("ve_prompts").insert_many([{**p, "site_id": SID, "prompt_set_version": version, "code": f"P{i + 1:02d}"} for i, p in enumerate(prompts)])


def kwi(keyword, location="India", volume=100, intent=None, sources=("dataforseo",)):
    return {"keyword": keyword, "location": location, "url": None, "sources": list(sources), "volume": volume, "impressions": None,
            "position": None, "intent": intent}


def latest():
    t = col("ve_targets").find_one({"site_id": SID}, sort=[("created_at", -1), ("_id", -1)])
    # Main location only (the first of the keyword set's locations): one row per keyword and per prompt.
    return {(x["kind"], x["key"]): x for x in col("ve_targets").find({"site_id": SID, "run_id": t["run_id"], "location": {"$in": ["India", None]}})}


def test_wordpress_inventory_join_only_after_crawl_and_only_live_pages(env):
    crawl([page("/", "Home", "Home"), page("/seo-audit/", "SEO audit", "SEO audit")])
    wp_items([wpi(1, "/seo-audit/", "SEO audit"),
              wpi(2, "/wordpress-hosting-guide/", "WordPress hosting guide"),      # published, not crawled: counts
              wpi(3, "/link-building/", "Link building", status="draft"),          # draft: never
              wpi(4, "/local-seo-tips/", "Local SEO tips", noindex=True),          # noindex: never
              wpi(5, "/email-marketing/", "Email marketing", canonical=f"https://{HOST}/other/")])  # canonical elsewhere: never
    kwset([kwi("seo audit"), kwi("wordpress hosting"), kwi("link building"), kwi("local seo tips"), kwi("email marketing")])
    out = target.run(SITE)
    assert out["wordpress_only"] == 1
    t = latest()
    a = t[("keyword", "seo audit")]
    assert a["action"] == "optimise" and a["match"]["method"] == "slug_title_match" and a["page"].get("source") is None
    assert a["match"]["evidence"]["crawled"] is True and set(a["match"]["evidence"]["matched_words"]) == {"seo", "audit"}
    w = t[("keyword", "wordpress hosting")]
    assert w["action"] == "optimise" and w["match"]["method"] == "wp_inventory" and w["match"]["via"] == "slug_title_match"
    assert w["page"]["source"] == "wordpress" and w["page"]["post_id"] == 2 and w["target_url"] == f"https://{HOST}/wordpress-hosting-guide/"
    assert w["match"]["notes"] == [target.WP_NOTE] and w["match"]["evidence"]["crawled"] is False
    for k in ("link building", "local seo tips", "email marketing"):
        assert t[("keyword", k)]["action"] == "create", k


def test_match_evidence_carries_the_stored_data(env):
    crawl([page("/pricing/", "Pricing", "Pricing"), page("/local-seo/", "Local SEO", "Local SEO")])
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": datetime.now(timezone.utc), "top_queries": [
        {"query": "seo audit", "page": f"https://{HOST}/pricing/", "impressions": 50, "clicks": 2, "position": 8}]})
    col("ve_dfs_snapshots").insert_one({"site_id": SID, "status": "ok", "kind": "ranked_keywords", "location_name": "India",
                                        "created_at": datetime.now(timezone.utc),
                                        "items": [{"keyword": "local seo", "url": f"https://{HOST}/local-seo/", "position": 12}]})
    kwset([kwi("seo audit"), kwi("local seo")])
    promptset([{"prompt": "Who does an SEO audit?", "prompt_id": "p_a", "source_query": "seo audit"}])
    target.run(SITE)
    t = latest()
    ev = t[("keyword", "seo audit")]["match"]["evidence"]
    assert ev["search_console"] == {"page": f"https://{HOST}/pricing/", "impressions": 50, "clicks": 2, "position": 8}
    assert ev["matched_words"] == [] and ev["word_share"] == 0.0  # Search Console chose it, not its words: shown as is
    assert t[("keyword", "local seo")]["match"]["evidence"]["dataforseo"] == {"position": 12}
    pe = t[("prompt", "p_a")]["match"]["evidence"]
    assert pe["source_keyword"] == "seo audit" and pe["search_console"]["impressions"] == 50


def test_proposed_page_for_create_targets(env):
    crawl([page("/", "Home", "Home")])
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "services": ["Roof repair"],
                                            "locations": [{"country": "India", "cities": ["Pune"]}]})
    kwset([kwi("wordpress hosting", volume=300), kwi("hosting wordpress", volume=200), kwi("seo audit cost"),
           kwi("roof repair pune"), kwi("ahrefs vs semrush"), kwi("how to fix a leaking roof"), kwi("roof repair"),
           kwi("garden sheds", intent="transactional"), kwi("zebra paint")])
    promptset([{"prompt": "Where should I host WordPress?", "prompt_id": "p_h", "source_query": "wordpress hosting"},
               {"prompt": "Which tiles last longest?", "prompt_id": "p_t", "source_query": None, "topic": "durable roof tiles",
                "campaign": "Citation Information"}])
    target.run(SITE)
    t = latest()
    a, b = t[("keyword", "wordpress hosting")]["proposed"], t[("keyword", "hosting wordpress")]["proposed"]
    assert a == b and a["slug"] == "wordpress-hosting" and a["path"] == "/wordpress-hosting/" and a["title"] == "Wordpress Hosting"
    assert t[("prompt", "p_h")]["proposed"] == a  # the prompt shares its keyword's page
    assert t[("keyword", "seo audit cost")]["proposed"]["type"] == "pricing page"
    assert t[("keyword", "roof repair pune")]["proposed"]["type"] == "location page"
    assert t[("keyword", "ahrefs vs semrush")]["proposed"]["type"] == "comparison page"
    lr = t[("keyword", "how to fix a leaking roof")]["proposed"]
    assert lr["type"] == "blog post" and lr["slug"] == "how-fix-leaking-roof" and lr["title"] == "How to Fix a Leaking Roof"
    assert t[("keyword", "roof repair")]["proposed"]["type"] == "service page"
    assert t[("keyword", "garden sheds")]["proposed"]["type"] == "service page" and "intent" in t[("keyword", "garden sheds")]["proposed"]["type_basis"]
    z = t[("keyword", "zebra paint")]["proposed"]
    assert z["type"] == "page" and "by hand" in z["type_basis"]  # no data, no guess
    assert t[("prompt", "p_t")]["proposed"]["type"] == "blog post" and t[("prompt", "p_t")]["proposed"]["slug"] == "durable-roof-tiles"
    # the create rec carries the proposal, without dashes
    rec = col("ve_recommendations").find_one({"site_id": SID, "rule_id": target.CREATE_RULE, "cluster_key": target.cluster_key("wordpress hosting")})
    assert rec["evidence"]["metrics"]["proposed_page"]["path"] == "/wordpress-hosting/" and "/wordpress-hosting/" in rec["fix"]
    for r in col("ve_recommendations").find({"site_id": SID}):
        assert not any(d in r["fix"] or d in r["problem"] for d in DASHES)
    # optimise targets get no proposal
    assert all("proposed" not in x for x in t.values() if x["action"] == "optimise")


def test_map_is_versioned_with_a_diff(env):
    crawl([page("/", "Home", "Home")])
    kwset([kwi("seo audit"), kwi("local seo")])
    rid = ObjectId()
    r1 = target.run(SITE, rid)
    assert r1["map_version"] == 1 and r1["diff"]["previous_version"] is None
    assert all(x["map_version"] == 1 and x["change"] is None for x in latest().values())
    assert target.run(SITE, rid)["map_version"] == 1  # a retried job keeps its version
    crawl([page("/", "Home", "Home"), page("/seo-audit/", "SEO audit", "SEO audit")])
    r2 = target.run(SITE)
    assert r2["map_version"] == 2 and r2["diff"] == {"previous_version": 1, "new": 0, "changed": 1, "same": 1, "removed": 0}
    t = latest()
    c = t[("keyword", "seo audit")]
    assert c["change"] == "changed" and c["changed_from"] == {"target_url": None, "action": "create", "map_version": 1}
    assert t[("keyword", "local seo")]["change"] == "same"
    assert col("ve_targets").count_documents({"site_id": SID, "map_version": 1}) == 2  # the old map is kept


def _runs(ms, prompts, engines, cited, run_numbers=(1, 2, 3)):
    docs = []
    for k in run_numbers:
        at = ms + timedelta(days=7 * (k - 1), hours=1)
        for p in prompts:
            for e in engines:
                docs.append({"site_id": SID, "prompt_set_version": 1, "prompt_id": p["_id"], "prompt": p["prompt"], "engine": e,
                             "week_start": week_start(at), "month_start": ms, "run_number": k, "captured_at": at,
                             "has_answer": True, "cited": cited, "mentioned": True})
    col("ve_platform_runs").insert_many(docs)


def test_baseline_per_target_provisional_then_frozen(env):
    crawl([page("/seo-audit/", "SEO audit", "SEO audit")])
    kwset([kwi("seo audit"), kwi("local seo"), kwi("seo audit", location="United Kingdom")], locations=("India", "United Kingdom"))
    promptset([{"prompt": "Who does an SEO audit?", "prompt_id": "p_a", "source_query": "seo audit"},
               {"prompt": "Best local SEO firm?", "prompt_id": "p_b", "source_query": "local seo"}])
    now = datetime.now(timezone.utc)
    col("ve_gsc_snapshots").insert_one({"site_id": SID, "status": "ok", "created_at": now,
                                        "top_queries": [{"query": "seo audit", "page": f"https://{HOST}/seo-audit/", "impressions": 200, "clicks": 10, "position": 6.2}],
                                        "top_pages": [{"page": f"https://{HOST}/seo-audit/", "impressions": 400, "clicks": 12, "position": 7.0}]})
    col("ve_rank_checks").insert_many([
        {"site_id": SID, "keyword": "seo audit", "location": "India", "rank": 5, "url": "u", "checked_at": now, "source": "itzfizz_rank_checker", "error": None},
        {"site_id": SID, "keyword": "local seo", "location": "India", "rank": None, "url": None, "checked_at": now, "source": "itzfizz_rank_checker",
         "error": "google_blocked"}])
    target.run(SITE)
    t = latest()
    kb = t[("keyword", "seo audit")]["baseline"]
    assert kb["status"] == "provisional" and kb["rank"] == 5 and kb["rank_source"] == "rank_checker"
    assert kb["gsc_ctr"] == 0.05 and kb["gsc_position"] == 6.2 and kb["gsc_scope"] == "query"
    assert kb["citations"] is None and kb["reasons"]["ai"] == "no AI answer runs yet for this prompt set"
    lb = t[("keyword", "local seo")]["baseline"]
    assert lb["rank"] is None and lb["reasons"]["rank"] == "the rank checker failed: google_blocked"
    assert lb["gsc_ctr"] is None and "no impressions" in lb["reasons"]["gsc"]
    uk = next(x for x in col("ve_targets").find({"site_id": SID, "key": "seo audit", "location": "United Kingdom"}).sort("created_at", -1))
    assert uk["baseline"]["gsc_ctr"] is None and "main location" in uk["baseline"]["reasons"]["gsc"]
    pa = t[("prompt", "p_a")]["baseline"]
    assert pa["gsc_scope"] == "page" and pa["gsc_ctr"] == 0.03 and pa["reasons"]["rank"] == "prompts have no Google rank"
    pb = t[("prompt", "p_b")]["baseline"]
    assert pb["gsc_ctr"] is None and pb["reasons"]["gsc"] == "the prompt has no target page yet"

    # A full month of AI runs, then freeze: the targets now show the frozen baseline.
    prompts = list(col("ve_prompts").find({"site_id": SID}).sort("code", 1))
    ms = month_start(month_start() - timedelta(days=1))
    _runs(ms, prompts[:1], list(ENGINES), cited=True)
    _runs(ms, prompts[1:], list(ENGINES), cited=False)
    # Two keywords have no good rank checker result yet, so the baseline is incomplete and the targets say so.
    assert target.freeze_baseline(SID)["status"] == "incomplete"
    assert target.attach_baselines(SID)["status"] == "incomplete"
    assert latest()[("keyword", "seo audit")]["baseline"]["status"] == "incomplete"
    later = now + timedelta(minutes=1)
    col("ve_rank_checks").insert_many([
        {"site_id": SID, "keyword": "local seo", "location": "India", "rank": None, "url": None, "checked_at": later, "source": "itzfizz_rank_checker", "error": None},
        {"site_id": SID, "keyword": "seo audit", "location": "United Kingdom", "rank": 30, "url": "u", "checked_at": later, "source": "itzfizz_rank_checker", "error": None}])
    assert target.freeze_baseline(SID)["status"] == "frozen"
    res = target.attach_baselines(SID)
    assert res["status"] == "frozen" and res["targets"] == 5
    t = latest()
    kb = t[("keyword", "seo audit")]["baseline"]
    assert kb["status"] == "frozen" and kb["baseline_id"] is not None and kb["rank"] == 5 and kb["gsc_ctr"] == 0.05
    n = 3 * len(ENGINES)
    assert kb["citations"]["cited_label"] == f"{n} of {n}" and kb["citations"]["citation_rate"] == 1.0 and kb["prompt_ids"] == ["p_a"]
    assert set(kb["citations"]["per_engine"]) == set(ENGINES)
    pb = t[("prompt", "p_b")]["baseline"]
    assert pb["citations"]["citation_rate"] == 0.0 and pb["mentions"]["mention_rate"] == 1.0
    # nothing in the stored target says a value that was not measured
    assert t[("keyword", "local seo")]["baseline"]["rank"] is None


def test_recs_point_at_the_target_map():
    """Recommend reads the target map: a finding on a target page carries the keywords and prompts that page should
    win (enrichment field "target", never part of the dedupe key); a finding on another page says it is not a target."""
    from dfve import families, ruleset
    rs = ruleset.load()
    rid = ObjectId()
    targets = [
        {"kind": "keyword", "key": "seo audit", "action": "optimise", "target_url": f"https://{HOST}/seo-audit/", "metrics": {"volume": 50},
         "map_version": 3, "run_id": rid, "page": {"title": "SEO audit"}},
        {"kind": "keyword", "key": "website audit", "action": "optimise", "target_url": f"https://{HOST}/seo-audit/", "metrics": {"volume": 400},
         "map_version": 3, "run_id": rid, "page": {"title": "SEO audit"}},
        {"kind": "prompt", "key": "p_a", "action": "optimise", "target_url": f"https://{HOST}/seo-audit/", "source_query": "seo audit",
         "map_version": 3, "run_id": rid, "page": {"title": "SEO audit"}},
        {"kind": "keyword", "key": "hosting", "action": "optimise", "target_url": f"https://{HOST}/hosting/", "metrics": {},
         "map_version": 3, "run_id": rid, "page": {"source": "wordpress", "post_id": 9}},
        {"kind": "keyword", "key": "link building", "action": "create", "target_url": None, "metrics": {}, "map_version": 3, "run_id": rid}]
    ctx = {"site": {"site_id": SID, "host": HOST}, "host": HOST, "ruleset": rs, "ruleset_version": rs["version"], "platform_runs": [],
           "prompts": [], "targets": targets, "profile": None, "gsc": None, "dfs": {}, "missing": []}
    on = families.make_finding("title.too_long", "Meta", f"http://www.{HOST}/seo-audit", severity=2, problem="p", fix="f")
    wp = families.make_finding("meta.missing", "Meta", f"https://{HOST}/hosting/", severity=2, problem="p", fix="f")
    off = families.make_finding("meta.missing", "Meta", f"https://{HOST}/about/", severity=2, problem="p", fix="f")
    keys = [families.rec_key(x) for x in (on, wp, off)]
    families.enrich([on, wp, off], ctx)
    assert [families.rec_key(x) for x in (on, wp, off)] == keys
    assert on["target"] == {"target_url": f"https://{HOST}/seo-audit/", "map_version": 3, "target_run_id": str(rid), "crawled": True,
                            "prompt_ids": ["p_a"], "keywords": ["website audit", "seo audit"], "keyword_count": 2}
    assert "target" in on["enrichment"]["fields"] and on["query"] == "website audit"
    assert wp["target"]["crawled"] is False and wp["target"]["keywords"] == ["hosting"]
    assert "target" not in off and off["enrichment"]["target_note"] == "this page is not the target of any shortlisted keyword or prompt"
    ctx["targets"] = []
    none = families.make_finding("meta.missing", "Meta", f"https://{HOST}/about/", severity=2, problem="p", fix="f")
    families.enrich([none], ctx)
    assert none["enrichment"]["target_note"] == "no target map yet"


def test_hand_set_prompt_page_wins_while_it_is_live(env):
    crawl([page("/seo-audit/", "SEO audit", "SEO audit"), page("/audit-pricing/", "Pricing", "Pricing")])
    kwset([kwi("seo audit")])
    promptset([{"prompt": "Who does an SEO audit?", "prompt_id": "p_a", "source_query": "seo audit",
                "target_url": f"https://{HOST}/audit-pricing/", "target_url_by": "hand"},
               {"prompt": "Cheap SEO audit?", "prompt_id": "p_b", "source_query": "seo audit",
                "target_url": f"https://{HOST}/gone/", "target_url_by": "hand"},
               {"prompt": "SEO audit firms?", "prompt_id": "p_c", "source_query": "seo audit",
                "target_url": f"https://{HOST}/audit-pricing/"}])  # written by the model, not by a person: not forced
    target.run(SITE)
    t = latest()
    a = t[("prompt", "p_a")]
    assert a["match"]["method"] == "hand_set" and a["target_url"] == f"https://{HOST}/audit-pricing/"
    assert a["match"]["evidence"]["set_by_hand"] == f"https://{HOST}/audit-pricing/"
    b = t[("prompt", "p_b")]
    assert b["match"]["method"] == "source_query" and b["target_url"].endswith("/seo-audit/")
    assert "set by hand" in b["match"]["notes"][0] and "not an indexable 200 page" in b["match"]["notes"][0]
    assert t[("prompt", "p_c")]["match"]["method"] == "source_query"
