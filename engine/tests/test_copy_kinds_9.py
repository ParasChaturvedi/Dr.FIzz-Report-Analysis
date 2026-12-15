"""#9: copy kinds for JSON-LD, llms.txt and the evidence block; the apply allowlist (rules.APPLY_FIELDS)."""
import json
from types import SimpleNamespace

from dfve import budget, copywriter, rules

PROFILE = {"brand_name": "Acme Payroll", "legal_name": "Acme Payroll Ltd", "services": ["Payroll outsourcing"],
           "competitors": ["Rival Co"], "locations": [{"country": "United Kingdom", "cities": ["Leeds"]}],
           "case_studies": ["https://acme.test/case/leeds/"]}
HOME = {"url": "https://acme.test/", "status": 200, "word_count": 400, "title": "Acme Payroll | Payroll outsourcing in Leeds",
        "h1": ["Payroll outsourcing for small firms"], "meta_description": "Payroll outsourcing for small firms in Leeds."}
PAGES = [HOME, {"url": "https://acme.test/pricing/", "status": 200, "word_count": 300, "title": "Pricing", "h1": ["Pricing"]},
         {"url": "https://acme.test/about/", "status": 200, "word_count": 300, "title": "About us", "h1": ["About Acme"]},
         {"url": "https://acme.test/gone/", "status": 404, "word_count": 0},
         {"url": "https://other.test/x/", "status": 200, "word_count": 300, "title": "Other"}]


def f(rule_id, url="https://acme.test/", metrics=None):
    return {"rule_id": rule_id, "url": url, "problem": "p", "fix": "x", "evidence": {"metrics": metrics or {}}, "apply_field": None}


def test_kinds_map_from_rules():
    assert copywriter.copy_kind(f("schema.missing")) == "schema_jsonld"
    assert copywriter.copy_kind(f("geo.org_schema_missing")) == "schema_jsonld"
    assert copywriter.copy_kind(f("geo.llms_txt_missing")) == "llms_txt"
    assert copywriter.copy_kind(f("evidence.unsourced_claims")) == "evidence_block"
    for k in ("schema_jsonld", "llms_txt", "evidence_block"):
        assert k in copywriter.KIND_SKILLS


def test_schema_types_only_from_real_facts():
    it = copywriter.build_item("s", f("schema.missing"), HOME, PAGES, profile=PROFILE)
    assert it["schema_types"] == ["Organization", "WebSite", "WebPage"]
    assert "competitors" not in it["profile"], "competitors are not facts about this business"
    inner = copywriter.build_item("s", f("schema.missing", "https://acme.test/pricing/"), PAGES[1], PAGES, profile=PROFILE)
    assert inner["schema_types"] == ["WebPage"]
    assert copywriter.build_item("s", f("geo.org_schema_missing"), HOME, PAGES, profile=None) is None, "no business name: no Organization"


def test_schema_check_rejects_invented_facts():
    it = copywriter.build_item("s", f("schema.missing"), HOME, PAGES, profile=PROFILE)
    src = copywriter.source_text(it)
    good = {"@context": "https://schema.org", "@graph": [
        {"@type": "Organization", "@id": "https://acme.test/#org", "name": "Acme Payroll", "legalName": "Acme Payroll Ltd",
         "url": "https://acme.test/", "address": {"@type": "PostalAddress", "addressLocality": "Leeds"}},
        {"@type": "WebPage", "url": "https://acme.test/", "name": "Acme Payroll | Payroll outsourcing in Leeds"}]}
    v, why = copywriter.check(it, good)
    assert why is None and v == good
    out = copywriter.render("schema_jsonld", v)
    assert out.startswith('<script type="application/ld+json">') and json.loads(out.split("\n", 1)[1].rsplit("\n", 1)[0]) == good
    assert copywriter.check(it, json.dumps(good))[1] is None, "a JSON string is parsed"
    bad_cases = [
        {**good, "@graph": [{"@type": "Product", "name": "Acme Payroll"}]},                       # type not qualified
        {**good, "@graph": [{"@type": "Organization", "name": "Acme Payroll", "telephone": "0113 000"}]},  # invented phone
        {**good, "@graph": [{"@type": "Organization", "name": "Acme Payroll", "foundingDate": "2009"}]},  # invented year
        {**good, "@graph": [{"@type": "Organization", "name": "[add name]"}]},                     # placeholder
        {**good, "@graph": [{"@type": "Organization", "sameAs": "https://facebook.com/acme"}]},     # URL not in input
        {"@context": "https://example.org", "@type": "WebPage", "name": "Pricing"},
        "not json {",
    ]
    for b in bad_cases:
        assert copywriter.check(it, b)[0] is None, b


def test_llms_txt_only_real_crawled_urls():
    it = copywriter.build_item("l", f("geo.llms_txt_missing"), HOME, PAGES, profile=PROFILE)
    urls = [c["url"] for c in it["candidates"]]
    assert urls == ["https://acme.test/", "https://acme.test/pricing/", "https://acme.test/about/"], "200 pages on this host only"
    good = ("# Acme Payroll\n> Payroll outsourcing for small firms in Leeds.\n\n## Pages\n"
            "- [Home](https://acme.test/): Payroll outsourcing — Leeds\n- [Pricing](https://acme.test/pricing/): prices\n"
            "- [About](https://acme.test/about/): about Acme")
    v, why = copywriter.check(it, {"text": good})
    assert why is None and "—" not in v and v.startswith("# Acme Payroll")
    assert copywriter.check(it, good.replace("https://acme.test/about/", "https://acme.test/careers/"))[0] is None
    assert copywriter.check(it, good.replace("about Acme", "since 1999"))[0] is None
    assert copywriter.check(it, "Acme\n" + good)[0] is None
    assert copywriter.build_item("l", f("geo.llms_txt_missing"), HOME, [PAGES[3]], profile=PROFILE) is None


def test_evidence_block():
    m = {"examples": [{"match": "cuts payroll errors by 40%", "kind": "percent"}]}
    it = copywriter.build_item("e", f("evidence.unsourced_claims", "https://acme.test/", m), HOME, PAGES)
    assert it["claims"] == ["cuts payroll errors by 40%"]
    draft = {"heading": "Where our numbers come from", "text": "Facts behind the claims on this page.",
             "items": ["Payroll errors fall by 40% for clients [add the source of this figure]", "Payroll outsourcing for small firms"],
             "source": "[add the source of this figure]"}
    v, why = copywriter.check(it, draft)
    assert why is None
    assert copywriter.render("evidence_block", v).splitlines()[-1] == "Source: [add the source of this figure]"
    assert copywriter.check(it, {**draft, "source": "Office for National Statistics 2024"})[0] is None, "invented source"
    assert copywriter.check(it, {**draft, "items": ["Errors fall by 75%", "x"]})[0] is None
    assert copywriter.build_item("e", f("evidence.unsourced_claims"), HOME, PAGES) is None


def test_apply_allowlist():
    assert rules.can_apply("seo_title") and rules.can_apply("seo_description", None)
    assert not rules.can_apply("answer_first", None) and not rules.can_apply("answer_first", "0.6.2")
    assert rules.can_apply("answer_first", "0.7.0") and rules.can_apply("answer_first", "1.0")
    for k in ("faq_block", "evidence_block"):
        assert rules.can_apply(k, "0.7.0") and not rules.can_apply(k, "0.6.2") and not rules.can_apply(k, None)
    for k in ("anchors", "schema_jsonld", "llms_txt", None):
        assert not rules.can_apply(k, "9.9.9")


def test_apply_for_faq_and_evidence():
    faq = copywriter.render("faq", [{"q": "Do you ship abroad?", "a": "Yes, to 40 countries."}, {"q": "Is it free?", "a": "Over 50 pounds."}])
    ap = rules.apply_for("faq", faq, "0.7.0")
    assert ap == {"field": "faq_block", "value": {"items": [{"question": "Do you ship abroad?", "answer": "Yes, to 40 countries."},
                                                            {"question": "Is it free?", "answer": "Over 50 pounds."}]}}
    assert rules.apply_for("faq", faq, "0.6.2") is None and rules.apply_for("faq", faq, None) is None
    assert rules.apply_for("faq", "Q: only a question", "0.7.0") is None
    assert rules.apply_for("faq", f"Q: {'x' * 301}\nA: y", "0.7.0") is None
    # Engine evidence copy has a placeholder source: never 1-click.
    ev = copywriter.render("evidence_block", {"heading": "Facts", "items": ["Errors fall by 75%"], "source": "[add the source of this figure]"})
    assert rules.apply_for("evidence_block", ev, "9.9.9") is None
    cite = {"claim_anchor": "Rated 4.8 of 5", "source_text": "Trustpilot reviews", "source_url": "https://www.trustpilot.com/review/x.com"}
    assert rules.apply_for("evidence_block", cite, "0.7.0") == {"field": "evidence_block", "value": cite}
    assert rules.apply_for("evidence_block", {**cite, "source_url": "http://x.com"}, "0.7.0") is None
    assert rules.apply_for("evidence_block", cite, "0.6.2") is None
    assert rules.apply_for("answer_first", "We sell shoes.", "0.7.0") == {"field": "answer_first", "value": "We sell shoes."}
    assert rules.apply_for("schema_jsonld", "{}", "9.9.9") is None


def test_write_new_kinds_and_skip_when_capped(monkeypatch):
    it = copywriter.build_item("s", f("schema.missing"), HOME, PAGES, profile=PROFILE)
    lt = copywriter.build_item("l", f("geo.llms_txt_missing"), HOME, PAGES, profile=PROFILE)

    def create(model, max_tokens, messages, system=None):
        p = messages[0]["content"]
        if p.startswith("Review each draft"):
            data = {}
        else:
            data = {"s": {"@context": "https://schema.org", "@type": "WebPage", "name": "Payroll outsourcing for small firms"},
                    "l": {"text": "# Acme Payroll\n- [Home](https://acme.test/): home\n- [Pricing](https://acme.test/pricing/): p\n"
                                  "- [About](https://acme.test/about/): a"}}
        return SimpleNamespace(content=[SimpleNamespace(type="text", text=json.dumps(data))])
    from dfve import paid_cache
    monkeypatch.setattr(paid_cache, "claude_create", lambda cl, purpose, **kw: create(**kw))
    monkeypatch.setattr(copywriter, "client", lambda: (object(), None))
    out, note = copywriter.write([it, lt])
    assert note is None and "application/ld+json" in out["s"] and out["l"].startswith("# Acme Payroll")

    def capped(cl, purpose, **kw):
        raise budget.CapReached({"provider": "anthropic", "cap": 3.0, "spent": 3.0, "left": 0.0, "host": "acme.test"}, 0.01)
    monkeypatch.setattr(paid_cache, "claude_create", capped)
    out, note = copywriter.write([it])
    assert out == {} and "could not be written" in note, "capped: skipped honestly, the rec ships without text"


def test_schema_rejects_nested_claim_types():
    from dfve import copywriter as cw
    item = {"schema_types": ["Organization"], "allowed_urls": ["https://ex.com/"], "origin": "https://ex.com"}
    src = "Acme Corp 5 stars"
    ok, err = cw._check_schema(item, {"@context": "https://schema.org", "@type": "Organization", "name": "Acme Corp"}, src)
    assert ok and not err
    bad, err = cw._check_schema(item, {"@context": "https://schema.org", "@type": "Organization", "name": "Acme Corp",
                                       "aggregateRating": {"@type": "AggregateRating", "ratingValue": 5}}, src)
    assert bad is None and err


def test_body_section_for_thin_page():
    f = {"rule_id": "content.thin", "url": "https://ex.test/svc", "problem": "thin", "evidence": {"metrics": {"word_count": 120}}}
    assert copywriter.copy_kind(f) == "body_section"
    page = {"title": "Roof repair", "h1": ["Roof repair"], "h2": ["Our process"], "main_lead": "We repair roofs in 2 days."}
    it = copywriter.build_item("k", f, page)
    assert it["kind"] == "body_section" and it["word_count"] == 120
    assert copywriter.build_item("k", f, {}) is None  # nothing real to build from
    src = json.dumps(it)
    para = "We repair roofs and gutters for homes and small offices, starting with an inspection of the damage and a written plan you can check before any work begins on site."
    v0, why = copywriter.check(it, {"heading": "What a roof repair includes", "paragraphs": [para, para + " Ask about [add your warranty]."]})
    assert why is None and v0["heading"] == "What a roof repair includes"
    v, e = copywriter._check_body(it, {"heading": "What a roof repair includes", "paragraphs": [para, para + " Ask about [add your warranty]."]}, src)
    assert e is None and len(v["paragraphs"]) == 2
    assert copywriter._check_body(it, {"heading": "Costs", "paragraphs": [para + " It costs 499 dollars.", para]}, src)[1]  # heading too short
    assert copywriter._check_body(it, {"heading": "What it costs to fix", "paragraphs": [para + " It costs 499 dollars.", para + " Fast."]}, src)[1] == "number not in the page data"
    assert copywriter._check_body(it, {"heading": "Our process", "paragraphs": [para, para + " ok"]}, src)[1] == "the page already has this heading"
    assert copywriter.render("body_section", v).startswith("## What a roof repair includes\n\n")
