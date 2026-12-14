"""Rules v1: deterministic checks over the crawl (and DataForSEO ranks when
present). Same crawl in, same findings out. Every finding carries evidence (the
URL plus the measured value); a rule never fires without it.

Each finding: { rule_id, family, priority (1 high .. 3 low), url, problem, fix,
evidence: { metrics: {...}, selector }, apply_field (seo_title|seo_description|None) }

APPLY_FIELDS is the changes allowlist: the fields the plugin can 1-click apply, with the oldest plugin version that
writes each (the plugin's lib/Changes/fields.json min_plugin). It mirrors src/lib/plugin/applyFields.js."""
from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict

from . import ruleset

# From plugin 0.7.0 the FAQ block and the evidence block are applied from a structured value the plugin checks
# strictly (faq_block: {"items": [{"question", "answer"}]}; evidence_block: {"claim_anchor", "source_text",
# "source_url" https}). JSON-LD and llms.txt stay copy to paste by hand.
APPLY_FIELDS = {"seo_title": "0.4.0", "seo_description": "0.4.0", "answer_first": "0.7.0",
                "faq_block": "0.7.0", "evidence_block": "0.7.0"}
# Copy kind -> plugin field, where the names differ.
KIND_FIELD = {"faq": "faq_block"}
FAQ_MAX, FAQ_Q_MAX, FAQ_A_MAX = 20, 300, 2000


def _ver(v) -> tuple | None:
    m = re.match(r"^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(v or "").strip())
    return tuple(int(x or 0) for x in m.groups()) if m else None


def can_apply(field: str | None, plugin_version: str | None = None) -> bool:
    """True when the plugin can 1-click apply this field. Title and description need no version (every supported
    plugin writes them); a newer field needs the site's reported plugin version to be at least its minimum."""
    need = APPLY_FIELDS.get(field or "")
    if not need:
        return False
    if need == "0.4.0":
        return True
    have = _ver(plugin_version)
    return have is not None and have >= _ver(need)


def _faq_items(text: str) -> list | None:
    """The items of FAQ copy rendered as "Q: ...\nA: ..." blocks (copywriter.render), or None when it does not read
    back cleanly or breaks the plugin's caps (the plugin refuses, never trims)."""
    items = []
    for block in [b for b in re.split(r"\n\s*\n", str(text or "").strip()) if b.strip()]:
        m = re.match(r"^Q:\s*(.+?)\nA:\s*(.+)$", block.strip(), re.S)
        if not m:
            return None
        q, a = " ".join(m.group(1).split()), " ".join(m.group(2).split())
        if not q or not a or len(q) > FAQ_Q_MAX or len(a) > FAQ_A_MAX:
            return None
        items.append({"question": q, "answer": a})
    return items if 0 < len(items) <= FAQ_MAX else None


def _evidence(value) -> dict | None:
    """An evidence block is 1-click only with a real cited source: claim_anchor, source_text and an https
    source_url. Engine copy carries a bracketed placeholder source instead, so it stays copy to paste."""
    if not isinstance(value, dict) or set(value) != {"claim_anchor", "source_text", "source_url"}:
        return None
    c, t, u = (str(value.get(k) or "").strip() for k in ("claim_anchor", "source_text", "source_url"))
    if not c or not t or len(c) > 300 or len(t) > 300 or len(u) > 2000 or not u.lower().startswith("https://"):
        return None
    return {"claim_anchor": c, "source_text": t, "source_url": u}


def apply_for(kind: str | None, copy, plugin_version: str | None = None) -> dict | None:
    """The 1-click apply of a recommendation's copy ({"field", "value"}), or None when the site's plugin cannot
    write it or the copy is not in a shape the plugin accepts."""
    field = KIND_FIELD.get(kind or "", kind)
    if not copy or not can_apply(field, plugin_version):
        return None
    if field == "faq_block":
        if isinstance(copy, dict):
            copy = "\n\n".join(f"Q: {x.get('question', '')}\nA: {x.get('answer', '')}" for x in copy.get("items") or [])
        items = _faq_items(copy)
        return {"field": field, "value": {"items": items}} if items else None
    if field == "evidence_block":
        if isinstance(copy, str):
            try:
                copy = json.loads(copy)
            except ValueError:
                return None
        ev = _evidence(copy)
        return {"field": field, "value": ev} if ev else None
    return {"field": field, "value": copy} if isinstance(copy, str) else None


RULESET = "rules/v1"  # kept for older readers; the stored stamp is ruleset.version()


def _sec() -> dict:
    return ruleset.section("crawl")


def _t() -> dict:
    return _sec().get("thresholds") or {}


# Module level copies of the main thresholds, for older imports. The rules read
# the ruleset file on every evaluate(), so these are informational only.
TITLE_MAX, TITLE_MIN = _t()["title_max"], _t()["title_min"]
META_MAX, META_MIN = _t()["meta_max"], _t()["meta_min"]
THIN_WORDS = _t()["thin_words"]


def rule_names() -> dict:
    """Plain names for the Analyze summary (one line per rule), from the ruleset."""
    t = _t()
    return {rid: ruleset.fmt(r.get("name") or rid, **t) for rid, r in (_sec().get("rules") or {}).items()}


RULE_NAMES = rule_names()


def ruleset_version() -> str:
    """The stamp stored on every output: "<ruleset_version>+<hash8 of the ruleset file>"."""
    return ruleset.version()


def _f(rule_id, family, priority, url, problem, fix, metrics=None, selector=None, apply_field=None):
    return {"rule_id": rule_id, "family": family, "priority": priority, "url": url, "problem": problem, "fix": fix,
            "evidence": {"metrics": metrics or {}, "selector": selector}, "apply_field": apply_field}


def from_spec(section: dict, rule_id: str, url, metrics=None, selector=None, apply_field=None, priority=None, fix=None, **values) -> dict:
    """A finding whose family, priority, problem and fix come from a ruleset section.
    The section's thresholds are available to the templates next to `values`."""
    spec = (section.get("rules") or {})[rule_id]
    v = {**(section.get("thresholds") or {}), **values}
    return _f(rule_id, spec["family"], priority if priority is not None else spec["priority"], url,
              ruleset.fmt(spec["problem"], **v), fix if fix is not None else ruleset.fmt(spec["fix"], **v), metrics, selector, apply_field)


def _ok_html(p):
    return p.get("status") == 200 and "html" in (p.get("content_type") or "") and "word_count" in p


def evaluate(crawl: dict, keywords: list[dict] | None = None) -> list[dict]:
    sec = _sec()
    t = sec.get("thresholds") or {}

    def F(rule_id, url, metrics=None, selector=None, apply_field=None, **values):
        return from_spec(sec, rule_id, url, metrics, selector, apply_field, **values)

    pages = crawl.get("pages") or []
    disc = crawl.get("discovery") or {}
    base = crawl.get("base")
    # Utility and legal pages (signals.thresholds.utility_url_pattern) are not search targets.
    utility = re.compile((ruleset.section("signals").get("thresholds") or {})["utility_url_pattern"], re.I)
    link_status = crawl.get("link_status") or {}
    out = []

    # ── site level ──
    if base and not disc.get("sitemaps"):
        out.append(F("site.sitemap_missing", base, {"checked": "robots.txt, /sitemap.xml, /sitemap_index.xml, /wp-sitemap.xml"}))
    home = pages[0] if pages else None
    if home and _ok_html(home):
        if not home.get("lang"):
            out.append(F("site.lang_missing", home["url"], {"lang": None}, "html"))
        if not home.get("viewport"):
            out.append(F("site.viewport_missing", home["url"], {"viewport": False}, "meta[name=viewport]"))

    # ── per page ──
    live = [p for p in pages if _ok_html(p)]
    indexable = [p for p in live if not p.get("noindex")]
    for p in pages:
        u, st = p["url"], p.get("status")
        if st is None:
            out.append(F("page.unreachable", u, {"error": p.get("error")}))
        elif st >= 400:
            out.append(F("page.http_error", u, {"status": st, "in_sitemap": bool(p.get("in_sitemap"))}, status=st))
        elif p.get("redirects") and p.get("in_sitemap"):
            out.append(F("page.sitemap_redirect", u, {"redirects": p.get("redirects"), "final_url": p.get("final_url")}, final_url=p.get("final_url")))
    for p in live:
        u = p["url"]
        if p.get("noindex") and p.get("in_sitemap"):
            out.append(F("page.noindex_in_sitemap", u, {"meta_robots": p.get("meta_robots")}, "meta[name=robots]"))
        if p.get("needs_render"):
            out.append(F("page.needs_js", u, {"word_count": p.get("html_word_count", p.get("word_count")), "rendered": bool(p.get("rendered")),
                                              "rendered_word_count": p.get("word_count") if p.get("rendered") else None}))
    for p in indexable:
        u = p["url"]
        ti = (p.get("title") or "").strip()
        m = (p.get("meta_description") or "").strip()
        if not ti:
            out.append(F("title.missing", u, {"title_length": 0}, "title", "seo_title"))
        elif len(ti) > t["title_max"]:
            out.append(F("title.too_long", u, {"title": ti, "title_length": len(ti)}, "title", "seo_title", title_length=len(ti)))
        elif len(ti) < t["title_min"] and not utility.search(u):  # cart, login, legal pages: a short title is fine (ENG-05)
            out.append(F("title.too_short", u, {"title": ti, "title_length": len(ti)}, "title", "seo_title", title_length=len(ti)))
        if not m:
            out.append(F("meta.missing", u, {"meta_length": 0}, "meta[name=description]", "seo_description"))
        elif len(m) > t["meta_max"]:
            out.append(F("meta.too_long", u, {"meta": m, "meta_length": len(m)}, "meta[name=description]", "seo_description", meta_length=len(m)))
        elif len(m) < t["meta_min"]:
            out.append(F("meta.too_short", u, {"meta": m, "meta_length": len(m)}, "meta[name=description]", "seo_description", meta_length=len(m)))
        h1 = p.get("h1") or []
        if not h1:
            out.append(F("h1.missing", u, {"h1_count": 0}, "h1"))
        elif len(h1) > 1:
            out.append(F("h1.multiple", u, {"h1_count": len(h1), "h1": h1[:t["h1_in_evidence"]]}, "h1", h1_count=len(h1)))
        if p.get("word_count", 0) < t["thin_words"] and p["url"] != (home or {}).get("url") and not utility.search(u):
            out.append(F("content.thin", u, {"word_count": p.get("word_count")}, word_count=p.get("word_count")))
        can = p.get("canonical")
        if can and can.rstrip("/") != (p.get("final_url") or u).rstrip("/"):
            out.append(F("canonical.other", u, {"canonical": can}, "link[rel=canonical]"))
        if not p.get("schema_types"):
            out.append(F("schema.missing", u, {"schema_types": []}, "script[type=application/ld+json]"))
        if p.get("images_no_alt"):
            ev = {"images": p.get("images"), "images_no_alt": p["images_no_alt"]}
            if p.get("images_no_alt_src"):
                ev["src"] = p["images_no_alt_src"]  # the images to fix (G03)
            out.append(F("img.alt_missing", u, ev, "img:not([alt])",
                         images=p.get("images"), images_no_alt=p["images_no_alt"]))
        broken = sorted({l for l in p.get("internal_links", []) if (link_status.get(l) or 0) >= 400})
        if broken:
            ev = broken[:t["broken_links_in_evidence"]]
            out.append(F("links.broken_internal", u, {"broken": ev, "status": {b: link_status.get(b) for b in ev}}, "a[href]",
                         count=len(broken), links=", ".join(broken[:t["broken_links_in_fix"]])))

    # duplicates across indexable pages
    for field, rid, af in (("title", "title.duplicate", "seo_title"), ("meta_description", "meta.duplicate", "seo_description")):
        groups = defaultdict(list)
        for p in indexable:
            v = (p.get(field) or "").strip().lower()
            if v:
                groups[v].append(p["url"])
        for v, urls in groups.items():
            if len(urls) > 1:
                for u in urls[:t["duplicate_max_urls"]]:
                    out.append(F(rid, u, {"shared_with": [x for x in urls if x != u][:t["shared_with_max"]]},
                                 "title" if field == "title" else "meta[name=description]", af, count=len(urls)))

    # ── DataForSEO: striking distance keywords whose page title does not mention them ──
    by_url = {p.get("final_url") or p["url"]: p for p in indexable}
    seen = set()
    for k in sorted(keywords or [], key=lambda k: -(k.get("volume") or 0)):
        pos, vol, url = k.get("position"), k.get("volume") or 0, k.get("url")
        if not url or not pos or not (t["sd_min_position"] <= pos <= t["sd_max_position"]) or vol < t["sd_min_volume"]:
            continue
        p = by_url.get(url.split("#")[0]) or by_url.get(url.rstrip("/") + "/") or by_url.get(url.rstrip("/"))
        if not p or p["url"] in seen:
            continue
        kw = k["keyword"]
        if kw.lower() in (p.get("title") or "").lower():
            continue
        seen.add(p["url"])
        out.append(F("kw.striking_distance_title", p["url"],
                     {"keyword": kw, "position": pos, "volume": vol, "difficulty": k.get("difficulty"), "title": p.get("title")}, "title", "seo_title",
                     keyword=kw, position=pos, volume=vol))
        if len(seen) >= t["sd_max_findings"]:
            break

    out.sort(key=lambda f: (f["priority"], f["rule_id"], f["url"]))
    return out


def _measured(v) -> bool:
    """A measured value: anything but None (0, False, "" and [] are real results of a check)."""
    return v is not None


def has_evidence(f: dict) -> bool:
    """B9-05: may this finding be saved and turned into a recommendation? True when f["evidence"] is a dict holding
    at least one of:
      1. metrics: a dict with at least one key whose value is measured (not None; 0, False, "" and [] count,
         because "0 words" or "no schema types" is what the check measured);
      2. a selector or a snippet: a non-empty string pointing at the element or quoting the page;
      3. a URL plus a measured value: evidence.url (else the finding's url) and evidence.value not None.
    Anything else (no evidence dict, an empty dict, metrics that are all None with no selector) has no evidence
    and is not saved."""
    ev = (f or {}).get("evidence")
    if not isinstance(ev, dict) or not ev:
        return False
    m = ev.get("metrics")
    if isinstance(m, dict) and any(_measured(v) for v in m.values()):
        return True
    for k in ("selector", "snippet"):
        if isinstance(ev.get(k), str) and ev[k].strip():
            return True
    url = ev.get("url") or (f or {}).get("url")
    return bool(url) and _measured(ev.get("value"))


def stable_key(f: dict) -> str:
    return hashlib.sha1(json.dumps([f["rule_id"], f["url"]]).encode()).hexdigest()


def family_rule_names() -> dict:
    """Plain names of the rule family rules (families.<name>.rules.<rule_id>.name)."""
    out = {}
    for fam in (ruleset.load().get("families") or {}).values():
        if not isinstance(fam, dict):
            continue
        th = fam.get("thresholds") or {}
        for rid, r in (fam.get("rules") or {}).items():
            if isinstance(r, dict) and r.get("name"):
                try:
                    out[rid] = ruleset.fmt(r["name"], **th)
                except (KeyError, IndexError, ValueError):
                    out[rid] = r["name"]
    return out


def summary(findings: list[dict]) -> list[dict]:
    """Issue counts per rule for the Analyze view."""
    from .signals import signal_names
    names = {**rule_names(), **signal_names(), **family_rule_names()}
    agg = {}
    for f in findings:
        a = agg.setdefault(f["rule_id"], {"rule_id": f["rule_id"], "family": f["family"], "priority": f["priority"], "problem": names.get(f["rule_id"], f["rule_id"]), "count": 0, "urls": []})
        a["count"] += 1
        if len(a["urls"]) < 5:
            a["urls"].append(f["url"])
    return sorted(agg.values(), key=lambda a: (a["priority"], -a["count"]))
