"""Brand consistency family (TODO 5.4) and the crawl fields it reads."""
import re
from datetime import datetime, timezone

import pytest

from dfve import crawl, families, ruleset
from dfve.families import brand

DASH = re.compile("[\u2013\u2014]")
NOW = datetime(2026, 12, 8, tzinfo=timezone.utc)
PROF = {"brand_name": "Acenteus", "legal_name": "Acenteus Global Ltd", "old_names": ["Acenteus CCA"]}


def page(url, **kw):
    p = {"url": url, "final_url": url, "status": 200, "content_type": "text/html", "word_count": 800, "title": "Payroll | Acenteus",
         "meta_description": "Payroll for UK firms by Acenteus.", "h1": [], "h2": [], "h3": [], "main_paragraphs": [], "tables": [],
         "schema_names": [], "footer_text": None}
    p.update(kw)
    return p


def ctx(pages, profile=PROF, llms=None):
    ok = [p for p in pages if p.get("content_type") == "text/html"]
    return {"ruleset": ruleset.load(), "ruleset_version": ruleset.version(), "pages": pages, "ok_pages": ok, "profile": profile,
            "crawl": {"llms_txt_text": llms}, "base": "https://s.com/", "now": NOW}


def by_key(res):
    return {(f["rule_id"], f["url"]): f for f in res["findings"]}


def test_old_name_in_every_place_with_exact_spots():
    a = page("https://s.com/a/", meta_description="Acenteus CCA runs payroll for UK firms.",
             main_paragraphs=[{"text": "Since 2019 Acenteus CCA has run payroll. Acenteus is the new name."}],
             tables=["Provider | Price\nAcenteus CCA | £5 per payslip"], footer_text="© 2026 Acenteus CCA Ltd",
             schema_names=[{"type": "Organization", "field": "name", "value": "Acenteus CCA"}])
    csv = {"url": "https://s.com/compare.csv", "final_url": "https://s.com/compare.csv", "status": 200, "content_type": "text/csv",
           "data_text": "provider,price\nAcenteus CCA,5\nRival,6"}
    res = brand.evaluate(ctx([a, csv], llms="# Acenteus CCA\n> Payroll bureau"))
    f = by_key(res)
    x = f[("brand.old_name", a["url"])]
    m = x["evidence"]["metrics"]
    assert x["priority"] == 1 and x["apply_field"] is None
    assert {s["where"] for s in m["spots"]} == {"meta description", "body", "table", "footer", "schema Organization name"}
    assert all(s["text"] == "Acenteus CCA" for s in m["spots"]) and m["count"] == 5
    assert "Acenteus CCA runs payroll" in x["problem"] and '"Acenteus Global Ltd"' in x["fix"]
    assert ("brand.old_name", "https://s.com/compare.csv") in f, "crawled data files are checked"
    assert f[("brand.old_name", "https://s.com/llms.txt")]["evidence"]["metrics"]["spots"][0]["where"] == "llms.txt"
    assert ("brand.spelling_variant", a["url"]) not in f, "the plain brand next to the old name is fine"
    assert ("brand.schema_name", a["url"]) not in f, "an old schema name is reported as an old name, once"
    assert set(res["checked"]) == {"brand.old_name", "brand.spelling_variant", "brand.schema_name"}


def test_brand_that_contains_the_old_name():
    """Old name "Acme" inside the current "Acme Works": only bare "Acme" is old."""
    p = page("https://s.com/a/", title="Widgets | Acme Works", meta_description="Acme Works makes widgets.",
             main_paragraphs=[{"text": "Acme Works, formerly Acme, makes widgets. Email hello@acme.com or visit acme.com."}])
    f = by_key(brand.evaluate(ctx([p], {"brand_name": "Acme Works", "old_names": ["Acme"]})))
    spots = f[("brand.old_name", p["url"])]["evidence"]["metrics"]["spots"]
    assert [s["text"] for s in spots] == ["Acme"], "web addresses and emails are skipped"


def test_spelling_variants():
    p = page("https://s.com/a/", title="Payroll | Acenteus-Global Ltd",
             main_paragraphs=[{"text": "ACENTEUS runs payroll. acenteus global ltd is registered in England. Acenteus Global Ltd is the legal name."}])
    f = by_key(brand.evaluate(ctx([p], {"brand_name": "Acenteus", "legal_name": "Acenteus Global Ltd"})))
    x = f[("brand.spelling_variant", p["url"])]
    assert x["evidence"]["metrics"]["variants"] == ["Acenteus-Global Ltd"], "capitals alone are styling for a plain brand"
    q = page("https://s.com/b/", title="Visibility | DoctorFizz", main_paragraphs=[{"text": "Doctorfizz checks sites. DOCTORFIZZ too. Doctor Fizz as well."}])
    f = by_key(brand.evaluate(ctx([q], {"brand_name": "DoctorFizz"})))
    assert f[("brand.spelling_variant", q["url"])]["evidence"]["metrics"]["variants"] == ["Doctorfizz", "Doctor Fizz"]


def test_schema_name_mismatch():
    p = page("https://s.com/", schema_names=[{"type": "WebSite", "field": "name", "value": "Home"},
                                             {"type": "Organization", "field": "name", "value": "Payroll Experts"},
                                             {"type": "Organization", "field": "alternateName", "value": "AG"}])
    ok = page("https://s.com/b/", schema_names=[{"type": "Organization, LocalBusiness", "field": "legalName", "value": "Acenteus Global Ltd"}])
    f = by_key(brand.evaluate(ctx([p, ok])))
    x = f[("brand.schema_name", p["url"])]
    assert x["evidence"]["metrics"]["value"] == "Payroll Experts" and '"Payroll Experts"' in x["problem"]
    assert ("brand.schema_name", ok["url"]) not in f


def test_skips_without_names_and_resolves_only_checked_rules():
    with pytest.raises(families.Skip):
        brand.evaluate(ctx([page("https://s.com/")], {"old_names": ["X Co"]}))
    with pytest.raises(families.Skip):
        brand.evaluate(ctx([page("https://s.com/")], None))
    res = brand.evaluate(ctx([page("https://s.com/")], {"brand_name": "Acenteus"}))
    assert "brand.old_name" not in res["checked"] and any("lists none" in n for n in res["notes"])


def test_runs_through_framework_without_dashes():
    p = page("https://s.com/a/", main_paragraphs=[{"text": "Acenteus CCA \u2013 payroll since 2019."}])
    r = families.run_families(ctx([p]), [("brand", brand)])
    assert r["status"]["brand"]["status"] == "ok" and r["findings"]
    assert all(not DASH.search(f["problem"]) and not DASH.search(f["fix"]) for f in r["findings"])


def test_crawl_stores_schema_names_tables_footer_and_data_text():
    html = """<html><head><title>T</title><script type="application/ld+json">
    {"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Acenteus","legalName":"Acenteus Global Ltd",
     "alternateName":["AG"]},{"@type":"WebPage","name":"Payroll"}]}</script></head>
    <body><main><p>Body text here about payroll for firms.</p><table><tr><th>Provider</th><th>Price</th></tr>
    <tr><td>Acenteus CCA</td><td>5</td></tr></table></main><footer>&copy; 2026 Acenteus Global Ltd</footer></body></html>"""
    p = crawl.parse_page("https://s.com/", "https://s.com/", html, "s.com")
    names = {(n["type"], n["field"], n["value"]) for n in p["schema_names"]}
    assert {("Organization", "name", "Acenteus"), ("Organization", "legalName", "Acenteus Global Ltd"),
            ("Organization", "alternateName", "AG"), ("WebPage", "name", "Payroll")} <= names
    assert p["tables"] == ["Provider | Price\nAcenteus CCA | 5"]
    assert p["footer_text"] == "© 2026 Acenteus Global Ltd"
    assert "data_text" not in p


def test_crawl_end_to_end_keeps_llms_text_out_of_pages(fake_site):
    c = crawl.crawl_site(fake_site + "/", max_pages=10)
    assert c["status"] == "ok" and "llms_txt_text" in c and c["llms_txt_text"] is None, "the fake site has no llms.txt"
    home = c["pages"][0]
    assert home["schema_names"] == [{"type": "Organization", "field": "name", "value": "Acme"}]
    assert "tables" in home and "footer_text" in home


def test_data_files_loaded_outside_the_html_are_checked_with_file_url():
    """PDF-08: CSV and JSON files a page loads (crawl.fetch_data_files) are read with where "data_file" and the file URL."""
    a = page("https://s.com/a/", tables=["Provider | Price\nAcenteus CCA | 5"])
    c = ctx([a])
    c["crawl"]["data_files"] = [
        {"url": "https://s.com/files/compare.csv", "content_type": "text/csv", "referenced_by": ["https://s.com/a/"], "via": ["a href"],
         "text": "provider,price\nAcenteus CCA,5\nRival,6\n"},
        {"url": "https://s.com/api/prices.json", "content_type": "application/json", "referenced_by": ["https://s.com/"], "via": ["fetch()"],
         "text": '{"provider": "Acenteus-Global Ltd", "price": 5}'},
        {"url": "https://s.com/files/clean.json", "content_type": "application/json", "referenced_by": ["https://s.com/"], "via": ["data-src"],
         "text": '{"provider": "Acenteus Global Ltd"}'},
    ]
    c["crawl"]["discovery"] = {"data_files": {"not_fetched_count": 2, "not_fetched": [{"url": "https://s.com/x.csv", "reason": "HTTP 404"}]}}
    res = brand.evaluate(c)
    f = by_key(res)
    assert f[("brand.old_name", a["url"])]["evidence"]["metrics"]["spots"][0]["where"] == "table", "HTML tables are still checked"
    old = f[("brand.old_name", "https://s.com/files/compare.csv")]["evidence"]["metrics"]
    assert old["spots"] == [{"where": "data_file", "text": "Acenteus CCA", "excerpt": old["spots"][0]["excerpt"],
                             "file_url": "https://s.com/files/compare.csv"}]
    assert old["data_file"] == {"url": "https://s.com/files/compare.csv", "content_type": "text/csv", "referenced_by": ["https://s.com/a/"], "via": ["a href"]}
    var = f[("brand.spelling_variant", "https://s.com/api/prices.json")]["evidence"]["metrics"]
    assert var["variants"] == ["Acenteus-Global Ltd"] and var["spots"][0]["file_url"] == "https://s.com/api/prices.json"
    assert not any(u == "https://s.com/files/clean.json" for _r, u in f), "a file with the right name raises nothing"
    assert any("2 data files referenced by pages were not checked" in n for n in res["notes"])
    assert 'data file: "' in f[("brand.old_name", "https://s.com/files/compare.csv")]["problem"]
    assert "data_file" not in f[("brand.old_name", "https://s.com/files/compare.csv")]["problem"], "the key is not shown to users"
