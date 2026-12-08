"""Recommendations from the site's own data, next to the crawl rules:
Search Console (what Google shows and what people click), GA4 (what visitors
do after they land) and the WordPress inventory (what the site really has).

Every finding names its numbers. Nothing is estimated: a signal that needs data
the site does not have is simply not raised. Thresholds scale with the site, so
small sites still get findings and big sites are not flooded."""
from __future__ import annotations

import re
from urllib.parse import urlsplit

from .rules import _f

# Typical click-through rate by Google position (organic, desktop+mobile mix).
# Used only to say "this page gets far fewer clicks than its position should".
EXPECTED_CTR = {1: 0.28, 2: 0.15, 3: 0.10, 4: 0.07, 5: 0.05, 6: 0.04, 7: 0.03, 8: 0.03, 9: 0.025, 10: 0.02}
QUESTION = re.compile(r"^(how|what|why|when|which|who|where|can|do|does|is|are|should|best|top|vs\b)|\bvs\b|\?$", re.I)
UTILITY = re.compile(r"/(thank-?you|thanks|cart|checkout|my-account|account|login|register|lost-password|order-received|wishlist|search|privacy-policy|terms[^/]*|cookie[^/]*|refund[^/]*)/?$", re.I)
SKIP_TYPES = {"elementor_library", "wp_block", "wp_template", "wp_template_part", "wp_navigation", "attachment"}

SIGNAL_NAMES = {
    "gsc.low_ctr": "Shown on Google but rarely clicked (title and description need work)",
    "gsc.striking_distance": "Close to page 1 on Google for a real search (positions 4 to 20)",
    "gsc.question_gap": "People ask this on Google and the page does not answer it well",
    "gsc.competing_pages": "Two or more pages compete for the same search",
    "gsc.no_impressions": "Indexable page that Google never showed in 28 days",
    "bing.striking_distance": "Close to page 1 on Bing (and Copilot, which searches Bing) for a real search",
    "bing.crawl_issue": "Bing reports a crawl issue on this URL (Bing Webmaster crawl issues)",
    "gsc.not_indexed": "Google has not indexed this page (URL Inspection)",
    "gsc.canonical_mismatch": "Google picked a different canonical URL than the page declares",
    "ga4.low_engagement": "Visitors land here and leave without engaging",
    "ga4.no_key_events": "Busy page that never leads to a key event (enquiry, signup)",
    "ga4.no_ai_referrals": "No visits from AI assistants (ChatGPT, Perplexity, Gemini, Claude, Copilot)",
    "geo.ai_bots_blocked": "robots.txt blocks AI engine crawlers",
    "geo.llms_txt_missing": "No llms.txt for AI engines",
    "geo.org_schema_missing": "No Organization or LocalBusiness schema (AI engines cannot identify the business)",
    "geo.faq_schema_missing": "Question content without FAQ schema",
    "wp.not_crawlable": "Published in WordPress but not reachable from the sitemap or links",
}


def _path(u: str) -> str:
    s = urlsplit(u or "")
    return (s.path or "/").rstrip("/") or "/"


def _norm(u: str) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0].split("?")[0]).rstrip("/").lower()


def _index_fix(coverage: str) -> str:
    c = (coverage or "").lower()
    if "noindex" in c:
        return "The page carries a noindex tag. If it should rank, remove noindex (SEO plugin setting for this page), then request indexing in Search Console."
    if "robots" in c:
        return "robots.txt blocks Googlebot from this page. If it should rank, remove the Disallow rule that matches it, then request indexing."
    if "redirect" in c:
        return "This URL redirects. Link to and list the final URL in the sitemap instead of this one."
    if "soft 404" in c:
        return "Google treats the page as empty. Add real content that answers the search it targets, or redirect it if it has no purpose."
    if "404" in c or "not found" in c:
        return "The page returns not found. Restore it, or redirect it to the closest live page and remove it from the sitemap."
    if "duplicate" in c or "canonical" in c:
        return "Google sees this as a duplicate of another URL. Make the content clearly different, or set the canonical to the main URL and link to that one."
    if "crawled" in c:
        return "Google read the page and chose not to index it, usually because it adds too little. Expand it with specific, first-hand content and answers, link to it from strong related pages, then request indexing."
    if "discovered" in c:
        return "Google knows the URL but has not crawled it yet. Link to it from the home page or a busy page, keep it in the sitemap, then request indexing in Search Console."
    if "unknown" in c:
        return "Google has never seen this URL. Add it to the sitemap, link to it from related pages, then request indexing in Search Console."
    return "Open the URL in Search Console URL Inspection, fix the reason it shows, then request indexing."


# Bing Webmaster crawl issue types and what to do about each. Redirects alone are
# not a problem to fix, so a URL whose only issues are 301/302 is not raised.
BING_ISSUE_FIX = {
    "Code4xx": "Bing gets a 4xx error here. Restore the page, or redirect it to the closest live page and remove it from the sitemap and internal links.",
    "Code5xx": "Bing gets a server error here. Check the server and error logs for this URL and make it return 200 reliably.",
    "BlockedByRobotsTxt": "robots.txt blocks Bingbot from this URL. If it should rank, remove the Disallow rule that matches it.",
    "ImportantUrlBlockedByRobotsTxt": "robots.txt blocks Bingbot from an important URL. Remove the Disallow rule that matches it.",
    "ContainsMalware": "Bing flags malware on this URL. Clean the site, then request a review in Bing Webmaster Tools.",
    "DnsErrors": "Bing could not resolve the domain for this URL. Check the DNS records with your host.",
    "TimeOutErrors": "Bing timed out loading this URL. Speed up the server response for this page.",
}
BING_REDIRECTS = {"Code301", "Code302"}
BING_CRAWL_MAX = 50


def _floor(values, frac=0.2, minimum=5):
    """A threshold relative to the site's own traffic: the top pages count, the long tail does not."""
    vals = sorted([v for v in values if v], reverse=True)
    if not vals:
        return minimum
    return max(minimum, vals[0] * frac if len(vals) > 5 else minimum)


def evaluate(crawl: dict, gsc: dict | None, ga4: dict | None, inventory: list[dict] | None, bing: dict | None = None) -> list[dict]:
    out = []
    pages = crawl.get("pages") or []
    by_norm = {}
    for p in pages:
        for u in (p.get("url"), p.get("final_url")):
            if u:
                by_norm[_norm(u)] = p
    base = crawl.get("base")
    disc = crawl.get("discovery") or {}

    # ── GEO: can AI engines read, identify and quote the site ──
    bots = disc.get("ai_bots") or {}
    blocked = [b for b, ok in bots.items() if not ok]
    if blocked and base:
        out.append(_f("geo.ai_bots_blocked", "GEO", 1, base,
                      f"robots.txt blocks these AI crawlers: {', '.join(blocked)}. Pages they cannot read are not cited in their answers.",
                      "Edit robots.txt and allow these user agents (remove their Disallow lines), unless blocking them is a deliberate choice.",
                      {"blocked": blocked}))
    if disc.get("llms_txt") == "missing" and base:
        out.append(_f("geo.llms_txt_missing", "GEO", 3, base,
                      "There is no /llms.txt. It gives AI engines a short, clean map of the site and its key pages.",
                      "Publish /llms.txt: one line on what the business does, then links to the main service, product and about pages with one line each.",
                      {}))
    ok_pages = [p for p in pages if p.get("status") == 200 and "word_count" in p]
    types = {t for p in ok_pages for t in (p.get("schema_types") or [])}
    if ok_pages and base and not types & {"Organization", "LocalBusiness", "ProfessionalService", "Corporation", "Person", "Store", "Restaurant", "MedicalBusiness", "LegalService"}:
        out.append(_f("geo.org_schema_missing", "GEO", 1, base,
                      "No page has Organization, LocalBusiness or Person schema. AI engines use it to know who the business is, where it is and what it does.",
                      "Add Organization (or LocalBusiness) JSON-LD on the home page: name, logo, url, sameAs links to your social and directory profiles, address and contact if local.",
                      {"schema_types_found": sorted(types)[:20]}))
    for p in ok_pages:
        qs = [h for h in (p.get("h2") or []) + (p.get("h3") or []) if QUESTION.search(h.strip())]
        if len(qs) >= 2 and "FAQPage" not in (p.get("schema_types") or []):
            out.append(_f("geo.faq_schema_missing", "GEO", 2, p["url"],
                          f"The page has {len(qs)} question headings (for example \"{qs[0][:80]}\") but no FAQPage schema.",
                          "Add FAQPage JSON-LD with each question and its short answer, and keep the answer in the first 1 or 2 sentences under each heading.",
                          {"questions": qs[:8]}))

    # ── Search Console ──
    if gsc and gsc.get("status") == "ok":
        tp = gsc.get("top_pages") or []
        tq = gsc.get("top_queries") or []
        window = gsc.get("window") or "the last 28 days"
        imp_floor = _floor([p.get("impressions") for p in tp], 0.15, 20)

        # Low CTR for the position it holds.
        for p in tp:
            pos, imp, clicks = p.get("position"), p.get("impressions") or 0, p.get("clicks") or 0
            if not pos or pos > 10 or imp < imp_floor:
                continue
            exp = EXPECTED_CTR.get(max(1, round(pos)), 0.02)
            ctr = clicks / imp if imp else 0
            if ctr < exp * 0.5:
                top_q = next((q["query"] for q in tq if q.get("page") == p["page"]), None)
                out.append(_f("gsc.low_ctr", "Search Console", 1, p["page"],
                              f"Google showed this page {imp} times at position {pos} in {window}, but it got {clicks} clicks ({ctr:.1%}). Pages at this position usually get about {exp:.0%}.",
                              "Rewrite the title and meta description so they promise exactly what the searcher wants (use the main search term, a clear benefit and a reason to click).",
                              {"impressions": imp, "clicks": clicks, "ctr": round(ctr, 4), "position": pos, "expected_ctr": exp, "keyword": top_q, "window": window},
                              apply_field="seo_title"))

        # Striking distance and question gaps, per query.
        q_floor = _floor([q.get("impressions") for q in tq], 0.1, 3)
        seen_sd = set()
        for q in tq:
            pos, imp, page = q.get("position"), q.get("impressions") or 0, q.get("page")
            if not pos or not page or imp < q_floor:
                continue
            if 4 <= pos <= 20 and (page, "sd") not in seen_sd and len(seen_sd) < 40:
                seen_sd.add((page, "sd"))
                out.append(_f("gsc.striking_distance", "Search Console", 1 if pos <= 10 else 2, page,
                              f'"{q["query"]}": position {pos}, {imp} impressions, {q.get("clicks") or 0} clicks in {window}. A small push can move it onto page 1 or into the top 3.',
                              f'Use "{q["query"]}" in the title, H1 and first paragraph, add a section that answers it fully, and link to this page from 2 or 3 related pages with that wording.',
                              {"keyword": q["query"], "position": pos, "impressions": imp, "clicks": q.get("clicks") or 0, "window": window}))
            if QUESTION.search(q["query"]) and pos > 8:
                out.append(_f("gsc.question_gap", "GEO", 2, page,
                              f'People search "{q["query"]}" ({imp} impressions) and Google ranks this page at {pos}. AI answers pick pages that answer the question directly.',
                              f'Add a short heading with the question "{q["query"]}" and a 40 to 60 word direct answer under it, then the detail. Add it to an FAQ block with FAQPage schema.',
                              {"keyword": q["query"], "position": pos, "impressions": imp, "window": window}))
            # Pages competing for the same search.
            competing = [x for x in (q.get("pages") or []) if (x.get("impressions") or 0) >= max(2, imp * 0.2)]
            if len(competing) >= 2:
                urls = [x["page"] for x in competing]
                out.append(_f("gsc.competing_pages", "Search Console", 2, urls[0],
                              f'Google splits "{q["query"]}" between {len(urls)} pages: ' + ", ".join(f'{x["page"]} (position {x.get("position")}, {x.get("impressions")} impressions)' for x in competing) + ".",
                              "Pick one page to own this search. Merge the other page into it and redirect it, or change the other page so it targets a different search, and link from it to the main page.",
                              {"keyword": q["query"], "pages": urls, "window": window}))

        # Google's own index verdict per page (URL Inspection).
        not_indexed = set()
        for r in gsc.get("index_status") or []:
            if UTILITY.search(r.get("url") or ""):
                continue
            cov = r.get("coverage") or "Not indexed"
            if r.get("verdict") and r["verdict"] != "PASS":
                not_indexed.add(_norm(r["url"]))
                out.append(_f("gsc.not_indexed", "Indexing", 1, r["url"],
                              f'Search Console says: "{cov}". Last crawled: {r.get("last_crawl") or "never"}. In a submitted sitemap: {"yes" if r.get("in_sitemap") else "no"}.',
                              _index_fix(cov),
                              {"coverage": cov, "verdict": r["verdict"], "last_crawl": r.get("last_crawl"), "robots_txt": r.get("robots_txt"),
                               "page_fetch": r.get("page_fetch"), "in_sitemap": r.get("in_sitemap")}))
            gc, uc = r.get("google_canonical"), r.get("user_canonical")
            if gc and uc and _norm(gc) != _norm(uc):
                out.append(_f("gsc.canonical_mismatch", "Indexing", 2, r["url"],
                              f"The page declares {uc} as its canonical, but Google chose {gc}.",
                              "Decide which URL should rank. Point the canonical tag, internal links and the sitemap at that one URL, and redirect or noindex the other if it is a duplicate.",
                              {"user_canonical": uc, "google_canonical": gc}))

        # Indexable pages Google never showed (only when the property has real data).
        if (gsc.get("totals") or {}).get("impressions"):
            shown = {_norm(p["page"]) for p in tp}
            for p in pages:
                if p.get("status") == 200 and not p.get("noindex") and "word_count" in p and p.get("in_sitemap"):
                    if _norm(p["url"]) in not_indexed or _norm(p.get("final_url") or "") in not_indexed:
                        continue  # already reported with Google's own reason
                    if _norm(p.get("final_url") or p["url"]) not in shown and _norm(p["url"]) not in shown:
                        out.append(_f("gsc.no_impressions", "Indexing", 2, p["url"],
                                      f"This page is in the sitemap and indexable, but Google did not show it once in {window}.",
                                      "Check it in Search Console (URL Inspection) to see if it is indexed. If it is not, request indexing; if it is, give it a clear search target in the title and H1 and link to it from related pages.",
                                      {"impressions": 0, "window": window}))

    # ── Bing Webmaster (Bing also feeds Copilot and ChatGPT search) ──
    if bing and bing.get("status") == "ok":
        tq = bing.get("top_queries") or []
        imp_floor = _floor([q.get("impressions") for q in tq], 0.1, 10)
        gpage = {(q.get("query") or "").lower(): q.get("page") for q in (gsc or {}).get("top_queries") or []}
        by_page = {}
        for q in tq:
            pos, imp = q.get("position"), q.get("impressions") or 0
            if pos and imp >= imp_floor and 4 <= pos <= 20:
                by_page.setdefault(gpage.get(q["query"].lower()) or base, []).append(q)
        for page, qs in list(by_page.items())[:25]:
            qs = qs[:8]
            listing = "; ".join(f'"{q["query"]}" position {q["position"]}, {q.get("impressions") or 0} impressions' for q in qs)
            out.append(_f("bing.striking_distance", "Bing", 2, page,
                          f"Close to page 1 on Bing ({bing.get('window') or 'last 28 days'}): {listing}. Bing results also feed Copilot and ChatGPT search.",
                          "For each search, make one page the clear answer: use the words in its title, H1 and first paragraph, answer it directly near the top, and link to it from related pages with that wording.",
                          {"keywords": [q["query"] for q in qs], "positions": [q["position"] for q in qs]}))

    # ── Bing crawl issues (one finding per URL; only when the crawl issues call succeeded) ──
    if bing and isinstance(bing.get("crawl_issues"), list):
        raised = 0
        for it in bing["crawl_issues"]:
            issues = [i for i in (it.get("issues") or []) if i]
            if not it.get("url") or not issues or set(issues) <= BING_REDIRECTS:
                continue
            if raised >= BING_CRAWL_MAX:
                break
            raised += 1
            http = it.get("http_code")
            fixes = [BING_ISSUE_FIX[i] for i in issues if i in BING_ISSUE_FIX] or ["Open the URL in Bing Webmaster Tools (Crawl issues) and fix the reason it shows."]
            out.append(_f("bing.crawl_issue", "Bing", 2, it["url"],
                          f"Bing Webmaster reports crawl issues on this URL: {', '.join(issues)}{f' (HTTP {http})' if http else ''}. Pages Bing cannot crawl are not shown in Bing or cited by Copilot.",
                          " ".join(dict.fromkeys(fixes)),
                          {"issues": issues, "http_code": http}))

    # ── GA4 ──
    if ga4 and ga4.get("status") == "ok":
        lp = ga4.get("landing_pages") or []
        window = ga4.get("window") or "the last 28 days"
        s_floor = _floor([p.get("sessions") for p in lp], 0.1, 10)
        any_events = any((p.get("key_events") or 0) > 0 for p in lp)
        host = (urlsplit(base).netloc if base else "") or ""
        for p in lp:
            sess, eng = p.get("sessions") or 0, p.get("engaged") or 0
            if sess < s_floor or p["page"].startswith("(not set)"):
                continue
            path = p["page"].split("?")[0] or "/"
            url = f"https://{host}{path}" if host else path
            rate = eng / sess if sess else 0
            if rate < 0.45:
                out.append(_f("ga4.low_engagement", "Engagement", 2, url,
                              f"{sess} visits landed on this page in {window}; only {eng} ({rate:.0%}) engaged. Most visitors leave within seconds.",
                              "Make the first screen answer why the visitor came: a clear heading that matches the search, the key point or offer above the fold, faster loading, and one obvious next step.",
                              {"sessions": sess, "engaged": eng, "engagement_rate": round(rate, 3), "window": window}))
            if any_events and not (p.get("key_events") or 0) and sess >= s_floor * 2:
                out.append(_f("ga4.no_key_events", "Conversion", 2, url,
                              f"{sess} visits in {window} and no key events from this page, while other pages do get them.",
                              "Add a clear call to action on this page (contact, quote, signup) that matches what the visitor came for, and link to the page that converts best.",
                              {"sessions": sess, "key_events": 0, "window": window}))
        total = (ga4.get("totals") or {}).get("sessions") or 0
        if total >= 100 and not ga4.get("ai_referrals"):
            out.append(_f("ga4.no_ai_referrals", "GEO", 2, base or "",
                          f"{total} visits in {window} and none from AI assistants. GA4 undercounts these, but zero usually means AI answers do not cite the site yet.",
                          "Work the GEO recommendations: answer real questions directly on the page, add FAQ and Organization schema, publish an llms.txt, and get listed on the sources AI engines already cite for your topics.",
                          {"sessions": total, "ai_sessions": 0, "window": window}))

    # ── WordPress inventory vs crawl ──
    if inventory:
        for it in inventory:
            if it.get("status") != "publish" or it.get("type") in SKIP_TYPES or not it.get("url"):
                continue
            if "?" in it["url"] or UTILITY.search(it["url"]):
                continue  # utility and legal pages are not search targets
            seo = it.get("seo") or {}
            if seo.get("noindex"):
                continue
            if _norm(it["url"]) not in by_norm:
                out.append(_f("wp.not_crawlable", "Indexing", 2, it["url"],
                              f'"{it.get("title") or it["url"]}" ({it.get("type")}) is published in WordPress, but it is not in the sitemap and no crawled page links to it.',
                              "Add it to the XML sitemap (check your SEO plugin settings for this post type) and link to it from at least one related page or the menu. If it should not be public, set it to noindex or draft.",
                              {"post_id": it.get("id"), "type": it.get("type")}))
    seen, uniq = set(), []
    for f in out:
        k = (f["rule_id"], f["url"])
        if k not in seen:
            seen.add(k)
            uniq.append(f)
    return uniq
