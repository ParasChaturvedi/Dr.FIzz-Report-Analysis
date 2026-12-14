"""Internal links family (TODO 5.8): money page and cluster links, no links through redirects."""
import re

from dfve import crawl
from dfve.families import internal_links
from _family_ctx import BASE, mkctx, page, run, target

DASH = re.compile("[–—]")
U = lambda p: BASE.rstrip("/") + p  # noqa: E731


def _by(res, rule):
    return {f["url"]: f for f in res["findings"] if f["rule_id"] == rule}


def test_orphan_under_linked_and_cluster_suggestions():
    pages = [page("/", title="Acme", links=["/services/payroll/", "/blog/"]),
             page("/services/payroll/", title="Payroll services", links=["/blog/tax-return-tips/"]),
             page("/services/tax-returns/", title="Tax return services", links=[]),
             page("/blog/tax-return-tips/", title="Tax return tips for landlords", links=[]),
             page("/blog/tax-return-deadline/", title="Tax return deadline explained", links=["/services/payroll/"])]
    res = run(internal_links, "internal_links", mkctx(pages, targets=[target("tax return", "/services/tax-returns/")],
                                                      profile={"services": ["Payroll"]}))
    orphan = _by(res, "internal_links.orphan_money_page")
    assert list(orphan) == [U("/services/tax-returns/")]
    f = orphan[U("/services/tax-returns/")]
    m = f["evidence"]["metrics"]
    assert f["priority"] == 1 and f["query"] == "tax return" and f["family"] == "Links"
    assert m["anchor_text"] == "tax return" and m["inbound_pages"] == 0
    assert m["suggested_sources"] == [U("/"), U("/blog/tax-return-deadline/"), U("/blog/tax-return-tips/")]
    assert '"tax return"' in f["fix"] and U("/blog/tax-return-tips/") in f["fix"]
    under = _by(res, "internal_links.under_linked")
    assert list(under) == [U("/services/payroll/")], "linked from home and one post: under the minimum of 3"
    assert under[U("/services/payroll/")]["evidence"]["metrics"]["keyword_source"] == "profile service"
    assert not _by(res, "internal_links.not_in_home_nav"), "payroll is linked from home; tax returns is already orphan"
    for x in res["findings"]:
        assert not DASH.search(x["problem"] + x["fix"])


def test_missing_cluster_links_and_home_nav():
    blog = [page(f"/blog/vat-{i}/", title=f"VAT returns guide part {i}", links=["/services/vat-returns/"]) for i in range(3)]
    pages = [page("/", title="Acme", links=[]), page("/services/vat-returns/", title="VAT return services"),
             page("/blog/vat-returns-explained/", title="VAT returns explained", links=[])] + blog
    res = run(internal_links, "internal_links", mkctx(pages, targets=[target("vat returns", "/services/vat-returns/")]))
    miss = _by(res, "internal_links.missing_cluster_links")[U("/services/vat-returns/")]
    assert miss["evidence"]["metrics"]["cluster_pages_not_linking"] == [U("/blog/vat-returns-explained/")]
    nav = _by(res, "internal_links.not_in_home_nav")[U("/services/vat-returns/")]
    assert nav["evidence"]["metrics"]["linked_from_home"] is False and nav["evidence"]["metrics"]["in_navigation"] is False


def test_sitewide_menu_link_counts_as_navigation():
    menu = ["/pricing/"]
    pages = [page("/", title="Acme", links=[])] + [page(f"/p{i}/", title=f"Page {i}", links=menu) for i in range(5)] + [page("/pricing/", title="Pricing")]
    res = run(internal_links, "internal_links", mkctx(pages))
    assert not _by(res, "internal_links.not_in_home_nav")
    assert res["findings"] == []


def test_links_through_redirects_name_the_final_url():
    pages = [page("/", title="Acme", links=["/old-payroll/", "/services/payroll", "/services/payroll/"]),
             page("/services/payroll/", title="Payroll services"),
             # a crawled URL that redirected (no trailing slash)
             page("/services/payroll", title="Payroll services", final_url=U("/services/payroll/"), redirects=1)]
    extra = {"link_redirects": {U("/old-payroll/"): {"final_url": U("/services/payroll/"), "hops": 1, "status": 200}}}
    res = run(internal_links, "internal_links", mkctx(pages, crawl_extra=extra))
    f = _by(res, "internal_links.via_redirect")[U("/")]
    m = f["evidence"]["metrics"]
    assert m["redirecting_links"] == 2
    assert {(x["href"], x["final_url"]) for x in m["links"]} == {(U("/old-payroll/"), U("/services/payroll/")),
                                                                (U("/services/payroll"), U("/services/payroll/"))}
    assert f"{U('/old-payroll/')} → {U('/services/payroll/')}" in f["fix"]


def test_crawl_records_main_text_and_redirect_hops():
    html = ('<html><body><header><nav><a href="/x/">Menu</a><p>Menu text</p></nav></header><main><h1>Payroll</h1>'
            '<p>Payroll outsourcing costs £5 per payslip. <a href="https://www.gov.uk/x">HMRC</a></p><ul><li>Item <a href="/b/">b</a></li></ul>'
            '<p>' + 'filler ' * 60 + '</p></main><footer><p>Foot</p></footer></body></html>')
    p = crawl.parse_page("https://s.com/a/", "https://s.com/a/", html, "s.com")
    assert p["main_root"] == "main" and p["main_lead"].startswith("Payroll outsourcing costs £5 per payslip. HMRC\nItem b\nfiller")
    assert "Menu text" not in p["main_lead"] and "Foot" not in p["main_lead"] and p["main_lead_words"] == 69
    assert p["main_paragraphs"][0]["links"] == [{"url": "https://www.gov.uk/x", "internal": False, "text": "HMRC"}]
    assert p["main_paragraphs"][1]["links"][0] == {"url": "https://s.com/b/", "internal": True, "text": "b"}
    pages = [{"url": "https://s.com/c", "final_url": "https://s.com/c/", "redirects": 1, "status": 200}, {"url": "https://s.com/d/", "redirects": 0}]
    m = crawl.link_redirect_map(pages, {"https://s.com/old/": (200, "https://s.com/new/", 2), "https://s.com/ok/": (200, "https://s.com/ok/", 0)})
    assert m == {"https://s.com/old/": {"final_url": "https://s.com/new/", "hops": 2, "status": 200},
                 "https://s.com/c": {"final_url": "https://s.com/c/", "hops": 1, "status": 200}}


def test_crawl_site_returns_link_redirects(fake_site):
    c = crawl.crawl_site(fake_site, max_pages=20)
    assert c["status"] == "ok" and c["link_redirects"] == {}
    home = next(p for p in c["pages"] if p["url"] == crawl.norm_url(fake_site + "/"))
    assert "main_lead" in home and "main_paragraphs" in home


def _vat_site(post_links):
    """A money page on "vat returns" and four blog posts on it; post_links maps post slug to the links it carries."""
    posts = ["vat-returns-guide", "vat-returns-deadline", "vat-returns-mistakes", "vat-returns-penalties"]
    pages = [page("/", title="Acme", links=["/services/vat-returns/"]), page("/services/vat-returns/", title="VAT return services")]
    pages += [page(f"/blog/{s}/", title=s.replace("-", " ").capitalize().replace("Vat", "VAT"),
                   links=["/services/vat-returns/"] + post_links.get(s, [])) for s in posts]
    return pages, posts


def test_cluster_post_isolated_on_posts_that_link_no_sibling():
    pages, posts = _vat_site({"vat-returns-guide": ["/blog/vat-returns-deadline/"], "vat-returns-deadline": ["/blog/vat-returns-guide/"]})
    res = run(internal_links, "internal_links", mkctx(pages, targets=[target("vat returns", "/services/vat-returns/")]))
    iso = _by(res, "internal_links.cluster_post_isolated")
    assert sorted(iso) == [U("/blog/vat-returns-mistakes/"), U("/blog/vat-returns-penalties/")]
    f = iso[U("/blog/vat-returns-mistakes/")]
    m = f["evidence"]["metrics"]
    assert f["family"] == "Links" and f["priority"] == 3 and f["query"] == "vat returns" and f["key_ignores"] == ["query"]
    assert m["cluster_posts"] == 4 and m["money_page"] == U("/services/vat-returns/")
    assert U("/blog/vat-returns-mistakes/") not in m["sibling_posts"] and len(m["sibling_posts"]) == 3
    assert len(m["suggested_targets"]) == 3 and all(u in f["fix"] for u in m["suggested_targets"])
    assert '4 posts on "vat returns"' in f["problem"] and "other 3 posts" in f["problem"]
    assert not DASH.search(f["problem"] + f["fix"])


def test_cluster_post_isolated_needs_min_posts_and_counts_redirected_links():
    pages, _ = _vat_site({})
    small = [p for p in pages if not p["url"].endswith(("mistakes/", "penalties/"))]  # two posts: under min_cluster_posts
    res = run(internal_links, "internal_links", mkctx(small, targets=[target("vat returns", "/services/vat-returns/")]))
    assert not _by(res, "internal_links.cluster_post_isolated")
    # every post links a sibling, one of them through a redirect that lands on the sibling: no finding
    links = {"vat-returns-guide": ["/old-deadline/"], "vat-returns-deadline": ["/blog/vat-returns-guide/"],
             "vat-returns-mistakes": ["/blog/vat-returns-guide/"], "vat-returns-penalties": ["/blog/vat-returns-guide/"]}
    pages, _ = _vat_site(links)
    extra = {"link_redirects": {U("/old-deadline/"): {"final_url": U("/blog/vat-returns-deadline/"), "hops": 1, "status": 200}}}
    res = run(internal_links, "internal_links", mkctx(pages, targets=[target("vat returns", "/services/vat-returns/")], crawl_extra=extra))
    assert not _by(res, "internal_links.cluster_post_isolated")
    assert _by(res, "internal_links.via_redirect"), "the redirect itself is still flagged"


def test_cluster_post_isolated_copy_item_points_out_to_named_siblings():
    from dfve import copywriter
    pages, _ = _vat_site({})
    res = run(internal_links, "internal_links", mkctx(pages, targets=[target("vat returns", "/services/vat-returns/")]))
    f = _by(res, "internal_links.cluster_post_isolated")[U("/blog/vat-returns-guide/")]
    it = copywriter.build_item("1", f, pages[2], pages)
    assert it["direction"] == "outbound"
    named = set(f["evidence"]["metrics"]["sibling_posts"])
    assert it["candidates"] and {c["url"] for c in it["candidates"]} <= named, "never a page the finding does not name"
