"""Intent family (TODO 5.5, spec Stage 04 "Intent"): the intent of the query cluster
that targets a page, against the page's type.

For every optimise target page, the keyword targets pointing at it form its query
cluster. Each query gets an intent from its own words, the SERP features DataForSEO
stored for it and, last, DataForSEO's intent label (all deterministic, see
_shared.query_intent). The cluster intent is the one with the most weight (search
volume, else impressions, else one per query). The page kind comes from the URL, the
WordPress post type and the schema types (_shared.page_kind).

intent.page_type_mismatch   the cluster intent does not fit the page kind
                            (families.intent.mismatch in the yaml), for example a
                            commercial cluster on a plain blog post or an
                            informational cluster on a service page.
intent.offering_mismatch    the queries ask for a service (agency, bureau, firm ...)
                            and the page is about software, or the other way round.
                            The head noun of the query and of the page title or H1
                            decides, so "payroll bureau software" is software.

Needs targets (Stage 03). Before the first geo run there are none: the family skips
and resolves nothing."""
from __future__ import annotations

from collections import defaultdict

from . import Skip, finding_from_spec, norm_url, section
from . import _shared as sh

NAME = "intent"
FAMILY = "Content"


def _cluster_intent(rows: list[dict]) -> tuple[str | None, float]:
    weight: dict = defaultdict(float)
    for r in rows:
        if r["intent"]:
            weight[r["intent"]] += r["weight"]
    if not weight:
        return None, 0.0
    total = sum(weight.values())
    best = max(sorted(weight), key=lambda k: weight[k])
    return best, round(weight[best] / total, 2) if total else 0.0


def evaluate(ctx: dict):
    conf = section(ctx, NAME)
    by_url = sh.optimise_targets_by_url(ctx)
    by_url = {k: [t for t in v if t.get("kind") == "keyword"] for k, v in by_url.items()}
    by_url = {k: v for k, v in by_url.items() if v}
    if not by_url:
        raise Skip("no keyword targets yet (they come from the geo run)")
    facts = sh.keyword_facts(ctx)
    brands, places = sh.brand_terms(ctx), sh.places(ctx)
    mismatch = conf.get("mismatch") or {}
    commercial_ok_words = conf.get("comparison_words") or []
    inv = sh.inventory_by_url(ctx)
    out, notes, unread = [], [], 0
    for key, targets in sorted(by_url.items()):
        page = ctx["pages_by_url"].get(key)
        if not page or page.get("status") != 200:
            unread += 1
            continue
        url = page.get("final_url") or page.get("url")
        kind, kind_why = sh.page_kind(ctx, page, conf, inv)
        rows = []
        for t in targets:
            q = sh.target_query(t)
            f = facts.get(q) or {}
            intent, why = sh.query_intent(q, conf, serp_features=f.get("serp_features"), dfs_intent=f.get("intent"),
                                          brand_terms=brands, places=places)
            m = t.get("metrics") or {}
            rows.append({"query": q, "intent": intent, "signal": why, "weight": float(m.get("volume") or m.get("impressions") or 1),
                         "volume": m.get("volume"), "impressions": m.get("impressions"),
                         "serp_features": f.get("serp_features")})
        top = rows[0]["query"]
        cluster, share = _cluster_intent(rows)
        queries_ev = [{k: r[k] for k in ("query", "intent", "volume", "impressions")} | {"signal": r["signal"]} for r in rows[:10]]
        title = page.get("title") or (page.get("h1") or [None])[0]

        # 1. cluster intent against page kind
        bad_kinds = set(mismatch.get(cluster) or []) if cluster else set()
        if kind in bad_kinds:
            listicle = sh.matched(sh.words(sh.page_text(page)), commercial_ok_words)
            if not (cluster == "commercial" and kind == "blog_post" and listicle):
                out.append(finding_from_spec(
                    ctx, NAME, "intent.page_type_mismatch", url, query=top,
                    metrics={"page_kind": kind, "page_kind_reasons": kind_why, "cluster_intent": cluster, "cluster_share": share,
                             "queries": queries_ev, "query_count": len(rows), "title": title},
                    selector="title, h1", intent=cluster, kind=kind.replace("_", " "), q=top, n=len(rows),
                    share=f"{share:.0%}", advice=(conf.get("advice") or {}).get(cluster, "")))

        # 2. service versus software
        page_off, page_word = sh.offering(page.get("title") or "", conf)
        if not page_off:
            page_off, page_word = sh.offering(" ".join(page.get("h1") or []), conf)
        if not page_off and kind in ("service", "software"):
            page_off, page_word = kind, f"page kind {kind}"
        if page_off:
            weight: dict = defaultdict(float)
            words_by: dict = defaultdict(list)
            for r in rows:
                off, w = sh.offering(r["query"], conf)
                if off:
                    weight[off] += r["weight"]
                    words_by[off].append({"query": r["query"], "word": w})
            if weight:
                want = max(sorted(weight), key=lambda k: weight[k])
                if want != page_off and weight[want] > weight.get(page_off, 0):
                    out.append(finding_from_spec(
                        ctx, NAME, "intent.offering_mismatch", url, query=words_by[want][0]["query"],
                        metrics={"queries_want": want, "query_words": words_by[want][:10], "page_offering": page_off,
                                 "page_word": page_word, "title": title, "page_kind": kind},
                        selector="title, h1", want=want, has=page_off, q=words_by[want][0]["query"], page_word=page_word))
    if unread:
        notes.append(f"{unread} target page(s) were not in this crawl with status 200, so their intent was not compared.")
    return {"findings": out, "notes": notes}
