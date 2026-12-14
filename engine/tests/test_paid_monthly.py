"""Owner decision 2026-12-08: every paid call (DataForSEO, Claude) is made once per site per calendar
month and reused from the database for the rest of the month, labelled with its fetch date.
DataForSEO and Claude are always mocked; Mongo is the test database."""
import json
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from bson import ObjectId

from dfve import analyze, budget, config, copywriter, dataforseo, measure, narrative, paid_cache
from dfve.db import col

SID = "engine-test-paid-monthly"
COLS = ("plugin_sites", "plugin_inventory", "ve_crawls", "ve_crawl_pages", "ve_findings", "ve_recommendations", "ve_dfs_snapshots",
        "ve_paid_cache", "ve_weekly_reports", "ve_page_narratives", "ve_changes", "ve_keyword_sets", "ve_prompt_sets", "ve_prompts",
        "ve_platform_runs", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots")
DASH = re.compile("[\u2013\u2014]")
T0 = datetime(2027, 3, 2, 9, tzinfo=timezone.utc)  # a Tuesday early in March 2027


class Lease:
    def progress(self, *a, **k):
        pass


@pytest.fixture
def db():
    def wipe():
        for c in COLS:
            col(c).delete_many({"site_id": SID})
        col("ve_cost_ledger").delete_many({"site_id": SID})
    wipe()
    yield SID
    wipe()


def _clock(monkeypatch, t):
    """Every month and date the monthly cache reads come from t."""
    def ms(now=None):
        n = now or t
        return datetime(n.year, n.month, 1, tzinfo=timezone.utc)
    monkeypatch.setattr(budget, "month_start", ms)
    monkeypatch.setattr(paid_cache, "_now", lambda: t)
    monkeypatch.setattr(analyze, "_now", lambda: t)


def test_analyze_pays_once_a_month_and_labels_the_cache(db, fake_site, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "DATA_DIR", tmp_path)
    monkeypatch.setattr(config, "DATAFORSEO_LOGIN", "x")
    monkeypatch.setattr(config, "DATAFORSEO_PASSWORD", "y")
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "127.0.0.1", "site_url": fake_site + "/",
                                    "meta": {"timezone": "Asia/Kolkata", "locale": "en_IN"}, "last_inventory": {"sync_id": "s1"}})
    col("plugin_inventory").insert_one({"site_id": SID, "sync_id": "s1", "batch": 1, "items": [{"id": 42, "url": fake_site + "/b/", "type": "post"}]})
    dfs_calls, claude_calls = [], []

    def ranked(domain, loc, lang, **k):
        dfs_calls.append((loc, lang, k.get("limit")))
        return {"total_count": 1, "cost_usd": 0.044,
                "items": [{"keyword": "handmade widgets", "volume": 900, "difficulty": 20, "intent": "commercial", "position": 7,
                           "url": fake_site + "/b/", "serp_type": "organic", "cpc": None, "serp_features": None}]}

    def text(it):
        # Text that passes the deterministic checks (G05), so a written group is not asked again.
        if it.get("field") == "seo_title":
            return ((it.get("keyword") or "Handmade widgets") + " | Acme workshop tools for every home studio")[:60]
        if it.get("field") == "seo_description":
            return ("Handmade widgets for workshops and studios, built to last for decades and repaired for free "
                    "whenever they break, so you buy once.")
        return "A clear new opening for this page."

    def write(items):
        claude_calls.append([it["key"] for it in items])
        return {it["key"]: text(it) for it in items}, None
    monkeypatch.setattr(dataforseo, "ranked_keywords", ranked)
    monkeypatch.setattr(copywriter, "write", write)
    from dfve import jobs
    monkeypatch.setattr(jobs, "enqueue", lambda *a, **k: {"_id": ObjectId()})

    # Week 1 of March: the month's first analysis pays for ranked keywords and writes the copy.
    _clock(monkeypatch, T0)
    r1 = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {}}, Lease())
    assert len(dfs_calls) == 1 and len(claude_calls) == 1
    assert r1["dataforseo"]["cached"] is False and r1["dataforseo"]["fetched_at"] == T0 and r1["dataforseo"]["status"] == "ok"
    snap = col("ve_dfs_snapshots").find_one({"site_id": SID})
    assert snap["month_start"].month == 3 and snap["input_hash"]
    recs = list(col("ve_recommendations").find({"site_id": SID}))
    with_copy = [x for x in recs if x.get("copy") and x["status"] != "merged"]  # G05: merged-away docs keep status "merged"
    assert with_copy and all(x["copy_written_at"] and x["copy_month"].month == 3 for x in with_copy)
    # G05: one text per URL and field for titles and descriptions, shared by every rec there.
    items = len({(x["url"], x["copy_kind"]) for x in with_copy if x["copy_kind"] in copywriter.LIMITS}) + \
        sum(1 for x in with_copy if x["copy_kind"] not in copywriter.LIMITS)
    assert r1["copy"]["written_now"] == items and r1["copy"]["month"] == "2027-03"

    # A rec found later in the month whose text was never written waits for the monthly update (no call).
    late = next(x for x in with_copy if not x.get("members"))
    col("ve_recommendations").delete_one({"_id": late["_id"]})
    col("ve_paid_cache").delete_many({"site_id": SID, "kind": "claude_copy"})

    # Weeks 2 and 3: zero DataForSEO and zero Claude calls; the month's data is reused with its date.
    for wk in (7, 14):
        _clock(monkeypatch, T0 + timedelta(days=wk))
        r = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {}}, Lease())
        assert len(dfs_calls) == 1, "no DataForSEO call later in the month"
        assert len(claude_calls) == 1, "no Claude call later in the month"
        d = r["dataforseo"]
        # REF-05/06: the $0 cost is admin only (result.internal), never in the client part of the result.
        assert d["cached"] is True and d["fetched_at"] == T0 and "cost_usd" not in d and r["internal"]["dataforseo.cost_usd"] == 0
        assert "pulled 2027-03-02 (monthly)" in d["note"] and not DASH.search(d["note"])
        assert r["pages"] >= 4, "the free crawl still runs every week"
    assert col("ve_dfs_snapshots").count_documents({"site_id": SID}) == 1, "a cached pull adds no snapshot"
    again = col("ve_recommendations").find_one({"site_id": SID, "rule_id": late["rule_id"], "url": late["url"], "status": {"$ne": "merged"}})
    assert again["copy"] is None and "monthly update on 2027-04-01" in again["copy_note"]
    assert not DASH.search(again["copy_note"])

    # A changed location is a new input: it pays (counted against the cap) even in the same month.
    r = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {"location_name": "United Kingdom"}}, Lease())
    assert len(dfs_calls) == 2 and r["dataforseo"]["cached"] is False

    # First analysis of April: pulls again and writes the waiting copy.
    _clock(monkeypatch, T0 + timedelta(days=31))
    r4 = analyze.run({"_id": ObjectId(), "site_id": SID, "payload": {}}, Lease())
    assert len(dfs_calls) == 3 and r4["dataforseo"]["cached"] is False
    assert len(claude_calls) == 2 and claude_calls[1] == [f"r{again['_id']}"]
    done = col("ve_recommendations").find_one({"_id": again["_id"]})
    assert done["copy"] and done["copy_month"].month == 4 and done["copy_note"] is None and r4["copy"]["backfilled"] == 1


def _seed_report(week_start):
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": week_start, "created_at": week_start, "seo_score": 64,
                                         "geo_score": 20, "missing": []})
    col("ve_recommendations").insert_one({"site_id": SID, "status": "proposed", "url": "https://s.com/a/", "priority": 1,
                                          "family": "meta", "problem": "Title is 72 characters.", "fix": "Shorten it.",
                                          "created_at": week_start})
    return col("ve_weekly_reports").find_one({"site_id": SID, "week_start": week_start})


class Claude:
    def __init__(self):
        self.calls = 0
        self.messages = SimpleNamespace(create=self.create)

    def create(self, model, max_tokens, messages, system=None):
        self.calls += 1
        prompt = messages[0]["content"]
        if prompt.startswith("Facts"):
            data = {"summary": "The SEO score is shown above.", "changed": "This is the first report.", "actions": ["Shorten the title."]}
        else:
            keyed = json.loads(prompt.split("\n", 1)[1].split("\n\n")[0])
            data = {k: "This page has a long title. Shorten it first." for k in keyed}
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(data))],
                               usage=SimpleNamespace(input_tokens=2000, output_tokens=300))


def test_narrative_is_monthly_and_labelled(db, monkeypatch):
    cl = Claude()
    monkeypatch.setattr(copywriter, "client", lambda: (cl, None))
    w1 = datetime(2027, 3, 1)
    _clock(monkeypatch, T0)
    with paid_cache.claude_context(SID, "s.com", "job1"):
        res = narrative.build({"site_id": SID, "host": "s.com"}, _seed_report(w1))
    assert res["weekly"] is True and res["pages"] == 1 and cl.calls == 2
    # Claude spend is in the ledger as anthropic, outside the DataForSEO cap.
    led = list(col("ve_cost_ledger").find({"site_id": SID}))
    assert led and all(x["provider"] == "anthropic" and x["endpoint"].startswith(config.COPY_MODEL) for x in led)
    assert round(sum(x["usd"] for x in led), 6) == round(2 * (2000 * 4.0 + 300 * 20.0) / 1e6, 6)
    assert budget.get_budget("s.com")["spent"] == 0

    # Weeks 2 and 3 of March: no Claude call; the month's narrative is shown with its own date and source week.
    for d in (7, 14):
        _clock(monkeypatch, T0 + timedelta(days=d))
        ws = w1 + timedelta(days=d)
        col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": ws, "created_at": ws, "seo_score": 70, "geo_score": 25, "missing": []})
        res = narrative.build({"site_id": SID}, col("ve_weekly_reports").find_one({"site_id": SID, "week_start": ws}))
        assert cl.calls == 2 and res["weekly"] is False and res["weekly_cached"] is True and res["pages_cached"] == 1
        nar = col("ve_weekly_reports").find_one({"site_id": SID, "week_start": ws})["narrative"]
        assert nar["reused"] is True and nar["source_week_start"].replace(tzinfo=None) == w1 and nar["created_at"] and nar["month_start"].month == 3
    assert col("ve_page_narratives").count_documents({"site_id": SID}) == 1

    # April: written again.
    _clock(monkeypatch, T0 + timedelta(days=31))
    ws = datetime(2027, 4, 5)
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": ws, "created_at": ws, "seo_score": 71, "geo_score": 26, "missing": []})
    res = narrative.build({"site_id": SID}, col("ve_weekly_reports").find_one({"site_id": SID, "week_start": ws}))
    assert res["weekly"] is True and res["pages"] == 1 and cl.calls == 4
    assert col("ve_page_narratives").count_documents({"site_id": SID}) == 2


def test_rejected_narrative_is_not_paid_again_this_month(db, monkeypatch):
    class Bad(Claude):
        def create(self, model, max_tokens, messages, system=None):
            self.calls += 1
            data = {"summary": "The SEO score is 99.", "changed": "", "actions": []}
            return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(data))])
    cl = Bad()
    monkeypatch.setattr(copywriter, "client", lambda: (cl, None))
    monkeypatch.setattr(narrative, "page_facts", lambda site_id: [])
    _clock(monkeypatch, T0)
    doc = _seed_report(datetime(2027, 3, 1))
    assert narrative.build({"site_id": SID}, doc)["weekly"] is False and cl.calls == 1
    res = narrative.build({"site_id": SID}, doc)
    assert cl.calls == 1 and "monthly update on 2027-04-01" in res["notes"][0] and not DASH.search(res["notes"][0])


def test_weekly_report_labels_paid_data(db):
    at = datetime(2027, 3, 2, 9)
    col("ve_dfs_snapshots").insert_one({"site_id": SID, "kind": "ranked_keywords", "status": "ok", "created_at": at, "items": []})
    out = measure.paid_data_stamps(SID, {"metrics_fetched_at": at})
    assert out["ranked_keywords"]["month"] == "2027-03" and out["ranked_keywords"]["monthly"] is True
    assert out["keyword_metrics"]["fetched_at"] == at.replace(tzinfo=timezone.utc)


def test_paid_cache_never_stores_failed_calls(db):
    site = {"site_id": SID, "host": "s.com"}
    data, meta = paid_cache.get_or_fetch(site, "x", {"a": 1}, lambda: ("capped", None, None))
    assert meta["status"] == "capped" and not col("ve_paid_cache").find_one({"site_id": SID})
    n = [0]

    def fetch():
        n[0] += 1
        return "ok", {"v": 1}, 0.01
    data, meta = paid_cache.get_or_fetch(site, "x", {"a": 1}, fetch)
    data2, meta2 = paid_cache.get_or_fetch(site, "x", {"a": 1}, fetch)
    assert n[0] == 1 and data2 == {"v": 1} and meta2["cached"] is True and meta2["fetched_at"] and meta2["period"]


def test_paid_but_unreadable_copy_is_not_paid_again_this_month(db, monkeypatch):
    """A Claude answer that came back (so was paid) but could not be parsed uses up the month's copy run;
    a call that never ran (no key) does not."""
    _clock(monkeypatch, T0)
    monkeypatch.setattr(copywriter, "item_hash", lambda it: "h" + str(it["key"]))
    monkeypatch.setattr(copywriter, "item_kind", lambda it: "meta_title")
    want = [{"key": "0", "url": "https://s.com/a/"}]
    job = {"_id": ObjectId()}
    calls = []

    def no_key(items):
        calls.append("no_key")
        return {}, "Suggested text is off: no Anthropic API key on the engine."
    monkeypatch.setattr(copywriter, "write", no_key)
    analyze.monthly_copy(SID, "s.com", want, job, Lease())
    assert paid_cache.get(SID, "claude_copy_run", "month") is None, "no paid call, so the month's run is not used up"

    def unreadable(items):
        calls.append("paid")
        paid_cache.record_claude(SimpleNamespace(usage=None), config.COPY_MODEL, "copy")
        return {}, "Suggested text could not be written (JSONDecodeError). Recommendations are shown without it."
    monkeypatch.setattr(copywriter, "write", unreadable)
    analyze.monthly_copy(SID, "s.com", want, job, Lease())
    copy, at, deferred, info, note = analyze.monthly_copy(SID, "s.com", want, job, Lease())
    assert calls == ["no_key", "paid"], "the unreadable paid answer is not asked again this month"
    assert deferred == {"0"} and "monthly update on 2027-04-01" in note


def test_unreadable_weekly_narrative_is_not_paid_again_this_month(db, monkeypatch):
    class Garbled(Claude):
        def create(self, model, max_tokens, messages, system=None):
            self.calls += 1
            return SimpleNamespace(content=[SimpleNamespace(type="text", text="{not json at all}")])
    cl = Garbled()
    monkeypatch.setattr(copywriter, "client", lambda: (cl, None))
    monkeypatch.setattr(narrative, "page_facts", lambda site_id: [])
    _clock(monkeypatch, T0)
    doc = _seed_report(datetime(2027, 3, 1))
    narrative.build({"site_id": SID}, doc)
    narrative.build({"site_id": SID}, doc)
    assert cl.calls == 1


def test_page_narratives_keep_written_batches_when_a_later_call_fails(db, monkeypatch):
    """Batch 1 is written and kept; batch 2's call fails before any answer (not paid), so those pages are
    not marked as asked and a later job this month may write them."""
    class HalfDown(Claude):
        def create(self, model, max_tokens, messages, system=None):
            if self.calls >= 1:
                raise RuntimeError("credit out")
            return super().create(model, max_tokens, messages, system)
    cl = HalfDown()
    pages = [{"url": f"https://s.com/p{i}/", "open_recommendations": 1,
              "recommendations": [{"priority": 1, "area": "meta", "problem": "Title is long."}]} for i in range(narrative.PAGE_BATCH + 2)]
    monkeypatch.setattr(copywriter, "client", lambda: (cl, None))
    monkeypatch.setattr(narrative, "page_facts", lambda site_id: pages)
    monkeypatch.setattr(narrative, "weekly_facts", lambda site_id, doc: (_ for _ in ()).throw(RuntimeError("skip weekly")))
    _clock(monkeypatch, T0)
    col("ve_weekly_reports").insert_one({"site_id": SID, "week_start": datetime(2027, 3, 1), "narrative": {"month_start": datetime(2027, 3, 1),
                                         "text": "x", "created_at": T0}})
    res = narrative.build({"site_id": SID}, col("ve_weekly_reports").find_one({"site_id": SID}))
    assert res["pages"] == narrative.PAGE_BATCH
    assert col("ve_page_narratives").count_documents({"site_id": SID}) == narrative.PAGE_BATCH
    late = pages[-1]["url"]
    assert not paid_cache.get(SID, "claude_page_narrative", paid_cache.key_hash({"url": late}))
