"""E2: crawl signals and readiness rules (G03 alt text, G04 Organization subtypes, G08 FAQ headings,
G10 AI crawler purposes). Pure functions only: no database."""
import json
import re
from pathlib import Path

import pytest

from dfve import crawl, rules, ruleset, scoring, signals

PLUGIN = Path(__file__).resolve().parents[3] / "doctorfizz-wp-plugin" / "doctorfizz-visibility" / "modules"


def _page(html: str) -> dict:
    return crawl.parse_page("https://s.com/p/", "https://s.com/p/", html, "s.com")


def _ok(url="https://ex.com/", **kw):
    return {"url": url, "status": 200, "word_count": 400, "in_sitemap": True, "schema_types": [], **kw}


# ---------------- G03: alt text ----------------

META_PIXEL = ('<noscript><img height="1" width="1" style="display:none" '
              'src="https://www.facebook.com/tr?id=123&ev=PageView&noscript=1"/></noscript>')


def test_meta_pixel_noscript_is_not_an_image_without_alt():
    p = _page(f"<html><head>{META_PIXEL}</head><body><h1>H</h1><img src='/hero.jpg' alt='Hero'>{META_PIXEL}</body></html>")
    assert p["images"] == 1 and p["images_no_alt"] == 0 and p["images_no_alt_src"] == []
    page = {"url": "https://s.com/p/", "final_url": "https://s.com/p/", "status": 200, "content_type": "text/html", **p}
    assert not [f for f in rules.evaluate({"base": "https://s.com/", "discovery": {}, "pages": [page]}) if f["rule_id"] == "img.alt_missing"]


def test_decorative_and_hidden_images_are_skipped_missing_alt_counts():
    html = ("<html><body>"
            "<img src='/divider.png' alt=''>"                      # decorative: empty alt is correct
            "<img src='/px.gif' width='1' height='1'>"            # 1x1 pixel
            "<img src='/px0.gif' width='0px'>"                    # 0 wide
            "<img src='/icon.svg' role='presentation'>"
            "<img src='/icon2.svg' aria-hidden='true'>"
            "<img src='/x.png' hidden>"
            "<img src='/y.png' style='display: none'>"
            "<img src='/team.jpg'>"                               # real content, no alt attribute
            "<img data-src='/lazy.jpg'>"                          # lazy loaded, no alt attribute
            "<img src='/logo.png' alt='Logo'>"
            "</body></html>")
    p = _page(html)
    assert p["images"] == 4  # divider, team, lazy, logo
    assert p["images_no_alt"] == 2
    assert p["images_no_alt_src"] == ["/team.jpg", "/lazy.jpg"]


def test_alt_missing_evidence_names_the_images():
    p = _page("<html><body><img src='/a.jpg'><img src='/b.jpg' alt='B'></body></html>")
    page = {"url": "https://s.com/p/", "final_url": "https://s.com/p/", "status": 200, "content_type": "text/html", **p}
    f = [x for x in rules.evaluate({"base": "https://s.com/", "discovery": {}, "pages": [page]}) if x["rule_id"] == "img.alt_missing"]
    assert len(f) == 1
    m = f[0]["evidence"]["metrics"]
    assert m["images_no_alt"] == 1 and m["images"] == 2 and m["src"] == ["/a.jpg"]


# ---------------- G08: FAQ question headings ----------------

@pytest.mark.parametrize("h", ["How much does it cost?", "What is included?", "How long does delivery take",
                               "What are the side effects", "Is it safe for children?", "Can I cancel anytime?",
                               "Which plan is right for me?"])
def test_real_questions_count(h):
    assert signals.is_question_heading(h)


@pytest.mark.parametrize("h", ["What we do", "Why choose us", "Why Choose Us?", "How we work", "Who we are",
                               "What our clients say", "What makes us different?", "What do we offer?",
                               "Ready to get started?", "Need help?", "Our services", "Best dental care in Pune"])
def test_service_headings_are_not_questions(h):
    assert not signals.is_question_heading(h)


def test_service_page_gets_no_faq_finding_and_is_not_in_the_denominator():
    service = _ok(h2=["What we do", "Why choose us", "How we work"], h3=["What our clients say"])
    faq = _ok("https://ex.com/faq/", h2=["How much does it cost?", "How long does it take?"])
    c = {"base": "https://ex.com/", "discovery": {"ai_bots": {}, "llms_txt": "found"}, "pages": [service, faq]}
    hits = [f["url"] for f in signals.evaluate(c, None, None, None) if f["rule_id"] == "geo.faq_schema_missing"]
    assert hits == ["https://ex.com/faq/"]
    assert signals.denominators(c, None)["geo.faq_schema_missing"] == 1


# ---------------- G04: Organization and LocalBusiness subtypes ----------------

@pytest.mark.parametrize("types", [["Dentist"], ["Plumber", "Organization"], ["https://schema.org/HVACBusiness"],
                                   ["schema:Attorney"], ["Corporation"], ["Person"], ["NGO"], ["EducationalOrganization"]])
def test_org_subtypes_pass(types):
    c = {"base": "https://ex.com/", "discovery": {}, "pages": [_ok(schema_types=types)]}
    assert "geo.org_schema_missing" not in {f["rule_id"] for f in signals.evaluate(c, None, None, None)}


def test_non_org_schema_still_fails():
    c = {"base": "https://ex.com/", "discovery": {}, "pages": [_ok(schema_types=["WebPage", "BreadcrumbList", "Article"])]}
    assert "geo.org_schema_missing" in {f["rule_id"] for f in signals.evaluate(c, None, None, None)}


def _php_const(path: Path, name: str) -> str:
    src = path.read_text()
    m = re.search(rf"const {name} = array\((.*?)\n\t\);", src, re.S)
    assert m, f"{name} not found in {path}"
    return m.group(1)


@pytest.mark.skipif(not (PLUGIN / "local-seo" / "Business.php").exists(), reason="plugin repo not checked out")
def test_every_type_the_plugin_outputs_is_accepted():
    types = re.findall(r"'([A-Za-z]+)'", _php_const(PLUGIN / "local-seo" / "Business.php", "TYPES"))
    accepted = set(ruleset.section("signals")["thresholds"]["org_schema_types"])
    assert types and not set(types) - accepted, sorted(set(types) - accepted)


# ---------------- G10: AI crawler purposes ----------------

def _bots(**blocked):
    bots = {t: True for t in crawl.ai_bot_tokens()}
    bots.update({k.replace("_", "-"): v for k, v in blocked.items()})
    return bots


def test_training_blocks_do_not_fail_readiness():
    bots = _bots(GPTBot=False, ClaudeBot=False, CCBot=False, Bytespider=False, Applebot_Extended=False)
    c = {"base": "https://ex.com/", "discovery": {"ai_bots": bots}, "pages": []}
    ids = {f["rule_id"] for f in signals.evaluate(c, None, None, None)}
    assert "geo.ai_bots_blocked" not in ids and "geo.google_extended_blocked" not in ids
    assert set(signals.bot_blocks(bots)["training"]) == {"GPTBot", "ClaudeBot", "CCBot", "Bytespider", "Applebot-Extended"}


def test_search_and_user_blocks_fail_readiness():
    bots = _bots(GPTBot=False, OAI_SearchBot=False, Perplexity_User=False)
    c = {"base": "https://ex.com/", "discovery": {"ai_bots": bots}, "pages": []}
    f = [x for x in signals.evaluate(c, None, None, None) if x["rule_id"] == "geo.ai_bots_blocked"]
    assert len(f) == 1 and f[0]["evidence"]["metrics"]["blocked"] == ["OAI-SearchBot", "Perplexity-User"]


def test_google_extended_is_a_warning_and_not_scored():
    bots = _bots(Google_Extended=False)
    c = {"base": "https://ex.com/", "discovery": {"ai_bots": bots}, "pages": []}
    ids = [x["rule_id"] for x in signals.evaluate(c, None, None, None)]
    assert "geo.google_extended_blocked" in ids and "geo.ai_bots_blocked" not in ids
    fam = ruleset.section("signals")["rules"]["geo.google_extended_blocked"]["family"]
    assert scoring.part_of("geo.google_extended_blocked", fam) == "not_scored"
    assert scoring.not_scored_reason("geo.google_extended_blocked", fam)


def test_unknown_bot_from_an_old_crawl_is_never_a_silent_pass():
    assert signals.bot_blocks({"SomeOldBot": False})["required"] == ["SomeOldBot"]


def test_crawl_checks_every_catalogue_bot_and_stamp_covers_the_catalogue():
    cat = json.loads(ruleset.AI_BOTS_FILE.read_text())
    assert crawl.ai_bot_tokens() == [b["token"] for b in cat["bots"]]
    assert {b["purpose"] for b in cat["bots"]} <= set(cat["purposes"])
    assert set(cat["readiness"]["must_allow_purposes"]) == {"search", "user"}
    assert ruleset.load(force=True)["ai_bots"]["bots"] == cat["bots"]


@pytest.mark.skipif(not (PLUGIN / "robots-txt" / "Bots.php").exists(), reason="plugin repo not checked out")
def test_plugin_bot_catalogue_matches_the_shared_json():
    """Until the plugin reads ai_bots.json itself (batch P4), its own list must agree with it."""
    path = PLUGIN / "robots-txt" / "Bots.php"
    src = path.read_text()
    cat = {b["token"]: (b["company"], b["purpose"]) for b in json.loads(ruleset.AI_BOTS_FILE.read_text())["bots"]}
    if "const BOTS" not in src:
        assert "ai_bots.json" in src or "ai-bots.json" in src, "Bots.php must read the shared catalogue"
        return
    php = dict((t, (c, p)) for t, c, p in re.findall(r"'([\w-]+)'\s*=>\s*array\(\s*'([^']+)',\s*'(\w+)'\s*\)", _php_const(path, "BOTS")))
    assert php == cat


def test_weekly_report_crawler_summary_splits_by_purpose_and_is_none_without_robots():
    assert signals.ai_crawler_summary({}) is None and signals.ai_crawler_summary(None) is None
    s = signals.ai_crawler_summary({"ai_bots": _bots(GPTBot=False, Google_Extended=False, PerplexityBot=False)})
    assert s["blocked_required"] == ["PerplexityBot"] and s["blocked_warn"] == ["Google-Extended"]
    assert s["blocked_training"] == ["GPTBot"] and set(s["checked"]) == set(crawl.ai_bot_tokens())


def test_lazy_load_noscript_duplicate_and_px_sizes():
    html = ("<html><body><img src='/a.jpg' alt='A'><noscript><img src='/a.jpg'></noscript>"
            "<img src='/t.gif' width='1px' height='1px'><img src='/b.jpg' width='300' height='200'></body></html>")
    p = _page(html)
    assert p["images"] == 2 and p["images_no_alt_src"] == ["/b.jpg"]


def test_faq_finding_lists_only_real_questions():
    page = _ok(h2=["What we do", "How much does it cost?", "Why choose us?", "Is parking available?"])
    c = {"base": "https://ex.com/", "discovery": {}, "pages": [page]}
    f = [x for x in signals.evaluate(c, None, None, None) if x["rule_id"] == "geo.faq_schema_missing"]
    assert len(f) == 1 and f[0]["evidence"]["metrics"]["questions"] == ["How much does it cost?", "Is parking available?"]
