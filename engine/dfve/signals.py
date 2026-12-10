"""Recommendations from the site's own data, next to the crawl rules:
Search Console (what Google shows and what people click), GA4 (what visitors
do after they land) and the WordPress inventory (what the site really has).

Every finding names its numbers. Nothing is estimated: a signal that needs data
the site does not have is simply not raised. Thresholds scale with the site, so
small sites still get findings and big sites are not flooded."""
from __future__ import annotations

import re
from urllib.parse import urlsplit

from . import ruleset
from .rules import from_spec


def _sec() -> dict:
    return ruleset.section("signals")


def _t() -> dict:
    return _sec().get("thresholds") or {}


def signal_names() -> dict:
    t = _t()
    return {rid: ruleset.fmt(r.get("name") or rid, **t) for rid, r in (_sec().get("rules") or {}).items()}


# Module level copies for older imports; evaluate() reads the ruleset itself.
EXPECTED_CTR = dict(_t()["expected_ctr"])
QUESTION = re.compile(_t()["question_pattern"], re.I)
UTILITY = re.compile(_t()["utility_url_pattern"], re.I)
SKIP_TYPES = set(_t()["skip_post_types"])
BING_REDIRECTS = set(_t()["bing_redirect_issues"])
BING_CRAWL_MAX = _t()["bing_crawl_max"]
SIGNAL_NAMES = signal_names()


def is_question_heading(text: str, t: dict | None = None) -> bool:
    """A heading a visitor would ask (G08): ends in "?" or starts "How much does", "What is" and the like.
    Headings about the business itself ("What we do", "Why choose us?") and calls to action are not."""
    t = t or _t()
    h = (text or "").strip()
    if not h or not re.search(t["faq_heading_question"], h, re.I):
        return False
    return not re.search(t["faq_heading_not_question"], h, re.I)


def question_headings(page: dict, t: dict | None = None) -> list[str]:
    return [h for h in (page.get("h2") or []) + (page.get("h3") or []) if is_question_heading(h, t)]


def schema_type_name(v) -> str:
    """ "https://schema.org/Dentist", "schema:Dentist" and "Dentist" are all "Dentist"."""
    return re.split(r"[/:#]", str(v or "").strip())[-1]


def bot_blocks(bots: dict) -> dict:
    """Blocked AI crawlers split by what blocking them costs (G10, rules/ai_bots.json):
    required: search and user fetch agents (blocking them removes the site from those answers);
    warn: training agents the catalogue still warns about (Google-Extended feeds Gemini grounding);
    training: other training agents, informational only."""
    cat = ruleset.ai_bots()
    purpose = ruleset.bot_purposes()
    must = set((cat.get("readiness") or {}).get("must_allow_purposes") or [])
    warn = set((cat.get("readiness") or {}).get("warn_when_blocked") or [])
    blocked = [b for b, ok in (bots or {}).items() if not ok]
    # A token missing from the catalogue (an older crawl) is treated as a search agent: never silently a pass.
    return {"required": [b for b in blocked if purpose.get(b, "search") in must and b not in warn],
            "warn": [b for b in blocked if b in warn],
            "training": [b for b in blocked if b not in warn and purpose.get(b, "search") not in must]}


def ai_crawler_summary(disc: dict | None) -> dict | None:
    """What the weekly report shows about AI crawlers (G10): blocked agents split by purpose, with the
    training blocks shown as information only. None when the crawl did not read robots.txt (never a pass)."""
    bots = (disc or {}).get("ai_bots")
    if not bots:
        return None
    b = bot_blocks(bots)
    return {"checked": sorted(bots), "blocked_required": b["required"], "blocked_warn": b["warn"],
            "blocked_training": b["training"]}


def _path(u: str) -> str:
    s = urlsplit(u or "")
    return (s.path or "/").rstrip("/") or "/"


def _norm(u: str) -> str:
    return re.sub(r"^https?://(www\.)?", "", (u or "").split("#")[0].split("?")[0]).rstrip("/").lower()


def _index_fix(coverage: str) -> str:
    """The fix for a Search Console coverage reason (ruleset: signals.rules["gsc.not_indexed"].fix_by_coverage)."""
    spec = _sec()["rules"]["gsc.not_indexed"]
    c = (coverage or "").lower()
    for row in spec.get("fix_by_coverage") or []:
        if any(str(w).lower() in c for w in row.get("match") or []):
            return row["fix"]
    return spec["fix"]


def _floor(values, frac=0.2, minimum=5, min_values=5):
    """A threshold relative to the site's own traffic: the top pages count, the long tail does not."""
    vals = sorted([v for v in values if v], reverse=True)
    if not vals:
        return minimum
    return max(minimum, vals[0] * frac if len(vals) > min_values else minimum)


def evaluate(crawl: dict, gsc: dict | None, ga4: dict | None, inventory: list[dict] | None, bing: dict | None = None) -> list[dict]:
    sec = _sec()
    t = sec.get("thresholds") or {}
    d = sec.get("defaults") or {}
    spec = sec.get("rules") or {}
    question = re.compile(t["question_pattern"], re.I)
    utility = re.compile(t["utility_url_pattern"], re.I)
    expected_ctr = {int(k): v for k, v in (t.get("expected_ctr") or {}).items()}

    def F(rule_id, url, metrics=None, selector=None, apply_field=None, **values):
        return from_spec(sec, rule_id, url, metrics, selector, apply_field, **values)

    def floor(values, cfg):
        return _floor(values, cfg["share_of_top"], cfg["minimum"], t.get("floor_min_values", 5))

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
    blocks = bot_blocks(disc.get("ai_bots") or {})
    if blocks["required"] and base:
        out.append(F("geo.ai_bots_blocked", base, {"blocked": blocks["required"]}, bots=", ".join(blocks["required"])))
    if blocks["warn"] and base:
        out.append(F("geo.google_extended_blocked", base, {"blocked": blocks["warn"]}))
    if disc.get("llms_txt") == "missing" and base:
        out.append(F("geo.llms_txt_missing", base, {"llms_txt": "missing", "checked": "/llms.txt"}))  # B9-05: the measured result is the evidence
    ok_pages = [p for p in pages if p.get("status") == 200 and "word_count" in p]
    types = {x for p in ok_pages for x in (p.get("schema_types") or [])}
    if ok_pages and base and not {schema_type_name(x) for x in types} & set(t["org_schema_types"]):
        out.append(F("geo.org_schema_missing", base, {"schema_types_found": sorted(types)[:20]}))
    for p in ok_pages:
        qs = question_headings(p, t)
        if len(qs) >= t["faq_min_question_headings"] and "FAQPage" not in (p.get("schema_types") or []):
            out.append(F("geo.faq_schema_missing", p["url"], {"questions": qs[:8]}, count=len(qs), example=qs[0][:t["faq_example_chars"]]))

    # ── Search Console ──
    if gsc and gsc.get("status") == "ok":
        tp = gsc.get("top_pages") or []
        tq = gsc.get("top_queries") or []
        window = gsc.get("window") or d["window"]
        imp_floor = floor([p.get("impressions") for p in tp], t["low_ctr_floor"])

        # Low CTR for the position it holds.
        for p in tp:
            pos, imp, clicks = p.get("position"), p.get("impressions") or 0, p.get("clicks") or 0
            if not pos or pos > t["low_ctr_max_position"] or imp < imp_floor:
                continue
            exp = expected_ctr.get(max(1, round(pos)), t["expected_ctr_default"])
            ctr = clicks / imp if imp else 0
            if ctr < exp * t["low_ctr_share_of_expected"]:
                top_q = next((q["query"] for q in tq if q.get("page") == p["page"]), None)
                out.append(F("gsc.low_ctr", p["page"],
                             {"impressions": imp, "clicks": clicks, "ctr": round(ctr, 4), "position": pos, "expected_ctr": exp, "keyword": top_q, "window": window},
                             apply_field="seo_title", impressions=imp, position=pos, window=window, clicks=clicks, ctr=ctr, expected_ctr=exp))

        # Striking distance and question gaps, per query.
        q_floor = floor([q.get("impressions") for q in tq], t["query_floor"])
        seen_sd = set()
        for q in tq:
            pos, imp, page = q.get("position"), q.get("impressions") or 0, q.get("page")
            if not pos or not page or imp < q_floor:
                continue
            if t["striking_min_position"] <= pos <= t["striking_max_position"] and (page, "sd") not in seen_sd and len(seen_sd) < t["striking_max_pages"]:
                seen_sd.add((page, "sd"))
                clicks = q.get("clicks") or 0
                out.append(F("gsc.striking_distance", page,
                             {"keyword": q["query"], "position": pos, "impressions": imp, "clicks": clicks, "window": window},
                             priority=1 if pos <= t["striking_priority1_max_position"] else spec["gsc.striking_distance"]["priority"],
                             keyword=q["query"], position=pos, impressions=imp, clicks=clicks, window=window))
            if question.search(q["query"]) and pos > t["question_gap_above_position"]:
                out.append(F("gsc.question_gap", page, {"keyword": q["query"], "position": pos, "impressions": imp, "window": window},
                             keyword=q["query"], impressions=imp, position=pos))
            # Pages competing for the same search.
            competing = [x for x in (q.get("pages") or [])
                         if (x.get("impressions") or 0) >= max(t["competing_min_impressions"], imp * t["competing_share_of_impressions"])]
            if len(competing) >= t["competing_min_pages"]:
                urls = [x["page"] for x in competing]
                item = spec["gsc.competing_pages"]["item"]
                listing = ", ".join(ruleset.fmt(item, page=x["page"], position=x.get("position"), impressions=x.get("impressions")) for x in competing)
                out.append(F("gsc.competing_pages", urls[0], {"keyword": q["query"], "pages": urls, "window": window},
                             keyword=q["query"], count=len(urls), listing=listing))

        # Google's own index verdict per page (URL Inspection).
        not_indexed = set()
        ni = spec["gsc.not_indexed"]
        for r in gsc.get("index_status") or []:
            if utility.search(r.get("url") or ""):
                continue
            cov = r.get("coverage") or ni["coverage_default"]
            if r.get("verdict") and r["verdict"] != "PASS":
                not_indexed.add(_norm(r["url"]))
                out.append(F("gsc.not_indexed", r["url"],
                             {"coverage": cov, "verdict": r["verdict"], "last_crawl": r.get("last_crawl"), "robots_txt": r.get("robots_txt"),
                              "page_fetch": r.get("page_fetch"), "in_sitemap": r.get("in_sitemap")},
                             fix=_index_fix(cov), coverage=cov, last_crawl=r.get("last_crawl") or d["never"],
                             in_sitemap=d["yes"] if r.get("in_sitemap") else d["no"]))
            gc, uc = r.get("google_canonical"), r.get("user_canonical")
            if gc and uc and _norm(gc) != _norm(uc):
                out.append(F("gsc.canonical_mismatch", r["url"], {"user_canonical": uc, "google_canonical": gc}, user_canonical=uc, google_canonical=gc))

        # Indexable pages Google never showed (only when the property has real data).
        if (gsc.get("totals") or {}).get("impressions"):
            shown = {_norm(p["page"]) for p in tp}
            for p in pages:
                if p.get("status") == 200 and not p.get("noindex") and "word_count" in p and p.get("in_sitemap"):
                    if _norm(p["url"]) in not_indexed or _norm(p.get("final_url") or "") in not_indexed:
                        continue  # already reported with Google's own reason
                    if _norm(p.get("final_url") or p["url"]) not in shown and _norm(p["url"]) not in shown:
                        out.append(F("gsc.no_impressions", p["url"], {"impressions": 0, "window": window}, window=window))

    # ── Bing Webmaster (Bing also feeds Copilot and ChatGPT search) ──
    if bing and bing.get("status") == "ok":
        tq = bing.get("top_queries") or []
        imp_floor = floor([q.get("impressions") for q in tq], t["bing_floor"])
        gpage = {(q.get("query") or "").lower(): q.get("page") for q in (gsc or {}).get("top_queries") or []}
        by_page = {}
        for q in tq:
            pos, imp = q.get("position"), q.get("impressions") or 0
            if pos and imp >= imp_floor and t["striking_min_position"] <= pos <= t["striking_max_position"]:
                by_page.setdefault(gpage.get(q["query"].lower()) or base, []).append(q)
        item = spec["bing.striking_distance"]["item"]
        for page, qs in list(by_page.items())[:t["bing_max_pages"]]:
            qs = qs[:t["bing_queries_per_page"]]
            listing = "; ".join(ruleset.fmt(item, query=q["query"], position=q["position"], impressions=q.get("impressions") or 0) for q in qs)
            out.append(F("bing.striking_distance", page, {"keywords": [q["query"] for q in qs], "positions": [q["position"] for q in qs]},
                         window=bing.get("window") or d["bing_window"], listing=listing))

    # ── Bing crawl issues (one finding per URL; only when the crawl issues call succeeded) ──
    if bing and isinstance(bing.get("crawl_issues"), list):
        bc = spec["bing.crawl_issue"]
        by_issue = bc.get("fix_by_issue") or {}
        redirects = set(t["bing_redirect_issues"])
        raised = 0
        for it in bing["crawl_issues"]:
            issues = [i for i in (it.get("issues") or []) if i]
            if not it.get("url") or not issues or set(issues) <= redirects:
                continue
            if raised >= t["bing_crawl_max"]:
                break
            raised += 1
            http = it.get("http_code")
            fixes = [by_issue[i] for i in issues if i in by_issue] or [bc["fix"]]
            out.append(F("bing.crawl_issue", it["url"], {"issues": issues, "http_code": http}, fix=" ".join(dict.fromkeys(fixes)),
                         issues=", ".join(issues), http_suffix=ruleset.fmt(bc["http_suffix"], http_code=http) if http else ""))

    # ── GA4 ──
    if ga4 and ga4.get("status") == "ok":
        lp = ga4.get("landing_pages") or []
        window = ga4.get("window") or d["window"]
        s_floor = floor([p.get("sessions") for p in lp], t["ga4_floor"])
        any_events = any((p.get("key_events") or 0) > 0 for p in lp)
        host = (urlsplit(base).netloc if base else "") or ""
        for p in lp:
            sess, eng = p.get("sessions") or 0, p.get("engaged") or 0
            if sess < s_floor or p["page"].startswith("(not set)"):
                continue
            path = p["page"].split("?")[0] or "/"
            url = f"https://{host}{path}" if host else path
            rate = eng / sess if sess else 0
            if rate < t["ga4_low_engagement_rate"]:
                out.append(F("ga4.low_engagement", url, {"sessions": sess, "engaged": eng, "engagement_rate": round(rate, 3), "window": window},
                             sessions=sess, window=window, engaged=eng, rate=rate))
            if any_events and not (p.get("key_events") or 0) and sess >= s_floor * t["ga4_key_events_floor_multiple"]:
                out.append(F("ga4.no_key_events", url, {"sessions": sess, "key_events": 0, "window": window}, sessions=sess, window=window))
        total = (ga4.get("totals") or {}).get("sessions") or 0
        if total >= t["ga4_ai_referrals_min_sessions"] and not ga4.get("ai_referrals"):
            out.append(F("ga4.no_ai_referrals", base or "", {"sessions": total, "ai_sessions": 0, "window": window}, sessions=total, window=window))

    # ── WordPress inventory vs crawl ──
    if inventory:
        skip = set(t["skip_post_types"])
        for it in inventory:
            if it.get("status") != "publish" or it.get("type") in skip or not it.get("url"):
                continue
            if "?" in it["url"] or utility.search(it["url"]):
                continue  # utility and legal pages are not search targets
            seo = it.get("seo") or {}
            if seo.get("noindex"):
                continue
            if _norm(it["url"]) not in by_norm:
                out.append(F("wp.not_crawlable", it["url"], {"post_id": it.get("id"), "type": it.get("type")},
                             title=it.get("title") or it["url"], type=it.get("type")))
    seen, uniq = set(), []
    for f in out:
        k = (f["rule_id"], f["url"])
        if k not in seen:
            seen.add(k)
            uniq.append(f)
    return uniq


def denominators(crawl: dict, gsc: dict | None) -> dict:
    """What the counted readiness checks are measured against (stored on the crawl, read by scoring.py):
    geo.faq_schema_missing: readable pages with at least faq_min_question_headings question headings;
    gsc.question_gap: pages with a question search above the query floor in Search Console (one finding per page).
    None when the data was not there (no Search Console snapshot)."""
    t = _t()
    question = re.compile(t["question_pattern"], re.I)
    ok_pages = [p for p in crawl.get("pages") or [] if p.get("status") == 200 and "word_count" in p]
    faq = sum(1 for p in ok_pages if len(question_headings(p, t)) >= t["faq_min_question_headings"])
    qgap = None
    if gsc and gsc.get("status") == "ok":
        tq = gsc.get("top_queries") or []
        cfg = t["query_floor"]
        q_floor = _floor([q.get("impressions") for q in tq], cfg["share_of_top"], cfg["minimum"], t.get("floor_min_values", 5))
        qgap = len({q.get("page") for q in tq if q.get("position") and q.get("page") and (q.get("impressions") or 0) >= q_floor
                    and question.search(q.get("query") or "")})
    return {"geo.faq_schema_missing": faq, "gsc.question_gap": qgap}
