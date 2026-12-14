"""Site crawl (PDF p.4): every page's title, meta, headings, links, canonical,
schema and word count. Page list comes from robots.txt sitemaps, the common
sitemap paths and RSS, never from a model. Blocked or failed URLs are kept with
their status so nothing is silently dropped.

Plain HTTP fetch first. Pages that look like they need JavaScript to show their
content are flagged (needs_render); up to RENDER_MAX of them are then rendered in
headless Chromium (Python Playwright, optional) and parsed again. If Playwright
is not installed the pages stay flagged and the crawl notes say why.

Blog inventory (url, title, source, lastmod or published) comes only from the
sitemap, the RSS feed and paginated blog listing pages, never from a model."""
from __future__ import annotations

import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urldefrag, urljoin, urlparse
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

import httpx
from bs4 import BeautifulSoup

from . import config, cost_events, ruleset

SITEMAP_PATHS = ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml"]
FEED_PATHS = ["/feed/", "/rss.xml"]
MAX_SITEMAPS = 60
MAX_BYTES = 4_000_000
SKIP_EXT = re.compile(r"\.(jpe?g|png|gif|webp|svg|pdf|zip|mp4|mp3|css|js|xml|ico|woff2?)(\?|$)", re.I)


def norm_url(u: str) -> str:
    u = urldefrag(u.strip())[0]
    p = urlparse(u)
    path = p.path or "/"
    return f"{p.scheme.lower()}://{p.netloc.lower()}{path}" + (f"?{p.query}" if p.query else "")


def same_site(u: str, host: str) -> bool:
    h = urlparse(u).netloc.lower()
    h = h[4:] if h.startswith("www.") else h
    return h == host


def http_client() -> httpx.Client:
    return httpx.Client(
        headers={"User-Agent": config.USER_AGENT, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5"},
        timeout=httpx.Timeout(20.0, connect=10.0), follow_redirects=True, http2=False,
    )


def _get(c: httpx.Client, url: str):
    try:
        r = c.get(url)
        return r
    except httpx.HTTPError:
        return None


# ── discovery ────────────────────────────────────────────────────────────────
def _parse_sitemap(xml_text: str, lastmods: dict | None = None):
    urls, maps = [], []
    try:
        root = ElementTree.fromstring(xml_text.encode("utf-8", "ignore"))
    except ElementTree.ParseError:
        return urls, maps
    parent_is_index = root.tag.split("}")[-1] == "sitemapindex"
    for el in root.iter():
        tag = el.tag.split("}")[-1]
        if tag == "loc" and el.text:
            (maps if parent_is_index else urls).append(el.text.strip())
        elif tag in ("url", "sitemap") and lastmods is not None:
            loc = lm = None
            for ch in el:
                t = ch.tag.split("}")[-1]
                if t == "loc" and ch.text:
                    loc = ch.text.strip()
                elif t == "lastmod" and ch.text:
                    lm = ch.text.strip()
            if loc and lm:
                lastmods[loc] = lm
    return urls, maps


# ── blog inventory helpers (sitemap, RSS, pagination only) ──────────────────
BLOG_INDEX_RE = re.compile(r"^/(?:[a-z]{2}(?:-[a-z]{2})?/)?(blog|news|articles|insights|posts|stories|journal)/?$", re.I)
BLOG_SECTION_RE = re.compile(r"^/(?:[a-z]{2}(?:-[a-z]{2})?/)?(blog|news|articles|insights|posts|stories|journal)/[^/]+", re.I)
DATED_POST_RE = re.compile(r"^/(?:19|20)\d{2}/\d{1,2}/(?:\d{1,2}/)?[^/]+")
POST_SITEMAP_RE = re.compile(r"(post-sitemap|sitemap-posts-post|posts-post|sitemap-post\b|blog|news|article)", re.I)
# WordPress core names page and custom type sitemaps wp-sitemap-posts-<type>-N.xml; only <type>=post holds blog posts.
NOT_POST_SITEMAP_RE = re.compile(r"(sitemap-posts-(?!post-)|page-sitemap|sitemap-page)", re.I)
NOT_POST_RE = re.compile(r"/(page/\d+|tag|tags|category|categories|author|feed|wp-json|search|comments)(/|$)|[?&](paged?|s)=", re.I)


def is_blog_index(u: str) -> bool:
    return bool(BLOG_INDEX_RE.match(urlparse(u).path or "/"))


def is_blog_post_url(u: str) -> bool:
    path = urlparse(u).path or "/"
    if NOT_POST_RE.search(u) or is_blog_index(u):
        return False
    return bool(BLOG_SECTION_RE.match(path) or DATED_POST_RE.match(path))


def _parse_feed(text: str) -> list[dict]:
    """Items of an RSS or Atom feed: url, title, published (as written in the feed)."""
    items = []
    try:
        root = ElementTree.fromstring(text.encode("utf-8", "ignore"))
    except ElementTree.ParseError:
        return items
    for el in root.iter():
        tag = el.tag.split("}")[-1]
        if tag not in ("item", "entry"):
            continue
        url = title = pub = None
        for ch in el:
            t = ch.tag.split("}")[-1]
            if t == "link":
                href = ch.get("href")
                if href and ch.get("rel", "alternate") == "alternate":
                    url = url or href.strip()
                elif ch.text and ch.text.strip():
                    url = url or ch.text.strip()
            elif t == "title" and ch.text:
                title = ch.text.strip()
            elif t in ("pubDate", "published", "updated", "date") and ch.text and not pub:
                pub = ch.text.strip()
        if url:
            items.append({"url": url, "title": title, "published": pub})
    return items


def _rel_has(el, token: str) -> bool:
    rel = el.get("rel")
    if not rel:
        return False
    toks = rel if isinstance(rel, list) else str(rel).split()
    return token in [t.lower() for t in toks]


def parse_listing(html: str, page_url: str, host: str, page_no: int = 1) -> dict:
    """One blog listing page: the next listing URL (rel=next in <link> or <a>,
    else a page/N+1 or ?paged=N+1 link) and the post links on it."""
    soup = BeautifulSoup(html, "html.parser")
    nxt = None
    for el in soup.find_all(["link", "a"], href=True):
        if _rel_has(el, "next"):
            cand = norm_url(urljoin(page_url, el["href"]))
            if same_site(cand, host) and cand != norm_url(page_url):
                nxt = cand
                break
    if not nxt:
        want = page_no + 1
        pat = re.compile(rf"(/page/{want}/?$|[?&](paged|page)={want}(&|$))", re.I)
        for a in soup.find_all("a", href=True):
            cand = norm_url(urljoin(page_url, a["href"]))
            if same_site(cand, host) and pat.search(cand):
                nxt = cand
                break
    posts, seen = [], set()
    base_path = urlparse(page_url).path
    base_path = re.sub(r"page/\d+/?$", "", base_path)

    def add(a, title=None, published=None):
        href = a.get("href", "").strip()
        if not href or href.startswith(("mailto:", "tel:", "javascript:", "#")):
            return
        u = norm_url(urljoin(page_url, href))
        if not same_site(u, host) or SKIP_EXT.search(u) or NOT_POST_RE.search(u) or is_blog_index(u):
            return
        if urlparse(u).path in ("/", "", base_path) or u in seen:
            return
        seen.add(u)
        posts.append({"url": u, "title": (title or a.get_text(" ", strip=True) or None), "published": published})

    articles = soup.find_all("article")
    if articles:
        for art in articles:
            tm = art.find("time")
            pub = (tm.get("datetime") or tm.get_text(" ", strip=True)) if tm else None
            h = art.find(["h1", "h2", "h3", "h4"])
            a = (h.find("a", href=True) if h else None) or art.find("a", href=True)
            if a:
                add(a, h.get_text(" ", strip=True) if h else None, pub or None)
    else:
        # No <article> markup: links that sit under the listing path or look like dated posts.
        for a in soup.find_all("a", href=True):
            u = norm_url(urljoin(page_url, a["href"]))
            path = urlparse(u).path
            if (base_path not in ("", "/") and path.startswith(base_path) and path != base_path) or DATED_POST_RE.match(path):
                add(a)
    return {"next": nxt, "posts": posts}


def paginate(fetch, start_url: str, host: str, max_pages: int = config.PAGINATION_MAX, allowed=None) -> dict:
    """Follow a blog listing through its next pages. fetch(url) returns HTML or None."""
    pages, posts, seen_posts = [], [], set()
    url, n = norm_url(start_url), 1
    while url and len(pages) < max_pages and url not in pages:
        if allowed and not allowed(url):
            break
        html = fetch(url)
        if not html:
            break
        pages.append(url)
        res = parse_listing(html, url, host, n)
        for p in res["posts"]:
            if p["url"] not in seen_posts:
                seen_posts.add(p["url"])
                posts.append({**p, "listing": url})
        url, n = res["next"], n + 1
    return {"pages": pages, "posts": posts}


def discover(c: httpx.Client, base: str, host: str) -> dict:
    out = {"robots": None, "sitemaps": [], "sitemap_urls": [], "sitemap_blog": [], "feed_urls": [], "feed_items": [], "notes": []}
    rp = RobotFileParser()
    r = _get(c, urljoin(base, "/robots.txt"))
    sm_queue = []
    if r is not None and r.status_code == 200 and "text" in r.headers.get("content-type", "text"):
        out["robots"] = "found"
        rp.parse(r.text.splitlines())
        for line in r.text.splitlines():
            if line.lower().startswith("sitemap:"):
                sm_queue.append(line.split(":", 1)[1].strip())
    else:
        out["robots"] = "missing" if r is not None and r.status_code == 404 else ("error" if r is None else f"http {r.status_code}")
        rp.parse([])
    sm_queue += [urljoin(base, p) for p in SITEMAP_PATHS]

    seen_maps, urls, lastmods, post_map_urls = set(), [], {}, set()
    while sm_queue and len(seen_maps) < MAX_SITEMAPS:
        sm = sm_queue.pop(0)
        if sm in seen_maps:
            continue
        seen_maps.add(sm)
        r = _get(c, sm)
        if r is None or r.status_code != 200 or "<" not in r.text[:200]:
            continue
        u, m = _parse_sitemap(r.text, lastmods)
        if u or m:
            out["sitemaps"].append(sm)
        urls += u
        if POST_SITEMAP_RE.search(urlparse(sm).path) and not NOT_POST_SITEMAP_RE.search(urlparse(sm).path):
            post_map_urls.update(norm_url(x) for x in u)
        sm_queue += [x for x in m if x not in seen_maps]
    out["sitemap_urls"] = list(dict.fromkeys(norm_url(u) for u in urls if same_site(u, host) and not SKIP_EXT.search(u)))
    lm = {norm_url(k): v for k, v in lastmods.items()}
    # Blog posts in the sitemap: listed in a post sitemap, or under a blog path, or a dated URL.
    out["sitemap_blog"] = [{"url": u, "lastmod": lm.get(u)} for u in out["sitemap_urls"]
                           if (u in post_map_urls and not NOT_POST_RE.search(u) and not is_blog_index(u) and urlparse(u).path not in ("", "/"))
                           or is_blog_post_url(u)]

    for fp in FEED_PATHS:
        r = _get(c, urljoin(base, fp))
        if r is not None and r.status_code == 200 and ("<rss" in r.text[:500] or "<feed" in r.text[:500]):
            links = re.findall(r"<link>([^<]+)</link>", r.text) + re.findall(r'<link[^>]+href="([^"]+)"', r.text)
            out["feed_urls"] = list(dict.fromkeys(norm_url(u) for u in links if same_site(u, host) and not SKIP_EXT.search(u)))
            out["feed_items"] = [{**it, "url": norm_url(it["url"])} for it in _parse_feed(r.text)
                                 if same_site(it["url"], host) and not SKIP_EXT.search(it["url"])]
            break
    if not out["sitemaps"]:
        out["notes"].append("No XML sitemap was found at robots.txt, /sitemap.xml, /sitemap_index.xml or /wp-sitemap.xml.")
    out["_robots"] = rp
    return out


# ── one page ─────────────────────────────────────────────────────────────────
def _text_words(soup: BeautifulSoup) -> int:
    body = soup.body or soup
    for t in body.find_all(["script", "style", "noscript", "template", "svg"]):
        t.decompose()
    return len(re.findall(r"\w+", body.get_text(" ", strip=True)))


# Tag ids in the server HTML (gtm family). GTM: the container snippet or noscript
# iframe. gtag: a Google tag loaded or configured on the page itself (not through
# GTM), so a GA4 ID here and in a GTM tag means each hit is counted twice.
_GTM_ID = re.compile(r"""(?:gtm\.js\?id=|ns\.html\?id=|['"])(GTM-[A-Z0-9]{4,10})(?![A-Z0-9])""")
_GTAG_ID = re.compile(r"""gtag/js\?id=((?:G|GT)-[A-Z0-9]{4,15})(?![A-Z0-9])|gtag\(\s*['"]config['"]\s*,\s*['"]((?:G|GT)-[A-Z0-9]{4,15})['"]""")
TAG_FIELDS = ("gtm_ids", "gtag_ids")


def extract_tag_ids(html: str) -> dict:
    """gtm_ids: GTM container ids; gtag_ids: G- and GT- ids of gtag.js loaded or configured in the HTML."""
    gtm = list(dict.fromkeys(m.group(1) for m in _GTM_ID.finditer(html or "")))[:10]
    gtag = list(dict.fromkeys(m.group(1) or m.group(2) for m in _GTAG_ID.finditer(html or "")))[:10]
    return {"gtm_ids": gtm, "gtag_ids": gtag}


# Microsoft Clarity tag: the loader URL www.clarity.ms/tag/<id>, or the standard snippet that
# passes the id as its last argument: (window, document, "clarity", "script", "<id>").
_CLARITY_SRC = re.compile(r"clarity\.ms/tag/([a-z0-9]{6,20})\b", re.I)
_CLARITY_SNIPPET = re.compile(r"""["']clarity["']\s*,\s*["']script["']\s*,\s*["']([a-z0-9]{6,20})["']""", re.I)


def clarity_tag(html: str) -> tuple[bool, str | None]:
    """(tag found, project id or None) from the page HTML. A tag added only through a tag manager is not seen."""
    text = html or ""
    m = _CLARITY_SRC.search(text) or _CLARITY_SNIPPET.search(text)
    if m:
        return True, m.group(1).lower()
    return "clarity.ms/tag/" in text.lower(), None


def clarity_summary(pages: list[dict]) -> dict:
    """Site level: was the Clarity tag seen on any fetched page (stored on the crawl, shown in the app)."""
    checked = [p for p in pages if "clarity_tag" in p]
    with_tag = [p for p in checked if p.get("clarity_tag")]
    ids = sorted({p["clarity_project_id"] for p in with_tag if p.get("clarity_project_id")})
    return {"found": bool(with_tag), "project_ids": ids[:5], "pages_with_tag": len(with_tag), "pages_checked": len(checked)}


# ── images that need alt text (G03) ──
ALT_SRC_IN_EVIDENCE = 10
_HIDDEN_STYLE = re.compile(r"display\s*:\s*none|visibility\s*:\s*hidden", re.I)


def _px(v) -> int | None:
    m = re.match(r"\s*(\d+)(?:px)?\s*$", str(v or ""))
    return int(m.group(1)) if m else None


def _skip_image(img) -> bool:
    """True for images that are not content: tracking pixels in <noscript> (Meta Pixel, LinkedIn insight),
    1x1 or 0x0 images, role=presentation or none, aria-hidden and hidden images."""
    if img.find_parent("noscript") is not None:
        return True
    w, h = _px(img.get("width")), _px(img.get("height"))
    if (w is not None and w <= 1) or (h is not None and h <= 1):
        return True
    if (img.get("role") or "").strip().lower() in ("presentation", "none"):
        return True
    if (img.get("aria-hidden") or "").strip().lower() == "true" or img.has_attr("hidden"):
        return True
    return bool(_HIDDEN_STYLE.search(img.get("style") or ""))


def image_alt_audit(soup: BeautifulSoup) -> dict:
    """images: content images; images_no_alt: content images with no alt attribute at all (alt="" marks a
    decorative image and is correct); images_no_alt_src: the src of the first of them, for the evidence."""
    imgs = [i for i in soup.find_all("img") if not _skip_image(i)]
    missing = [i for i in imgs if not i.has_attr("alt")]
    srcs = [(i.get("src") or i.get("data-src") or "").strip()[:300] for i in missing]
    return {"images": len(imgs), "images_no_alt": len(missing),
            "images_no_alt_src": [s for s in srcs if s][:ALT_SRC_IN_EVIDENCE]}


def parse_page(url: str, final_url: str, html: str, host: str) -> dict:
    tag_ids = extract_tag_ids(html)
    soup = BeautifulSoup(html, "html.parser")
    head_title = soup.title.get_text(" ", strip=True) if soup.title else None

    def meta(name=None, prop=None):
        el = soup.find("meta", attrs={"name": re.compile(f"^{name}$", re.I)} if name else {"property": re.compile(f"^{prop}$", re.I)})
        return (el.get("content") or "").strip() if el and el.get("content") is not None else None

    canon_el = soup.find("link", rel=lambda v: v and "canonical" in (v if isinstance(v, list) else [v]))
    canonical = urljoin(final_url, canon_el["href"]) if canon_el and canon_el.get("href") else None
    robots = (meta("robots") or "").lower()
    heads = {f"h{i}": [h.get_text(" ", strip=True)[:300] for h in soup.find_all(f"h{i}")][:30] for i in (1, 2, 3)}
    schema_types = []
    for s in soup.find_all("script", type=re.compile("ld\\+json", re.I)):
        try:
            data = json.loads(s.string or "")
        except (ValueError, TypeError):
            continue
        stack = data if isinstance(data, list) else [data]
        while stack:
            d = stack.pop()
            if isinstance(d, dict):
                t = d.get("@type")
                schema_types += t if isinstance(t, list) else ([t] if t else [])
                stack += [v for v in d.values() if isinstance(v, (dict, list))]
            elif isinstance(d, list):
                stack += d
    internal, external = [], 0
    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        if href.startswith(("mailto:", "tel:", "javascript:", "#")):
            continue
        absu = urljoin(final_url, href)
        if urlparse(absu).scheme not in ("http", "https"):
            continue
        if same_site(absu, host):
            internal.append(norm_url(absu))
        else:
            external += 1
    img_audit = image_alt_audit(soup)  # before _text_words removes <noscript>
    html_el = soup.find("html")
    scripts = len(soup.find_all("script"))
    entity = extract_entity_text(soup)  # JSON-LD names, tables and footer text for the brand and facts families
    data_refs = extract_data_refs(soup, final_url, host)  # before _text_words removes the inline scripts
    words = _text_words(soup)
    main = extract_main_content(soup, final_url, host)  # opening text and paragraphs for the answer first and evidence families
    clarity_found, clarity_id = clarity_tag(html)
    return {
        "title": head_title, "meta_description": meta("description"), "meta_robots": robots or None,
        "noindex": "noindex" in robots, "canonical": canonical,
        "h1": heads["h1"], "h2": heads["h2"][:20], "h3": heads["h3"][:20],
        "word_count": words, "schema_types": sorted(set(str(t) for t in schema_types))[:20],
        "internal_links": list(dict.fromkeys(internal))[:300], "internal_link_count": len(internal), "external_link_count": external,
        **img_audit,
        "lang": html_el.get("lang") if html_el else None,
        "viewport": bool(soup.find("meta", attrs={"name": re.compile("^viewport$", re.I)})),
        "og_title": meta(prop="og:title"),
        "needs_render": words < 50 and scripts >= 5,
        "clarity_tag": clarity_found, "clarity_project_id": clarity_id,
        **main,
        **entity,
        "data_refs": data_refs,
        **tag_ids,
    }


# ── names, tables and footer text (brand and facts families) ──
DATA_TYPES = {"text/csv", "application/csv", "application/json", "text/plain"}
DATA_TEXT_CHARS = 20000
ENTITY_SCHEMA_FIELDS = ("name", "legalName", "alternateName")
ENTITY_MAX_NAMES = 20
ENTITY_TABLES = 5
ENTITY_TABLE_CHARS = 2000
ENTITY_FOOTER_CHARS = 600


def extract_entity_text(soup: BeautifulSoup) -> dict:
    """schema_names: [{type, field, value}] for the name, legalName and alternateName of every
    JSON-LD node; tables: the text of the first tables, one row per line; footer_text: the
    footer's text. Only text that is on the page, capped."""
    names = []
    for s in soup.find_all("script", type=re.compile("ld\\+json", re.I)):
        try:
            data = json.loads(s.string or "")
        except (ValueError, TypeError):
            continue
        stack = data if isinstance(data, list) else [data]
        while stack and len(names) < ENTITY_MAX_NAMES:
            d = stack.pop(0)
            if isinstance(d, dict):
                t = d.get("@type")
                t = ", ".join(map(str, t)) if isinstance(t, list) else (str(t) if t else None)
                for f in ENTITY_SCHEMA_FIELDS:
                    for v in (d.get(f) if isinstance(d.get(f), list) else [d.get(f)]):
                        if isinstance(v, str) and v.strip() and len(names) < ENTITY_MAX_NAMES:
                            names.append({"type": t, "field": f, "value": v.strip()[:200]})
                stack += [v for v in d.values() if isinstance(v, (dict, list))]
            elif isinstance(d, list):
                stack += d
    tables = []
    for tb in soup.find_all("table")[:ENTITY_TABLES]:
        rows = [" | ".join(c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])) for tr in tb.find_all("tr")]
        text = "\n".join(r for r in rows if r.strip())[:ENTITY_TABLE_CHARS]
        if text:
            tables.append(text)
    foot = soup.find("footer")
    footer = re.sub(r"\s+", " ", foot.get_text(" ", strip=True)).strip()[:ENTITY_FOOTER_CHARS] if foot else None
    return {"schema_names": names, "tables": tables, "footer_text": footer or None}


# ── data files referenced by pages (PDF-08, brand family) ──
# CSV and JSON files that pages load outside their HTML (download links, script src,
# data-src, fetch() calls with a literal URL in inline scripts). Same host only; a
# bounded number is fetched after the page crawl; the rest are listed with the reason.
DATA_FILE_EXT = re.compile(r"\.(csv|json)$", re.I)
DATA_FILES_MAX = 20
DATA_FILE_MAX_BYTES = 1_000_000
DATA_REFS_PER_PAGE = 50
DATA_FILES_LISTED = 200
_FETCH_URL = re.compile(r"""\bfetch\(\s*(['"`])([^'"`$\s{}]+)\1\s*[,)]""")


def _data_path(u: str) -> bool:
    return bool(DATA_FILE_EXT.search(urlparse(u).path or ""))


def extract_data_refs(soup: BeautifulSoup, final_url: str, host: str) -> list[dict]:
    """[{url, via}] for same host CSV and JSON files the page references: a href or any src
    ending .csv or .json, data-src ending .csv or .json, and fetch() calls with a literal URL in
    inline scripts (any path: whether it really is a data file is decided by its content type
    when it is fetched). In page order, no repeats, capped."""
    out, seen = [], set()

    def add(raw, via, need_ext=True):
        raw = (raw or "").strip()
        if not raw or raw.startswith(("data:", "javascript:", "mailto:", "#")):
            return
        try:
            u = urljoin(final_url, raw)
            if urlparse(u).scheme not in ("http", "https") or not same_site(u, host) or (need_ext and not _data_path(u)):
                return
            u = norm_url(u)
        except ValueError:  # a malformed URL (e.g. a broken IPv6 host) is not a data file reference
            return
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in u):  # control characters: httpx refuses the URL
            return
        if u not in seen and len(out) < DATA_REFS_PER_PAGE:
            seen.add(u)
            out.append({"url": u, "via": via})

    for el in soup.find_all(True):
        if el.name == "a" and el.get("href"):
            add(el["href"], "a href")
        if el.get("src"):
            add(el["src"], f"{el.name} src")
        if el.name == "object" and el.get("data"):
            add(el["data"], "object data")
        if el.get("data-src"):
            add(el["data-src"], "data-src")
        if el.name == "script" and not el.get("src") and el.string:
            for m in _FETCH_URL.finditer(el.string):
                add(m.group(2), "fetch()", need_ext=False)
    return out


def _data_type(ctype: str) -> bool:
    ctype = (ctype or "").lower()
    return ctype in DATA_TYPES or ctype.endswith("+json")


def fetch_data_files(c: httpx.Client, pages: list[dict], host: str, allowed=None, max_files: int = DATA_FILES_MAX,
                     max_bytes: int = DATA_FILE_MAX_BYTES) -> tuple[list[dict], dict]:
    """Fetch up to max_files same host data files referenced by the crawled pages (data_refs),
    one at a time, each read up to max_bytes. Files already fetched as crawl pages are not fetched
    again (their text is on the page record). Returns (files, summary): files are
    [{url, final_url, status, content_type, bytes, referenced_by, via, text}] for files whose text
    was read; summary lists every referenced file that was not read, with the reason."""
    crawled = {p.get("url") for p in pages} | {p.get("final_url") for p in pages if p.get("final_url")}
    refs: dict[str, dict] = {}
    for p in pages:
        for r in p.get("data_refs") or []:
            e = refs.setdefault(r["url"], {"referenced_by": [], "via": []})
            if p["url"] not in e["referenced_by"] and len(e["referenced_by"]) < 5:
                e["referenced_by"].append(p["url"])
            if r["via"] not in e["via"]:
                e["via"].append(r["via"])
    files, fetched, not_fetched, already = [], [], [], []
    tried = 0
    for u, e in refs.items():
        if u in crawled:
            already.append(u)
            continue
        if allowed is not None and not allowed(u):
            not_fetched.append({"url": u, "reason": "blocked by robots.txt"})
            continue
        if tried >= max_files:
            not_fetched.append({"url": u, "reason": f"over the cap of {max_files} data files per crawl"})
            continue
        tried += 1
        try:
            with c.stream("GET", u) as r:
                ctype = r.headers.get("content-type", "").split(";")[0].strip().lower()
                final = norm_url(str(r.url))
                size = r.headers.get("content-length")
                if r.status_code != 200:
                    not_fetched.append({"url": u, "reason": f"HTTP {r.status_code}"})
                    continue
                if not same_site(final, host):
                    not_fetched.append({"url": u, "reason": f"redirected off the site to {final}"})
                    continue
                if not _data_type(ctype) and not (_data_path(final) and "html" not in ctype):
                    not_fetched.append({"url": u, "reason": f"not a data file (content type {ctype or 'missing'})"})
                    continue
                if size and size.isdigit() and int(size) > max_bytes:
                    not_fetched.append({"url": u, "reason": f"larger than {max_bytes} bytes ({size} bytes)"})
                    continue
                buf = bytearray()
                for chunk in r.iter_bytes():
                    buf += chunk
                    if len(buf) > max_bytes:
                        break
                if len(buf) > max_bytes:
                    not_fetched.append({"url": u, "reason": f"larger than {max_bytes} bytes"})
                    continue
                text = bytes(buf).decode(r.encoding or "utf-8", errors="replace")
        except (httpx.HTTPError, httpx.InvalidURL, httpx.StreamError, ValueError) as ex:
            not_fetched.append({"url": u, "reason": f"request failed ({type(ex).__name__})"})
            continue
        rec = {"url": u, "final_url": final, "status": 200, "content_type": ctype, "bytes": len(buf),
               "referenced_by": e["referenced_by"], "via": e["via"]}
        fetched.append(rec)
        files.append({**rec, "text": text})
    summary = {"referenced": len(refs), "max_files": max_files, "max_bytes": max_bytes, "fetched": fetched,
               "already_crawled": already[:DATA_FILES_LISTED], "not_fetched": not_fetched[:DATA_FILES_LISTED],
               "not_fetched_count": len(not_fetched), "not_fetched_reasons": _reason_counts(not_fetched)}
    return files, summary


def _reason_counts(not_fetched: list[dict]) -> dict:
    """{reason without its detail: count} over every file not read (the listed ones are capped)."""
    why = {}
    for x in not_fetched:
        k = x["reason"].split(" (")[0].split(" to http")[0]
        why[k] = why.get(k, 0) + 1
    return why


# A 5xx or 429 is often the host throttling the crawl, not a broken page (QA F-05, 2026-12-14: 32 false
# "HTTP 500" recommendations on URLs that answer 200). Such answers are asked again after a pause before the
# status is stored; only a status that repeats is kept.
TRANSIENT_STATUS = {429, 500, 502, 503, 504}
TRANSIENT_RETRIES = 2
TRANSIENT_WAIT_S = 3.0


def _get_retry(c: httpx.Client, url: str, method: str = "GET", wait: float | None = None):
    wait = TRANSIENT_WAIT_S if wait is None else wait
    r = c.request(method, url)
    for i in range(TRANSIENT_RETRIES):
        if r.status_code not in TRANSIENT_STATUS:
            break
        time.sleep(wait * (i + 1))
        r = c.request(method, url)
    return r


def fetch_page(c: httpx.Client, url: str, host: str) -> dict:
    rec = {"url": url, "status": None, "final_url": None, "redirects": 0, "content_type": None, "error": None}
    try:
        r = _get_retry(c, url)
    except httpx.HTTPError as e:
        rec["error"] = type(e).__name__
        return rec
    rec.update(status=r.status_code, final_url=norm_url(str(r.url)), redirects=len(r.history),
               content_type=r.headers.get("content-type", "").split(";")[0])
    if r.status_code == 200 and "html" in (rec["content_type"] or "") and len(r.content) <= MAX_BYTES:
        rec.update(parse_page(url, rec["final_url"], r.text, host))
    elif r.status_code == 200 and (rec["content_type"] or "") in DATA_TYPES and len(r.content) <= MAX_BYTES:
        rec["data_text"] = r.text[:DATA_TEXT_CHARS]  # a crawled data file (CSV, JSON, text): its text, for the brand family
    return rec


def head_status(c: httpx.Client, url: str):
    try:
        r = c.head(url)
        if r.status_code in (405, 501):
            r = c.get(url)
        if r.status_code in TRANSIENT_STATUS:
            r = _get_retry(c, url)
        return r.status_code
    except httpx.HTTPError:
        return None


# ── main content text and redirect hops (answer first, evidence, internal links families) ──
MAIN_LEAD_WORDS = 150  # opening words of the main content kept per page
MAIN_PARA_MAX = 80  # paragraphs kept per page
MAIN_PARA_CHARS = 500  # characters kept per paragraph
MAIN_TOTAL_CHARS = 15000  # characters kept per page across all paragraphs
MAIN_LINKS_PER_PARA = 10
MAIN_LINKS_TOTAL = 200  # links kept per page across all paragraphs (keeps ve_crawl_pages docs small)
_MAIN_BLOCKS = ["p", "li", "blockquote", "dd"]
_MAIN_CHROME = {"nav", "header", "footer", "aside", "form"}


def _main_root(soup: BeautifulSoup):
    for el in (soup.find("main"), soup.find(attrs={"role": "main"}), soup.find("article")):
        if el is not None and len(el.get_text(" ", strip=True)) >= 200:
            return el
    return soup.body or soup


def _in_chrome(el, root) -> bool:
    par = el.parent
    while par is not None and par is not root:
        if par.name in _MAIN_CHROME:
            return True
        par = par.parent
    return False


def extract_main_content(soup: BeautifulSoup, final_url: str, host: str) -> dict:
    """The page's main content as plain text: main_lead (the first MAIN_LEAD_WORDS
    words of paragraph and list text, one block per line) and main_paragraphs
    ([{tag, text, links: [{url, internal, text}]}], capped). Navigation, header,
    footer, aside and form blocks are left out. Only text that is on the page."""
    root = _main_root(soup)
    lead, lead_n, paras, total, nlinks = [], 0, [], 0, 0
    for el in root.find_all(_MAIN_BLOCKS):
        if el.find(_MAIN_BLOCKS) is not None or _in_chrome(el, root):
            continue
        text = re.sub(r"\s+", " ", el.get_text(" ", strip=True)).strip()
        if not text:
            continue
        if lead_n < MAIN_LEAD_WORDS:
            w = text.split()[: MAIN_LEAD_WORDS - lead_n]
            lead.append(" ".join(w))
            lead_n += len(w)
        if len(paras) < MAIN_PARA_MAX and total < MAIN_TOTAL_CHARS:
            links = []
            for a in el.find_all("a", href=True)[:max(0, min(MAIN_LINKS_PER_PARA, MAIN_LINKS_TOTAL - nlinks))]:
                href = a["href"].strip()
                if href.startswith(("mailto:", "tel:", "javascript:", "#")):
                    continue
                absu = urljoin(final_url, href)
                if urlparse(absu).scheme not in ("http", "https"):
                    continue
                internal = same_site(absu, host)
                links.append({"url": norm_url(absu) if internal else absu[:300], "internal": internal, "text": a.get_text(" ", strip=True)[:80]})
            nlinks += len(links)
            t = text[:MAIN_PARA_CHARS]
            paras.append({"tag": el.name, "text": t, "links": links})
            total += len(t)
    return {"main_lead": "\n".join(lead), "main_lead_words": lead_n, "main_paragraphs": paras, "main_root": root.name}


def head_final(c: httpx.Client, url: str) -> tuple:
    """(status, final_url, redirect hops) of a linked URL; (None, None, 0) when the request failed."""
    try:
        r = c.head(url)
        if r.status_code in (405, 501):
            r = c.get(url)
        if r.status_code in TRANSIENT_STATUS:
            r = _get_retry(c, url)
        return r.status_code, norm_url(str(r.url)), len(r.history)
    except httpx.HTTPError:
        return None, None, 0


def link_redirect_map(pages: list[dict], checked: dict) -> dict:
    """{linked url: {final_url, hops, status}} for every URL that answered with a redirect:
    crawled pages (fetch_page records redirects and final_url) plus linked URLs checked by head_final."""
    out = {}
    for u, (s, fin, hops) in checked.items():
        if hops and fin and fin != u:
            out[u] = {"final_url": fin, "hops": hops, "status": s}
    for p in pages:
        if p.get("redirects") and p.get("final_url") and p["final_url"] != p["url"]:
            out.setdefault(p["url"], {"final_url": p["final_url"], "hops": p["redirects"], "status": p.get("status")})
    return out


# ── JavaScript render (optional) ─────────────────────────────────────────────
RENDER_BLOCK = {"image", "font", "media"}


class RenderUnavailable(Exception):
    pass


def _playwright_render(urls: list[str], timeout_ms: int = config.RENDER_TIMEOUT_MS) -> dict:
    """Render each URL in headless Chromium. Returns {url: {"html", "error"}}.
    Raises RenderUnavailable when Playwright or its browser is missing."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise RenderUnavailable("rendering skipped: playwright not installed")
    out = {}
    try:
        pw = sync_playwright().start()
    except Exception as e:  # e.g. called inside a running asyncio loop
        raise RenderUnavailable(f"rendering skipped: playwright could not start ({type(e).__name__})")
    try:
        try:
            browser = pw.chromium.launch(headless=True)
        except Exception as e:
            raise RenderUnavailable(f"rendering skipped: Chromium for Playwright could not be launched ({type(e).__name__}); "
                                    "install it with: python -m playwright install --with-deps chromium")
        try:
            ctx = browser.new_context(user_agent=config.USER_AGENT)
            ctx.route("**/*", lambda route: route.abort() if route.request.resource_type in RENDER_BLOCK else route.continue_())
            for u in urls:
                page = ctx.new_page()
                t0 = time.monotonic()
                try:
                    resp = page.goto(u, timeout=timeout_ms, wait_until="load")
                    left = timeout_ms - (time.monotonic() - t0) * 1000
                    if left > 500:
                        try:
                            page.wait_for_load_state("networkidle", timeout=min(left, 5000))
                        except Exception:
                            pass  # busy pages never go idle; the loaded DOM is still usable
                    st = resp.status if resp else None
                    out[u] = {"html": None, "error": f"HTTP {st}"} if st and st >= 400 else {"html": page.content(), "error": None}
                except Exception as e:
                    out[u] = {"html": None, "error": type(e).__name__}
                finally:
                    page.close()
        finally:
            browser.close()
    finally:
        pw.stop()
    return out


def render_flagged(pages: list[dict], host: str, max_n: int = config.RENDER_MAX, renderer=None) -> dict:
    """Render up to max_n pages flagged needs_render and replace their parsed fields
    with the rendered parse. needs_render stays True (the server HTML still lacks the
    content); html_word_count keeps the plain HTML word count."""
    flagged = [p for p in pages if p.get("needs_render") and p.get("status") == 200]
    summary = {"flagged": len(flagged), "attempted": 0, "rendered": 0, "failed": 0, "max": max_n, "note": None}
    if not flagged:
        return summary
    if max_n <= 0:
        summary["note"] = "rendering skipped: RENDER_MAX is 0"
        return summary
    todo = flagged[:max_n]
    keys = [p.get("final_url") or p["url"] for p in todo]
    try:
        res = (renderer or _playwright_render)(keys)
    except RenderUnavailable as e:
        summary["note"] = str(e)
        for p in todo:
            p.update(rendered=False, render_error=str(e))
        return summary
    for p, key in zip(todo, keys):
        summary["attempted"] += 1
        r = (res or {}).get(key) or {}
        if r.get("html"):
            parsed = parse_page(p["url"], key, r["html"], host)
            still_thin = parsed.pop("needs_render")
            for k in TAG_FIELDS:  # keep the server HTML tag ids: after rendering, tags injected by GTM would look hard coded
                parsed.pop(k, None)
            html_words = p.get("word_count")
            p.update(parsed)
            p.update(needs_render=True, rendered=True, html_word_count=html_words, thin_after_render=still_thin, render_error=None)
            summary["rendered"] += 1
        else:
            p.update(rendered=False, render_error=r.get("error") or "the renderer returned no HTML")
            summary["failed"] += 1
    if len(flagged) > max_n:
        summary["note"] = f"{len(flagged) - max_n} more flagged pages were not rendered (RENDER_MAX is {max_n})."
    return summary


def build_blog_inventory(disc: dict, pagination_posts: list[dict], pages: list[dict]) -> list[dict]:
    """One row per blog post found in the sitemap, the RSS feed or blog listing pages.
    A missing title is filled only from the crawled page's own <title>."""
    inv = {}

    def put(url, source, title=None, lastmod=None, published=None):
        it = inv.get(url)
        if it is None:
            it = inv[url] = {"url": url, "title": None, "source": source, "sources": [], "lastmod": None, "published": None}
        if source not in it["sources"]:
            it["sources"].append(source)
        it["title"] = it["title"] or title
        it["lastmod"] = it["lastmod"] or lastmod
        it["published"] = it["published"] or published

    for x in disc.get("sitemap_blog") or []:
        put(x["url"], "sitemap", lastmod=x.get("lastmod"))
    for x in disc.get("feed_items") or []:
        put(x["url"], "rss", x.get("title"), published=x.get("published"))
    for x in pagination_posts:
        put(x["url"], "pagination", x.get("title"), published=x.get("published"))
    titles = {p["url"]: p.get("title") for p in pages if p.get("title")}
    for it in inv.values():
        it["title"] = it["title"] or titles.get(it["url"])
    return list(inv.values())


# ── whole site ───────────────────────────────────────────────────────────────
# Crawlers the AI answer engines use, from the catalogue shared with the plugin (rules/ai_bots.json):
# search, user fetch and training agents. signals.py fails readiness only for search and user agents (G10).
def ai_bot_tokens() -> list[str]:
    return [b["token"] for b in ruleset.ai_bots()["bots"]]


AI_BOTS = ai_bot_tokens()


def sample_pages(queue: list[str], base: str, max_pages: int, when: datetime | None = None) -> tuple[list[str], int, bool, int]:
    """Pages to fetch: all of them up to max_pages. Above the cap the home page plus a slice that moves on by
    max_pages every ISO week, so every page is checked in turn (ENG-20). Returns (queue, discovered, sampled, offset)."""
    n = len(queue)
    if n <= max_pages:
        return queue, n, False, 0
    rest = [u for u in queue if u != base]
    take = max_pages - 1 if base in queue else max_pages
    week = (when or datetime.now(timezone.utc)).isocalendar()
    offset = ((week[0] * 53 + week[1]) * take) % len(rest) if rest else 0
    picked = (rest[offset:] + rest[:offset])[:take]
    return ([base] if base in queue else []) + picked, n, True, offset


def crawl_site(site_url: str, max_pages: int = config.MAX_PAGES, progress=None) -> dict:
    base = norm_url(site_url if site_url.startswith("http") else f"https://{site_url}")
    host = urlparse(base).netloc
    host = host[4:] if host.startswith("www.") else host
    started = datetime.now(timezone.utc)
    with http_client() as c:
        home = fetch_page(c, base, host)
        if home["status"] is None or home["status"] >= 400:
            why = f"HTTP {home['status']}" if home["status"] else (home["error"] or "no response")
            return {"status": "blocked" if home["status"] in (401, 403, 429, 503) else "error",
                    "error": f"The home page could not be fetched ({why}).", "pages": [home], "discovery": {}, "host": host,
                    "started_at": started, "finished_at": datetime.now(timezone.utc)}
        disc = discover(c, base, host)
        rp = disc.pop("_robots")
        # GEO: can the AI engines' crawlers read the site, and is there an llms.txt?
        disc["ai_bots"] = {b: bool(rp.can_fetch(b, base)) for b in ai_bot_tokens()}
        # Informational (G10): blocked training crawlers do not fail readiness; shown, never scored.
        purpose = ruleset.bot_purposes()
        disc["ai_bots_training_blocked"] = [b for b, ok in disc["ai_bots"].items() if not ok and purpose.get(b) == "training"]
        lt = _get(c, urljoin(base, "/llms.txt"))
        disc["llms_txt"] = "found" if (lt is not None and lt.status_code == 200 and "html" not in (lt.headers.get("content-type") or "")) else "missing"
        llms_text = lt.text[:DATA_TEXT_CHARS] if disc["llms_txt"] == "found" else None  # read by the brand family, not stored
        # Blog listing pages: follow rel=next / page 2, 3 ... from blog index URLs.
        home_links = home.get("internal_links") or []
        index_urls = list(dict.fromkeys(u for u in disc["sitemap_urls"] + home_links if is_blog_index(u)))[:3]
        pag_pages, pag_posts = [], []

        def _fetch_html(u):
            r = _get(c, u)
            if r is None or r.status_code != 200 or "html" not in r.headers.get("content-type", "") or len(r.content) > MAX_BYTES:
                return None
            return r.text

        if index_urls and progress:
            progress("crawl", f"following {len(index_urls)} blog listing pages")
        for iu in index_urls:
            res = paginate(_fetch_html, iu, host, config.PAGINATION_MAX, allowed=lambda u: rp.can_fetch(config.USER_AGENT, u))
            pag_pages += [u for u in res["pages"] if u not in pag_pages]
            known = {x["url"] for x in pag_posts}
            pag_posts += [x for x in res["posts"] if x["url"] not in known]
        disc["blog_index_urls"] = index_urls
        disc["pagination_pages"] = pag_pages
        disc["pagination_posts"] = [x["url"] for x in pag_posts]

        candidates = [base] + disc["sitemap_urls"] + disc["feed_urls"] + disc["pagination_posts"]
        seen, queue = set(), []
        for u in candidates:
            if u not in seen:
                seen.add(u)
                queue.append(u)
        blocked_by_robots = [u for u in queue if not rp.can_fetch(config.USER_AGENT, u)]
        queue = [u for u in queue if u not in set(blocked_by_robots)]
        queue, disc["discovered_urls"], disc["sampled"], disc["sample_offset"] = sample_pages(queue, base, max_pages)
        if progress:
            progress("crawl", f"{len(queue)} pages to fetch")

        pages = [home]
        todo = [u for u in queue if u != base]
        with ThreadPoolExecutor(max_workers=config.CRAWL_WORKERS) as ex:
            for i, p in enumerate(ex.map(cost_events.run_in_scope(lambda u: fetch_page(c, u, host)), todo), 1):
                p["in_sitemap"] = p["url"] in set(disc["sitemap_urls"])
                pages.append(p)
                if progress and i % 25 == 0:
                    progress("crawl", f"{i + 1} of {len(queue)} pages fetched")
        home["in_sitemap"] = base in set(disc["sitemap_urls"])

        # Pages whose server HTML is nearly empty: render them in headless Chromium.
        if any(p.get("needs_render") for p in pages):
            if progress:
                progress("crawl", "rendering pages that need JavaScript")
            disc["render"] = render_flagged(pages, host, config.RENDER_MAX)
            if disc["render"]["note"]:
                disc["notes"].append(disc["render"]["note"])
        else:
            disc["render"] = {"flagged": 0, "attempted": 0, "rendered": 0, "failed": 0, "max": config.RENDER_MAX, "note": None}

        # Internal links that point at URLs we did not fetch: check their status.
        fetched = {p["url"] for p in pages} | {p.get("final_url") for p in pages}
        targets = []
        for p in pages:
            for l in p.get("internal_links", []):
                if l not in fetched and l not in targets and not SKIP_EXT.search(l):
                    targets.append(l)
        targets = targets[:300]
        link_status, link_checked = {}, {}
        if targets:
            if progress:
                progress("crawl", f"checking {len(targets)} linked URLs")
            with ThreadPoolExecutor(max_workers=config.CRAWL_WORKERS) as ex:
                for u, res in zip(targets, ex.map(cost_events.run_in_scope(lambda u: head_final(c, u)), targets)):
                    link_status[u] = res[0]
                    link_checked[u] = res
        for p in pages:
            if p.get("status") is not None:
                link_status.setdefault(p["url"], p["status"])

        # CSV and JSON files the pages load outside their HTML (brand family): a bounded number, same host, robots.txt respected.
        data_files, disc["data_files"] = fetch_data_files(c, pages, host, allowed=lambda u: rp.can_fetch(config.USER_AGENT, u))
        if disc["data_files"]["not_fetched_count"]:
            why = disc["data_files"]["not_fetched_reasons"]
            disc["notes"].append(f'{disc["data_files"]["not_fetched_count"]} data files referenced by pages were not read: '
                                 + "; ".join(f"{n} {k}" for k, n in why.items()) + ".")

    disc["blocked_by_robots"] = blocked_by_robots[:200]
    blog_inventory = build_blog_inventory(disc, pag_posts, pages)
    return {"status": "ok", "error": None, "pages": pages, "discovery": disc, "link_status": link_status, "blog_inventory": blog_inventory,
            "llms_txt_text": llms_text,
            "data_files": data_files,  # [{url, ..., text}]: read by the brand family, not stored (the summary is in discovery)
            "link_redirects": link_redirect_map(pages, link_checked),
            "host": host, "base": base, "started_at": started, "finished_at": datetime.now(timezone.utc)}
