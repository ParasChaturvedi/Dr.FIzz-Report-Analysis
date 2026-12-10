"""Playwright render replace logic (no browser) and blog pagination / inventory."""
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from dfve import config, crawl

H = "s.com"
JS_SHELL = "<html><head><title>Shell</title>" + "<script src='x.js'></script>" * 6 + "</head><body><div id=root></div></body></html>"
RENDERED = ("<html lang='en'><head><title>Real title after render</title><meta name='description' content='Rendered description'></head>"
            "<body><h1>Rendered heading</h1><a href='/about/'>About</a>" + "word " * 300 + "</body></html>")


def _shell_page(url):
    p = {"url": url, "status": 200, "final_url": url, "redirects": 0, "content_type": "text/html", "error": None}
    p.update(crawl.parse_page(url, url, JS_SHELL, H))
    return p


# ── render ───────────────────────────────────────────────────────────────────
def test_shell_is_flagged():
    assert _shell_page("https://s.com/app/")["needs_render"] is True


def test_render_replaces_parsed_fields():
    flagged, plain = _shell_page("https://s.com/app/"), {"url": "https://s.com/ok/", "status": 200, "needs_render": False, "word_count": 400}
    calls = []

    def fake(urls):
        calls.append(list(urls))
        return {u: {"html": RENDERED, "error": None} for u in urls}

    s = crawl.render_flagged([flagged, plain], H, max_n=25, renderer=fake)
    assert calls == [["https://s.com/app/"]]
    assert s["flagged"] == 1 and s["rendered"] == 1 and s["failed"] == 0 and s["note"] is None
    assert flagged["rendered"] is True and flagged["needs_render"] is True and flagged["thin_after_render"] is False
    assert flagged["title"] == "Real title after render" and flagged["h1"] == ["Rendered heading"]
    assert flagged["word_count"] >= 300 and flagged["html_word_count"] < 50
    assert "https://s.com/about/" in flagged["internal_links"]
    assert "rendered" not in plain


def test_render_cap_and_per_page_error():
    pages = [_shell_page(f"https://s.com/p{i}/") for i in range(4)]
    res = {"https://s.com/p0/": {"html": RENDERED, "error": None}, "https://s.com/p1/": {"html": None, "error": "TimeoutError"}}
    s = crawl.render_flagged(pages, H, max_n=2, renderer=lambda urls: res)
    assert s["attempted"] == 2 and s["rendered"] == 1 and s["failed"] == 1
    assert pages[1]["rendered"] is False and pages[1]["render_error"] == "TimeoutError" and pages[1]["title"] == "Shell"
    assert "rendered" not in pages[2] and "2 more flagged pages" in s["note"]


def test_render_skipped_when_playwright_missing(monkeypatch):
    monkeypatch.setitem(sys.modules, "playwright", None)
    monkeypatch.setitem(sys.modules, "playwright.sync_api", None)
    p = _shell_page("https://s.com/app/")
    s = crawl.render_flagged([p], H, max_n=25)
    assert s["note"] == "rendering skipped: playwright not installed"
    assert p["rendered"] is False and p["needs_render"] is True and p["title"] == "Shell"


# ── pagination ───────────────────────────────────────────────────────────────
LIST1 = """<html><head><link rel="next" href="/blog/page/2/"></head><body>
<article><h2><a href="/blog/first-post/">First post</a></h2><time datetime="2026-11-01">Nov 1</time></article>
<article><h2><a href="/blog/second-post/">Second post</a></h2></article>
<a href="/blog/category/news/">cat</a><a href="https://other.com/x/">ext</a></body></html>"""
LIST2 = """<html><head></head><body><article><h3><a href="/blog/third-post/">Third</a></h3></article>
<nav><a class="next" rel="next nofollow" href="/blog/page/3/">Older</a></nav></body></html>"""
LIST3 = """<html><body><ul><li><a href="/blog/fourth-post/">Fourth</a></li><li><a href="/blog/">Blog</a></li></ul>
<a href="/blog/?paged=4">4</a></body></html>"""


def test_rel_next_in_link_head():
    r = crawl.parse_listing(LIST1, "https://s.com/blog/", H, 1)
    assert r["next"] == "https://s.com/blog/page/2/"
    assert [p["url"] for p in r["posts"]] == ["https://s.com/blog/first-post/", "https://s.com/blog/second-post/"]
    assert r["posts"][0]["title"] == "First post" and r["posts"][0]["published"] == "2026-11-01"


def test_rel_next_on_anchor_with_multiple_tokens():
    assert crawl.parse_listing(LIST2, "https://s.com/blog/page/2/", H, 2)["next"] == "https://s.com/blog/page/3/"


def test_numbered_fallback_and_no_article_markup():
    r = crawl.parse_listing(LIST3, "https://s.com/blog/page/3/", H, 3)
    assert r["next"] == "https://s.com/blog/?paged=4"
    assert [p["url"] for p in r["posts"]] == ["https://s.com/blog/fourth-post/"]
    r2 = crawl.parse_listing('<a href="/blog/page/2/">2</a>', "https://s.com/blog/", H, 1)
    assert r2["next"] == "https://s.com/blog/page/2/"


def test_paginate_follows_and_stops():
    site = {"https://s.com/blog/": LIST1, "https://s.com/blog/page/2/": LIST2, "https://s.com/blog/page/3/": LIST3}
    r = crawl.paginate(site.get, "https://s.com/blog/", H, max_pages=20)
    assert r["pages"] == ["https://s.com/blog/", "https://s.com/blog/page/2/", "https://s.com/blog/page/3/"]
    assert len(r["posts"]) == 4
    assert len(crawl.paginate(site.get, "https://s.com/blog/", H, max_pages=2)["pages"]) == 2
    loop = {"https://s.com/blog/": '<link rel="next" href="/blog/page/2/">', "https://s.com/blog/page/2/": '<link rel="next" href="/blog/">'}
    assert len(crawl.paginate(loop.get, "https://s.com/blog/", H)["pages"]) == 2


# ── inventory sources ───────────────────────────────────────────────────────
def test_sitemap_lastmod_feed_and_inventory():
    lm = {}
    urls, _ = crawl._parse_sitemap('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://s.com/blog/a/</loc>'
                                   '<lastmod>2026-10-01</lastmod></url><url><loc>https://s.com/contact/</loc></url></urlset>', lm)
    assert urls == ["https://s.com/blog/a/", "https://s.com/contact/"] and lm == {"https://s.com/blog/a/": "2026-10-01"}
    feed = crawl._parse_feed("<rss><channel><link>https://s.com/</link><item><title>B post</title><link>https://s.com/blog/b/</link>"
                             "<pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>")
    assert feed == [{"url": "https://s.com/blog/b/", "title": "B post", "published": "Mon, 02 Nov 2026 10:00:00 GMT"}]
    atom = crawl._parse_feed('<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>C</title><link href="https://s.com/blog/c/"/>'
                             "<published>2026-11-03</published></entry></feed>")
    assert atom[0]["url"] == "https://s.com/blog/c/"
    disc = {"sitemap_blog": [{"url": "https://s.com/blog/a/", "lastmod": "2026-10-01"}], "feed_items": feed + [{"url": "https://s.com/blog/a/", "title": "A", "published": None}]}
    inv = crawl.build_blog_inventory(disc, [{"url": "https://s.com/blog/d/", "title": None, "published": None}],
                                     [{"url": "https://s.com/blog/d/", "title": "D from page"}])
    by = {i["url"]: i for i in inv}
    assert by["https://s.com/blog/a/"]["source"] == "sitemap" and by["https://s.com/blog/a/"]["sources"] == ["sitemap", "rss"]
    assert by["https://s.com/blog/a/"]["title"] == "A" and by["https://s.com/blog/a/"]["lastmod"] == "2026-10-01"
    assert by["https://s.com/blog/b/"]["source"] == "rss" and by["https://s.com/blog/d/"]["title"] == "D from page"
    assert crawl.is_blog_post_url("https://s.com/2025/03/hello/") and not crawl.is_blog_post_url("https://s.com/blog/page/2/")


# ── whole crawl on a small blog site ─────────────────────────────────────────
LONG = "word " * 200
BLOG_SITE = {
    "/robots.txt": ("text/plain", "User-agent: *\nAllow: /\n"),
    "/": ("text/html", '<html><head><title>Home page of the blog test site</title></head><body><a href="/blog/">Blog</a><a href="/app/">App</a>' + LONG + "</body></html>"),
    "/app/": ("text/html", JS_SHELL),
    "/sitemap.xml": ("application/xml", '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://127.0.0.1:{port}/</loc></url>'
                     '<url><loc>http://127.0.0.1:{port}/app/</loc><lastmod>2026-11-20</lastmod></url></urlset>'),
    "/blog/": ("text/html", '<html><head><link rel="next" href="/blog/page/2/"></head><body><article><h2><a href="/blog/p1/">P1</a></h2></article></body></html>'),
    "/blog/page/2/": ("text/html", '<html><body><article><h2><a href="/blog/p2/">P2</a></h2></article></body></html>'),
    "/blog/p1/": ("text/html", "<html><head><title>Post one</title></head><body>" + LONG + "</body></html>"),
    "/blog/p2/": ("text/html", "<html><head><title>Post two</title></head><body>" + LONG + "</body></html>"),
}


class _H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        path = self.path.split("?")[0]
        if path not in BLOG_SITE:
            self.send_response(404); self.end_headers(); return
        ctype, body = BLOG_SITE[path]
        data = body.replace("{port}", str(self.server.server_address[1])).encode()
        self.send_response(200)
        self.send_header("content-type", ctype + "; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_HEAD = do_GET


@pytest.fixture()
def blog_site():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def test_crawl_site_paginates_and_renders(blog_site, monkeypatch):
    monkeypatch.setattr(crawl, "_playwright_render", lambda urls: {u: {"html": RENDERED, "error": None} for u in urls})
    c = crawl.crawl_site(blog_site, max_pages=50)
    assert c["status"] == "ok"
    d = c["discovery"]
    assert d["blog_index_urls"] == [f"{blog_site}/blog/"]
    assert d["pagination_pages"] == [f"{blog_site}/blog/", f"{blog_site}/blog/page/2/"]
    fetched = {p["url"]: p for p in c["pages"]}
    assert f"{blog_site}/blog/p2/" in fetched and fetched[f"{blog_site}/blog/p2/"]["title"] == "Post two"
    inv = {i["url"]: i for i in c["blog_inventory"]}
    assert set(inv) == {f"{blog_site}/blog/p1/", f"{blog_site}/blog/p2/"} and all(i["source"] == "pagination" for i in inv.values())
    app = fetched[f"{blog_site}/app/"]
    assert d["render"]["flagged"] == 1 and d["render"]["rendered"] == 1
    assert app["rendered"] is True and app["needs_render"] is True and app["title"] == "Real title after render"


def test_crawl_cap_respected(blog_site, monkeypatch):
    monkeypatch.setattr(config, "PAGINATION_MAX", 1)
    c = crawl.crawl_site(blog_site, max_pages=2)
    assert len(c["pages"]) <= 2 and c["discovery"]["pagination_pages"] == [f"{blog_site}/blog/"]


def test_crawl_site_without_playwright_notes_skip(blog_site, monkeypatch):
    monkeypatch.setitem(sys.modules, "playwright", None)
    monkeypatch.setitem(sys.modules, "playwright.sync_api", None)
    c = crawl.crawl_site(blog_site, max_pages=50)
    assert c["status"] == "ok" and "rendering skipped: playwright not installed" in c["discovery"]["notes"]
    app = [p for p in c["pages"] if p["url"].endswith("/app/")][0]
    assert app["needs_render"] is True and app["rendered"] is False


def test_wp_core_page_sitemap_is_not_a_post_sitemap():
    from dfve.crawl import POST_SITEMAP_RE, NOT_POST_SITEMAP_RE
    def is_post(p):
        return bool(POST_SITEMAP_RE.search(p)) and not NOT_POST_SITEMAP_RE.search(p)
    assert is_post("/wp-sitemap-posts-post-1.xml")
    assert not is_post("/wp-sitemap-posts-page-1.xml")
    assert not is_post("/wp-sitemap-posts-pb_project-1.xml")
    assert is_post("/post-sitemap.xml")
    assert not is_post("/page-sitemap.xml")


# ── data files referenced by pages (PDF-08) ─────────────────────────────────
DATA_HOME = """<html><head><title>Prices and providers for payroll in the UK</title>
<script>fetch('/api/prices.json').then(r => r.json()); fetch(`/api/${id}.json`); fetch("https://other.com/x.json")</script></head>
<body><a href="/files/compare.csv">Compare</a><a href="/private/secret.csv">Secret</a><a href="/files/missing.csv">Gone</a>
<a href="/files/soft404.json">Soft</a><a href="/files/big.csv">Big</a><a href="https://other.com/rival.csv">Rival</a>
<a href="/files/compare.csv?x=1#t">Again</a><div data-src="/files/table.json"></div><img src="/logo.png">""" + "word " * 200 + "</body></html>"
DATA_SITE = {
    "/robots.txt": ("text/plain", "User-agent: *\nDisallow: /private/\n"),
    "/": ("text/html", DATA_HOME),
    "/files/compare.csv": ("text/csv", "provider,price\nAcenteus CCA,5\nRival,6\n"),
    "/api/prices.json": ("application/json", '{"provider": "AcenteusCCA", "price": 5}'),
    "/files/table.json": ("application/json", '[{"name": "Acenteus Global Ltd"}]'),
    "/files/soft404.json": ("text/html", "<html><body>Not found</body></html>"),
    "/files/big.csv": ("text/csv", "a,b\n" + "x,y\n" * 300_000),
    "/private/secret.csv": ("text/csv", "Acenteus CCA"),
}


class _DH(_H):
    def do_GET(self):
        path = self.path.split("?")[0]
        if path not in DATA_SITE:
            self.send_response(404); self.end_headers(); return
        ctype, body = DATA_SITE[path]
        data = body.encode()
        self.send_response(200)
        self.send_header("content-type", ctype + "; charset=utf-8")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_HEAD = do_GET


@pytest.fixture()
def data_site():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _DH)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def test_parse_page_records_same_host_data_refs():
    refs = crawl.parse_page("https://s.com/", "https://s.com/", DATA_HOME, "s.com")["data_refs"]
    assert refs == [
        {"url": "https://s.com/api/prices.json", "via": "fetch()"},
        {"url": "https://s.com/files/compare.csv", "via": "a href"},
        {"url": "https://s.com/private/secret.csv", "via": "a href"},
        {"url": "https://s.com/files/missing.csv", "via": "a href"},
        {"url": "https://s.com/files/soft404.json", "via": "a href"},
        {"url": "https://s.com/files/big.csv", "via": "a href"},
        {"url": "https://s.com/files/compare.csv?x=1", "via": "a href"},
        {"url": "https://s.com/files/table.json", "via": "data-src"},
    ], "other hosts, template URLs and images are not data files"


def test_crawl_fetches_bounded_data_files_and_lists_the_rest(data_site):
    c = crawl.crawl_site(data_site, max_pages=5)
    assert c["status"] == "ok"
    files = {f["url"]: f for f in c["data_files"]}
    assert set(files) == {f"{data_site}/api/prices.json", f"{data_site}/files/compare.csv", f"{data_site}/files/compare.csv?x=1",
                          f"{data_site}/files/table.json"}
    csv = files[f"{data_site}/files/compare.csv"]
    assert csv["text"].startswith("provider,price\nAcenteus CCA") and csv["content_type"] == "text/csv"
    assert csv["referenced_by"] == [f"{data_site}/"] and csv["via"] == ["a href"]
    summ = c["discovery"]["data_files"]
    assert summ["referenced"] == 8 and summ["max_files"] == crawl.DATA_FILES_MAX and "text" not in summ["fetched"][0]
    why = {x["url"]: x["reason"] for x in summ["not_fetched"]}
    assert why == {f"{data_site}/private/secret.csv": "blocked by robots.txt", f"{data_site}/files/missing.csv": "HTTP 404",
                   f"{data_site}/files/soft404.json": "not a data file (content type text/html)",
                   f"{data_site}/files/big.csv": f"larger than {crawl.DATA_FILE_MAX_BYTES} bytes (1200004 bytes)"}
    assert any("4 data files referenced by pages were not read" in n for n in c["discovery"]["notes"])


def test_data_file_cap(data_site):
    host = data_site.split("//")[1]
    with crawl.http_client() as cl:
        home = crawl.fetch_page(cl, data_site + "/", host)
        files, summ = crawl.fetch_data_files(cl, [home], host, max_files=2, max_bytes=38)
    assert [f["url"] for f in files] == [f"{data_site}/files/compare.csv"], "prices.json is over 38 bytes"
    assert summ["not_fetched"][0] == {"url": f"{data_site}/api/prices.json", "reason": "larger than 38 bytes (39 bytes)"}
    capped = [x for x in summ["not_fetched"] if x["reason"].startswith("over the cap")]
    assert len(capped) == 6 and summ["not_fetched_count"] == 7


def test_data_file_without_length_is_cut_at_the_byte_cap():
    import httpx

    def handler(req):
        body = (b"x" * 100 for _ in range(5))  # streamed, no content-length
        return httpx.Response(200, headers={"content-type": "application/json"}, content=body)

    page = {"url": "https://s.com/", "final_url": "https://s.com/", "data_refs": [{"url": "https://s.com/a.json", "via": "a href"}]}
    with httpx.Client(transport=httpx.MockTransport(handler)) as cl:
        files, summ = crawl.fetch_data_files(cl, [page], "s.com", max_bytes=250)
    assert files == [] and summ["not_fetched"] == [{"url": "https://s.com/a.json", "reason": "larger than 250 bytes"}]


def test_malformed_data_refs_never_break_the_crawl():
    """PDF-08 review: a broken URL in a page or a URL httpx refuses is skipped or listed, never raised."""
    import httpx
    from bs4 import BeautifulSoup
    soup = BeautifulSoup('<a href="http://[::1/x.json">a</a><a href="/x\x01y.json">b</a><a href="/ok.json">c</a>', "html.parser")
    assert crawl.extract_data_refs(soup, "https://s.com/", "s.com") == [{"url": "https://s.com/ok.json", "via": "a href"}]
    with httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json={}))) as cl:
        files, summ = crawl.fetch_data_files(cl, [{"url": "https://s.com/", "data_refs": [{"url": "https://s.com/\x00.json", "via": "a href"}]}], "s.com")
    assert files == [] and summ["not_fetched"] == [{"url": "https://s.com/\x00.json", "reason": "request failed (InvalidURL)"}]
    assert summ["not_fetched_reasons"] == {"request failed": 1}
