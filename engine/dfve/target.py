"""Stage 03 Target (PDF p.3, decision 6 p.8): one target URL per shortlisted
keyword and per prompt, an optimise or create label, a crawl based
cannibalisation check, and the frozen baseline.

Targets (ve_targets, a new immutable batch per run, readers take the newest
run_id). Every keyword (per location) and every prompt of the active set is
joined to the real URL inventory: crawled pages of the latest good crawl that
returned 200, are HTML and are indexable (no noindex, no canonical pointing
elsewhere). WordPress inventory titles are added to those pages; a published
WordPress URL that the crawl did not reach is matched only last (step 5).

Match order, first hit wins:
  1. gsc_page          the Search Console page for that exact query
  2. ranked_url        the URL DataForSEO says ranks for that keyword
  0. hand_set          (prompts only) a target page a person typed in (prompt_edit,
                       target_url_by "hand"), while it is a live crawled or published page
  3. source_query      (prompts only) the target of the prompt's source keyword
  4. slug_title_match  deterministic token match of the keyword against the
                       page slug, title and H1 (words stemmed, stop words and
                       generic words like "services" dropped). A page counts
                       when it holds at least MATCH_SHARE of the keyword's
                       words and at least min(2, words) of them. Best score
                       wins; ties go to more fields hit, then the shorter path,
                       then the URL (so the result is stable).
A hit at steps 1 to 3 only counts when that URL is in the crawl inventory.
  5. wp_inventory      only when steps 1 to 4 found nothing: the same steps on the
                       published WordPress pages (plugin_inventory) the latest
                       crawl did not reach (not noindex, canonical to itself); the
                       target says its 200 status and indexing are not confirmed.
Every optimise target stores match.evidence (the query words the page holds and
where, plus the Search Console or DataForSEO data behind the match). Every
create target stores a proposed page (slug, path, title, page type and why).
Each batch has a map_version and, per target, change and changed_from against
the previous batch. target.baseline holds the baseline in force for the target
(attach_baselines).
Matched = "optimise", no match = "create" (and a "create a page" rec, one per
topic: keywords with the same stemmed words share one rec).

Cannibalisation: two or more indexable pages whose title or H1 holds every word
of a (two or more word) keyword ("crawl_title_h1"); when Search Console shows
Google splitting the query between pages, that wins ("gsc_pages").

Baseline (ve_baselines): frozen once per keyword set version and prompt set
version from the first complete calendar month of AI runs (all 3 monthly passes
stored for the month's planned prompts on every expected engine); an incomplete
one is stored with complete false and the reasons, and retaken until complete.
A complete baseline is never overwritten.

Carried baseline (ENG-09): when the keyword set or prompt set gets a new version
and a complete baseline of an earlier version exists, that baseline is carried
over instead of starting again, as long as at least CARRY_MIN of its keywords and
of its prompts are still in the new sets. The carry is recorded on the baseline
(carried: the new versions, the common keywords and prompt ids, the shares), so
deltas are worked out on the intersection and the report can flag the version
change. Below CARRY_MIN a new baseline is frozen (rebased_from names the old one)."""
from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from bson import ObjectId

from .db import col

log = logging.getLogger("dfve")

MATCH_SHARE = 0.67  # share of the keyword's words a page must hold for a slug/title/H1 match
CANNIBAL_MIN_WORDS = 2  # one word keywords are too loose to call two pages competitors
CREATE_RULE, CANNIBAL_RULE = "target.create_page", "target.cannibalisation"


def _now():
    return datetime.now(timezone.utc)


def _norm(u: str) -> str:
    from .analyze import _norm as n
    return n(u)


def _toks(text: str) -> set[str]:
    from .shortlist import _tokens
    return _tokens(text) or _tokens(text, keep_stop=True)


def _https(u: str) -> str | None:
    p = urlsplit(u or "")
    if not p.netloc:
        return None
    return f"https://{p.netloc.lower()}{p.path or '/'}"


def _slug_text(u: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (urlsplit(u or "").path or "").lower())


# ---------------- inventory ----------------

def _indexable(p: dict) -> bool:
    if p.get("status") != 200 or "word_count" not in p or p.get("noindex"):
        return False
    if "html" not in (p.get("content_type") or "html"):
        return False
    final = p.get("final_url") or p.get("url")
    canon = p.get("canonical")
    return not canon or _norm(canon) == _norm(final)


def load_inventory(site: dict) -> tuple[dict, object, str | None]:
    """{normalised url: page} from the latest good crawl, plus that crawl's id.
    WordPress inventory adds a title when the crawl had none."""
    site_id = site["site_id"]
    crawl = col("ve_crawls").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    if not crawl:
        return {}, None, "There is no finished crawl of the site yet, so no page could be matched."
    inv = {}
    for p in col("ve_crawl_pages").find({"crawl_id": crawl["_id"]}, {"url": 1, "final_url": 1, "status": 1, "content_type": 1, "word_count": 1,
                                                                    "noindex": 1, "canonical": 1, "title": 1, "h1": 1}):
        if not _indexable(p):
            continue
        u = _https(p.get("final_url") or p["url"])
        if not u:
            continue
        inv.setdefault(_norm(u), {"url": u, "title": p.get("title"), "h1": (p.get("h1") or [None])[0], "status": p.get("status")})
    try:
        from .analyze import inventory_map
        wp = inventory_map(site)
    except Exception:  # noqa: BLE001 - WordPress titles are extra; the crawl alone still matches
        wp = {}
    for k, it in wp.items():
        if k in inv:
            inv[k]["wp_title"] = it.get("title")
            inv[k]["post_id"] = it.get("id")
    return inv, crawl["_id"], None


def _wp_indexable(it: dict) -> bool:
    """A WordPress inventory item that is published and not set to noindex or canonical elsewhere by its SEO plugin."""
    if (it.get("status") or "publish") != "publish" or not it.get("url"):
        return False
    seo = it.get("seo") or {}
    if seo.get("noindex") is True:
        return False
    canon = seo.get("canonical")
    return not canon or _norm(canon) == _norm(it["url"])


def load_wp_only(site: dict, inv: dict) -> dict:
    """{normalised url: page} of published WordPress pages (plugin_inventory) that the latest crawl did not reach
    (crawl page cap, sampling, or no crawl yet). They are matched only after every crawl step failed, and the target
    says the page was not crawled, so its 200 status and indexing are not confirmed."""
    try:
        from .analyze import inventory_map
        wp = inventory_map(site)
    except Exception:  # noqa: BLE001 - the plugin inventory is extra; the crawl alone still matches
        return {}
    out = {}
    for k, it in wp.items():
        if k in inv or not _wp_indexable(it):
            continue
        u = _https(it["url"])
        if u:
            out.setdefault(_norm(u), {"url": u, "title": it.get("title"), "h1": None, "status": None, "wp_title": it.get("title"),
                                      "post_id": it.get("id"), "post_type": it.get("type"), "source": "wordpress"})
    return out


# ---------------- matching ----------------

def token_match(text: str, inv: dict) -> tuple[str | None, float]:
    """Best page for the words of `text` by slug, title, H1 (and WordPress title)."""
    kw = _toks(text)
    if not kw:
        return None, 0.0
    need = min(2, len(kw))
    best, best_key = None, None
    for k, p in inv.items():
        fields = [_toks(_slug_text(p["url"])), _toks(p.get("title") or ""), _toks(p.get("h1") or ""), _toks(p.get("wp_title") or "")]
        union = set().union(*fields)
        hit = len(kw & union)
        score = hit / len(kw)
        if hit < need or score < MATCH_SHARE:
            continue
        fields_hit = sum(1 for f in fields if kw & f)
        key = (-score, -fields_hit, len(urlsplit(p["url"]).path), p["url"])
        if best_key is None or key < best_key:
            best, best_key = k, key
    return (best, round(-best_key[0], 4)) if best else (None, 0.0)


def match_evidence(text: str, p: dict | None) -> dict | None:
    """Which words of the query the page holds, and where (slug, title, H1, WordPress title). Read from the page as crawled."""
    if not p:
        return None
    kw = _toks(text)
    fields = {"slug": _toks(_slug_text(p["url"])), "title": _toks(p.get("title") or ""), "h1": _toks(p.get("h1") or ""),
              "wp_title": _toks(p.get("wp_title") or "")}
    hit = sorted(kw & set().union(*fields.values()))
    return {"query_words": sorted(kw), "matched_words": hit, "fields": [f for f, v in fields.items() if kw & v],
            "word_share": round(len(hit) / len(kw), 4) if kw else None}


def _gsc_queries(gsc: dict | None) -> dict:
    return {(q.get("query") or "").strip().lower(): q for q in (gsc or {}).get("top_queries") or [] if q.get("query")}


def _dfs_urls(dfs: dict | None) -> dict:
    return {(k.get("keyword") or "").strip().lower(): k.get("url") for k in (dfs or {}).get("items") or [] if k.get("keyword") and k.get("url")}


def match_query(q: str, inv: dict, gsc_q: dict, dfs_u: dict, item_url: str | None = None, item_ranked: bool = False) -> tuple[dict, list]:
    """Steps 1, 2 and 4 for one query. Returns (match, reasons the earlier steps failed)."""
    reasons = []
    g = gsc_q.get(q.lower())
    if g and g.get("page"):
        k = _norm(g["page"])
        if k in inv:
            return {"key": k, "method": "gsc_page", "score": 1.0}, reasons
        reasons.append(f'the Search Console page {g["page"]} is not an indexable 200 page in the crawl')
    elif gsc_q:
        reasons.append("Search Console shows no page for this query")
    else:
        reasons.append("no Search Console data")
    ru = dfs_u.get(q.lower()) or (item_url if item_ranked else None)
    if ru:
        k = _norm(ru)
        if k in inv:
            return {"key": k, "method": "ranked_url", "score": 1.0}, reasons
        reasons.append(f"the DataForSEO ranking URL {ru} is not an indexable 200 page in the crawl")
    else:
        reasons.append("DataForSEO shows no ranking URL")
    k, s = token_match(q, inv)
    if k:
        return {"key": k, "method": "slug_title_match", "score": s}, reasons
    reasons.append(f"no crawled page has at least {round(MATCH_SHARE * 100)} percent of its words in the URL, title or H1")
    return {"key": None, "method": "none", "score": None}, reasons


def crawl_cannibals(q: str, inv: dict) -> list[str]:
    kw = _toks(q)
    if len(kw) < CANNIBAL_MIN_WORDS:
        return []
    return sorted(p["url"] for p in inv.values() if kw <= _toks(p.get("title") or "") or kw <= _toks(p.get("h1") or ""))


def gsc_cannibals(q: str, gsc_q: dict) -> list[str]:
    g = gsc_q.get(q.lower())
    if not g:
        return []
    imp = g.get("impressions") or 0
    competing = [x for x in (g.get("pages") or []) if (x.get("impressions") or 0) >= max(2, imp * 0.2)]  # same bar as gsc.competing_pages
    return [_https(x["page"]) or x["page"] for x in competing] if len(competing) >= 2 else []


WP_NOTE = "the page is in the WordPress page list but was not in the latest crawl, so its 200 status and indexing are not confirmed"


def _page_of(p: dict | None) -> dict | None:
    if not p:
        return None
    out = {"title": p.get("title"), "h1": p.get("h1"), "status": p.get("status")}
    if p.get("source") == "wordpress":
        out.update(source="wordpress", post_id=p.get("post_id"), post_type=p.get("post_type"))
    elif p.get("post_id"):
        out["post_id"] = p.get("post_id")
    return out


def _dfs_pos(dfs: dict | None) -> dict:
    return {(k.get("keyword") or "").strip().lower(): k.get("position") for k in (dfs or {}).get("items") or [] if k.get("keyword")}


def _match(q: str, inv: dict, wp: dict, gsc_q: dict, dfs_u: dict, item_url=None, item_ranked=False) -> tuple[dict, list, dict | None]:
    """match_query on the crawl inventory, then (only when that found nothing) on the WordPress pages the crawl did not reach."""
    m, reasons = match_query(q, inv, gsc_q, dfs_u, item_url, item_ranked)
    if m["key"]:
        return m, reasons, inv[m["key"]]
    if wp:
        w, _ = match_query(q, wp, gsc_q, dfs_u, item_url, item_ranked)
        if w["key"]:
            return {"key": w["key"], "method": "wp_inventory", "via": w["method"], "score": w["score"]}, reasons, wp[w["key"]]
    return m, reasons, None


def _evidence(q: str, m: dict, page: dict | None, gsc_q: dict, dfs_p: dict) -> dict | None:
    """Match evidence for an optimise target: the words of the query the page holds and the stored data behind the match."""
    if not page:
        return None
    ev = match_evidence(q, page) or {}
    via = m.get("via") or m.get("method")
    g = gsc_q.get(q.lower())
    if via == "gsc_page" and g:
        ev["search_console"] = {"page": g.get("page"), "impressions": g.get("impressions"), "clicks": g.get("clicks"), "position": g.get("position")}
    if via == "ranked_url" and dfs_p.get(q.lower()) is not None:
        ev["dataforseo"] = {"position": dfs_p.get(q.lower())}
    ev["crawled"] = page.get("source") != "wordpress"
    return ev


def build_targets(site: dict, kw_set: dict | None, prompt_set: dict | None, gsc: dict | None, dfs: dict | None, inv: dict,
                  wp: dict | None = None, prof: dict | None = None) -> list[dict]:
    """The target docs (not yet saved). Exactly one per (keyword, location) and one per prompt.
    wp: published WordPress pages the crawl did not reach (load_wp_only), matched last."""
    wp = wp or {}
    gsc_q, dfs_u, dfs_p = _gsc_queries(gsc), _dfs_urls(dfs), _dfs_pos(dfs)
    dfs_loc = (dfs or {}).get("location_name")
    out, kw_target = [], {}
    items = (kw_set or {}).get("items") or []
    main = ((kw_set or {}).get("locations") or [None])[0]
    seen = set()
    for it in items:
        q, loc = (it.get("keyword") or "").strip().lower(), it.get("location")
        if not q or (q, loc) in seen:
            continue
        seen.add((q, loc))
        ranked = "dataforseo" in (it.get("sources") or []) and (dfs_loc is None or loc in (None, dfs_loc))
        m, reasons, page = _match(q, inv, wp, gsc_q, dfs_u if loc in (None, dfs_loc) else {}, it.get("url"), ranked)
        gc = gsc_cannibals(q, gsc_q)
        cc = crawl_cannibals(q, inv)
        cannibal = {"urls": gc, "method": "gsc_pages"} if gc else ({"urls": cc, "method": "crawl_title_h1"} if len(cc) >= 2 else None)
        if cannibal and gc and len(cc) >= 2:
            cannibal["crawl_urls"] = cc
        match = {"method": m["method"], "score": m["score"], "notes": [WP_NOTE] if page and page.get("source") == "wordpress" else ([] if page else reasons),
                 "evidence": _evidence(q, m, page, gsc_q, dfs_p if loc in (None, dfs_loc) else {})}
        if m.get("via"):
            match["via"] = m["via"]
        doc = {"kind": "keyword", "key": q, "location": loc, "text": q, "target_url": page["url"] if page else None,
               "action": "optimise" if page else "create", "match": match,
               "page": _page_of(page), "cannibal": cannibal, "intent": it.get("intent"),
               "metrics": {"volume": it.get("volume"), "impressions": it.get("impressions"), "position": it.get("position")}}
        out.append(doc)
        if loc in (None, main) or q not in kw_target:
            kw_target[q] = doc
    if prompt_set:
        prompts = list(col("ve_prompts").find({"site_id": prompt_set["site_id"], "prompt_set_version": prompt_set["version"]}).sort("code", 1))
        pseen = set()
        for p in prompts:
            pid = p.get("prompt_id") or str(p["_id"])
            if pid in pseen:
                continue
            pseen.add(pid)
            sq = (p.get("source_query") or p.get("parent_source_query") or "").strip().lower() or None
            kt = kw_target.get(sq) if sq else None
            hand = _norm(p["target_url"]) if p.get("target_url_by") == "hand" and p.get("target_url") else None
            hand_note = [] if not hand or hand in inv or hand in wp else [
                f'the page set by hand ({p["target_url"]}) is not an indexable 200 page in the crawl or a published page in the WordPress page list']
            if hand and not hand_note:
                page = inv.get(hand) or wp.get(hand)
                m, reasons = {"method": "hand_set", "score": 1.0}, []
                ev = {**(match_evidence(sq or p.get("topic") or p.get("prompt") or "", page) or {}), "crawled": page.get("source") != "wordpress",
                      "set_by_hand": p["target_url"]}
            elif kt and kt["target_url"]:
                k = _norm(kt["target_url"])
                page = inv.get(k) or wp.get(k)
                m, reasons = {"method": "source_query", "score": 1.0}, []
                ev = {**(kt["match"].get("evidence") or {}), "source_keyword": sq}
            else:
                base = sq or p.get("topic") or ""
                if base:
                    m, reasons, page = _match(base, inv, wp, gsc_q, dfs_u)
                else:
                    m, reasons, page = {"key": None, "method": "none", "score": None}, ["the prompt has no source query or topic to match"], None
                if kt and not page:
                    reasons = [f'its source keyword "{sq}" has no page either'] + reasons
                reasons = hand_note + reasons
                ev = _evidence(base, m, page, gsc_q, dfs_p) if base else None
            match = {"method": m["method"] if page else "none", "score": m["score"] if page else None,
                     "notes": (hand_note + ([WP_NOTE] if page.get("source") == "wordpress" else [])) if page else reasons,
                     "evidence": ev if page else None}
            if page and m.get("via"):
                match["via"] = m["via"]
            out.append({"kind": "prompt", "key": pid, "location": main, "text": p.get("prompt"), "target_url": page["url"] if page else None,
                        "action": "optimise" if page else "create", "match": match,
                        "page": _page_of(page), "cannibal": None, "source_query": sq, "campaign": p.get("campaign"), "topic": p.get("topic"),
                        "metrics": {"impressions": p.get("impressions")}})
    propose_pages(out, inv, wp, prof, (kw_set or {}).get("locations") or [])
    return out


# ---------------- proposed page for create targets ----------------

_SLUG_DROP = {"a", "an", "the", "of", "to", "for", "and", "or", "my", "your", "our", "is", "are", "do", "does", "can", "should", "i", "me"}
_SMALL = {"a", "an", "the", "of", "to", "for", "and", "or", "in", "on", "at", "by", "with", "vs"}
_COMPARE = {"vs", "versus", "compare", "comparison", "alternative", "alternatives", "best", "top"}
_PRICE = {"price", "prices", "pricing", "cost", "costs", "fee", "fees", "charge", "charges", "quote", "quotes", "rates"}
_QUESTION = {"how", "what", "why", "when", "which", "who", "where", "guide", "tips", "ideas", "examples", "meaning", "checklist"}
_INTENT_TYPE = {"informational": "blog post", "commercial": "service page", "transactional": "service page", "navigational": "landing page"}
_CAMPAIGN_TYPE = {"Citation Information": "blog post", "Citation Commercial": "service page", "Mentions": "service page"}


def _slug(text: str) -> str:
    words = [w for w in re.findall(r"[a-z0-9]+", (text or "").lower()) if w not in _SLUG_DROP]
    s = "-".join(words) or "-".join(re.findall(r"[a-z0-9]+", (text or "").lower()))
    return s[:60].rstrip("-")


def _title(text: str) -> str:
    words = re.findall(r"[A-Za-z0-9][A-Za-z0-9'&.+]*", text or "")
    out = [w if (w.isupper() and len(w) > 1) else (w.lower() if i and w.lower() in _SMALL else w[:1].upper() + w[1:].lower()) for i, w in enumerate(words)]
    t = " ".join(out)
    return t[:60].rsplit(" ", 1)[0] if len(t) > 60 else t


def _page_type(text: str, intent, campaign, prof: dict | None, locations: list) -> tuple[str, str]:
    """(type, why). Cue words in the query first, then the DataForSEO intent, then the prompt campaign, then the
    business profile's services. Never a guess: when none applies the type is "page" and the reason says so."""
    words = set(re.findall(r"[a-z0-9]+", (text or "").lower()))
    low = (text or "").lower()
    if words & _COMPARE:
        return "comparison page", f'the query compares options ("{sorted(words & _COMPARE)[0]}")'
    if words & _PRICE:
        return "pricing page", f'the query asks about price ("{sorted(words & _PRICE)[0]}")'
    from . import profile as profile_mod
    cities = [c.lower() for l in profile_mod.locations(prof) for c in (l.get("cities") or []) if isinstance(c, str)]
    places = [x.lower() for x in cities + [l for l in locations if isinstance(l, str)]]
    if "near me" in low or any(re.search(rf"\b{re.escape(c)}\b", low) for c in places if c):
        return "location page", "the query names a place or says near me"
    if words & _QUESTION or low.rstrip().endswith("?"):
        return "blog post", "the query is a question or asks for a guide"
    if intent in _INTENT_TYPE:
        return _INTENT_TYPE[intent], f"DataForSEO intent is {intent}"
    if campaign in _CAMPAIGN_TYPE:
        return _CAMPAIGN_TYPE[campaign], f"the prompt is in the {campaign} campaign"
    from .shortlist import relevance
    rel = relevance(text, profile_mod.services(prof))
    if rel is not None and rel >= 1.0:
        return "service page", "the query matches a service in the business profile"
    return "page", "no intent data, no cue word and no matching service, so choose the page type by hand"


def propose_pages(targets: list[dict], inv: dict, wp: dict, prof: dict | None, locations: list) -> None:
    """Set target["proposed"] on every create target: slug, path, title and page type for the new page.
    Targets of one topic (same stemmed words, cluster_key) share one proposal, built from the topic's head
    keyword (highest volume, then impressions, then the text). Deterministic; no model is called."""
    groups: dict = {}
    for t in targets:
        if t["action"] != "create":
            continue
        base = t["key"] if t["kind"] == "keyword" else (t.get("source_query") or t.get("topic") or t.get("text") or "")
        ck = cluster_key(base)
        if ck:
            groups.setdefault(ck, []).append((t, base))
    paths = {urlsplit(p["url"]).path.rstrip("/").lower() for p in list(inv.values()) + list(wp.values())}
    for ck, members in groups.items():
        def weight(x):
            t, base = x
            m = t.get("metrics") or {}
            return (0 if t["kind"] == "keyword" else 1, -(m.get("volume") or 0), -(m.get("impressions") or 0), len(base), base)
        head_t, head = sorted(members, key=weight)[0]
        slug = _slug(head)
        typ, why = _page_type(head, head_t.get("intent"), head_t.get("campaign"), prof, locations)
        notes = ["the final URL depends on the site's permalink settings"]
        if f"/{slug}" in paths:
            notes.append(f"a page at /{slug}/ already exists but did not match; check it before creating a new one")
        prop = {"slug": slug, "path": f"/{slug}/", "title": _title(head), "h1": _title(head), "type": typ, "type_basis": why,
                "topic": head, "cluster_key": ck, "notes": notes}
        for t, _ in members:
            t["proposed"] = dict(prop)


# ---------------- recommendations ----------------

def cluster_key(text: str) -> str:
    return " ".join(sorted(_toks(text)))


def _create_recs(targets: list[dict]) -> dict:
    """One create rec per topic: targets whose (source) keyword has the same stemmed words."""
    groups: dict = {}
    for t in targets:
        if t["action"] != "create":
            continue
        base = t["key"] if t["kind"] == "keyword" else (t.get("source_query") or t.get("text") or "")
        ck = cluster_key(base)
        if not ck:
            continue
        g = groups.setdefault(ck, {"keywords": {}, "prompts": [], "locations": set(), "why": [], "proposed": None})
        if t.get("proposed") and (g["proposed"] is None or (t["kind"] == "keyword" and not g.get("proposed_from_keyword"))):
            g["proposed"], g["proposed_from_keyword"] = t["proposed"], t["kind"] == "keyword"
        if t["kind"] == "keyword":
            k = g["keywords"].setdefault(t["key"], {"keyword": t["key"], "volume": {}, "impressions": t["metrics"].get("impressions")})
            if t.get("location") is not None or t["metrics"].get("volume") is not None:
                k["volume"][t.get("location") or "unknown"] = t["metrics"].get("volume")
        else:
            g["prompts"].append({"prompt_id": t["key"], "prompt": t.get("text"), "source_query": t.get("source_query")})
        if t.get("location"):
            g["locations"].add(t["location"])
        for r in t["match"].get("notes") or []:
            if r not in g["why"]:
                g["why"].append(r)
    return groups


def _rec(site_id, crawl_id, rule, priority, url, problem, fix, metrics, ck, t):
    from . import rules
    return {"site_id": site_id, "crawl_id": str(crawl_id) if crawl_id else None, "ruleset_version": rules.ruleset_version(), "rule_id": rule,
            "kind": rule, "family": "Target", "priority": priority, "url": url, "post_id": None, "problem": problem,
            "evidence": {"metrics": metrics, "selector": None}, "fix": fix, "copy": None, "apply": None, "cluster_key": ck,
            "status": "proposed", "created_at": t, "source": "engine"}


def write_recs(site_id: str, crawl_id, targets: list[dict], run_id) -> dict:
    """Create-page and cannibalisation recs (and findings). Never applies anything.
    A proposed one whose topic now has a page (or no longer competes) is resolved."""
    rc, t = col("ve_recommendations"), _now()
    groups = _create_recs(targets)
    docs, findings = [], []
    for ck, g in groups.items():
        kws = list(g["keywords"].values())
        head = kws[0]["keyword"] if kws else (g["prompts"][0].get("source_query") or g["prompts"][0]["prompt"])
        vols = [v for k in kws for v in k["volume"].values() if isinstance(v, (int, float))]
        imps = [k["impressions"] for k in kws if isinstance(k.get("impressions"), (int, float))]
        locs = sorted(g["locations"])
        vol_txt = f"{max(vols)} searches a month" if vols else "search volume unknown"
        problem = (f'No page on the site targets "{head}" ({vol_txt}' + (f", {sum(imps)} Search Console impressions" if imps else "")
                   + (f" in {', '.join(locs)}" if locs else "") + "). "
                   + (f"{len(kws)} keyword(s) and {len(g['prompts'])} AI prompt(s) on this topic have no page to rank or be cited. " if g["prompts"] else "")
                   + "Why no page matched: " + "; ".join(g["why"][:4]) + ".")
        pp = g.get("proposed")
        page_txt = (f' Proposed page: a {pp["type"]} at {pp["path"]} titled "{pp["title"]}" ({pp["type_basis"]}).'
                    if pp and pp.get("type") != "page" else f' Proposed page: {pp["path"]} titled "{pp["title"]}".' if pp else "")
        fix = (f'Create one page built for "{head}": put the term in the URL, title and H1, answer it in the first 100 words, '
               "cover the related keywords and prompts listed in the evidence, and link to it from the closest existing pages." + page_txt)
        metrics = {"keywords": kws, "prompts": g["prompts"][:20], "volume": max(vols) if vols else None, "impressions": sum(imps) if imps else None,
                   "locations": locs, "why": g["why"], "target_run_id": str(run_id), "proposed_page": pp}
        docs.append(_rec(site_id, crawl_id, CREATE_RULE, 1 if (imps and sum(imps) > 0) else 2, None, problem, fix, metrics, ck, t))

    cann = {}
    for x in targets:
        if x["kind"] == "keyword" and x.get("cannibal"):
            urls = tuple(sorted(x["cannibal"]["urls"]))
            c = cann.setdefault(urls, {"keywords": [], "method": x["cannibal"]["method"], "target": x["target_url"]})
            if x["key"] not in c["keywords"]:
                c["keywords"].append(x["key"])
    for urls, c in cann.items():
        ck = "|".join(_norm(u) for u in urls)
        src = "Search Console shows Google splitting the search between" if c["method"] == "gsc_pages" else "Their titles or H1s all target the same words:"
        problem = f'{len(urls)} pages compete for "{c["keywords"][0]}"' + (f" and {len(c['keywords']) - 1} more keyword(s)" if len(c["keywords"]) > 1 else "") + f". {src} " + ", ".join(urls) + "."
        fix = ("Pick one page to own this search" + (f" (the current target is {c['target']})" if c["target"] else "")
               + ". Merge the other page into it and redirect it, or change the other page's title and H1 to a different search and link from it to the main page.")
        metrics = {"keywords": c["keywords"], "pages": list(urls), "method": c["method"], "target_url": c["target"], "target_run_id": str(run_id)}
        url = c["target"] if c["target"] in urls else urls[0]
        docs.append(_rec(site_id, crawl_id, CANNIBAL_RULE, 2, url, problem, fix, metrics, ck, t))
        if crawl_id:
            findings.append({"rule_id": CANNIBAL_RULE, "family": "Target", "priority": 2, "url": url, "problem": problem, "fix": fix,
                             "evidence": {"metrics": metrics, "selector": None}, "site_id": site_id, "crawl_id": crawl_id,
                             "ruleset_version": docs[-1]["ruleset_version"], "created_at": t})

    open_ = {(r["rule_id"], r.get("cluster_key")): r for r in rc.find(
        {"site_id": site_id, "rule_id": {"$in": [CREATE_RULE, CANNIBAL_RULE]}, "status": {"$in": ["proposed", "approved", "rejected"]}})}
    fired = {(d["rule_id"], d["cluster_key"]) for d in docs}
    resolved = 0
    for key, r in open_.items():
        if r["status"] == "proposed" and key not in fired:
            rc.update_one({"_id": r["_id"], "status": "proposed"}, {"$set": {"status": "resolved", "resolved_at": t, "resolved_by_target_run": str(run_id)}})
            resolved += 1
    # B9-05: a rec or finding without evidence (rules.has_evidence) is not saved; it still counts as fired above,
    # so an open rec is never resolved because this run's evidence was missing.
    from . import rules
    dropped: dict = {}
    for d in docs + findings:
        if not rules.has_evidence(d):
            dropped[d["rule_id"]] = dropped.get(d["rule_id"], 0) + 1
    new = [d for d in docs if (d["rule_id"], d["cluster_key"]) not in open_ and rules.has_evidence(d)]
    findings = [f for f in findings if rules.has_evidence(f)]
    if new:
        rc.insert_many(new)
    if findings:
        col("ve_findings").delete_many({"site_id": site_id, "crawl_id": crawl_id, "rule_id": CANNIBAL_RULE})
        col("ve_findings").insert_many(findings)
    return {"new": len(new), "resolved": resolved, "create_topics": len(groups), "cannibal_groups": len(cann),
            "dropped_no_evidence": dropped}


def _map_diff(site_id: str, run_id, targets: list[dict]) -> tuple[int, dict]:
    """This batch's map version (a retry of one run keeps its version) and what changed against the previous batch.
    Marks each target with change ("new", "changed" or "same") and, when changed, changed_from."""
    tc = col("ve_targets")
    same = tc.find_one({"site_id": site_id, "run_id": run_id}, {"map_version": 1})
    prev = tc.find_one({"site_id": site_id, "run_id": {"$ne": run_id}}, {"run_id": 1, "map_version": 1}, sort=[("created_at", -1)])
    version = (same or {}).get("map_version") or len(tc.distinct("run_id", {"site_id": site_id, "run_id": {"$ne": run_id}})) + 1
    before = {}
    if prev:
        for d in tc.find({"site_id": site_id, "run_id": prev["run_id"]}, {"kind": 1, "key": 1, "location": 1, "target_url": 1, "action": 1}):
            before[(d["kind"], d["key"], d.get("location"))] = d
    diff = {"previous_version": (prev or {}).get("map_version") if prev else None, "new": 0, "changed": 0, "same": 0, "removed": 0}
    now = set()
    for t in targets:
        k = (t["kind"], t["key"], t.get("location"))
        now.add(k)
        b = before.get(k)
        if not prev:
            t["change"] = None  # the first map has nothing to compare with
            continue
        if not b:
            t["change"] = "new"
        elif (b.get("target_url"), b.get("action")) != (t["target_url"], t["action"]):
            t["change"] = "changed"
            t["changed_from"] = {"target_url": b.get("target_url"), "action": b.get("action"), "map_version": prev.get("map_version")}
        else:
            t["change"] = "same"
        diff[t["change"]] += 1
    diff["removed"] = len(set(before) - now) if prev else 0
    return version, diff


def run(site: dict, run_id=None) -> dict:
    """Build and save this run's targets (a new versioned map), their baselines, then the create and cannibalisation recs."""
    site_id = site["site_id"]
    run_id = run_id or ObjectId()
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if not kw and not ps:
        return {"status": "skipped", "note": "No keyword shortlist or prompt set yet, so there is nothing to target."}
    inv, crawl_id, inv_note = load_inventory(site)
    wp = load_wp_only(site, inv)
    from . import profile as profile_mod
    prof = profile_mod.latest(site_id)
    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "kind": "ranked_keywords"}, sort=[("created_at", -1)])
    targets = build_targets(site, kw, ps, gsc, dfs, inv, wp, prof)
    version, diff = _map_diff(site_id, run_id, targets)
    t = _now()
    docs = [{**x, "site_id": site_id, "run_id": run_id, "map_version": version, "created_at": t, "keyword_set_version": (kw or {}).get("version"),
             "prompt_set_version": (ps or {}).get("version"), "crawl_id": crawl_id} for x in targets]
    if docs:
        # A retried geo job keeps its job id as run_id: its own earlier attempt is
        # replaced so the batch still holds exactly one target per item. Other runs
        # are never touched.
        col("ve_targets").delete_many({"site_id": site_id, "run_id": run_id})
        col("ve_targets").insert_many(docs)
    base = attach_baselines(site_id) if docs else None
    recs = write_recs(site_id, crawl_id, targets, run_id) if crawl_id else {"new": 0, "resolved": 0, "note": "no crawl, so no create or cannibalisation recs"}
    return {"status": "ok", "run_id": str(run_id), "map_version": version, "targets": len(docs), "optimise": sum(x["action"] == "optimise" for x in targets),
            "create": sum(x["action"] == "create" for x in targets), "wordpress_only": sum(1 for x in targets if (x.get("page") or {}).get("source") == "wordpress"),
            "diff": diff, "baselines": base, "recs": recs, "note": inv_note}


# ---------------- baseline per target ----------------

def _baseline_doc(site_id: str, kw_v, ps_v) -> dict | None:
    """The baseline in force for these set versions: a complete one of these versions or carried to them, else the
    incomplete one of these versions (retaken until complete)."""
    bc = col("ve_baselines")
    ident = {"site_id": site_id, "keyword_set_version": kw_v, "prompt_set_version": ps_v}
    return (bc.find_one({**ident, "complete": True})
            or bc.find_one({"site_id": site_id, "complete": True, "carried_versions": {"keyword_set_version": kw_v, "prompt_set_version": ps_v}},
                           sort=[("created_at", -1)])
            or bc.find_one({**ident, "complete": False}, sort=[("created_at", -1)]))


def _ai_rows(rows: list[dict]) -> dict | None:
    """{per_engine, answered, cited_runs, mentioned_runs, rates and k of n labels} from per prompt and engine rows."""
    if not rows:
        return None
    eng, tot = {}, {"answered": 0, "cited_runs": 0, "mentioned_runs": 0}
    for r in rows:
        e = eng.setdefault(r["engine"], {"answered": 0, "cited_runs": 0, "mentioned_runs": 0})
        for x in (e, tot):
            x["answered"] += r.get("answered") or 0
            x["cited_runs"] += r.get("cited_runs") or 0
            x["mentioned_runs"] += r.get("mentioned_runs") or 0
    for x in list(eng.values()) + [tot]:
        a = x["answered"]
        x.update(citation_rate=round(x["cited_runs"] / a, 4) if a else None, mention_rate=round(x["mentioned_runs"] / a, 4) if a else None,
                 cited_label=f"{x['cited_runs']} of {a}" if a else None, mentioned_label=f"{x['mentioned_runs']} of {a}" if a else None)
    return {"per_engine": eng, **tot}


def _live_ai_rows(site_id: str, ps_v) -> tuple[list[dict], str | None]:
    """Per prompt and engine rows from the newest month of stored AI runs (used before a baseline exists)."""
    from .llm_runs import month_label, run_month
    if ps_v is None:
        return [], None
    by_oid, by_text = {}, {}
    for p in col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps_v}, {"prompt": 1, "prompt_id": 1}):
        by_oid[p["_id"]] = p.get("prompt_id") or str(p["_id"])
        by_text[(p.get("prompt") or "").lower()] = by_oid[p["_id"]]
    runs = list(col("ve_platform_runs").find({"site_id": site_id, "prompt_set_version": ps_v, "week_start": {"$ne": None}},
                                             {"answer": 0}).sort([("captured_at", 1), ("_id", 1)]))
    months = sorted({m for m in (run_month(r) for r in runs) if m is not None})
    if not months:
        return [], None
    m, rows, latest = months[-1], {}, {}
    for r in runs:
        if run_month(r) != m:
            continue
        pid = by_oid.get(r.get("prompt_id")) or by_text.get((r.get("prompt") or "").lower())
        if pid is not None:
            latest[(pid, r["engine"], r.get("run_number") or 1)] = r  # a retried run number keeps the newest
    for (pid, eng, _), r in latest.items():
        x = rows.setdefault((pid, eng), {"prompt_id": pid, "engine": eng, "answered": 0, "cited_runs": 0, "mentioned_runs": 0})
        if r.get("has_answer") is False:
            continue
        x["answered"] += 1
        x["cited_runs"] += bool(r.get("cited"))
        x["mentioned_runs"] += bool(r.get("mentioned"))
    return list(rows.values()), month_label(m)


def target_baselines(site_id: str, targets: list[dict]) -> list[dict]:
    """One baseline per target, in the order given. From the frozen (or carried, or still incomplete) baseline of the
    target's set versions when there is one, else provisional from the data stored now: the Itzfizz rank checker
    (ranks.py), Search Console for CTR and position, and the newest month of AI runs for citations and mentions.
    Every empty value names why in reasons; nothing is estimated."""
    if not targets:
        return []
    kw_v, ps_v = targets[0].get("keyword_set_version"), targets[0].get("prompt_set_version")
    b = _baseline_doc(site_id, kw_v, ps_v)
    kw = col("ve_keyword_sets").find_one({"site_id": site_id, "version": kw_v}) if kw_v is not None else None
    main = ((kw or {}).get("locations") or [None])[0]
    src: dict = {}
    for p in col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps_v}, {"prompt_id": 1, "source_query": 1, "parent_source_query": 1}) if ps_v is not None else []:
        sq = (p.get("source_query") or p.get("parent_source_query") or "").strip().lower()
        if sq:
            src.setdefault(sq, set()).add(p.get("prompt_id") or str(p["_id"]))
    if b:
        status = "frozen" if b.get("complete") else "incomplete"
        bkw = {((r.get("keyword") or "").strip().lower(), r.get("location")): r for r in b.get("per_keyword") or []}
        ai_rows, period = list(b.get("per_prompt") or []), b.get("period")
        gsc = None
    else:
        status, bkw = "provisional", {}
        ai_rows, period = _live_ai_rows(site_id, ps_v)
        gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    gq = _gsc_queries(gsc)
    gp = {_norm(r.get("page")): r for r in (gsc or {}).get("top_pages") or [] if r.get("page")}
    from .measure_targets import _latest_rank
    out = []
    for t in targets:
        reasons: dict = {}
        row = {"status": status, "baseline_id": b["_id"] if b else None, "period": period, "rank": None, "rank_source": None, "rank_checked_at": None,
               "gsc_ctr": None, "gsc_position": None, "gsc_clicks": None, "gsc_impressions": None, "gsc_scope": None,
               "citations": None, "mentions": None, "prompt_ids": []}
        if t["kind"] == "keyword":
            q, loc = t["key"], t.get("location")
            if b:
                r = bkw.get((q, loc))
                if r:
                    row.update(rank=r.get("rank"), rank_source=r.get("rank_source"), rank_checked_at=r.get("rank_checked_at"),
                               gsc_ctr=r.get("gsc_ctr"), gsc_position=r.get("gsc_position"), gsc_clicks=r.get("gsc_clicks"),
                               gsc_impressions=r.get("gsc_impressions"), gsc_scope="query" if r.get("gsc_impressions") is not None else None)
                    if r.get("rank") is None:
                        reasons["rank"] = "no rank in the baseline (not in the pages checked, or not checked)"
                    if r.get("gsc_impressions") is None:
                        reasons["gsc"] = "the baseline has no Search Console row for this query"
                else:
                    reasons["rank"] = reasons["gsc"] = "the baseline has no row for this keyword"
            else:
                rk = _latest_rank(site_id, q, loc)
                if rk and not rk.get("error"):
                    row.update(rank=rk.get("rank"), rank_source="rank_checker", rank_checked_at=rk.get("checked_at"))
                    if rk.get("rank") is None:
                        reasons["rank"] = "the rank checker did not find the site in the pages it checked"
                else:
                    reasons["rank"] = f"the rank checker failed: {rk['error']}" if rk else "the rank checker has not checked this keyword yet"
                g = gq.get(q) if loc in (None, main) else None
                if g and g.get("impressions"):
                    row.update(gsc_ctr=round((g.get("clicks") or 0) / g["impressions"], 4), gsc_position=g.get("position"), gsc_clicks=g.get("clicks"),
                               gsc_impressions=g.get("impressions"), gsc_scope="query")
                else:
                    reasons["gsc"] = ("Search Console is not connected or has no data" if not gsc else
                                      "Search Console is site wide, so only the main location has CTR" if loc not in (None, main) else
                                      "Search Console shows no impressions for this query")
            pids = src.get(q) or set()
            if not pids:
                reasons["ai"] = "no prompt of the set comes from this keyword"
        else:
            reasons["rank"] = "prompts have no Google rank"
            pids = {t["key"]}
            if not b and t.get("target_url"):
                g = gp.get(_norm(t["target_url"]))
                if g and g.get("impressions"):
                    row.update(gsc_ctr=round((g.get("clicks") or 0) / g["impressions"], 4), gsc_position=g.get("position"), gsc_clicks=g.get("clicks"),
                               gsc_impressions=g.get("impressions"), gsc_scope="page")
                else:
                    reasons["gsc"] = "Search Console is not connected or has no data" if not gsc else "Search Console shows no impressions for this page"
            elif not t.get("target_url"):
                reasons["gsc"] = "the prompt has no target page yet"
            else:
                reasons["gsc"] = "the baseline keeps Search Console per keyword, not per prompt page"
        row["prompt_ids"] = sorted(pids)
        ai = _ai_rows([r for r in ai_rows if r.get("prompt_id") in pids]) if pids else None
        if ai and ai["answered"]:
            row["citations"] = {"per_engine": {e: {k: v[k] for k in ("answered", "cited_runs", "cited_label", "citation_rate")} for e, v in ai["per_engine"].items()},
                                "answered": ai["answered"], "cited_runs": ai["cited_runs"], "cited_label": ai["cited_label"], "citation_rate": ai["citation_rate"]}
            row["mentions"] = {"per_engine": {e: {k: v[k] for k in ("answered", "mentioned_runs", "mentioned_label", "mention_rate")} for e, v in ai["per_engine"].items()},
                               "answered": ai["answered"], "mentioned_runs": ai["mentioned_runs"], "mentioned_label": ai["mentioned_label"], "mention_rate": ai["mention_rate"]}
        elif pids:
            reasons["ai"] = "no AI answer runs yet for this prompt set" if not ai_rows else "no answered AI run for this target's prompts"
        row["reasons"] = reasons
        out.append(row)
    return out


def attach_baselines(site_id: str) -> dict:
    """Write the baseline onto every target of the newest batch (target.baseline). Run when the map is built and again
    after freeze_baseline, so a target always shows the baseline in force. Only the baseline field changes; which page
    a target points at never does."""
    last = col("ve_targets").find_one({"site_id": site_id}, {"run_id": 1}, sort=[("created_at", -1)])
    if not last:
        return {"targets": 0}
    tc = col("ve_targets")
    targets = list(tc.find({"site_id": site_id, "run_id": last["run_id"]}).sort("_id", 1))
    rows = target_baselines(site_id, targets)
    from pymongo import UpdateOne
    if rows:
        tc.bulk_write([UpdateOne({"_id": t["_id"]}, {"$set": {"baseline": r, "baseline_at": _now()}}) for t, r in zip(targets, rows)])
    st = rows[0]["status"] if rows else None
    return {"targets": len(rows), "status": st, "with_rank": sum(1 for r in rows if r["rank"] is not None),
            "with_ctr": sum(1 for r in rows if r["gsc_ctr"] is not None), "with_ai": sum(1 for r in rows if r["citations"])}


# ---------------- baseline ----------------

def _expected_engines(runs: list[dict]) -> list[str]:
    from .llm_runs import ENGINES, SERP_ENGINES
    serp = any(r.get("engine") in SERP_ENGINES for r in runs)
    return list(ENGINES) + (list(SERP_ENGINES) if serp else [])


def _ranks(site_id: str, kw: dict, gsc: dict | None, dfs: dict | None) -> tuple[list, list]:
    items, missing = kw.get("items") or [], []
    main = (kw.get("locations") or [None])[0]
    gsc_q = _gsc_queries(gsc)
    dfs_loc = (dfs or {}).get("location_name")
    dfs_pos = {(k.get("keyword") or "").strip().lower(): k.get("position") for k in (dfs or {}).get("items") or [] if k.get("keyword")}
    checks, by_kw = {}, {}
    for c in col("ve_rank_checks").find({"site_id": site_id, "source": "itzfizz_rank_checker", "error": None}).sort("checked_at", 1):
        checks[((c.get("keyword") or "").strip().lower(), c.get("location"))] = c  # latest wins
        by_kw[(c.get("keyword") or "").strip().lower()] = c
    out, seen, unchecked = [], set(), 0
    for it in items:
        q, loc = (it.get("keyword") or "").strip().lower(), it.get("location")
        if not q or (q, loc) in seen:
            continue
        seen.add((q, loc))
        g = gsc_q.get(q) if loc in (None, main) else None  # Search Console is site wide: only used for the main market
        imp, clicks = (g or {}).get("impressions"), (g or {}).get("clicks")
        row = {"keyword": q, "location": loc, "rank": None, "rank_source": None, "rank_checked_at": None,
               "gsc_position": (g or {}).get("position"), "gsc_ctr": round(clicks / imp, 4) if g and imp and clicks is not None else None,
               "gsc_clicks": clicks, "gsc_impressions": imp}
        # A keyword with no location is checked in the profile's main country (ranks.targets).
        c = checks.get((q, loc)) or (by_kw.get(q) if loc is None else None)
        if c:
            row.update(rank=c.get("rank"), rank_source="rank_checker", rank_checked_at=c.get("checked_at"), rank_url=c.get("url"))
        else:
            unchecked += 1
            if g and g.get("position"):
                row.update(rank=round(g["position"]), rank_source="gsc")
            elif dfs_pos.get(q) and (dfs_loc is None or loc in (None, dfs_loc)):
                row.update(rank=dfs_pos[q], rank_source="dataforseo")
        out.append(row)
    if unchecked:
        missing.append(f"{unchecked} of {len(out)} keyword ranks have no Itzfizz rank checker result yet (Search Console or DataForSEO used instead)")
    return out, missing


CARRY_MIN = 0.5


def comparable(prev: dict, kw: dict, prompt_ids: set) -> dict:
    """What of the baseline prev can still be compared with the current keyword and prompt sets."""
    bkw = {((r.get("keyword") or "").strip().lower(), r.get("location")) for r in prev.get("per_keyword") or [] if r.get("keyword")}
    ckw = {((i.get("keyword") or "").strip().lower(), i.get("location")) for i in kw.get("items") or [] if i.get("keyword")}
    bp = {r.get("prompt_id") for r in prev.get("per_prompt") or [] if r.get("prompt_id")}
    kc, pc = bkw & ckw, bp & set(prompt_ids)
    return {"keywords_common": len(kc), "keywords_baseline": len(bkw), "keywords_current": len(ckw),
            "keywords_share": round(len(kc) / len(bkw), 4) if bkw else None,
            "prompts_common": len(pc), "prompts_baseline": len(bp), "prompts_current": len(prompt_ids),
            "prompts_share": round(len(pc) / len(bp), 4) if bp else None,
            "prompt_ids": sorted(pc), "keywords": sorted([k, l] for k, l in kc)}


def freeze_baseline(site_id: str) -> dict:
    """Freeze the baseline for the current keyword and prompt set versions.
    Returns {"status": "kept"|"frozen"|"incomplete"|"skipped", ...}."""
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if not kw or not ps:
        return {"status": "skipped", "note": "No keyword set or prompt set yet, so there is no baseline to freeze."}
    bc = col("ve_baselines")
    ident = {"site_id": site_id, "keyword_set_version": kw["version"], "prompt_set_version": ps["version"]}
    done = bc.find_one({**ident, "complete": True})
    if done:
        return {"status": "kept", "baseline_id": str(done["_id"]), "week_start": done.get("week_start"), "month_start": done.get("month_start")}

    prompts = list(col("ve_prompts").find({"site_id": site_id, "prompt_set_version": ps["version"]}, {"prompt": 1, "prompt_id": 1}))
    by_oid = {p["_id"]: p.get("prompt_id") or str(p["_id"]) for p in prompts}

    # A complete baseline of earlier versions is carried over while most of it can still be compared (ENG-09).
    rebased_from = None
    prev = bc.find_one({"site_id": site_id, "complete": True}, sort=[("created_at", -1)])
    if prev:
        comp = comparable(prev, kw, set(by_oid.values()))
        ok = all(comp[k] is not None and comp[k] >= CARRY_MIN for k in ("keywords_share", "prompts_share"))
        if ok:
            carried = {"keyword_set_version": kw["version"], "prompt_set_version": ps["version"], "at": _now(), **comp}
            bc.update_one({"_id": prev["_id"]}, {"$set": {"carried": carried},
                                                 "$addToSet": {"carried_versions": {"keyword_set_version": kw["version"],
                                                                                    "prompt_set_version": ps["version"]}}})
            # A provisional baseline of the new versions is not needed while the old one carries.
            bc.delete_many({**ident, "complete": False})
            return {"status": "carried", "baseline_id": str(prev["_id"]), "week_start": prev.get("week_start"),
                    "month_start": prev.get("month_start"), "from_versions": {"keyword_set_version": prev.get("keyword_set_version"),
                                                                              "prompt_set_version": prev.get("prompt_set_version")},
                    "comparable": {k: v for k, v in comp.items() if k not in ("prompt_ids", "keywords")}}
        rebased_from = {"baseline_id": prev["_id"], "keyword_set_version": prev.get("keyword_set_version"),
                        "prompt_set_version": prev.get("prompt_set_version"),
                        "reason": (f"only {comp['keywords_common']} of {comp['keywords_baseline']} baseline keywords and "
                                   f"{comp['prompts_common']} of {comp['prompts_baseline']} baseline prompts are in the new sets "
                                   f"(at least {int(CARRY_MIN * 100)} percent of each is needed to carry it)")}
    by_text = {(p.get("prompt") or "").lower(): p.get("prompt_id") or str(p["_id"]) for p in prompts}
    runs = list(col("ve_platform_runs").find({"site_id": site_id, "prompt_set_version": ps["version"]}, {"answer": 0}).sort("captured_at", 1))
    engines = _expected_engines(runs)
    from .llm_runs import MONTH_PLANS, RUNS_PER_MONTH, month_label, run_month
    months: dict = {}
    for r in runs:
        m = run_month(r)  # UI spot checks have no period and never enter the baseline
        if m is not None:
            months.setdefault(m, []).append(r)
    all_pids = sorted(set(by_oid.values()))
    chosen, chosen_missing = None, None
    for m in sorted(months):
        # The month's planned prompts (runs 2 and 3 reuse the list run 1 planned); all prompts when no plan is stored.
        plan = col(MONTH_PLANS).find_one({"site_id": site_id, "month_start": m, "prompt_set_version": ps["version"]}, {"prompt_ids": 1})
        pids = sorted({by_oid[i] for i in (plan or {}).get("prompt_ids") or [] if i in by_oid}) or all_pids
        have: dict = {}
        for r in months[m]:
            pid = by_oid.get(r.get("prompt_id")) or by_text.get((r.get("prompt") or "").lower())
            have.setdefault((pid, r["engine"]), set()).add(r.get("run_number") or 1)
        miss = []
        for e in engines:
            n = sum(1 for p in pids if not set(range(1, RUNS_PER_MONTH + 1)) <= have.get((p, e), set()))
            if n:
                miss.append(f"{e}: {n} of {len(pids)} planned prompts do not have all {RUNS_PER_MONTH} runs in {month_label(m)}")
        if not miss:
            chosen, chosen_missing = m, []
            break
        if chosen is None:
            chosen, chosen_missing = m, miss  # keep the first month as the provisional baseline
    missing = list(chosen_missing or [])
    if chosen is None:
        missing.append("no AI answer runs yet for this prompt set")

    per_engine, per_prompt = {}, {}
    # All run numbers of the month count (spec decision 2); a repeat of one run number (a retried job) keeps the newest.
    month_runs = {}
    for r in months.get(chosen, []) if chosen is not None else []:
        pid = by_oid.get(r.get("prompt_id")) or by_text.get((r.get("prompt") or "").lower())
        if pid is not None:
            # Runs stored before run numbers existed count as run 1, the same rule measure.py uses (runs are oldest first).
            month_runs[(pid, r["engine"], r.get("run_number") or 1)] = (pid, r)
    for pid, r in month_runs.values():
        e = per_engine.setdefault(r["engine"], {"runs": 0, "answered": 0, "cited": 0, "mentioned": 0})
        e["runs"] += 1
        pp = per_prompt.setdefault((pid, r["engine"]), {"prompt_id": pid, "engine": r["engine"], "runs": 0, "answered": 0, "cited_runs": 0, "mentioned_runs": 0})
        pp["runs"] += 1
        if r.get("has_answer") is False:  # Google showed no AI answer: not a miss, not counted
            continue
        e["answered"] += 1
        pp["answered"] += 1
        if r.get("cited"):
            e["cited"] += 1
            pp["cited_runs"] += 1
        if r.get("mentioned"):
            e["mentioned"] += 1
            pp["mentioned_runs"] += 1
    for e in per_engine.values():
        e["citation_rate"] = round(e["cited"] / e["answered"], 4) if e["answered"] else None
        e["mention_rate"] = round(e["mentioned"] / e["answered"], 4) if e["answered"] else None
    # Per prompt: "k of n" plus a majority label (more than half of the answered runs), the same rule measure.py uses.
    pp_list = [{**p, "cited": p["cited_runs"] * 2 > p["answered"] if p["answered"] else None,
                "mentioned": p["mentioned_runs"] * 2 > p["answered"] if p["answered"] else None,
                "cited_any": p["cited_runs"] > 0, "mentioned_any": p["mentioned_runs"] > 0,
                "cited_label": f"{p['cited_runs']} of {p['answered']}" if p["answered"] else None,
                "mentioned_label": f"{p['mentioned_runs']} of {p['answered']}" if p["answered"] else None} for p in per_prompt.values()]
    pp_list.sort(key=lambda x: (x["prompt_id"], x["engine"]))
    short = sum(1 for p in pp_list if p["runs"] < RUNS_PER_MONTH)

    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "kind": "ranked_keywords"}, sort=[("created_at", -1)])
    per_keyword, rmiss = _ranks(site_id, kw, gsc, dfs)
    missing += rmiss
    notes = [] if gsc else ["no Search Console data, so per query CTR and position are empty"]
    if short:
        notes.append(f"{short} of {len(pp_list)} prompt and engine pairs had fewer than {RUNS_PER_MONTH} runs in the baseline month "
                     f"(monthly limit or runs stored before {RUNS_PER_MONTH} runs a month), so their rates are noisier")

    # week_start is kept for older readers and holds the same month start.
    doc = {**ident, "created_at": _now(), "month_start": chosen, "period": month_label(chosen), "week_start": chosen, "engines_expected": engines, "per_engine": per_engine,
           "per_prompt": pp_list, "per_keyword": per_keyword, "complete": not missing, "missing": missing, "notes": notes,
           "gsc_snapshot_id": (gsc or {}).get("_id"), "dfs_snapshot_id": (dfs or {}).get("_id"), "source": "engine",
           "rebased_from": rebased_from}
    old = bc.find_one({**ident, "complete": False})
    if old:
        # An incomplete baseline is retaken; the filter keeps a complete one from ever being replaced.
        bc.replace_one({"_id": old["_id"], "complete": False}, doc)
        bid = old["_id"]
    else:
        bid = bc.insert_one(doc).inserted_id
    return {"status": "frozen" if doc["complete"] else "incomplete", "baseline_id": str(bid), "week_start": chosen, "month_start": chosen,
            "missing": missing}
