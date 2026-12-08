"""Rules v1: deterministic checks over the crawl (and DataForSEO ranks when
present). Same crawl in, same findings out. Every finding carries evidence (the
URL plus the measured value); a rule never fires without it.

Each finding: { rule_id, family, priority (1 high .. 3 low), url, problem, fix,
evidence: { metrics: {...}, selector }, apply_field (seo_title|seo_description|None) }"""
from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict

RULESET = "rules/v1"

TITLE_MAX, TITLE_MIN = 60, 30
META_MAX, META_MIN = 160, 70
THIN_WORDS = 300

# Plain names for the Analyze summary (one line per rule).
RULE_NAMES = {
    "site.sitemap_missing": "No XML sitemap found", "site.lang_missing": "No language set on the <html> tag",
    "site.viewport_missing": "No mobile viewport tag", "page.unreachable": "Page did not respond",
    "page.http_error": "Page returns an error (4xx/5xx)", "page.sitemap_redirect": "Sitemap lists a redirecting URL",
    "page.noindex_in_sitemap": "In the sitemap but set to noindex", "page.needs_js": "Content needs JavaScript to show",
    "title.missing": "Missing title", "title.too_long": "Title too long (over 60 characters)", "title.too_short": "Title too short (under 30 characters)",
    "title.duplicate": "Same title as another page", "meta.missing": "Missing meta description",
    "meta.too_long": "Meta description too long (over 160 characters)", "meta.too_short": "Meta description too short (under 70 characters)",
    "meta.duplicate": "Same meta description as another page", "h1.missing": "No H1 heading", "h1.multiple": "More than one H1 heading",
    "content.thin": "Thin content (under 300 words)", "canonical.other": "Canonical points to another URL",
    "schema.missing": "No structured data (JSON-LD)", "img.alt_missing": "Images without alt text",
    "links.broken_internal": "Broken internal links", "kw.striking_distance_title": "Ranks 4 to 20 for a keyword its title does not use",
}


def ruleset_version() -> str:
    import os
    src = open(__file__, "rb").read() + open(os.path.join(os.path.dirname(__file__), "signals.py"), "rb").read()
    return f"{RULESET}+{hashlib.sha256(src).hexdigest()[:10]}"


def _f(rule_id, family, priority, url, problem, fix, metrics=None, selector=None, apply_field=None):
    return {"rule_id": rule_id, "family": family, "priority": priority, "url": url, "problem": problem, "fix": fix,
            "evidence": {"metrics": metrics or {}, "selector": selector}, "apply_field": apply_field}


def _ok_html(p):
    return p.get("status") == 200 and "html" in (p.get("content_type") or "") and "word_count" in p


def evaluate(crawl: dict, keywords: list[dict] | None = None) -> list[dict]:
    pages = crawl.get("pages") or []
    disc = crawl.get("discovery") or {}
    base = crawl.get("base")
    link_status = crawl.get("link_status") or {}
    out = []

    # ── site level ──
    if base and not disc.get("sitemaps"):
        out.append(_f("site.sitemap_missing", "Indexing", 1, base, "No XML sitemap was found.",
                      "Publish an XML sitemap (your SEO plugin can generate one) and add a Sitemap: line to robots.txt, then submit it in Search Console.",
                      {"checked": "robots.txt, /sitemap.xml, /sitemap_index.xml, /wp-sitemap.xml"}))
    home = pages[0] if pages else None
    if home and _ok_html(home):
        if not home.get("lang"):
            out.append(_f("site.lang_missing", "Technical", 3, home["url"], "The <html> tag has no lang attribute.",
                          'Set the site language (WordPress: Settings, General, Site Language) so the theme outputs <html lang="...">.', {"lang": None}, "html"))
        if not home.get("viewport"):
            out.append(_f("site.viewport_missing", "Technical", 2, home["url"], "No mobile viewport meta tag.",
                          'Add <meta name="viewport" content="width=device-width, initial-scale=1"> in the theme header.', {"viewport": False}, "meta[name=viewport]"))

    # ── per page ──
    live = [p for p in pages if _ok_html(p)]
    indexable = [p for p in live if not p.get("noindex")]
    for p in pages:
        u, st = p["url"], p.get("status")
        if st is None:
            out.append(_f("page.unreachable", "Technical", 1, u, "The page did not respond.",
                          "Check the server and hosting for this URL; it timed out or refused the connection.", {"error": p.get("error")}))
        elif st >= 400:
            out.append(_f("page.http_error", "Technical", 1, u, f"The page returns HTTP {st}.",
                          "Restore the page or 301 redirect it to the closest live page, and remove it from the sitemap.",
                          {"status": st, "in_sitemap": bool(p.get("in_sitemap"))}))
        elif p.get("redirects") and p.get("in_sitemap"):
            out.append(_f("page.sitemap_redirect", "Indexing", 2, u, "The sitemap lists a URL that redirects.",
                          f"List the final URL ({p.get('final_url')}) in the sitemap instead.",
                          {"redirects": p.get("redirects"), "final_url": p.get("final_url")}))
    for p in live:
        u = p["url"]
        if p.get("noindex") and p.get("in_sitemap"):
            out.append(_f("page.noindex_in_sitemap", "Indexing", 1, u, "The page is in the sitemap but tells Google not to index it.",
                          "Either remove noindex (if the page should rank) or remove it from the sitemap.", {"meta_robots": p.get("meta_robots")}, "meta[name=robots]"))
        if p.get("needs_render"):
            out.append(_f("page.needs_js", "Technical", 2, u, "Almost no text is in the HTML; the content seems to need JavaScript.",
                          "Make sure the main content is in the server HTML (server rendering or a static fallback) so search and AI crawlers can read it.",
                          {"word_count": p.get("html_word_count", p.get("word_count")), "rendered": bool(p.get("rendered")),
                           "rendered_word_count": p.get("word_count") if p.get("rendered") else None}))
    for p in indexable:
        u = p["url"]
        t = (p.get("title") or "").strip()
        m = (p.get("meta_description") or "").strip()
        if not t:
            out.append(_f("title.missing", "Titles", 1, u, "The page has no <title>.", "Write a unique title of 30 to 60 characters that names the page topic.", {"title_length": 0}, "title", "seo_title"))
        elif len(t) > TITLE_MAX:
            out.append(_f("title.too_long", "Titles", 2, u, f"The title is {len(t)} characters, so Google will likely cut it.",
                          f"Shorten it to {TITLE_MAX} characters or fewer, keeping the main topic at the start.", {"title": t, "title_length": len(t)}, "title", "seo_title"))
        elif len(t) < TITLE_MIN:
            out.append(_f("title.too_short", "Titles", 3, u, f"The title is only {len(t)} characters.",
                          "Make it more descriptive (30 to 60 characters): topic, then a qualifier or the brand.", {"title": t, "title_length": len(t)}, "title", "seo_title"))
        if not m:
            out.append(_f("meta.missing", "Meta descriptions", 2, u, "The page has no meta description.",
                          "Write a 70 to 160 character summary that answers what the page offers.", {"meta_length": 0}, "meta[name=description]", "seo_description"))
        elif len(m) > META_MAX:
            out.append(_f("meta.too_long", "Meta descriptions", 3, u, f"The meta description is {len(m)} characters, so it will be cut.",
                          f"Trim it to {META_MAX} characters or fewer.", {"meta": m, "meta_length": len(m)}, "meta[name=description]", "seo_description"))
        elif len(m) < META_MIN:
            out.append(_f("meta.too_short", "Meta descriptions", 3, u, f"The meta description is only {len(m)} characters.",
                          "Expand it to 70 to 160 characters with what the reader gets from the page.", {"meta": m, "meta_length": len(m)}, "meta[name=description]", "seo_description"))
        h1 = p.get("h1") or []
        if not h1:
            out.append(_f("h1.missing", "Headings", 2, u, "The page has no H1 heading.", "Add one H1 that states the page topic.", {"h1_count": 0}, "h1"))
        elif len(h1) > 1:
            out.append(_f("h1.multiple", "Headings", 3, u, f"The page has {len(h1)} H1 headings.", "Keep one H1 for the main topic and make the others H2.", {"h1_count": len(h1), "h1": h1[:5]}, "h1"))
        if p.get("word_count", 0) < THIN_WORDS and p["url"] != (home or {}).get("url"):
            out.append(_f("content.thin", "Content", 3, u, f"The page has {p.get('word_count')} words of text.",
                          "If this page should rank, expand it with the answers a searcher needs (aim for the depth of the pages that rank now).", {"word_count": p.get("word_count")}))
        can = p.get("canonical")
        if can and can.rstrip("/") != (p.get("final_url") or u).rstrip("/"):
            out.append(_f("canonical.other", "Indexing", 2, u, "The canonical tag points to a different URL.",
                          "Check this is intended. If this page should rank on its own, set its canonical to itself.", {"canonical": can}, "link[rel=canonical]"))
        if not p.get("schema_types"):
            out.append(_f("schema.missing", "Structured data", 3, u, "No structured data (JSON-LD) on the page.",
                          "Add schema that fits the page (Article for posts, Organization or LocalBusiness on the home page, FAQPage where there is a real FAQ).", {"schema_types": []}, "script[type=application/ld+json]"))
        if p.get("images_no_alt"):
            out.append(_f("img.alt_missing", "Accessibility", 3, u, f"{p['images_no_alt']} of {p.get('images')} images have no alt text.",
                          "Add short alt text that describes each meaningful image.", {"images": p.get("images"), "images_no_alt": p["images_no_alt"]}, "img:not([alt])"))
        broken = sorted({l for l in p.get("internal_links", []) if (link_status.get(l) or 0) >= 400})
        if broken:
            out.append(_f("links.broken_internal", "Links", 1, u, f"{len(broken)} internal link(s) on this page are broken.",
                          "Update or remove these links: " + ", ".join(broken[:10]), {"broken": broken[:20], "status": {b: link_status.get(b) for b in broken[:20]}}, "a[href]"))

    # duplicates across indexable pages
    for field, rid, fam, af in (("title", "title.duplicate", "Titles", "seo_title"), ("meta_description", "meta.duplicate", "Meta descriptions", "seo_description")):
        groups = defaultdict(list)
        for p in indexable:
            v = (p.get(field) or "").strip().lower()
            if v:
                groups[v].append(p["url"])
        for v, urls in groups.items():
            if len(urls) > 1:
                for u in urls[:20]:
                    out.append(_f(rid, fam, 2, u, f"{len(urls)} pages share the same {'title' if field == 'title' else 'meta description'}.",
                                  "Give each page its own wording that matches its topic.", {"shared_with": [x for x in urls if x != u][:10]},
                                  "title" if field == "title" else "meta[name=description]", af))

    # ── DataForSEO: striking distance keywords whose page title does not mention them ──
    by_url = {p.get("final_url") or p["url"]: p for p in indexable}
    seen = set()
    for k in sorted(keywords or [], key=lambda k: -(k.get("volume") or 0)):
        pos, vol, url = k.get("position"), k.get("volume") or 0, k.get("url")
        if not url or not pos or not (4 <= pos <= 20) or vol < 30:
            continue
        p = by_url.get(url.split("#")[0]) or by_url.get(url.rstrip("/") + "/") or by_url.get(url.rstrip("/"))
        if not p or p["url"] in seen:
            continue
        kw = k["keyword"]
        if kw.lower() in (p.get("title") or "").lower():
            continue
        seen.add(p["url"])
        out.append(_f("kw.striking_distance_title", "Keywords", 2, p["url"],
                      f'Ranks #{pos} for "{kw}" ({vol}/month) but the title does not use it.',
                      f'Work "{kw}" naturally into the title (and the H1 if it fits). Pages at positions 4 to 20 move most from on-page relevance.',
                      {"keyword": kw, "position": pos, "volume": vol, "difficulty": k.get("difficulty"), "title": p.get("title")}, "title", "seo_title"))
        if len(seen) >= 15:
            break

    out.sort(key=lambda f: (f["priority"], f["rule_id"], f["url"]))
    return out


def stable_key(f: dict) -> str:
    return hashlib.sha1(json.dumps([f["rule_id"], f["url"]]).encode()).hexdigest()


def summary(findings: list[dict]) -> list[dict]:
    """Issue counts per rule for the Analyze view."""
    from .signals import SIGNAL_NAMES
    names = {**RULE_NAMES, **SIGNAL_NAMES}
    agg = {}
    for f in findings:
        a = agg.setdefault(f["rule_id"], {"rule_id": f["rule_id"], "family": f["family"], "priority": f["priority"], "problem": names.get(f["rule_id"], f["rule_id"]), "count": 0, "urls": []})
        a["count"] += 1
        if len(a["urls"]) < 5:
            a["urls"].append(f["url"])
    return sorted(agg.values(), key=lambda a: (a["priority"], -a["count"]))
