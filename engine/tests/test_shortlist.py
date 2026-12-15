"""Block 3 shortlist tests. DataForSEO and Claude are mocked; Mongo is the test database."""
import hashlib
import json

import pytest

from dfve import budget, config, dataforseo, shortlist
from dfve.db import col

SID = "engine-test-sl"
HOST = "engine-test-sl.example"
SITE = {"site_id": SID, "host": HOST, "site_url": "https://engine-test-sl.example/", "status": "connected", "meta": {"site_name": "Acme"}}
COLS = ("ve_business_profiles", "ve_shortlist_weights", "ve_shortlist_overrides", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts")


@pytest.fixture
def env(monkeypatch):
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        for c in ("ve_cost_caps", "ve_cost_ledger"):
            col(c).delete_many({"host": HOST})
    wipe()
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "test")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "test")
    yield
    wipe()


def profile(countries=("India",), services=("SEO services", "link building")):
    col("ve_business_profiles").insert_one({"site_id": SID, "version": 1, "services": list(services), "brand_name": "Acme",
                                            "locations": [{"country": c, "cities": []} for c in countries], "language_code": "en"})


def kwd(keyword, volume=None, difficulty=None, intent=None, serp=None):
    return {"keyword": keyword, "keyword_info": {"search_volume": volume},
            "keyword_properties": {"keyword_difficulty": difficulty},
            "search_intent_info": {"main_intent": intent} if intent else None,
            "serp_info": {"serp_item_types": serp} if serp else None}


class FakeDfs:
    """Stands in for httpx.post to api.dataforseo.com; answers by endpoint."""

    def __init__(self, ideas=None, overview=None):
        self.ideas = ideas or []
        self.overview = overview or {}  # location -> {keyword: kwd(...)}
        self.calls = []

    def __call__(self, url, json=None, auth=None, timeout=None):
        task = json[0]
        endpoint = url.split("/v3/", 1)[1]
        self.calls.append((endpoint, task))
        if endpoint.endswith("keyword_ideas/live"):
            items = self.ideas
        elif endpoint.endswith("keyword_overview/live"):
            table = self.overview.get(task["location_name"], {})
            items = [table[k] for k in task["keywords"] if k in table]
        else:
            items = []
        body = {"status_code": 20000, "cost": 0.0123, "tasks": [{"status_code": 20000, "cost": 0.0123, "result": [{"items": items}]}]}

        class R:
            status_code = 200

            def json(self):
                return body
        return R()


def ranked(n):
    return [{"keyword": f"seo services plan {i}", "volume": 100 + i, "difficulty": 30, "intent": "commercial", "position": 8,
             "url": f"https://engine-test-sl.example/p{i}/"} for i in range(n)]


def test_top_up_to_30(env, monkeypatch):
    profile()
    ideas = ([kwd(f"seo services company idea {i}", 500 - i, 40, "commercial") for i in range(25)]
             + [kwd("acme seo services", 900), kwd("free seo services", 800), kwd("seo services jobs", 700),
                kwd("banana bread recipe", 5000), kwd("link building zero", 0), kwd("link building none", None)])
    fake = FakeDfs(ideas=ideas)
    monkeypatch.setattr(dataforseo.httpx, "post", fake)
    dfs = {"location_name": "India", "items": ranked(10)}
    out = shortlist.build_shortlist(SITE, dfs, None, ["acme"], None)
    kws = {i["keyword"] for i in out["items"]}
    assert len(kws) == 30 and out["shortlist_note"] is None
    assert not any(k in kws for k in ("acme seo services", "free seo services", "seo services jobs", "banana bread recipe", "link building zero"))
    idea_rows = [i for i in out["items"] if "keyword_ideas" in i["sources"]]
    assert len(idea_rows) == 20 and all(i["metrics_source"] == "dataforseo_overview" and i["volume"] > 0 for i in idea_rows)
    assert any(c[0].endswith("keyword_ideas/live") for c in fake.calls)
    # the charge went through the budget ledger
    assert col("ve_cost_ledger").count_documents({"host": HOST, "endpoint": "dataforseo_labs/google/keyword_ideas/live"}) == 1


def test_top_up_short_keeps_list_and_explains(env, monkeypatch):
    profile()
    monkeypatch.setattr(dataforseo.httpx, "post", FakeDfs(ideas=[kwd("link building packages", 300, 20, "transactional")]))
    out = shortlist.build_shortlist(SITE, {"location_name": "India", "items": ranked(5)}, None, ["acme"], None)
    assert len({i["keyword"] for i in out["items"]}) == 6
    assert "Only 6 keywords" in out["shortlist_note"] and "padded" in out["shortlist_note"]


def test_per_location_metrics_for_gsc_and_manual(env, monkeypatch):
    profile(countries=("India", "United Kingdom"))
    col("ve_shortlist_overrides").insert_one({"site_id": SID, "removed": [], "added": ["seo audit cost"]})
    monkeypatch.setattr(shortlist, "MIN_KEYWORDS", 1)  # no top-up in this test
    overview = {
        "India": {"seo consultant": kwd("seo consultant", 900, 35, "commercial", ["local_pack", "people_also_ask"]),
                  "seo audit cost": kwd("seo audit cost", 300, 20, "transactional")},
        "United Kingdom": {"seo services plan 0": kwd("seo services plan 0", 40, 50, "commercial", ["organic"]),
                           "seo consultant": kwd("seo consultant", 1200, 45, "commercial"),
                           "seo audit cost": kwd("seo audit cost", 150, 25, "transactional")},
    }
    fake = FakeDfs(overview=overview)
    monkeypatch.setattr(dataforseo.httpx, "post", fake)
    gsc = {"top_queries": [{"query": "SEO consultant", "impressions": 400, "position": 12, "page": "https://engine-test-sl.example/c/"}]}
    out = shortlist.build_shortlist(SITE, {"location_name": "India", "items": ranked(1)}, gsc, ["acme"], None)
    rows = {(i["keyword"], i["location"]): i for i in out["items"]}
    assert len(rows) == 6 and out["locations"] == ["India", "United Kingdom"]
    gin, guk = rows[("seo consultant", "India")], rows[("seo consultant", "United Kingdom")]
    assert gin["volume"] == 900 and gin["serp_features"] == ["local_pack", "people_also_ask"] and gin["metrics_source"] == "dataforseo_overview"
    assert guk["volume"] == 1200 and guk["position"] is None and gin["position"] == 12
    assert rows[("seo audit cost", "United Kingdom")]["intent"] == "transactional"
    # ranked metrics belong to India only; the UK row gets its own overview numbers
    assert rows[("seo services plan 0", "India")]["volume"] == 100 and rows[("seo services plan 0", "India")]["metrics_source"] == "dataforseo_ranked"
    assert rows[("seo services plan 0", "United Kingdom")]["volume"] == 40
    ov_calls = [c for c in fake.calls if c[0].endswith("keyword_overview/live")]
    assert [c[1]["location_name"] for c in ov_calls] == ["India", "United Kingdom"]  # one batched call per location
    assert all(len(c[1]["keywords"]) <= 700 for c in ov_calls)


def test_metrics_capped_stay_null(env, monkeypatch):
    profile()
    monkeypatch.setattr(shortlist, "MIN_KEYWORDS", 1)
    col("ve_cost_caps").insert_one({"host": HOST, "provider": "dataforseo", "cost_cap_usd": 0})
    fake = FakeDfs()
    monkeypatch.setattr(dataforseo.httpx, "post", fake)
    gsc = {"top_queries": [{"query": "seo consultant", "impressions": 400, "position": 12}]}
    out = shortlist.build_shortlist(SITE, {"location_name": "India", "items": []}, gsc, ["acme"], None)
    row = out["items"][0]
    assert row["volume"] is None and row["metrics_source"] == "gsc_only" and "limit" in row["metrics_note"]
    assert not fake.calls and any("not looked up" in n for n in out["notes"])


def test_weighted_scoring_and_new_version_on_weight_change(env, monkeypatch):
    profile()
    monkeypatch.setattr(shortlist, "MIN_KEYWORDS", 1)
    monkeypatch.setattr(dataforseo.httpx, "post", FakeDfs())
    dfs = {"location_name": "India", "items": [
        {"keyword": "seo services pricing", "volume": 50, "difficulty": 10, "intent": "transactional", "position": 6},
        {"keyword": "what is marketing", "volume": 50000, "difficulty": 90, "intent": "informational", "position": 2},
    ]}
    out = shortlist.build_shortlist(SITE, dfs, None, [], None)
    assert out["weights_version"] is None and out["items"][0]["keyword"] == "seo services pricing"
    kw1 = shortlist.save_keyword_set(SID, out["items"], out["locations"], out["weights"], out["weights_version"])
    col("ve_shortlist_weights").insert_one({"site_id": SID, "version": 1, "weights": {"relevance": 0, "volume": 1, "winnability": 0, "intent": 0}})
    out2 = shortlist.build_shortlist(SITE, dfs, None, [], None)
    assert out2["weights_version"] == 1 and out2["items"][0]["keyword"] == "what is marketing"
    for it in out2["items"]:
        p = it["score_parts"]
        assert it["score"] == round(sum(out2["weights"][k] * (p[k] or 0) for k in p), 4)
    top = out2["items"][0]["score_parts"]
    assert top["volume"] == 1.0 and top["relevance"] == 0.2  # relevance from services, not from having a URL
    assert out2["items"][1]["score_parts"]["relevance"] == 1.0
    # same keywords, new weights: still a new version
    col("ve_shortlist_weights").insert_one({"site_id": SID, "version": 2, "weights": {"relevance": 2, "volume": 1, "winnability": 1, "intent": 0}})
    out3 = shortlist.build_shortlist(SITE, dfs, None, [], None)
    assert abs(sum(out3["weights"].values()) - 1) < 1e-3
    kw3 = shortlist.save_keyword_set(SID, out3["items"], out3["locations"], out3["weights"], out3["weights_version"])
    assert kw3["version"] == kw1["version"] + 1 and kw3["weights_version"] == 2
    assert shortlist.save_keyword_set(SID, out3["items"], out3["locations"], out3["weights"], 2)["version"] == kw3["version"]


def test_rename_override(env, monkeypatch):
    col("ve_shortlist_overrides").insert_one({"site_id": SID, "removed": ["seo tips"], "added": ["link building uk"],
                                              "edits": {"seo audit": "Technical SEO audit", "link building uk": "link building packages uk"}})
    items = [{"keyword": "seo audit", "volume": 100, "difficulty": 20, "intent": "commercial", "position": 5, "url": "https://x/a/",
              "metrics_source": "dataforseo_ranked", "sources": ["dataforseo"]},
             {"keyword": "seo tips", "volume": 10, "metrics_source": "dataforseo_ranked", "sources": ["dataforseo"]}]
    out = shortlist.apply_overrides(SID, items, None)
    by = {i["keyword"]: i for i in out}
    assert set(by) == {"technical seo audit", "link building packages uk"}
    r = by["technical seo audit"]
    assert r["renamed_from"] == "seo audit" and r["url"] == "https://x/a/" and r["volume"] is None and r["metrics_source"] == "manual" and r["source"] == "edited" and r["edited_from"] == "seo audit"


def claude_rows(texts, campaign="Citation Commercial", **extra):
    return [{"campaign": campaign, "prompt": t, "source_query": f"q{i}", "target_url": None, **extra} for i, t in enumerate(texts)]


def test_prompt_id_dedupe_fanout_and_follow_up(env, monkeypatch):
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test")
    first = (claude_rows([f"Which firm should a small shop hire for search work, case {i}?" for i in range(20)])
             + [{"campaign": "Mentions", "prompt": "Which firm should a small shop hire for search work, case 3!", "source_query": "q3"},
                {"campaign": "Mentions", "prompt": "Is Acme any good for audits?", "source_query": "q"},
                {"campaign": "Other", "prompt": "A prompt in an unknown campaign here", "source_query": "q"},
                {"campaign": "Mentions", "prompt": "Best free tools for site audits in 2026", "source_query": "q"},
                {"campaign": "Citation Information", "prompt": "And how long does case 0 work take to show results?",
                 "source_query": "q0", "fanout": True}])
    second = claude_rows([f"How do I compare search consultants for option {i}?" for i in range(15)], campaign="Citation Information")
    calls = []

    def fake(messages):
        calls.append(messages)
        return json.dumps(first if len(calls) == 1 else second)
    monkeypatch.setattr(shortlist, "_claude", fake)
    kw_set = {"items": [{"keyword": "seo audit", "location": "India"}, {"keyword": "seo audit", "location": "United Kingdom"}]}
    prompts, why = shortlist.build_prompts(SITE, kw_set, None, ["acme"])
    assert why is None and len(calls) == 2 and 30 <= len(prompts) <= 50
    assert len(calls[1]) == 3 and calls[1][1]["role"] == "assistant"  # follow-up asks for the missing count in the same chat
    assert "prompt-set-architect" in calls[0][0]["content"] and "fan-out" in calls[0][0]["content"].lower()
    assert len({p["unique_prompt"] for p in prompts}) == len(prompts) == 36
    for p in prompts:
        assert p["prompt_id"] == "p_" + hashlib.sha1(p["prompt"].lower().encode()).hexdigest()[:10]
        assert "acme" not in p["prompt"].lower() and "free" not in p["prompt"].lower()
    fan = [p for p in prompts if p["fanout"]]
    assert len(fan) == 1 and fan[0]["parent_source_query"] == "q0" and fan[0]["parent_prompt_id"] == prompts[0]["prompt_id"]
    # the same text always gets the same id
    assert shortlist.prompt_id_for(prompts[0]["prompt"]) == prompts[0]["prompt_id"]
    saved = shortlist.save_prompt_set(SID, prompts, 1)
    assert saved["count"] == 36
    stored = list(col("ve_prompts").find({"site_id": SID}))
    assert {s["prompt_id"] for s in stored} == {p["prompt_id"] for p in prompts}


def test_too_few_prompts_not_saved(env, monkeypatch):
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test")
    monkeypatch.setattr(shortlist, "_claude", lambda messages: json.dumps(claude_rows([f"How should I pick a search firm, variant {i}?" for i in range(12)])))
    prompts, why = shortlist.build_prompts(SITE, {"items": [{"keyword": "seo audit"}]}, None, [])
    assert len(prompts) == 12 and "only 12" in why
    assert shortlist.save_prompt_set(SID, prompts, 1) is None
    assert col("ve_prompt_sets").count_documents({"site_id": SID}) == 0


def test_relevance_and_winnability_parts():
    svc = ["SEO services", "Link building"]
    assert shortlist.relevance("seo agency in mumbai", svc) == 1.0
    assert shortlist.relevance("link builders india", svc) == 1.0
    assert shortlist.relevance("building contractors", svc) == 0.5
    assert shortlist.relevance("banana bread", svc) == 0.2
    assert shortlist.relevance("anything", []) is None
    assert shortlist.winnability(8, None) == 1.0 and shortlist.winnability(2, None) == 0.5
    assert shortlist.winnability(None, 20) == 0.8 and shortlist.winnability(None, None) is None
    assert budget  # imported for the ledger checks above


# ---------------- monthly paid calls (owner decision 2026-12-08) ----------------

def test_keyword_ideas_and_overview_are_pulled_once_a_month(env, monkeypatch):
    """Second and third weekly shortlist builds in the same month make no DataForSEO call; the month's
    cached ideas and metrics (with their fetch date) are reused, and next month pulls again."""
    from datetime import datetime, timedelta, timezone
    from dfve import paid_cache
    profile()
    t0 = datetime(2027, 3, 2, 9, tzinfo=timezone.utc)
    monkeypatch.setattr(paid_cache, "_now", lambda: t0)
    ideas = [kwd(f"seo services company idea {i}", 500 - i, 40, "commercial") for i in range(25)]
    overview = {"India": {"seo consultant": kwd("seo consultant", 900, 30, "commercial")}}
    fake = FakeDfs(ideas=ideas, overview=overview)
    monkeypatch.setattr(dataforseo.httpx, "post", fake)
    gsc = {"top_queries": [{"query": "seo consultant", "impressions": 400, "position": 12},
                           {"query": "seo services unknown term", "impressions": 50, "position": 30}]}
    dfs = {"location_name": "India", "items": ranked(4), "created_at": t0 - timedelta(hours=1)}
    first = shortlist.build_shortlist(SITE, dfs, gsc, ["acme"], None)
    n = len(fake.calls)
    assert any(c[0].endswith("keyword_ideas/live") for c in fake.calls) and any(c[0].endswith("keyword_overview/live") for c in fake.calls)
    row = next(i for i in first["items"] if i["keyword"] == "seo consultant")
    assert row["volume"] == 900 and row["metrics_fetched_at"] == t0
    assert all(i.get("metrics_fetched_at") for i in first["items"] if i.get("metrics_source") == "dataforseo_ranked")
    unknown = next(i for i in first["items"] if i["keyword"] == "seo services unknown term")
    assert "no keyword data" in unknown["metrics_note"] and "monthly" in unknown["metrics_note"]
    for wk in (7, 14):  # the second and third weekly runs of the month
        monkeypatch.setattr(paid_cache, "_now", lambda wk=wk: t0 + timedelta(days=wk))
        again = shortlist.build_shortlist(SITE, dfs, gsc, ["acme"], None)
        assert len(fake.calls) == n, "no DataForSEO call later in the same month"
        assert {i["keyword"] for i in again["items"]} == {i["keyword"] for i in first["items"]}
        r2 = next(i for i in again["items"] if i["keyword"] == "seo consultant")
        assert r2["volume"] == 900 and r2["metrics_fetched_at"] == t0, "cached metrics keep their fetch date"
    kw = shortlist.save_keyword_set(SID, again["items"], again["locations"])
    assert kw["metrics_fetched_at"] and kw["metrics_month"] == "2027-03"
    # A keyword added mid-month is the only one asked (the month's answers are reused for the rest).
    gsc2 = {"top_queries": gsc["top_queries"] + [{"query": "seo audit price", "impressions": 30, "position": 15}]}
    shortlist.build_shortlist(SITE, dfs, gsc2, ["acme"], None)
    asked = [c[1]["keywords"] for c in fake.calls[n:] if c[0].endswith("keyword_overview/live")]
    assert asked == [["seo audit price"]] and not any(c[0].endswith("keyword_ideas/live") for c in fake.calls[n:])
    # Next month: pulled again.
    monkeypatch.setattr(paid_cache, "_now", lambda: t0 + timedelta(days=31))
    m = len(fake.calls)
    shortlist.build_shortlist(SITE, dfs, gsc, ["acme"], None)
    assert any(c[0].endswith("keyword_ideas/live") for c in fake.calls[m:]) and any(c[0].endswith("keyword_overview/live") for c in fake.calls[m:])


def test_prompt_set_attempt_is_monthly(env, monkeypatch):
    """A short prompt set costs one attempt a month; an API failure (nothing paid) does not use it up."""
    from dfve import paid_cache
    from types import SimpleNamespace
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "test")
    calls = []

    class Client:
        def __init__(self, api_key=None):
            self.messages = SimpleNamespace(create=self.create)

        def create(self, **kw):
            calls.append(kw)
            if fail[0]:
                raise RuntimeError("credit out")
            return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(
                [{"campaign": "Mentions", "prompt": "best seo agency for small shops in pune", "fanout": False}]))],
                usage=SimpleNamespace(input_tokens=1000, output_tokens=500))
    import sys
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(Anthropic=Client))
    kw_set = {"version": 1, "items": [{"keyword": "seo audit"}]}
    fail = [True]
    prompts, why = shortlist.build_prompts_monthly(SITE, kw_set, None, [], None)
    assert not prompts and "could not write it" in why and len(calls) == 1
    assert not paid_cache.get(SID, "claude_prompt_set", "month"), "a failed call is not a paid attempt"
    fail[0] = False
    prompts, why = shortlist.build_prompts_monthly(SITE, kw_set, None, [], None)
    assert len(prompts) < shortlist.MIN_PROMPTS and len(calls) == 3  # first call plus the follow-up
    n = len(calls)
    prompts, why = shortlist.build_prompts_monthly(SITE, kw_set, None, [], None)
    assert len(calls) == n and not prompts and "monthly update on" in why and "—" not in why


def test_prompt_set_uses_full_architect_bundle(monkeypatch):
    from dfve import shortlist
    b = shortlist.architect_bundle()
    assert len(b) > 40000 and "===== FILE: SKILL.md =====" in b
    sysb = shortlist.architect_system()
    assert sysb and sysb[0]["cache_control"] == {"type": "ephemeral"} and b in sysb[0]["text"]
    seen = {}

    class _Msg:
        content = []

    def fake_create(client, kind, **kw):
        seen.update(kw)
        return _Msg()
    monkeypatch.setattr(shortlist.config, "ANTHROPIC_API_KEY", "x", raising=False)
    import dfve.paid_cache as pc
    monkeypatch.setattr(pc, "claude_create", fake_create)
    shortlist._claude([{"role": "user", "content": "hi"}])
    assert seen["system"][0]["text"].endswith(b)
