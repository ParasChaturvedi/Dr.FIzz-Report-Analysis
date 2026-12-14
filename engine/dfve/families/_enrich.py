"""Rec enrichment (TODO 5.10): every recommendation carries the query or prompt it
is about and the competitor source that is winning it.

For each finding (core rules and families) whose query or competitor_source is
still empty:
  query              the target keyword for that URL (ve_targets, keyword kind,
                     highest volume or impressions), else the target prompt for
                     that URL, else the top Search Console query for that page.
  competitor_source  the top cited competitor URL in the newest month of AI answer
                     runs for prompts that target that URL or that came from the
                     same query; else the top ranking competitor URL from a stored
                     DataForSEO SERP snapshot (kind "serp"), when one exists; else
                     None, and the reason is written in enrichment.competitor_source_note.

  target             (Stage 3 target map) for a finding on a page that is the
                     target of shortlisted keywords or prompts: the map version,
                     the keywords and prompt ids it should win, and whether the
                     page was crawled or only found in the WordPress page list.
                     A finding on any other page says so in enrichment.target_note.

Fields filled here are listed in finding["enrichment"]["fields"]. rec_key()
ignores them, so enrichment never changes how recs dedupe or resolve, and a
competitor that changes from month to month does not make a new rec.
Nothing here is estimated: every value is copied from stored data.
"""
from __future__ import annotations

from . import norm_url, section
from . import citation_gap as cg


def _url_queries(ctx: dict) -> tuple[dict, dict]:
    """({norm url: (query, source)}, {norm url: [prompt ids]})."""
    best, prompts_for = {}, {}
    kw = []
    for t in ctx.get("targets") or []:
        u = t.get("target_url")
        if not u:
            continue
        nu = norm_url(u)
        if t.get("kind") == "keyword" and t.get("key"):
            m = t.get("metrics") or {}
            kw.append((nu, -(m.get("volume") or 0), -(m.get("impressions") or 0), t["key"]))
        elif t.get("kind") == "prompt":
            prompts_for.setdefault(nu, []).append(str(t.get("key")))
    for nu, _, _, q in sorted(kw):
        best.setdefault(nu, (q, "target keyword"))
    for t in ctx.get("targets") or []:
        if t.get("kind") == "prompt" and t.get("target_url"):
            best.setdefault(norm_url(t["target_url"]), (t.get("source_query") or t.get("text"), "target prompt" if not t.get("source_query") else "target prompt source query"))
    gsc_rows = sorted(((ctx.get("gsc") or {}).get("top_queries") or []), key=lambda q: (-(q.get("impressions") or 0), q.get("query") or ""))
    for q in gsc_rows:
        if q.get("page") and q.get("query"):
            best.setdefault(norm_url(q["page"]), (q["query"], "top Search Console query for the page"))
    return best, prompts_for


def _url_targets(ctx: dict) -> dict:
    """{norm url: target reference} for every optimise target of the newest map, keywords heaviest first."""
    out: dict = {}
    for t in ctx.get("targets") or []:
        if t.get("action") != "optimise" or not t.get("target_url"):
            continue
        ref = out.setdefault(norm_url(t["target_url"]), {"target_url": t["target_url"], "map_version": t.get("map_version"),
                                                          "target_run_id": str(t["run_id"]) if t.get("run_id") is not None else None,
                                                          "crawled": (t.get("page") or {}).get("source") != "wordpress",
                                                          "_kw": [], "prompt_ids": []})
        if t.get("kind") == "keyword" and t.get("key"):
            m = t.get("metrics") or {}
            ref["_kw"].append((-(m.get("volume") or 0), -(m.get("impressions") or 0), t["key"]))
        elif t.get("kind") == "prompt" and t.get("key") is not None and str(t["key"]) not in ref["prompt_ids"]:
            ref["prompt_ids"].append(str(t["key"]))
    for ref in out.values():
        kws = []
        for _, _, k in sorted(ref.pop("_kw")):
            if k not in kws:
                kws.append(k)
        ref["keywords"] = kws[:10]
        ref["keyword_count"] = len(kws)
        ref["prompt_ids"] = sorted(ref["prompt_ids"])[:20]
    return out


def _serp_competitor(ctx: dict, query: str | None, own: str) -> str | None:
    snap = (ctx.get("dfs") or {}).get("serp")
    if not snap or not query:
        return None
    rows = [i for i in snap.get("items") or [] if (i.get("keyword") or "").strip().lower() == query.strip().lower() and i.get("url")]
    rows = [i for i in rows if not cg.is_own(cg.host_of(i["url"]), own)]
    rows.sort(key=lambda i: (i.get("rank_absolute") or i.get("position") or 10 ** 6, i["url"]))
    return rows[0]["url"] if rows else None


def enrich(findings: list[dict], ctx: dict) -> list[str]:
    """Fill query and competitor_source on findings in place. Returns notes."""
    if not findings:
        return []
    th = section(ctx, "citation_gap").get("thresholds") or {}
    own = cg.bare(ctx.get("host") or (ctx.get("site") or {}).get("host") or "")
    comp = cg.competitor_index(ctx.get("profile"))
    url_q, prompts_for = _url_queries(ctx)
    url_t = _url_targets(ctx)
    groups = cg.group_runs(ctx) if ctx.get("platform_runs") else {}
    by_query: dict = {}
    for pid, g in groups.items():
        sq = ((g["prompt"] or {}).get("source_query") or "").strip().lower()
        if sq:
            by_query.setdefault(sq, []).append(pid)
    cache: dict = {}

    def top_from_runs(pids: tuple) -> tuple[str | None, str | None]:
        if pids in cache:
            return cache[pids]
        runs = [r for p in pids for r in (groups.get(p) or {}).get("runs") or []]
        sources = cg.rank_sources(runs, own)
        res = (None, None)
        if sources:
            brands = cg.named_brand_keys(runs)
            comps = [s for s in sources if cg.classify(s["domain"], th, comp, brands)[0] == "competitor"]
            res = (comps[0]["url"], "AI answers, top cited competitor") if comps else (sources[0]["url"], "AI answers, top cited source (not a known competitor)")
        cache[pids] = res
        return res

    filled = 0
    for f in findings:
        fields, info = [], {}
        nu = norm_url(f.get("url") or "")
        if not f.get("query"):
            q, src = url_q.get(nu, (None, None)) if nu else (None, None)
            if q:
                f["query"], info["query_from"] = q, src
                fields.append("query")
            else:
                info["query_note"] = "site wide finding, no page" if not nu else "no target keyword or Search Console query for this page"
        if not f.get("competitor_source"):
            pids = list(prompts_for.get(nu) or []) if nu else []
            if f.get("prompt_id"):
                pids.append(str(f["prompt_id"]))
            if f.get("query"):
                pids += by_query.get(str(f["query"]).strip().lower(), [])
            pids = tuple(sorted({p for p in pids if p in groups}))
            url, src = top_from_runs(pids) if pids else (None, None)
            if not url:
                url = _serp_competitor(ctx, f.get("query"), own)
                src = "DataForSEO SERP, top ranking competitor" if url else None
            if url:
                f["competitor_source"], info["competitor_source_from"] = url, src
                fields.append("competitor_source")
            elif not groups:
                info["competitor_source_note"] = "no AI answer runs yet and no stored SERP results for this query"
            elif not pids:
                info["competitor_source_note"] = "no AI prompt targets this page or query, and no stored SERP results for it"
            else:
                info["competitor_source_note"] = "the AI answers for this page's prompts cited no other source"
        if not f.get("target"):
            ref = url_t.get(nu) if nu else None
            if ref:
                f["target"] = dict(ref)
                fields.append("target")
            elif ctx.get("targets"):
                info["target_note"] = "site wide finding, no page" if not nu else "this page is not the target of any shortlisted keyword or prompt"
            else:
                info["target_note"] = "no target map yet"
        if fields:
            filled += 1
        f["enrichment"] = {"fields": fields, **info}
    return [f"Rec enrichment: added the query, competitor source or target to {filled} of {len(findings)} finding(s)."] if filled else []
