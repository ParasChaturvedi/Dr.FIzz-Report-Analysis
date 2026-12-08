"""Monthly Bing ranks (DataForSEO SERP API, Bing organic live regular): request body, documented
response shape, rank match, once a month through paid_cache, budget planning, errors.
HTTP is mocked; Mongo is the test database."""
import pytest

from dfve import bing_ranks, budget, config, dataforseo
from dfve.db import col

SID = "engine-test-bing-ranks"
HOST = "bingranks.example"
SITE = {"site_id": SID, "host": f"www.{HOST}", "status": "connected"}
COLS = ("ve_bing_ranks", "ve_keyword_sets", "ve_business_profiles", "ve_paid_cache")


class Resp:
    def __init__(self, data, status=200):
        self._d, self.status_code = data, status

    def json(self):
        return self._d


def serp(keyword, ours_at=None, n=20, task_status=20000, cost=0.006):
    """The documented live/regular envelope: result[0].items mixes organic, paid and related_searches."""
    items = [{"type": "paid", "rank_group": 1, "rank_absolute": 1, "url": "https://ad.example/", "domain": "ad.example"}]
    for g in range(1, n + 1):
        dom = f"www.{HOST}" if g == ours_at else f"site{g}.example"
        items.append({"type": "organic", "rank_group": g, "rank_absolute": g + 1, "page": 1 + (g - 1) // 10,
                      "url": f"https://{dom}/{keyword.replace(' ', '-')}/", "domain": dom, "title": f"T{g}"})
    items.append({"type": "related_searches", "rank_group": 1, "rank_absolute": n + 2, "items": ["x"]})
    ok = task_status == 20000
    return {"version": "0.1", "status_code": 20000, "status_message": "Ok.", "cost": cost if ok else 0, "tasks_count": 1,
            "tasks": [{"id": "t", "status_code": task_status, "status_message": "Ok." if ok else "No Search Results.", "cost": cost if ok else 0,
                       "path": ["v3", "serp", "bing", "organic", "live", "regular"],
                       "result": [{"keyword": keyword, "type": "organic", "se_domain": "bing.com", "check_url": "https://www.bing.com/search?q=x",
                                   "se_results_count": 1000, "items_count": len(items), "items": items}] if ok else None}]}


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
        body = json[0]
        calls.append({"url": url, "body": body})
        k = body["keyword"]
        if k == "broken keyword":
            return Resp(serp(k, task_status=40501))
        return Resp(serp(k, ours_at={"blue widgets": 3, "red widgets": 14}.get(k)))
    monkeypatch.setattr(dataforseo.httpx, "post", fake_post)
    yield calls
    wipe()


def kwset(keywords, locations=("India",), extra_loc=None):
    items = [{"keyword": k, "location": locations[0], "score": 10 - i} for i, k in enumerate(keywords)]
    if extra_loc:
        items += [{"keyword": "other place kw", "location": extra_loc, "score": 1}]
    col("ve_keyword_sets").insert_one({"site_id": SID, "version": 1, "locations": list(locations) + ([extra_loc] if extra_loc else []), "items": items})


def test_ranks_written_once_a_month(env):
    kwset(["blue widgets", "red widgets", "green widgets"], extra_loc="United States")
    out = bing_ranks.run(SITE, "job1")
    assert out["status"] == "ok" and out["written"] == 3 and out["fetched"] == 3 and out["location"] == "India"
    assert all(c["url"].endswith("/serp/bing/organic/live/regular") for c in env)
    b = env[0]["body"]
    assert b == {"keyword": "blue widgets", "location_name": "India", "language_code": "en", "depth": 30}
    assert "other place kw" not in [c["body"]["keyword"] for c in env]  # main location only
    docs = {d["keyword"]: d for d in col("ve_bing_ranks").find({"site_id": SID})}
    # rank = position among organic results (the ad is not counted)
    assert docs["blue widgets"]["rank"] == 3 and docs["blue widgets"]["rank_absolute"] == 4 and docs["blue widgets"]["found"] is True
    assert docs["blue widgets"]["url"].startswith(f"https://www.{HOST}/")
    assert docs["red widgets"]["rank"] == 14
    assert docs["green widgets"]["rank"] is None and docs["green widgets"]["found"] is False and docs["green widgets"]["status"] == "ok"
    d = docs["blue widgets"]
    assert d["month_start"] and d["fetched_at"] and d["location"] == "India" and d["source"] == "dataforseo_bing_organic"
    assert d["cost_usd"] == 0.006 and d["cached"] is False and d["top_domains"][0] == "site1.example"
    assert round(budget.get_budget(HOST)["spent"], 3) == 0.018
    # A later job of the same month pays nothing and rebuilds the docs from the cache.
    again = bing_ranks.run(SITE, "job2")
    assert again["fetched"] == 0 and again["written"] == 3 and len(env) == 3
    d2 = col("ve_bing_ranks").find_one({"site_id": SID, "keyword": "blue widgets"})
    assert d2["cached"] is True and d2["rank"] == 3 and col("ve_bing_ranks").count_documents({"site_id": SID}) == 3
    assert round(budget.get_budget(HOST)["spent"], 3) == 0.018


def test_budget_planning_skips_with_note(env):
    kwset(["blue widgets", "red widgets", "green widgets"])
    col("ve_cost_caps").insert_one({"host": HOST, "provider": "dataforseo", "cost_cap_usd": 0.013})
    out = bing_ranks.run(SITE, "job1")
    assert out["fetched"] == 2 and out["skipped"] == 1 and "not enough" in out["note"] and len(env) == 2
    col("ve_cost_caps").update_one({"host": HOST}, {"$set": {"cost_cap_usd": 0.0}})
    out = bing_ranks.run(SITE, "job2")  # cached ones still rebuild; the third is still skipped
    assert out["fetched"] == 0 and out["written"] == 2 and out["skipped"] == 1 and len(env) == 2


def test_error_is_stored_not_cached_and_retried(env):
    kwset(["broken keyword", "blue widgets"])
    out = bing_ranks.run(SITE, "job1")
    bad = col("ve_bing_ranks").find_one({"site_id": SID, "keyword": "broken keyword"})
    assert bad["status"] == "error" and bad["rank"] is None and "40501" in bad["error"]
    assert out["errors"] == 1 and "tried again" in out["note"]
    bing_ranks.run(SITE, "job2")
    assert [c["body"]["keyword"] for c in env].count("broken keyword") == 2
    assert [c["body"]["keyword"] for c in env].count("blue widgets") == 1


def test_cap_and_skips(env, monkeypatch):
    out = bing_ranks.run(SITE, "j")
    assert out["status"] == "skipped" and "no main location" in out["note"]
    kwset([f"kw {i}" for i in range(bing_ranks.MAX_KEYWORDS + 5)])
    out = bing_ranks.run(SITE, "j")
    assert out["keywords"] == bing_ranks.MAX_KEYWORDS and len(env) == bing_ranks.MAX_KEYWORDS and "first 20 of 25" in out["note"]
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "")
    assert bing_ranks.run(SITE, "j")["status"] == "skipped"


def test_find_rank_subdomain_and_lookalike():
    items = [{"rank_group": 1, "rank_absolute": 1, "domain": "notbingranks.example", "url": "u1"},
             {"rank_group": 2, "rank_absolute": 3, "domain": "blog.bingranks.example", "url": "u2"}]
    assert bing_ranks.find_rank(items, HOST) == {"rank": 2, "rank_absolute": 3, "url": "u2", "found": True}
