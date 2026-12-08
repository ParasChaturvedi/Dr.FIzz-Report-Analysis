"""Meta rules family (TODO 5.2): fixture pages, one per check."""
import re
from datetime import datetime, timezone

from dfve import families, rules, ruleset
from dfve.families import meta_rules

DASH = re.compile("[\u2013\u2014]")
NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)


def page(url, title, meta="A plain description that answers the question first and explains what the reader gets from this page.", **kw):
    p = {"url": url, "final_url": url, "status": 200, "content_type": "text/html", "word_count": 800, "title": title,
         "meta_description": meta, "h1": ["H"], "main_paragraphs": [], "external_link_count": 0}
    p.update(kw)
    return p


def ctx(pages, targets=None, profile=None):
    return {"ruleset": ruleset.load(), "ruleset_version": ruleset.version(), "ok_pages": pages, "pages": pages,
            "targets": targets or [], "targets_run_id": "run1" if targets else None, "profile": profile, "now": NOW}


def run(c):
    res = meta_rules.evaluate(c)
    return res, {(f["rule_id"], f["url"]): f for f in res["findings"]}


def test_keyword_first():
    a = page("https://s.com/payroll/", "Acenteus | Payroll bureau services for UK firms")
    b = page("https://s.com/ok/", "Payroll bureau services | Acenteus outsourced payroll UK")
    c_ = page("https://s.com/none/", "Our services and pricing for small accountancy firms")
    t = [{"kind": "keyword", "key": "payroll bureau services", "target_url": "https://s.com/payroll"},
         {"kind": "keyword", "key": "payroll bureau services", "target_url": "https://s.com/ok/"},
         {"kind": "keyword", "key": "bookkeeping cost", "target_url": "https://s.com/none/"},
         {"kind": "prompt", "key": "P01", "target_url": "https://s.com/none/"}]
    res, f = run(ctx([a, b, c_], t, {"brand_name": "Acenteus"}))
    assert "meta_rules.keyword_first" in res["checked"]
    x = f[("meta_rules.keyword_first", a["url"])]
    assert x["apply_field"] == "seo_title" and x["query"] == "payroll bureau services"
    assert x["evidence"]["metrics"]["keyword_offset"] == 9 and "after 9 characters" in x["problem"]
    assert "Payroll bureau services for UK firms" in x["fix"] or "payroll bureau services |" in x["fix"]
    assert ("meta_rules.keyword_first", b["url"]) not in f
    assert "does not use it" in f[("meta_rules.keyword_first", c_["url"])]["problem"]


def test_keyword_first_not_checked_without_targets():
    res, f = run(ctx([page("https://s.com/a/", "Something about payroll bureaus in the UK today")]))
    assert "meta_rules.keyword_first" not in res["checked"] and not [k for k in f if k[0] == "meta_rules.keyword_first"]
    assert any("no keyword targets" in n for n in res["notes"])


def test_dash_separator():
    a = page("https://s.com/a/", "Payroll bureau services - Acenteus outsourced payroll")
    b = page("https://s.com/b/", "Payroll bureau services \u2013 Acenteus outsourced payroll")
    ok = page("https://s.com/c/", "Payroll bureau services | Acenteus, a well-known bureau")
    _, f = run(ctx([a, b, ok]))
    x = f[("meta_rules.dash_separator", a["url"])]
    assert x["evidence"]["metrics"]["separators"] == ["-"] and "Payroll bureau services | Acenteus outsourced payroll" in x["fix"]
    assert ("meta_rules.dash_separator", b["url"]) in f
    assert ("meta_rules.dash_separator", ok["url"]) not in f, "a hyphen inside a word is not a separator"
    assert not DASH.search(f[("meta_rules.dash_separator", b["url"])]["problem"])


def test_stale_year_title():
    a = page("https://s.com/a/", "Payroll costs in 2025 | What UK firms pay for a bureau")
    b = page("https://s.com/b/", "Payroll costs in 2026 | What UK firms pay for a bureau")
    c_ = page("https://s.com/c/", "Acenteus payroll bureau, trusted since 2015 by UK firms")
    d = page("https://s.com/d/", "Payroll guide for tax year 2026/27 | Rates and dates")
    _, f = run(ctx([a, b, c_, d]))
    x = f[("meta_rules.stale_year_title", a["url"])]
    assert x["apply_field"] is None, "never auto edit a year"
    assert x["evidence"]["metrics"]["years"] == ["2025"] and "now 2026" in x["problem"]
    assert ("meta_rules.stale_year_title", b["url"]) not in f
    assert ("meta_rules.stale_year_title", c_["url"]) not in f, "since 2015 is history"
    assert ("meta_rules.stale_year_title", d["url"]) not in f, "a 2026/27 tax year is current"


def test_unsourced_claim():
    a = page("https://s.com/a/", "The best payroll bureau in the UK | Acenteus",
             meta="Clients see 825% ROI from our payroll service, which handles every pay run for UK small firms each month.",
             main_paragraphs=[{"text": "Clients see 825% ROI in year one.", "links": []}])
    b = page("https://s.com/b/", "Rated the best payroll bureau in the UK | Acenteus",
             main_paragraphs=[{"text": "We were rated the best payroll bureau by Accounting Awards 2026.",
                               "links": [{"url": "https://awards.example/2026", "internal": False}]}])
    c_ = page("https://s.com/c/", "10 best payroll software tools for UK small firms")
    d = page("https://s.com/d/", "The best payroll bureau in the UK | Acenteus", main_paragraphs=None)
    res, f = run(ctx([a, b, c_, d]))
    x = f[("meta_rules.unsourced_claim", a["url"])]
    assert x["apply_field"] is None
    claims = {(c["field"], c["claim"].lower()) for c in x["evidence"]["metrics"]["claims"]}
    assert claims == {("title", "best"), ("meta description", "825% roi")}
    assert "title and meta description" in x["problem"]
    assert ("meta_rules.unsourced_claim", b["url"]) not in f, "a linked source next to the claim counts"
    assert ("meta_rules.unsourced_claim", c_["url"]) not in f, "a numbered list title is not a claim"
    assert ("meta_rules.unsourced_claim", d["url"]) not in f and "meta_rules.unsourced_claim" not in res["checked"]


def test_answer_first():
    prof = {"brand_name": "Acenteus", "legal_name": "Acenteus Global Ltd", "old_names": ["Acenteus CCA"]}
    a = page("https://s.com/a/", "Payroll bureau services | Acenteus outsourced UK payroll",
             meta="Welcome to Acenteus. We run payroll for UK small firms with fixed monthly fees and a named payroll manager.")
    b = page("https://s.com/b/", "Payroll bureau services | Acenteus outsourced UK payroll",
             meta="Acenteus CCA runs payroll for UK small firms with fixed monthly fees and a named payroll manager, from 1 employee.")
    ok = page("https://s.com/c/", "Payroll bureau services | Acenteus outsourced UK payroll",
              meta="Outsourced payroll for UK small firms costs a fixed monthly fee per employee and includes RTI filing and payslips.")
    _, f = run(ctx([a, b, ok], profile=prof))
    x = f[("meta_rules.answer_first", a["url"])]
    assert x["apply_field"] == "seo_description" and "filler wording" in x["problem"]
    assert 'the brand name ("Acenteus CCA")' in f[("meta_rules.answer_first", b["url"])]["problem"]
    assert ("meta_rules.answer_first", ok["url"]) not in f


def test_lengths_are_one_rule_each_in_the_core():
    """Spec lengths (title 50 to 60, description about 150) come from the core rules, not from this family."""
    t = ruleset.section("crawl")["thresholds"]
    assert (t["title_min"], t["title_max"], t["meta_min"], t["meta_max"]) == (50, 60, 120, 160)
    p = page("https://s.com/x/", "A title of forty characters, quite short", meta="m" * 100, schema_types=["Article"], internal_links=[])
    ids = {f["rule_id"] for f in rules.evaluate({"base": "https://s.com/", "discovery": {"sitemaps": ["x"]}, "link_status": {}, "pages": [p]})}
    assert {"title.too_short", "meta.too_short"} <= ids
    fam_rules = ruleset.load()["families"]["meta_rules"]["rules"]
    assert not any("length" in r or "too_" in r for r in fam_rules)


def test_family_runs_through_framework_without_dashes():
    a = page("https://s.com/a/", "The best payroll bureau \u2013 2024 edition", meta="Welcome to the best bureau.")
    r = families.run_families(ctx([a]), [("meta_rules", meta_rules)])
    assert r["status"]["meta_rules"]["status"] == "ok" and r["findings"]
    for f in r["findings"]:
        assert f["rule_family"] == "meta_rules" and f["rule_id"].startswith("meta_rules.")
        assert not DASH.search(f["problem"]) and not DASH.search(f["fix"])
