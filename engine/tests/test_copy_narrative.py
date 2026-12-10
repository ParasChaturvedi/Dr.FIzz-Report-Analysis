"""Skills-backed copy (5.11), FAQ wording (5.12) and the narrative layer (5.14). Claude is always mocked."""
import json
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from dfve import config, copywriter, measure, narrative, ruleset
from dfve.db import col
from dfve.llm_runs import week_start

SID = "engine-test-copy-narrative"
COLS = ("plugin_sites", "ve_paid_cache", "ve_weekly_reports", "ve_recommendations", "ve_page_narratives", "ve_changes", "ve_crawls", "ve_findings",
        "ve_keyword_sets", "ve_prompt_sets", "ve_prompts", "ve_platform_runs", "ve_gsc_snapshots", "ve_bing_snapshots", "ve_ga4_snapshots")
DASH = re.compile("[\u2013\u2014]")
SKILLS = ("seo-geo-serp-gap-analyst", "seo-geo-citation-reverse-engineer", "seo-geo-content-writer-expert",
          "seo-geo-linking-expert", "seo-geo-content-evaluator")


class FakeClient:
    """Answers like the Anthropic client. writer(prompt, system) and reviewer(prompt) return the JSON dict to send back."""

    def __init__(self, writer=None, reviewer=None, narrator=None, fail_review=False):
        self.calls = []
        self.writer, self.reviewer, self.narrator, self.fail_review = writer, reviewer, narrator, fail_review
        self.messages = SimpleNamespace(create=self._create)

    def _create(self, model, max_tokens, messages, system=None):
        prompt = messages[0]["content"]
        sys_text = system[0]["text"] if system else ""
        self.calls.append({"prompt": prompt, "system": sys_text, "model": model})
        if prompt.startswith("Review each draft"):
            if self.fail_review:
                raise RuntimeError("review down")
            data = self.reviewer(prompt) if self.reviewer else {}
        elif "SEO and GEO (AI search) weekly report" in sys_text:
            data = self.narrator(prompt)
        else:
            data = self.writer(prompt, sys_text)
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(data))])


def _items(prompt):
    return [json.loads(l) for l in prompt.split("\n") if l.startswith("{")]


@pytest.fixture
def db():
    for c in COLS:
        col(c).delete_many({"site_id": SID})
    yield SID
    for c in COLS:
        col(c).delete_many({"site_id": SID})


# ---------------- skills ----------------

def test_skill_bundles_are_pinned_small_and_dash_free():
    for name in SKILLS:
        text = copywriter.skill(name)
        assert text and len(text.encode()) < 6144, name
        assert not DASH.search(text), name
        assert "em dash" in text.lower(), "every bundle repeats the dash rule"
    w = copywriter.skill("seo-geo-content-writer-expert")
    assert "7 May 2026" in w and "Never claim an FAQ" in w
    assert "candidate list" in copywriter.skill("seo-geo-linking-expert")
    # Each kind of copy uses its skills as the system prompt.
    assert "seo-geo-linking-expert" in copywriter.KIND_SKILLS["anchors"]
    assert "seo-geo-serp-gap-analyst" in copywriter.KIND_SKILLS["answer_first"]


def test_faq_wording_no_rich_result_promise():
    raw = ruleset.path().read_text(encoding="utf-8")
    rs = ruleset.load(force=True)
    fix = rs["signals"]["rules"]["geo.faq_schema_missing"]["fix"]
    assert "7 May 2026" in fix and "AI extraction" in fix
    assert "rich result" in rs["signals"]["rules"]["gsc.question_gap"]["fix"]
    assert not DASH.search(raw)
    assert "add FAQ and Organization schema" not in raw


# ---------------- deterministic gate ----------------

def test_post_checks():
    assert copywriter.no_dashes("Fees \u2014 fixed, 4\u201320 days") == "Fees, fixed, 4 to 20 days"
    assert copywriter.invented_numbers("From 120 pounds [add your price]", "price list") == {"120"}
    assert copywriter.invented_numbers("Open 7 days, since 2019", "open 7 days since 2019") == set()
    it = {"key": "1", "field": "seo_title", "url": "https://s.com/p/", "title": "Payroll", "keyword": "payroll services"}
    assert copywriter.check(it, "Payroll services for small firms and startups - Acme Ltd")[0] == "Payroll services for small firms and startups | Acme Ltd"
    v, why = copywriter.check(it, "Acme Ltd accounting firm offering payroll services")
    assert v is None and "keyword" in why
    v, why = copywriter.check(it, "Payroll services from 99 pounds a month | Acme Ltd UK")
    assert v is None and "99" in why, "a number not in the page data is rejected"
    assert copywriter.check(it, "Payroll services")[0] is None, "too short"
    th = ruleset.load()["crawl"]["thresholds"]
    assert copywriter.limits("seo_title") == (th["title_min"], th["title_max"]), "copy limits follow the ruleset"

    af = {"key": "2", "kind": "answer_first", "url": "https://s.com/p/", "keyword": "how much does payroll outsourcing cost",
          "evidence": '{"word_count": 900}'}
    long = "Payroll outsourcing cost depends on headcount and pay frequency, so ask for a quote [add your price range]. " + "word " * 120
    v, _ = copywriter.check(af, {"text": long})
    assert v and len(v.split()) <= 100 and v.startswith("Payroll outsourcing")
    assert copywriter.check(af, {"text": "We are a friendly team who love helping people every single day with lots of things. " * 2})[0] is None
    assert copywriter.check(af, {"text": "Payroll outsourcing costs 45 pounds per employee. " + "word " * 30})[0] is None

    faq = {"key": "3", "kind": "faq", "url": "https://s.com/p/", "questions": ["What is payroll?"]}
    good = {"q": "What is payroll outsourcing?", "a": "Payroll outsourcing means a provider runs your pay runs, payslips and filings for you, so your team does not have to."}
    rich = {"q": "Why add FAQ schema?", "a": "FAQ schema gives your page rich results in Google and extra space on the results page for every search."}
    v, _ = copywriter.check(faq, {"items": [good, rich, dict(good, q="Who runs payroll outsourcing?")]})
    assert len(v) == 2 and all("rich" not in r["a"] for r in v)
    assert copywriter.check(faq, {"items": [good]})[0] is None, "one usable question is not a block"

    an = {"key": "4", "kind": "anchors", "url": "https://s.com/p/", "candidates": [{"url": "https://s.com/payroll/", "title": "Payroll"},
                                                                                {"url": "https://s.com/vat/", "title": "VAT"}]}
    v, _ = copywriter.check(an, {"links": [{"anchor": "payroll services for small firms", "target": "https://s.com/payroll/"},
                                           {"anchor": "click here", "target": "https://s.com/vat/"},
                                           {"anchor": "made up page", "target": "https://s.com/invented/"},
                                           {"anchor": "itself", "target": "https://s.com/p/"}]})
    assert v == [{"anchor": "payroll services for small firms", "source": "https://s.com/p/", "target": "https://s.com/payroll/", "reason": ""}]
    inbound = {**an, "direction": "inbound"}
    v, _ = copywriter.check(inbound, {"links": [{"source": "https://s.com/vat/", "anchor": "payroll for small firms"},
                                                {"source": "https://s.com/nowhere/", "anchor": "payroll for small firms"}]})
    assert v == [{"anchor": "payroll for small firms", "source": "https://s.com/vat/", "target": "https://s.com/p/", "reason": ""}]


def test_build_item_kinds_and_real_link_targets():
    pages = [{"url": "https://s.com/p/", "final_url": "https://s.com/p/", "status": 200, "word_count": 500, "title": "P", "h1": ["P"]},
             {"url": "https://s.com/old/", "final_url": "https://s.com/payroll/", "status": 200, "word_count": 800, "title": "Payroll", "h1": ["Payroll"]},
             {"url": "https://s.com/gone/", "status": 404}]
    page = pages[0]
    base = {"url": "https://s.com/p/", "problem": "x", "fix": "y", "evidence": {"metrics": {}}, "apply_field": None}
    assert copywriter.build_item("0", {**base, "rule_id": "h1.missing"}, page, pages) is None, "most findings need no copy"
    t = copywriter.build_item("0", {**base, "rule_id": "title.too_long", "apply_field": "seo_title"}, page, pages)
    assert t["field"] == "seo_title" and "kind" not in t, "title items keep their old shape"
    f = copywriter.build_item("1", {**base, "rule_id": "geo.faq_schema_missing", "evidence": {"metrics": {"questions": ["What is X?", "How?"]}}}, page, pages)
    assert f["kind"] == "faq" and f["questions"] == ["What is X?", "How?"]
    q = copywriter.build_item("2", {**base, "rule_id": "gsc.question_gap", "evidence": {"metrics": {"keyword": "what is payroll"}}}, page, pages)
    assert q["kind"] == "faq" and q["questions"][0] == "what is payroll"
    a = copywriter.build_item("3", {**base, "rule_id": "answer_first.no_answer", "query": "payroll cost"}, page, pages)
    assert a["kind"] == "answer_first" and a["keyword"] == "payroll cost"
    l = copywriter.build_item("4", {**base, "rule_id": "linking.more_links", "evidence": {"metrics": {"money_page": "https://s.com/old/"}}}, page, pages)
    assert l["direction"] == "outbound"
    assert [c["url"] for c in l["candidates"]] == ["https://s.com/payroll/"], "final URL, no redirect, no 404, not the page itself"
    i = copywriter.build_item("6", {**base, "rule_id": "internal_links.orphan_money_page",
                                    "evidence": {"metrics": {"suggested_sources": ["https://s.com/old/", "https://s.com/gone/", "https://s.com/p/"]}}}, page, pages)
    assert i["direction"] == "inbound" and [c["url"] for c in i["candidates"]] == ["https://s.com/payroll/"], "only real named sources"
    assert copywriter.build_item("5", {**base, "rule_id": "internal_links.orphan_money_page"}, page, pages) is None, "no named source: no copy"
    assert copywriter.build_item("7", {**base, "rule_id": "internal_links.via_redirect"}, page, pages) is None
    lead = copywriter.build_item("8", {**base, "rule_id": "answer_first.no_direct_answer"}, {**page, "main_lead": "We run payroll."}, pages)
    assert lead["opening_text"] == "We run payroll." and "We run payroll." in copywriter.source_text(lead)
    many = [dict(t, key=str(i)) for i in range(copywriter.MAX_META + 10)] + [dict(a, key=f"a{i}") for i in range(copywriter.MAX_LONG + 10)]
    sel = copywriter.select(many)
    assert sum(1 for x in sel if x.get("field")) == copywriter.MAX_META and sum(1 for x in sel if x.get("kind")) == copywriter.MAX_LONG


# ---------------- write() with a mocked Claude ----------------

def _writer(prompt, system):
    out = {}
    for it in _items(prompt):
        if it.get("write") == "SEO title":
            out[it["key"]] = "Payroll services for small firms and startups \u2014 Acme Ltd" if it["key"] == "t1" else "Payroll services that win 5 awards every year | Acme Ltd"
        elif it.get("write") == "answer-first opening paragraph":
            out[it["key"]] = {"text": "Payroll outsourcing cost depends on headcount and how often you pay staff \u2013 ask us for a quote [add your price range]. "
                                      "We run pay runs, payslips and filings for you."}
        elif it.get("write") == "FAQ block for AI extraction":
            out[it["key"]] = {"items": [{"q": "What is payroll outsourcing?", "a": "A provider runs your pay runs, payslips and filings so your own team does not have to."},
                                        {"q": "Who is it for?", "a": "Small firms that want payroll done on time without hiring a payroll specialist in house."}]}
        elif it.get("link_target"):
            out[it["key"]] = {"links": [{"source": it["source_candidates"][0]["url"], "anchor": "payroll for small firms", "reason": "service"}]}
        else:
            out[it["key"]] = {"links": [{"anchor": "payroll services for small firms", "target": it["candidates"][0]["url"], "reason": "service"}]}
    return out


def test_write_uses_skills_post_checks_and_review_pass(monkeypatch):
    fc = FakeClient(writer=_writer, reviewer=lambda p: {it["key"]: ({"pass": False, "score": 40, "issues": ["filler"]} if it["kind"] == "faq"
                                                                    else {"pass": True, "score": 88, "issues": []}) for it in _items(p)})
    monkeypatch.setattr(copywriter, "client", lambda: (fc, None))
    items = [
        {"key": "t1", "field": "seo_title", "url": "https://s.com/p/", "title": "Payroll", "keyword": "payroll services"},
        {"key": "t2", "field": "seo_title", "url": "https://s.com/p/", "title": "Payroll", "keyword": "payroll services"},
        {"key": "a1", "kind": "answer_first", "url": "https://s.com/p/", "keyword": "payroll outsourcing cost"},
        {"key": "f1", "kind": "faq", "url": "https://s.com/p/", "questions": ["What is payroll outsourcing?"]},
        {"key": "l1", "kind": "anchors", "url": "https://s.com/p/", "candidates": [{"url": "https://s.com/payroll/", "title": "Payroll"}]},
        {"key": "l2", "kind": "anchors", "direction": "inbound", "url": "https://s.com/payroll/", "candidates": [{"url": "https://s.com/blog/", "title": "Blog"}]},
    ]
    out, note = copywriter.write(items)
    assert note is None
    assert out["t1"] == "Payroll services for small firms and startups, Acme Ltd", "dash rewritten"
    assert "t2" not in out, "invented number (5 awards) rejected before review"
    assert "f1" not in out, "the evaluator rejected the FAQ draft"
    assert out["a1"].startswith("Payroll outsourcing cost") and not DASH.search(out["a1"]) and "[add your price range]" in out["a1"]
    assert out["l1"] == 'On https://s.com/p/, link to https://s.com/payroll/ with the anchor text "payroll services for small firms" (service)'
    assert out["l2"] == 'On https://s.com/blog/, link to https://s.com/payroll/ with the anchor text "payroll for small firms" (service)'
    writes = [c for c in fc.calls if not c["prompt"].startswith("Review")]
    reviews = [c for c in fc.calls if c["prompt"].startswith("Review")]
    assert any("seo-geo-linking-expert" in c["system"] for c in writes)
    assert any("seo-geo-serp-gap-analyst" in c["system"] for c in writes)
    assert reviews and all("seo-geo-content-evaluator" in c["system"] for c in reviews)
    assert all(c["model"] == config.COPY_MODEL for c in fc.calls)
    assert all("_source" not in it for it in items)


def test_write_without_key_or_review(monkeypatch):
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    out, note = copywriter.write([{"key": "x", "field": "seo_title", "url": "u"}])
    assert out == {} and "no Anthropic API key" in note
    fc = FakeClient(writer=_writer, fail_review=True)
    monkeypatch.setattr(copywriter, "client", lambda: (fc, None))
    out, note = copywriter.write([{"key": "t1", "field": "seo_title", "url": "https://s.com/p/", "keyword": "payroll services"}])
    assert out == {"t1": "Payroll services for small firms and startups, Acme Ltd"} and "review pass did not run" in note


# ---------------- narrative ----------------

def _seed(db_sid):
    ws = week_start()
    prev = ws - timedelta(days=7)
    col("ve_weekly_reports").insert_many([
        {"site_id": db_sid, "week_start": prev, "created_at": datetime.now(timezone.utc) - timedelta(days=7), "seo_score": 60, "geo_score": 20,
         "citation_rate": 0.1, "mention_rate": 0.2, "runs": 20},
        {"site_id": db_sid, "week_start": ws, "created_at": datetime.now(timezone.utc), "seo_score": 64, "geo_score": 25,
         "citation_rate": 0.15, "mention_rate": 0.2, "runs": 20, "missing": ["keyword shortlist"]},
    ])
    col("ve_recommendations").insert_many([
        {"site_id": db_sid, "url": "https://s.com/a/", "status": "proposed", "priority": 1, "family": "Titles", "problem": "Title is 72 characters.", "created_at": datetime.now(timezone.utc)},
        {"site_id": db_sid, "url": "https://s.com/a/", "status": "approved", "priority": 2, "family": "GEO", "problem": "No FAQ block.", "created_at": datetime.now(timezone.utc)},
        {"site_id": db_sid, "url": "https://s.com/b/", "status": "proposed", "priority": 3, "family": "Content", "problem": "Thin page.", "created_at": datetime.now(timezone.utc)},
        {"site_id": db_sid, "url": "https://s.com/c/", "status": "resolved", "priority": 1, "family": "Content", "problem": "old", "created_at": datetime.now(timezone.utc)},
    ])
    return col("ve_weekly_reports").find_one({"site_id": db_sid, "week_start": ws})


def test_weekly_facts_are_computed_in_code(db):
    doc = _seed(db)
    f = narrative.weekly_facts(db, doc)
    assert f["this_week"]["seo_score"] == 64 and f["change"]["seo_score"] == "+4"
    assert f["this_week"]["citation_rate"] == "15%" and f["change"]["citation_rate"] == "+5 points"
    assert f["change"]["mention_rate"] == "+0 points" and f["this_week"]["avg_rank"] is None
    assert [r["priority"] for r in f["top_open_recommendations"]] == [1, 2, 3]
    pages = narrative.page_facts(db)
    assert [p["url"] for p in pages] == ["https://s.com/a/", "https://s.com/b/"], "only pages with open recs"


def _narrator(bad_week=False, bad_page=False):
    def f(prompt):
        if prompt.startswith("Facts (JSON)"):
            return {"summary": "Your SEO score is 64 and your GEO score is 25 \u2014 both up." + (" You will reach 90 soon." if bad_week else ""),
                    "changed": "The SEO score rose by 4 and the citation rate rose by 5 points to 15%.",
                    "actions": ["Shorten the 72 character title.", "Add an FAQ block for AI extraction.", "Expand the thin page."]}
        keyed = json.loads(prompt.split("\n", 1)[1].split("\n\n")[0])
        out = {}
        for k, p in keyed.items():
            if p["url"].endswith("/a/"):
                out[k] = "This page has 2 open fixes. Start with the 72 character title. Then add the FAQ block. Extra sentence here."
            else:
                out[k] = ("This page is thin and has 300 words." if bad_page else "This page is thin.") + " Add a real answer to the main question."
        return out
    return f


def test_narrative_written_checked_and_cached(db, monkeypatch):
    doc = _seed(db)
    fc = FakeClient(narrator=_narrator())
    monkeypatch.setattr(copywriter, "client", lambda: (fc, None))
    res = narrative.build({"site_id": db}, doc)
    assert res == {"weekly": True, "pages": 2, "notes": []}
    nar = col("ve_weekly_reports").find_one({"site_id": db, "week_start": doc["week_start"]})["narrative"]
    assert "64" in nar["text"] and not DASH.search(nar["text"]) and len(nar["actions"]) == 3
    assert nar["ruleset_version"] == ruleset.version() and nar["input_hash"]
    a = col("ve_page_narratives").find_one({"site_id": db, "url": "https://s.com/a/"})
    assert a["text"].count(".") == 3, "cut to 3 sentences"
    assert a["ruleset_version"] == ruleset.version()
    assert {"site_id", "url", "text", "ruleset_version", "created_at"} <= set(a)
    # Same month again: no new Claude calls, the month's narratives are reused.
    n = len(fc.calls)
    doc = col("ve_weekly_reports").find_one({"site_id": db, "week_start": doc["week_start"]})
    assert narrative.build({"site_id": db}, doc) == {"weekly": False, "pages": 0, "notes": [], "weekly_cached": True,
                                                     "pages_cached": 2} and len(fc.calls) == n
    assert nar["month_start"] and nar["source_week_start"] == doc["week_start"] and nar["created_at"]
    # The system prompt forbids invented numbers.
    assert "Never invent" in fc.calls[0]["system"]


def test_narrative_rejects_invented_numbers(db, monkeypatch):
    doc = _seed(db)
    monkeypatch.setattr(copywriter, "client", lambda: (FakeClient(narrator=_narrator(bad_week=True, bad_page=True)), None))
    res = narrative.build({"site_id": db}, doc)
    assert res["weekly"] is False and any("90" in n for n in res["notes"])
    assert "narrative" not in col("ve_weekly_reports").find_one({"site_id": db, "week_start": doc["week_start"]})
    assert res["pages"] == 1 and not col("ve_page_narratives").find_one({"site_id": db, "url": "https://s.com/b/"})


def test_narrative_skips_without_claude_and_measure_calls_it(db, monkeypatch):
    monkeypatch.setattr(config, "ANTHROPIC_API_KEY", "")
    col("plugin_sites").insert_one({"site_id": db, "status": "connected", "host": "127.0.0.1"})
    out = measure.build(col("plugin_sites").find_one({"site_id": db}))
    assert out["narrative"]["weekly"] is False and "no Anthropic API key" in out["narrative"]["notes"][0]
    assert "narrative" not in col("ve_weekly_reports").find_one({"site_id": db})
    # Claude failing mid-way: a note, never an exception.
    boom = FakeClient(narrator=lambda p: (_ for _ in ()).throw(RuntimeError("credit")))
    monkeypatch.setattr(copywriter, "client", lambda: (boom, None))
    res = narrative.build({"site_id": db}, col("ve_weekly_reports").find_one({"site_id": db}))
    assert res["weekly"] is False and "could not be written" in res["notes"][-1]
