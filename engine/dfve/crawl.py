"""Site crawl (PDF p.4): every page's title, meta, headings, links, canonical,
schema and word count. Page list comes from robots.txt sitemaps, the common
sitemap paths and RSS, never from a model. Blocked or failed URLs are kept with
their status so nothing is silently dropped.

Plain HTTP fetch only. Pages that look like they need JavaScript to show their
content are flagged (needs_render) rather than guessed at."""
from __future__ import annotations

import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import urldefrag, urljoin, urlparse
from urllib.robotparser import RobotFileParser
from xml.etree import ElementTree

import httpx
from bs4 import BeautifulSoup

from . import config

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
def _parse_sitemap(xml_text: str):
    urls, maps = [], []
    try:
        root = ElementTree.fromstring(xml_text.encode("utf-8", "ignore"))
    except ElementTree.ParseError:
        return urls, maps
    for el in root.iter():
        tag = el.tag.split("}")[-1]
        if tag == "loc" and el.text:
            parent_is_index = root.tag.split("}")[-1] == "sitemapindex"
            (maps if parent_is_index else urls).append(el.text.strip())
    return urls, maps


def discover(c: httpx.Client, base: str, host: str) -> dict:
    out = {"robots": None, "sitemaps": [], "sitemap_urls": [], "feed_urls": [], "notes": []}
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

    seen_maps, urls = set(), []
    while sm_queue and len(seen_maps) < MAX_SITEMAPS:
        sm = sm_queue.pop(0)
        if sm in seen_maps:
            continue
        seen_maps.add(sm)
        r = _get(c, sm)
        if r is None or r.status_code != 200 or "<" not in r.text[:200]:
            continue
        u, m = _parse_sitemap(r.text)
        if u or m:
            out["sitemaps"].append(sm)
        urls += u
        sm_queue += [x for x in m if x not in seen_maps]
    out["sitemap_urls"] = list(dict.fromkeys(norm_url(u) for u in urls if same_site(u, host) and not SKIP_EXT.search(u)))

    for fp in FEED_PATHS:
        r = _get(c, urljoin(base, fp))
        if r is not None and r.status_code == 200 and ("<rss" in r.text[:500] or "<feed" in r.text[:500]):
            links = re.findall(r"<link>([^<]+)</link>", r.text) + re.findall(r'<link[^>]+href="([^"]+)"', r.text)
            out["feed_urls"] = list(dict.fromkeys(norm_url(u) for u in links if same_site(u, host) and not SKIP_EXT.search(u)))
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


def parse_page(url: str, final_url: str, html: str, host: str) -> dict:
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
    imgs = soup.find_all("img")
    no_alt = sum(1 for i in imgs if not (i.get("alt") or "").strip())
    html_el = soup.find("html")
    scripts = len(soup.find_all("script"))
    words = _text_words(soup)
    return {
        "title": head_title, "meta_description": meta("description"), "meta_robots": robots or None,
        "noindex": "noindex" in robots, "canonical": canonical,
        "h1": heads["h1"], "h2": heads["h2"][:20], "h3": heads["h3"][:20],
        "word_count": words, "schema_types": sorted(set(str(t) for t in schema_types))[:20],
        "internal_links": list(dict.fromkeys(internal))[:300], "internal_link_count": len(internal), "external_link_count": external,
        "images": len(imgs), "images_no_alt": no_alt,
        "lang": html_el.get("lang") if html_el else None,
        "viewport": bool(soup.find("meta", attrs={"name": re.compile("^viewport$", re.I)})),
        "og_title": meta(prop="og:title"),
        "needs_render": words < 50 and scripts >= 5,
    }


def fetch_page(c: httpx.Client, url: str, host: str) -> dict:
    rec = {"url": url, "status": None, "final_url": None, "redirects": 0, "content_type": None, "error": None}
    try:
        r = c.get(url)
    except httpx.HTTPError as e:
        rec["error"] = type(e).__name__
        return rec
    rec.update(status=r.status_code, final_url=norm_url(str(r.url)), redirects=len(r.history),
               content_type=r.headers.get("content-type", "").split(";")[0])
    if r.status_code == 200 and "html" in (rec["content_type"] or "") and len(r.content) <= MAX_BYTES:
        rec.update(parse_page(url, rec["final_url"], r.text, host))
    return rec


def head_status(c: httpx.Client, url: str):
    try:
        r = c.head(url)
        if r.status_code in (405, 501):
            r = c.get(url)
        return r.status_code
    except httpx.HTTPError:
        return None


# ── whole site ───────────────────────────────────────────────────────────────
# Crawlers the AI answer engines use (search/retrieval and training).
AI_BOTS = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-SearchBot", "PerplexityBot", "Google-Extended", "Bingbot", "Applebot-Extended"]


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
        disc["ai_bots"] = {b: bool(rp.can_fetch(b, base)) for b in AI_BOTS}
        lt = _get(c, urljoin(base, "/llms.txt"))
        disc["llms_txt"] = "found" if (lt is not None and lt.status_code == 200 and "html" not in (lt.headers.get("content-type") or "")) else "missing"
        candidates = [base] + disc["sitemap_urls"] + disc["feed_urls"]
        seen, queue = set(), []
        for u in candidates:
            if u not in seen:
                seen.add(u)
                queue.append(u)
        blocked_by_robots = [u for u in queue if not rp.can_fetch(config.USER_AGENT, u)]
        queue = [u for u in queue if u not in set(blocked_by_robots)][:max_pages]
        if progress:
            progress("crawl", f"{len(queue)} pages to fetch")

        pages = [home]
        todo = [u for u in queue if u != base]
        with ThreadPoolExecutor(max_workers=config.CRAWL_WORKERS) as ex:
            for i, p in enumerate(ex.map(lambda u: fetch_page(c, u, host), todo), 1):
                p["in_sitemap"] = p["url"] in set(disc["sitemap_urls"])
                pages.append(p)
                if progress and i % 25 == 0:
                    progress("crawl", f"{i + 1} of {len(queue)} pages fetched")
        home["in_sitemap"] = base in set(disc["sitemap_urls"])

        # Internal links that point at URLs we did not fetch: check their status.
        fetched = {p["url"] for p in pages} | {p.get("final_url") for p in pages}
        targets = []
        for p in pages:
            for l in p.get("internal_links", []):
                if l not in fetched and l not in targets and not SKIP_EXT.search(l):
                    targets.append(l)
        targets = targets[:300]
        link_status = {}
        if targets:
            if progress:
                progress("crawl", f"checking {len(targets)} linked URLs")
            with ThreadPoolExecutor(max_workers=config.CRAWL_WORKERS) as ex:
                for u, s in zip(targets, ex.map(lambda u: head_status(c, u), targets)):
                    link_status[u] = s
        for p in pages:
            if p.get("status") is not None:
                link_status.setdefault(p["url"], p["status"])

    disc["blocked_by_robots"] = blocked_by_robots[:200]
    return {"status": "ok", "error": None, "pages": pages, "discovery": disc, "link_status": link_status,
            "host": host, "base": base, "started_at": started, "finished_at": datetime.now(timezone.utc)}
