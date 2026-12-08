"""Intent family (TODO 5.5): query cluster intent against page type."""
import re

from dfve.families import intent
from dfve.families import _shared as sh
from _family_ctx import mkctx, page, run, target

DASH = re.compile("[–—]")


def _ids(res):
    return sorted((f["rule_id"], f["url"]) for f in res["findings"])


def test_query_intent_is_deterministic_from_words_and_features():
    conf = intent.section(mkctx([]), "intent")
    assert sh.query_intent("best payroll bureau", conf)[0] == "commercial"
    assert sh.query_intent("how to run payroll", conf)[0] == "informational"
    assert sh.query_intent("hire a payroll accountant", conf)[0] == "transactional"
    assert sh.query_intent("payroll bureau near me", conf)[0] == "local"
    assert sh.query_intent("payroll bureau leeds", conf, places=["leeds"])[0] == "local"
    assert sh.query_intent("acme payroll login", conf, brand_terms=["acme payroll"])[0] == "navigational"
    i, ev = sh.query_intent("payroll help", conf, serp_features=["people_also_ask", "local_pack"])
    assert (i, ev["method"], ev["matched"]) == ("local", "serp_features", ["local_pack"])
    assert sh.query_intent("payroll help", conf, dfs_intent="commercial") == ("commercial", {"method": "dataforseo_intent", "matched": ["commercial"]})
    assert sh.query_intent("payroll help", conf) == (None, {"method": None, "matched": []})


def test_commercial_cluster_on_blog_post_and_informational_on_service_page():
    pages = [page("/", title="Acme"), page("/blog/payroll-tips/", title="Payroll tips for small teams"),
             page("/services/payroll/", title="Payroll services"), page("/blog/best-payroll-bureaus/", title="The 7 best payroll bureaus")]
    targets = [target("best payroll bureau", "/blog/payroll-tips/", volume=300), target("payroll bureau reviews", "/blog/payroll-tips/", volume=50),
               target("how to run payroll", "/services/payroll/", volume=200),
               target("best payroll bureaus uk", "/blog/best-payroll-bureaus/")]
    res = run(intent, "intent", mkctx(pages, targets=targets))
    assert res["status"]["intent"]["status"] == "ok"
    assert _ids(res) == [("intent.page_type_mismatch", "https://acme.test/blog/payroll-tips/"),
                         ("intent.page_type_mismatch", "https://acme.test/services/payroll/")]
    blog = next(f for f in res["findings"] if "blog" in f["url"])
    m = blog["evidence"]["metrics"]
    assert (m["page_kind"], m["cluster_intent"], m["cluster_share"], m["query_count"]) == ("blog_post", "commercial", 1.0, 2)
    assert blog["query"] == "best payroll bureau" and blog["family"] == "Content" and blog["rule_family"] == "intent"
    assert m["queries"][0]["signal"] == {"method": "words", "matched": ["best", "bureau"]}
    svc = next(f for f in res["findings"] if "services" in f["url"])
    assert svc["evidence"]["metrics"]["cluster_intent"] == "informational" and "guide or blog post" in svc["fix"]
    for f in res["findings"]:
        assert not DASH.search(f["problem"] + f["fix"])


def test_offering_mismatch_service_queries_on_software_page():
    pages = [page("/", title="Acme"), page("/payroll-bureau-software/", title="Payroll bureau software for accountants")]
    targets = [target("best accounting bureaus for payroll processing", "/payroll-bureau-software/")]
    res = run(intent, "intent", mkctx(pages, targets=targets))
    assert _ids(res) == [("intent.offering_mismatch", "https://acme.test/payroll-bureau-software/")]
    m = res["findings"][0]["evidence"]["metrics"]
    assert (m["queries_want"], m["page_offering"], m["page_word"]) == ("service", "software", "software")
    assert m["query_words"] == [{"query": "best accounting bureaus for payroll processing", "word": "bureaus"}]


def test_serp_feature_and_wp_post_type_drive_the_check():
    pages = [page("/", title="Acme"), page("/payroll-help/", title="Payroll help")]
    kws = [{"keyword": "payroll help", "serp_features": ["local_pack", "people_also_ask"], "intent": None}]
    inv = [{"url": "https://acme.test/payroll-help/", "type": "post", "status": "publish"}]
    res = run(intent, "intent", mkctx(pages, targets=[target("payroll help", "/payroll-help/")], keywords=kws, inventory=inv))
    f = res["findings"][0]
    assert f["rule_id"] == "intent.page_type_mismatch"
    assert f["evidence"]["metrics"]["page_kind_reasons"] == ["WordPress post type is post"]
    assert f["evidence"]["metrics"]["queries"][0]["signal"]["matched"] == ["local_pack"]


def test_no_targets_skips_and_resolves_nothing():
    res = run(intent, "intent", mkctx([page("/", title="Acme")]))
    assert res["status"]["intent"]["status"] == "skipped" and res["checked"] == {}
