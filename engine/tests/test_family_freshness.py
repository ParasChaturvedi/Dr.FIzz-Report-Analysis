"""Freshness and facts family (TODO 5.3): old year tokens and the versioned facts table."""
import re
from datetime import datetime, timezone

import pytest

from dfve import facts, families, ruleset
from dfve.db import col
from dfve.families import freshness

DASH = re.compile("[\u2013\u2014]")
NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)
UK = {"brand_name": "Acenteus", "locations": [{"country": "United Kingdom", "cities": []}]}


def page(url, title="Payroll bureau services | Acenteus outsourced UK payroll", **kw):
    p = {"url": url, "final_url": url, "status": 200, "content_type": "text/html", "word_count": 800, "title": title,
         "meta_description": "Outsourced payroll for UK firms.", "h1": [], "h2": [], "h3": [], "main_lead": "", "main_paragraphs": [], "tables": []}
    p.update(kw)
    return p


def ctx(pages, profile=None, now=NOW):
    return {"ruleset": ruleset.load(), "ruleset_version": ruleset.version(), "ok_pages": pages, "pages": pages, "profile": profile, "now": now}


def by_key(res):
    return {(f["rule_id"], f["url"]): f for f in res["findings"]}


@pytest.fixture
def no_db_facts(monkeypatch):
    """Read facts from the seed file (as before the first seed), never from a database."""
    monkeypatch.setattr(facts, "for_country", lambda cc, folder=None: (facts.docs_from_file(facts.load_files()[cc]), "seed file"))


def test_old_year_spots(no_db_facts):
    a = page("https://s.com/a/", title="Payroll costs in 2026 | Acenteus",
             h1=["Payroll costs for UK firms"], h2=["What changed in 2025", "Our story, founded in 2019"],
             meta_description="The 2024 guide to payroll bureau fees.",
             main_lead="Updated for 2025: what a payroll bureau charges.\nIn 2022 we opened our second office.")
    b = page("https://s.com/b/", h2=["Payroll rules for tax year 2026/27"], main_lead="In 2021 we started.")
    res = freshness.evaluate(ctx([a, b], UK))
    f = by_key(res)
    x = f[("freshness.old_year", a["url"])]
    m = x["evidence"]["metrics"]
    assert x["apply_field"] is None and m["reference_year"] == 2026
    got = {(s["field"], s["year"]) for s in m["spots"]}
    assert got == {("H2", "2025"), ("meta description", "2024"), ("opening text", "2025")}, got
    assert ("freshness.old_year", b["url"]) not in f, "tax year 2026/27 is current; history in prose is skipped"
    assert not DASH.search(x["problem"])


def test_old_year_title_year_is_the_reference(no_db_facts):
    """Stale 2025 headings under a 2027 title (a page written ahead for next year)."""
    a = page("https://s.com/a/", title="Payroll guide 2027 | Acenteus", h2=["Rates for 2026"])
    f = by_key(freshness.evaluate(ctx([a], UK)))
    assert f[("freshness.old_year", a["url"])]["evidence"]["metrics"]["reference_year"] == 2027


def test_fact_superseded_flags_old_rates_for_review(no_db_facts):
    a = page("https://s.com/ni/", main_paragraphs=[
        {"text": "Employers pay NI above the secondary threshold of £9,100 a year. So a salary of £20,000 costs more."},
        {"text": "The National Living Wage is £11.44 an hour."}])
    ok = page("https://s.com/ok/", main_paragraphs=[
        {"text": "The secondary threshold fell from £9,100 to £5,000 in April 2025."},
        {"text": "The National Living Wage is £12.71 an hour, and the employer NI rate is 15%."}])
    t = page("https://s.com/t/", tables=["Item | Value\nEmployer NI rate | 13.8%"])
    res = freshness.evaluate(ctx([a, ok, t], UK))
    assert "freshness.fact_superseded" in res["checked"] and any("seed file" in n for n in res["notes"])
    f = by_key(res)
    x = f[("freshness.fact_superseded", a["url"])]
    assert x["apply_field"] is None and x["priority"] == 1
    hits = {(h["key"], h["found"], h["current"]) for h in x["evidence"]["metrics"]["hits"]}
    assert hits == {("employer_ni_secondary_threshold", "£9,100", "£5,000"), ("national_living_wage", "£11.44", "£12.71")}
    assert "gov.uk" in x["fix"] and "never edits a number" in x["fix"]
    assert ("freshness.fact_superseded", ok["url"]) not in f, "a sentence that also states today's figure is a comparison"
    th = f[("freshness.fact_superseded", t["url"])]["evidence"]["metrics"]["hits"]
    assert [(h["key"], h["found"]) for h in th] == [("employer_ni_rate", "13.8%")]


def test_future_version_waits_for_its_date(no_db_facts):
    """NLW 12.71 is current in Dec 2026; the 13.21 version only applies from 1 April 2027."""
    a = page("https://s.com/a/", main_paragraphs=[{"text": "The National Living Wage is £12.71 per hour."}])
    assert not by_key(freshness.evaluate(ctx([a], UK)))
    later = freshness.evaluate(ctx([a], UK, now=datetime(2027, 5, 1, tzinfo=timezone.utc)))
    assert [h["found"] for h in later["findings"][0]["evidence"]["metrics"]["hits"]] == ["£12.71"]


def test_facts_need_a_country(no_db_facts):
    a = page("https://s.com/a/", main_paragraphs=[{"text": "The National Living Wage is £11.44 an hour."}])
    res = freshness.evaluate(ctx([a], {"brand_name": "X"}))
    assert "freshness.fact_superseded" not in res["checked"] and not res["findings"]
    res = freshness.evaluate(ctx([a], {"brand_name": "X", "locations": [{"country": "Brazil"}]}))
    assert "freshness.fact_superseded" not in res["checked"] and any("no facts table for Brazil" in n for n in res["notes"])


def test_seed_file_is_sourced_and_seeds_ve_facts():
    data = facts.load_files()["gb"]
    docs = facts.docs_from_file(data)
    assert docs and all(d["source_url"].startswith("https://www.gov.uk/") and d["valid_from"] and d["version"] for d in docs)
    assert facts.country_code("United Kingdom") == "gb" and facts.country_code("Brazil") is None
    col(facts.COLLECTION).delete_many({"country": "gb"})
    try:
        assert facts.seed()["gb"] == len(docs)
        assert facts.seed()["gb"] == len(docs), "seeding twice changes nothing"
        assert col(facts.COLLECTION).count_documents({"country": "gb"}) == len(docs)
        rows, src = facts.for_country("gb")
        assert src == "ve_facts" and len(rows) == len(docs)
        tl = facts.timeline(rows, NOW)
        assert tl["employer_ni_secondary_threshold"]["current"]["value"] == 5000
        assert tl["national_living_wage"]["current"]["value"] == 12.71
    finally:
        col(facts.COLLECTION).delete_many({})


def test_runs_through_framework(no_db_facts):
    a = page("https://s.com/a/", h2=["2024 rates"], main_paragraphs=[{"text": "The NLW is £11.44."}])
    r = families.run_families(ctx([a], UK), [("freshness", freshness)])
    assert r["status"]["freshness"]["status"] == "ok"
    assert {f["rule_id"] for f in r["findings"]} == {"freshness.old_year", "freshness.fact_superseded"}
    assert all(f["apply_field"] is None for f in r["findings"])


OFFICIAL = ("https://www.gov.uk/", "https://www.irs.gov/", "https://www.dol.gov/", "https://www.incometax.gov.in/")


def test_every_seeded_market_is_sourced():
    """Compliance #14: each market's facts carry an official source and a date; none are guessed."""
    files = facts.load_files()
    assert {"gb", "us", "in"} <= set(files)
    for cc, data in files.items():
        for d in facts.docs_from_file(data):
            assert d["source_url"].startswith(OFFICIAL), (cc, d["key"], d["source_url"])
            assert d["valid_from"] and d["version"] and d["unit"] in {"GBP", "USD", "INR", "percent"}
    assert facts.country_code("United States") == "us" and facts.country_code("India") == "in"


def test_us_standard_deduction_flagged_for_review(no_db_facts):
    us = {"brand_name": "X", "locations": [{"country": "United States"}]}
    a = page("https://s.com/a/", main_paragraphs=[{"text": "The standard deduction for single filers is $14,600."}])
    ok = page("https://s.com/ok/", main_paragraphs=[{"text": "The standard deduction is $16,100 for 2026."}])
    res = freshness.evaluate(ctx([a, ok], us))
    f = by_key(res)
    hits = f[("freshness.fact_superseded", a["url"])]["evidence"]["metrics"]["hits"]
    assert [(h["key"], h["found"], h["current"]) for h in hits] == [("standard_deduction_single", "$14,600", "$16,100")]
    assert ("freshness.fact_superseded", ok["url"]) not in f
    assert not DASH.search(f[("freshness.fact_superseded", a["url"])]["problem"])


def test_india_single_version_checks_but_flags_nothing(no_db_facts):
    ind = {"brand_name": "X", "locations": [{"country": "India"}]}
    a = page("https://s.com/a/", main_paragraphs=[{"text": "Under section 87A no tax is due up to ₹12,00,000."}])
    res = freshness.evaluate(ctx([a], ind))
    assert "freshness.fact_superseded" in res["checked"] and not by_key(res).get(("freshness.fact_superseded", a["url"]))
    assert freshness._numbers("up to ₹12,00,000 and ₹7,00,000", "INR", ruleset.load()["families"]["freshness"]["thresholds"]) == [1200000.0, 700000.0]
