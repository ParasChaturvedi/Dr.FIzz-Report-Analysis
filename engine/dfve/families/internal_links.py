"""Internal links family (TODO 5.8, spec Stage 04 "Internal links"): links to the
money page and between cluster pages; no links through redirects.

Money pages are indexable crawled pages whose kind is service, product, software or
pricing (_shared.page_kind) plus every optimise target page (Stage 03), the home page
excepted. Inbound links are counted from the crawl's internal_links of every live page
(a link that goes through a redirect still counts for its final URL). The home page
and links that appear on most pages (the menu and footer, share in the yaml) count as
"home or navigation".

Cluster pages of a money page are the other indexable pages whose title, H1 or URL
hold the money page's keyword (its heaviest keyword target, else the profile service
its title matches), by the same word match target.py uses.

internal_links.orphan_money_page      no crawled page links to the money page.
internal_links.under_linked           fewer inbound links than min_inbound.
internal_links.not_in_home_nav        a service, product, software or pricing page that
                                      neither the home page nor the menu links to.
internal_links.missing_cluster_links  cluster pages that do not link to the money page
                                      (raised only when the page is not already orphan or
                                      under linked, which carry the same suggestions).
internal_links.via_redirect           links on a page whose href answers with a
                                      redirect; the fix names the final URL for each.
internal_links.cluster_post_isolated  a blog post in a money page's cluster (at least
                                      min_cluster_posts posts) that links to none of the
                                      other posts of that cluster. Raised on the post (the
                                      links go out from it), one per post: the cluster with
                                      the most posts, so the query is context, not identity.

Suggested anchor text is the money page's keyword (or its own H1 when it has none)."""
from __future__ import annotations

from collections import Counter, defaultdict

from . import Skip, finding_from_spec, norm_url, section
from . import _shared as sh

NAME = "internal_links"
FAMILY = "Links"


def redirect_map(ctx: dict) -> dict:
    """{linked url as crawled: {final_url, hops, status}} from the crawl (crawl.link_redirect_map),
    plus crawled pages that answered with a redirect (older crawls without link_redirects)."""
    out = dict((ctx.get("crawl") or {}).get("link_redirects") or {})
    for p in ctx.get("pages") or []:
        if p.get("redirects") and p.get("final_url") and p.get("url") and p["final_url"] != p["url"]:
            out.setdefault(p["url"], {"final_url": p["final_url"], "hops": p["redirects"], "status": p.get("status")})
    return out


def _keyword_for(ctx, page, targets, services) -> tuple[str | None, str | None]:
    if targets:
        return sh.target_query(targets[0]) or None, "target keyword"
    text = sh.page_text(page)
    best = None
    for s in services:
        ok, hits, _ = sh.token_hits(s, text)
        if ok and (best is None or hits > best[1]):
            best = (s.strip().lower(), hits)
    return (best[0], "profile service") if best else (None, None)


def evaluate(ctx: dict):
    conf = section(ctx, NAME)
    th = conf.get("thresholds") or {}
    ok = ctx.get("ok_pages") or []
    if not ok:
        raise Skip("no crawled pages")
    rmap = redirect_map(ctx)
    intent_conf = section(ctx, "intent")  # page_kinds live in the intent block
    inv = sh.inventory_by_url(ctx)
    targets = sh.optimise_targets_by_url(ctx)
    services = [s for s in ((ctx.get("profile") or {}).get("services") or []) if isinstance(s, str) and s.strip()]
    out, notes = [], []

    # ---- links through redirects
    max_list = int(th.get("max_listed", 20))
    for p in ok:
        hops = [{"href": l, "final_url": rmap[l]["final_url"], "hops": rmap[l].get("hops"), "status": rmap[l].get("status")}
                for l in p.get("internal_links") or [] if l in rmap]
        if hops:
            pairs = "; ".join(f"{h['href']} → {h['final_url']}" for h in hops[:5]) + (f"; and {len(hops) - 5} more" if len(hops) > 5 else "")
            out.append(finding_from_spec(
                ctx, NAME, "internal_links.via_redirect", p.get("final_url") or p["url"], selector="a[href]",
                severity=2 if len(hops) >= int(th.get("redirect_high", 5)) else 3,
                metrics={"redirecting_links": len(hops), "links": hops[:max_list]}, count=len(hops), pairs=pairs))
    if "link_redirects" not in (ctx.get("crawl") or {}):
        notes.append("This crawl did not record redirects for linked URLs outside the crawl; only crawled URLs were checked for redirects.")

    # ---- inbound graph
    def final_key(u):
        return norm_url((rmap.get(u) or {}).get("final_url") or u)

    inbound: dict = defaultdict(set)
    seen_on = Counter()
    for p in ok:
        src = norm_url(p.get("final_url") or p["url"])
        keys = {final_key(l) for l in p.get("internal_links") or []}
        for k in keys:
            seen_on[k] += 1
            if k != src:
                inbound[k].add(p.get("final_url") or p["url"])
    home = sh.home_page(ctx)
    home_key = norm_url(home.get("final_url") or home["url"]) if home else None
    home_links = {final_key(l) for l in (home or {}).get("internal_links") or []}
    nav_min = int(th.get("nav_min_pages", 5))
    nav = {k for k, n in seen_on.items() if len(ok) >= nav_min and n >= float(th.get("nav_share", 0.6)) * len(ok)}

    # ---- money pages
    money_kinds = set(conf.get("money_kinds") or [])
    min_in = int(th.get("min_inbound", 3))
    max_sugg = int(th.get("max_suggestions", 8))
    candidates = [p for p in ok if sh.indexable(p)]
    kinds: dict = {}

    def kind_of(pg):
        k = norm_url(pg.get("final_url") or pg["url"])
        if k not in kinds:
            kinds[k] = sh.page_kind(ctx, pg, intent_conf, inv)[0]
        return kinds[k]

    page_by_key = {norm_url(c.get("final_url") or c["url"]): c for c in candidates}
    isolated: dict = {}  # post key -> (cluster size, keyword, money url, sibling urls)
    min_posts = int(th.get("min_cluster_posts", 3))
    for p in ok:
        url = p.get("final_url") or p["url"]
        key = norm_url(url)
        if key == home_key or sh.is_home(ctx, p) or not sh.indexable(p):
            continue
        kind, kind_why = sh.page_kind(ctx, p, intent_conf, inv)
        tg = targets.get(key) or []
        if kind not in money_kinds and not tg:
            continue
        kw, kw_src = _keyword_for(ctx, p, tg, services)
        anchor = kw or (p.get("h1") or [None])[0] or p.get("title")
        inb = sorted(inbound.get(key, set()))
        cluster = []
        if kw:
            for c in candidates:
                ck = norm_url(c.get("final_url") or c["url"])
                if ck in (key, home_key):
                    continue
                m, hits, _ = sh.token_hits(kw, sh.page_text(c))
                if m:
                    cluster.append((hits, c.get("word_count") or 0, c.get("final_url") or c["url"], ck))
            cluster.sort(key=lambda x: (-x[0], -x[1], x[2]))
        missing = [c[2] for c in cluster if c[2] not in inb and c[3] not in {norm_url(i) for i in inb}]
        posts = [c for c in cluster if kind_of(page_by_key[c[3]]) == "blog_post"]
        if len(posts) >= min_posts:
            post_keys = {c[3] for c in posts}
            for c in posts:
                out_keys = {final_key(l) for l in page_by_key[c[3]].get("internal_links") or []}
                if out_keys & (post_keys - {c[3]}):
                    continue
                sib = [x[2] for x in posts if x[3] != c[3]]
                prev = isolated.get(c[3])
                if prev is None or (-len(posts), kw) < (-prev[0], prev[1]):  # the largest cluster, ties by keyword
                    isolated[c[3]] = (len(posts), kw, url, sib)
        suggest = missing[:max_sugg]
        if home and key not in home_links and home_key:
            suggest = [home.get("final_url") or home["url"]] + suggest
        base_ev = {"page_kind": kind, "page_kind_reasons": kind_why, "keyword": kw, "keyword_source": kw_src, "anchor_text": anchor,
                   "inbound_pages": len(inb), "inbound_sample": inb[:10], "cluster_pages": len(cluster),
                   "cluster_pages_not_linking": missing[:max_list], "suggested_sources": suggest, "min_inbound": min_in,
                   "linked_from_home": key in home_links, "in_navigation": key in nav}
        sugg_txt = ", ".join(suggest[:5]) if suggest else "related pages and the home page"
        if not inb:
            out.append(finding_from_spec(ctx, NAME, "internal_links.orphan_money_page", url, query=kw, selector="a[href]",
                                         metrics=base_ev, anchor=anchor, sources=sugg_txt))
        elif len(inb) < min_in:
            out.append(finding_from_spec(ctx, NAME, "internal_links.under_linked", url, query=kw, selector="a[href]",
                                         metrics=base_ev, n=len(inb), anchor=anchor, sources=sugg_txt))
        elif missing:
            out.append(finding_from_spec(ctx, NAME, "internal_links.missing_cluster_links", url, query=kw, selector="a[href]",
                                         metrics=base_ev, n=len(missing), anchor=anchor, sources=", ".join(missing[:5])))
        if home and kind in money_kinds and key not in home_links and key not in nav and inb:
            out.append(finding_from_spec(ctx, NAME, "internal_links.not_in_home_nav", url, query=kw, selector="nav a, a[href]",
                                         metrics=base_ev, anchor=anchor, kind=kind.replace("_", " ")))
    max_sib = int(th.get("max_sibling_suggestions", 3))
    for key in sorted(isolated):
        n, kw, money_url, sib = isolated[key]
        post = page_by_key[key]
        f = finding_from_spec(ctx, NAME, "internal_links.cluster_post_isolated", post.get("final_url") or post["url"], query=kw,
                              selector="a[href]", n=n, others=n - 1, keyword=kw, targets=", ".join(sib[:max_sib]),
                              metrics={"keyword": kw, "cluster_posts": n, "money_page": money_url,
                                       "sibling_posts": sib[:max_list], "suggested_targets": sib[:max_sib]})
        f["key_ignores"] = ["query"]  # one rec per post, whichever cluster is the largest this run
        out.append(f)
    checked = None
    if not home:
        notes.append("The home page was not in this crawl with status 200, so home and menu links were not checked.")
        checked = [r for r in (conf.get("rules") or {}) if r != "internal_links.not_in_home_nav"]
    return {"findings": out, "notes": notes, "checked": checked}
