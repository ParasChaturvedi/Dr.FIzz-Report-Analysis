"""6.5 LLM Mentions tests: request body, documented response shape, ledger charge,
once per month, budget skip, partial runs and errors. HTTP is mocked; Mongo is the test database."""
from datetime import datetime, timezone

import pytest

from dfve import budget, config, dataforseo, llm_mentions
from dfve.db import col
from dfve.llm_runs import month_start, week_start

SID = "engine-test-llm-mentions"
HOST = "mentions.example"
SITE = {"site_id": SID, "host": f"www.{HOST}", "status": "connected"}
COLS = ("ve_llm_mentions", "ve_business_profiles", "ve_dfs_snapshots")


def agg(mentions, asv, platforms=("google",), sources=(("www.youtube.com", 40, 9000), ("reddit.com", 12, 3000))):
    """The documented target_metrics result[0].aggregated_metrics shape."""
    return {
        "location": [{"key": 2840, "mentions": mentions, "ai_search_volume": asv}],
        "language": [{"key": "en", "mentions": mentions, "ai_search_volume": asv}],
        "platform": [{"key": p, "mentions": mentions, "ai_search_volume": asv} for p in platforms],
        "sources_domain": [{"key": k, "mentions": m, "ai_search_volume": v} for k, m, v in sources],
        "search_results_domain": None, "brand_entities_title": None, "brand_entities_category": None,
        "total": {"mentions": mentions, "ai_search_volume": asv},
    }


class Resp:
    def __init__(self, data, status=200):
        self._d, self.status_code = data, status

    def json(self):
        return self._d


def envelope(result, task_status=20000, cost=0.104):
    return {"version": "0.1", "status_code": 20000, "status_message": "Ok.", "cost": cost if task_status == 20000 else 0, "tasks_count": 1,
            "tasks": [{"id": "x", "status_code": task_status, "status_message": "Ok." if task_status == 20000 else "No Search Results.",
                       "cost": cost if task_status == 20000 else 0, "path": ["v3", "ai_optimization", "llm_mentions", "target_metrics", "live"],
                       "result": [{"total_count": 0, "offset": 0, "items_count": 0, "aggregated_metrics": result, "items": []}] if result is not None else None}]}


@pytest.fixture
def env(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"host": HOST})
        col("ve_cost_caps").delete_many({"host": HOST})
    wipe()
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "test")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "test")
    calls = []

    def fake_post(url, json=None, **kw):
        calls.append({"url": url, "body": json[0]})
        t = json[0]["target"][0]
        v = t.get("domain") or t.get("keyword")
        if v == "broken.example":
            return Resp(envelope(None, task_status=40102))
        return Resp(envelope(agg(100 if v in (HOST, "Mentions Co") else 25, 5000)))
    monkeypatch.setattr(dataforseo.httpx, "post", fake_post)
    yield calls
    wipe()


def prof(country="India", competitors=(), language_code="en"):
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "brand_name": "Mentions Co", "legal_name": "Mentions Co Pvt Ltd",
                                            "locations": [{"country": country, "cities": []}], "language_code": language_code,
                                            "competitors": list(competitors)})


def test_brand_and_competitors_written_with_documented_fields(env):
    prof(competitors=[{"name": "Rival One", "domain": "https://www.rival.example/"}, {"name": "Rival Two"}])
    out = llm_mentions.run(SITE, "job1")
    assert out["status"] == "ok" and out["written"] == 4 and out["brand_mentions"] == 100
    bodies = [c["body"] for c in env]
    assert all(c["url"].endswith("/ai_optimization/llm_mentions/target_metrics/live") for c in env)
    assert bodies[0]["target"] == [{"domain": HOST, "search_scope": ["any"]}]
    assert bodies[1]["target"] == [{"keyword": "Mentions Co", "search_scope": ["answer"], "match_type": "word_match"}]
    assert bodies[2]["target"][0]["domain"] == "rival.example"
    assert bodies[3]["target"][0]["keyword"] == "Rival Two"
    # India: ChatGPT mention data is US English only, so Google AI Overviews only.
    assert all(b["platform"] == "google" and b["location_name"] == "India" and b["language_code"] == "en" for b in bodies)
    docs = list(col("ve_llm_mentions").find({"site_id": SID}).sort("created_at", 1))
    d = docs[0]
    assert d["week_start"].replace(tzinfo=None) == week_start().replace(tzinfo=None)
    assert d["month_start"].replace(tzinfo=None) == month_start().replace(tzinfo=None)
    assert d["target"] == {"type": "domain", "value": HOST} and d["is_brand"] is True and d["platform"] == "google"
    assert d["mentions"] == 100 and d["ai_search_volume"] == 5000 and d["impressions"] is None and d["impressions_note"]
    assert d["top_sources"][0] == {"domain": "www.youtube.com", "mentions": 40, "ai_search_volume": 9000}
    assert d["raw_summary"]["total"] == {"mentions": 100, "ai_search_volume": 5000} and d["cost"] == 0.104 and d["created_at"]
    assert [x["is_brand"] for x in docs] == [True, True, False, False]
    assert docs[2]["competitor_name"] == "Rival One" and docs[3]["target"] == {"type": "keyword", "value": "Rival Two"}
    # Each call charged to the ledger through dataforseo.post().
    assert round(budget.get_budget(HOST)["spent"], 3) == round(4 * 0.104, 3)
    # Once per site per month: a later week of the same month reuses the stored docs.
    again = llm_mentions.run(SITE, "job2")
    assert again["written"] == 0 and again["cached"] is True and len(env) == 4
    from datetime import timedelta
    col("ve_llm_mentions").update_many({"site_id": SID}, {"$set": {"week_start": week_start() - timedelta(days=7)}})
    assert llm_mentions.run(SITE, "job3")["written"] == 0 and len(env) == 4
    # docs stored before month_start existed count by created_at
    col("ve_llm_mentions").update_many({"site_id": SID}, {"$unset": {"month_start": ""}})
    assert llm_mentions.run(SITE, "job4")["written"] == 0 and len(env) == 4


def test_us_english_asks_both_platforms(env):
    prof(country="United States")
    llm_mentions.run(SITE, "job1")
    assert "platform" not in env[0]["body"]
    d = col("ve_llm_mentions").find_one({"site_id": SID})
    assert d["platform"] == "google+chat_gpt"


def test_budget_short_skips_or_runs_part(env):
    prof(competitors=[{"name": "A", "domain": "a.example"}, {"name": "B", "domain": "b.example"}])
    col("ve_cost_caps").insert_one({"host": HOST, "provider": "dataforseo", "cost_cap_usd": 0.05})
    out = llm_mentions.run(SITE, "job1")
    assert out["status"] == "skipped" and "not enough" in out["note"] and not env
    assert col("ve_llm_mentions").count_documents({"site_id": SID}) == 0
    col("ve_cost_caps").update_one({"host": HOST}, {"$set": {"cost_cap_usd": 0.30}})
    out = llm_mentions.run(SITE, "job1")
    assert out["written"] == 2 and "2 of 4" in out["note"]


def test_error_and_missing_location(env):
    out = llm_mentions.run(SITE, "job1")  # no profile, no ranked-keyword location
    assert out["status"] == "skipped" and "no main location" in out["note"] and not env
    prof(competitors=[{"name": "Broken", "domain": "broken.example"}])
    out = llm_mentions.run(SITE, "job1")
    bad = col("ve_llm_mentions").find_one({"site_id": SID, "target.value": "broken.example"})
    assert bad["status"] == "error" and bad["mentions"] is None and "40102" in bad["note"]
    assert out["status"] == "ok" and out["errors"]


def test_parse_without_total_stays_none():
    p = llm_mentions.parse({"platform": [], "sources_domain": None})
    assert p["mentions"] is None and p["ai_search_volume"] is None and p["note"] and p["top_sources"] == []


def test_not_configured(monkeypatch):
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "")
    assert llm_mentions.run(SITE, "j")["status"] == "skipped"
