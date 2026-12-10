"""Stage 03 Target (PDF p.3, decision 6 p.8): one target URL per shortlisted
keyword and per prompt, an optimise or create label, a crawl based
cannibalisation check, and the frozen baseline.

Targets (ve_targets, a new immutable batch per run, readers take the newest
run_id). Every keyword (per location) and every prompt of the active set is
joined to the real URL inventory: crawled pages of the latest good crawl that
returned 200, are HTML and are indexable (no noindex, no canonical pointing
elsewhere). WordPress inventory titles are added to those pages, but a
WordPress URL that the crawl did not reach never counts as a match.

Match order, first hit wins:
  1. gsc_page          the Search Console page for that exact query
  2. ranked_url        the URL DataForSEO says ranks for that keyword
  3. source_query      (prompts only) the target of the prompt's source keyword
  4. slug_title_match  deterministic token match of the keyword against the
                       page slug, title and H1 (words stemmed, stop words and
                       generic words like "services" dropped). A page counts
                       when it holds at least MATCH_SHARE of the keyword's
                       words and at least min(2, words) of them. Best score
                       wins; ties go to more fields hit, then the shorter path,
                       then the URL (so the result is stable).
A hit at steps 1 to 3 only counts when that URL is in the crawl inventory.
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


def _page_of(p: dict | None) -> dict | None:
    return {"title": p.get("title"), "h1": p.get("h1"), "status": p.get("status")} if p else None


def build_targets(site: dict, kw_set: dict | None, prompt_set: dict | None, gsc: dict | None, dfs: dict | None, inv: dict) -> list[dict]:
    """The target docs (not yet saved). Exactly one per (keyword, location) and one per prompt."""
    gsc_q, dfs_u = _gsc_queries(gsc), _dfs_urls(dfs)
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
        m, reasons = match_query(q, inv, gsc_q, dfs_u if loc in (None, dfs_loc) else {}, it.get("url"), ranked)
        page = inv.get(m["key"]) if m["key"] else None
        gc = gsc_cannibals(q, gsc_q)
        cc = crawl_cannibals(q, inv)
        cannibal = {"urls": gc, "method": "gsc_pages"} if gc else ({"urls": cc, "method": "crawl_title_h1"} if len(cc) >= 2 else None)
        if cannibal and gc and len(cc) >= 2:
            cannibal["crawl_urls"] = cc
        doc = {"kind": "keyword", "key": q, "location": loc, "text": q, "target_url": page["url"] if page else None,
               "action": "optimise" if page else "create", "match": {"method": m["method"], "score": m["score"], "notes": [] if page else reasons},
               "page": _page_of(page), "cannibal": cannibal,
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
            if kt and kt["target_url"]:
                m, reasons, page = {"method": "source_query", "score": 1.0}, [], inv.get(_norm(kt["target_url"]))
            else:
                base = sq or p.get("topic") or ""
                if base:
                    m, reasons = match_query(base, inv, gsc_q, dfs_u)
                else:
                    m, reasons = {"key": None, "method": "none", "score": None}, ["the prompt has no source query or topic to match"]
                page = inv.get(m.get("key")) if m.get("key") else None
                if kt and not page:
                    reasons = [f'its source keyword "{sq}" has no page either'] + reasons
            out.append({"kind": "prompt", "key": pid, "location": main, "text": p.get("prompt"), "target_url": page["url"] if page else None,
                        "action": "optimise" if page else "create",
                        "match": {"method": m["method"] if page else "none", "score": m["score"] if page else None, "notes": [] if page else reasons},
                        "page": _page_of(page), "cannibal": None, "source_query": sq, "campaign": p.get("campaign"),
                        "metrics": {"impressions": p.get("impressions")}})
    return out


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
        g = groups.setdefault(ck, {"keywords": {}, "prompts": [], "locations": set(), "why": []})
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
        fix = (f'Create one page built for "{head}": put the term in the URL, title and H1, answer it in the first 100 words, '
               "cover the related keywords and prompts listed in the evidence, and link to it from the closest existing pages.")
        metrics = {"keywords": kws, "prompts": g["prompts"][:20], "volume": max(vols) if vols else None, "impressions": sum(imps) if imps else None,
                   "locations": locs, "why": g["why"], "target_run_id": str(run_id)}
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


def run(site: dict, run_id=None) -> dict:
    """Build and save this run's targets, then the create and cannibalisation recs."""
    site_id = site["site_id"]
    run_id = run_id or ObjectId()
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    ps = col("ve_prompt_sets").find_one({"site_id": site_id, "status": "active"}, sort=[("version", -1)])
    if not kw and not ps:
        return {"status": "skipped", "note": "No keyword shortlist or prompt set yet, so there is nothing to target."}
    inv, crawl_id, inv_note = load_inventory(site)
    gsc = col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    dfs = col("ve_dfs_snapshots").find_one({"site_id": site_id, "status": "ok", "kind": "ranked_keywords"}, sort=[("created_at", -1)])
    targets = build_targets(site, kw, ps, gsc, dfs, inv)
    t = _now()
    docs = [{**x, "site_id": site_id, "run_id": run_id, "created_at": t, "keyword_set_version": (kw or {}).get("version"),
             "prompt_set_version": (ps or {}).get("version"), "crawl_id": crawl_id} for x in targets]
    if docs:
        # A retried geo job keeps its job id as run_id: its own earlier attempt is
        # replaced so the batch still holds exactly one target per item. Other runs
        # are never touched.
        col("ve_targets").delete_many({"site_id": site_id, "run_id": run_id})
        col("ve_targets").insert_many(docs)
    recs = write_recs(site_id, crawl_id, targets, run_id) if crawl_id else {"new": 0, "resolved": 0, "note": "no crawl, so no create or cannibalisation recs"}
    return {"status": "ok", "run_id": str(run_id), "targets": len(docs), "optimise": sum(x["action"] == "optimise" for x in targets),
            "create": sum(x["action"] == "create" for x in targets), "recs": recs, "note": inv_note}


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
