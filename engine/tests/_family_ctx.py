"""A family ctx built in memory (no database), the same shape families.build_ctx returns."""
from datetime import datetime, timezone

from dfve import families, ruleset

BASE = "https://acme.test/"


def page(path, *, title=None, h1=None, words=600, links=(), schema=(), lead=None, paras=None, status=200, **extra):
    url = BASE.rstrip("/") + path
    p = {"url": url, "final_url": url, "status": status, "content_type": "text/html", "word_count": words, "title": title,
         "h1": list(h1 or []), "schema_types": list(schema), "internal_links": [BASE.rstrip("/") + l if l.startswith("/") else l for l in links],
         "noindex": False, "canonical": None, "redirects": 0}
    if lead is not None:
        p["main_lead"] = lead
    if paras is not None:
        p["main_paragraphs"] = paras
    p.update(extra)
    return p


def target(keyword, path, *, volume=100, action="optimise", kind="keyword", **extra):
    t = {"kind": kind, "key": keyword, "text": keyword, "target_url": BASE.rstrip("/") + path if path else None, "action": action,
         "metrics": {"volume": volume, "impressions": None, "position": None}}
    t.update(extra)
    return t


def mkctx(pages, *, targets=(), profile=None, keywords=(), inventory=(), crawl_extra=None):
    crawl = {"base": BASE, "pages": list(pages), "link_status": {}, "blog_inventory": [], **(crawl_extra or {})}
    by_url = {}
    for p in pages:
        for u in (p.get("url"), p.get("final_url")):
            if u:
                by_url.setdefault(families.norm_url(u), p)
    rs = ruleset.load()
    return {"site": {"site_id": "t"}, "site_id": "t", "host": "acme.test", "crawl": crawl, "crawl_id": None, "base": BASE,
            "pages": list(pages), "ok_pages": [p for p in pages if families._ok_page(p)], "pages_by_url": by_url,
            "profile": profile, "targets": list(targets), "targets_run_id": "r1" if targets else None,
            "keyword_set": None, "keywords": list(keywords), "prompt_set": None, "prompts": [], "gsc": None, "ga4": None, "bing": None,
            "dfs": {}, "ranked_keywords": [], "platform_runs": [], "platform_runs_week": None, "inventory": list(inventory),
            "ruleset": rs, "ruleset_version": rs["version"], "missing": [], "now": datetime.now(timezone.utc)}


def run(mod, name, ctx):
    return families.run_families(ctx, [(name, mod)])
