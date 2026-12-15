"""Ghost queries: searches Google already shows the site for (past page 2), where the page
Google picked is not about the search. The fix is one page for that exact search, linked
from the picked page with the search as the link text, then submitted for indexing.

Deterministic, no Claude. Reads the newest Search Console snapshot's ghost_rows (raw
query x page rows kept by googleSite.js) and the crawl. Thresholds and copy live in
engine/rules/v1.yaml under families.ghost_query.

Two rules:
  ghost_query.new_page       the picked page does not cover the search and no other page does
  ghost_query.link_existing  another page already covers it well: link to that page, no new page
"""
from __future__ import annotations

import re
import unicodedata
from urllib.parse import urlsplit

from .. import families as fw
from ._textutil import page_paragraphs

NAME = "ghost_query"
FAMILY = "Ghost queries"

# Words that carry no topic. Intent markers (how, what, best, near, vs, ...) are left out of core terms too.
STOPWORDS = frozenset("""
a an the and or of for to in on at by with from as is are was were be been it its this that these those my your our their
i you we they he she me us do does did can could should would will shall may might must not no so than then there here into
about over under up down out off if but which who whom whose what when where why how best top near nearby vs versus
get vs. per via 2024 2025 2026 2027
""".split())

_SUFFIXES = ("ingly", "edly", "ies", "ing", "ers", "ed", "er", "es", "ly", "s")


def _fold(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(c for c in s if not unicodedata.combining(c)).lower()


def stem(w: str) -> str:
    """Light suffix stripper (s, es, ies, ing, ed, er, ly). Short words are kept as they are."""
    if len(w) <= 3 or w.isdigit():
        return w
    if w.endswith("ies") and len(w) > 4:
        return w[:-3] + "y"
    if w.endswith("ss"):
        return w
    if w.endswith("es") and w[:-2].endswith(("s", "x", "z", "ch", "sh")) and len(w) > 5:
        w = w[:-2]
    else:
        for suf in _SUFFIXES:
            if suf == "es":
                continue
            if w.endswith(suf) and len(w) - len(suf) >= 3:
                w = w[: -len(suf)]
                break
    if len(w) > 3 and w[-1] == w[-2] and w[-1] not in "aeiouls":  # "running" -> "runn" -> "run"
        w = w[:-1]
    return w


def tokens(text: str) -> list[str]:
    return [t for t in re.split(r"[^0-9a-z]+", _fold(text)) if t]


def stems(text: str) -> list[str]:
    return [stem(t) for t in tokens(text)]


def core_terms(query: str, synonyms: dict) -> list[str]:
    """Normalized, stemmed, non stopword terms of a query (order kept, no repeats), synonyms mapped to one head."""
    out = []
    for t in tokens(query):
        if t in STOPWORDS:
            continue
        s = synonyms.get(stem(t), stem(t))
        if s not in out:
            out.append(s)
    return out


def _slug_text(url: str) -> str:
    path = urlsplit(url or "").path
    return " ".join(x for x in re.split(r"[/\-_.]+", path) if x and x not in ("html", "htm", "php"))


def _as_list(v) -> list[str]:
    if v is None:
        return []
    if isinstance(v, str):
        return [v]
    return [x.get("text") if isinstance(x, dict) else str(x) for x in v if x]


class PageProfile:
    """Stem sets of one page by field, with the field weight a stem gets (its best field)."""

    def __init__(self, page: dict, weights: dict, synonyms: dict, body_cap: int = 3000):
        def bag(text):
            return {synonyms.get(s, s) for s in stems(text)}
        self.url = page.get("final_url") or page.get("url")
        self.title_text = page.get("title") or ""
        self.fields = {
            "title": bag(self.title_text),
            "h1": bag(" ".join(_as_list(page.get("h1")))),
            "slug": bag(_slug_text(self.url)),
            "heading": bag(" ".join(_as_list(page.get("h2")) + _as_list(page.get("h3")))),
        }
        paras = page_paragraphs(page)
        words = " ".join(paras).split()[:body_cap]
        self.fields["lead"] = bag(" ".join(words[:150]))
        self.fields["body"] = bag(" ".join(words[150:]))
        self.body_counts = {}
        for s in (synonyms.get(x, x) for x in stems(" ".join(words))):
            self.body_counts[s] = self.body_counts.get(s, 0) + 1
        self.weights = weights
        self.top = max(weights.get("title", 3), weights.get("h1", 3))

    def all_stems(self) -> set:
        out = set()
        for v in self.fields.values():
            out |= v
        return out

    def best_field(self, term: str):
        best = None
        for f in ("title", "h1", "slug", "heading", "lead", "body"):
            if term in self.fields[f] and (best is None or self.weights.get(f, 0) > self.weights.get(best, 0)):
                best = f
        return best

    def coverage(self, terms: list[str]) -> float:
        if not terms:
            return 0.0
        tot = sum(self.weights.get(self.best_field(t), 0) if self.best_field(t) else 0 for t in terms)
        return max(0.0, min(1.0, tot / (self.top * len(terms))))

    def topic_hit(self, terms: list[str]) -> float:
        if not terms:
            return 0.0
        topic = self.fields["title"] | self.fields["h1"] | self.fields["slug"]
        return sum(1 for t in terms if t in topic) / len(terms)


def _brand_terms(ctx) -> list[list[str]]:
    prof = ctx.get("profile") or {}
    names = [prof.get("brand_name"), prof.get("legal_name"), *(prof.get("old_names") or [])]
    out = []
    for n in names:
        if isinstance(n, str) and n.strip():
            spaced = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", n)
            toks = [t for t in tokens(spaced) if t not in ("ltd", "llc", "inc", "limited", "pvt", "private", "co", "the")]
            if toks:
                out.append(toks)
                out.append(["".join(toks)])  # "doctorfizz" typed as one word
    host = (ctx.get("host") or urlsplit(ctx.get("base") or "").hostname or "").lower()
    if host:
        label = host[4:] if host.startswith("www.") else host
        label = label.split(".")[0]
        if len(label) >= 3:
            out.append([label])
    return out


def is_brand(query: str, brand_terms: list[list[str]]) -> bool:
    q = tokens(query)
    joined = "".join(q)
    for seq in brand_terms:
        n = len(seq)
        if any(q[i:i + n] == seq for i in range(len(q) - n + 1)):
            return True
        if n == 1 and len(seq[0]) >= 5 and seq[0] in joined:
            return True
    return False


def _host_of(u: str) -> str:
    h = (urlsplit(u or "").hostname or "").lower()
    return h[4:] if h.startswith("www.") else h


def _synonyms(ctx, sec) -> dict:
    """stem -> head stem. From the yaml map, plus keyword set items that list synonyms or variants."""
    out = {}

    def add(group):
        st = [stem(t) for g in group for t in tokens(g) if t not in STOPWORDS]
        st = sorted(set(st))
        if len(st) < 2:
            return
        head = st[0]
        for s in st:
            out.setdefault(s, head)
    for k, vals in (sec.get("synonyms") or {}).items():
        add([k, *(vals if isinstance(vals, list) else [vals])])
    for kw in ctx.get("keywords") or []:
        if isinstance(kw, dict):
            for key in ("synonyms", "variants"):
                v = kw.get(key)
                if isinstance(v, list) and v and all(isinstance(x, str) and len(tokens(x)) == 1 for x in v):
                    head_word = kw.get("keyword") or kw.get("text") or ""
                    if len(tokens(head_word)) == 1:
                        add([head_word, *v])
    return out


def _aggregate(rows: list) -> dict:
    by = {}
    for r in rows:
        q = (r.get("query") or "").strip()
        if not q or not r.get("page"):
            continue
        a = by.setdefault(q, {"query": q, "impressions": 0, "clicks": 0, "pw": 0.0, "pages": {}})
        imp = float(r.get("impressions") or 0)
        a["impressions"] += imp
        a["clicks"] += float(r.get("clicks") or 0)
        a["pw"] += float(r.get("position") or 0) * imp
        p = a["pages"].setdefault(r["page"], {"page": r["page"], "impressions": 0, "clicks": 0, "pw": 0.0})
        p["impressions"] += imp
        p["clicks"] += float(r.get("clicks") or 0)
        p["pw"] += float(r.get("position") or 0) * imp
    for a in by.values():
        a["position"] = round(a["pw"] / a["impressions"], 1) if a["impressions"] else None
        pages = []
        for p in a["pages"].values():
            p["position"] = round(p["pw"] / p["impressions"], 1) if p["impressions"] else None
            pages.append(p)
        pages.sort(key=lambda p: (-p["impressions"], p["position"] if p["position"] is not None else 999, p["page"]))
        a["page_list"] = pages
    return by


def ctr_at(pos: float, curve: dict) -> float:
    """CTR at a position from the yaml curve {position: ctr}; linear between points, last value past the end."""
    pts = sorted((float(k), float(v)) for k, v in curve.items())
    if not pts:
        return 0.0
    if pos <= pts[0][0]:
        return pts[0][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x0 <= pos <= x1:
            return y0 + (y1 - y0) * (pos - x0) / (x1 - x0)
    return pts[-1][1]


def slugify(q: str) -> str:
    return re.sub(r"-+", "-", re.sub(r"[^0-9a-z]+", "-", _fold(q))).strip("-")[:80]


def _title_case_keep(q: str) -> str:
    q = re.sub(r"\s+", " ", q).strip()
    return q[:1].upper() + q[1:] if q else q


def _reason(prof: PageProfile | None, terms: list[str], words: dict, page_url: str) -> str:
    if prof is None:
        return "The page Google picked was not in the last crawl, so only its URL was checked; it does not name " + \
               ", ".join(f"'{words.get(t, t)}'" for t in terms) + "."
    topic = prof.fields["title"] | prof.fields["h1"] | prof.fields["slug"]
    miss = [t for t in terms if t not in topic]
    shown = ", ".join(f"'{words.get(t, t)}'" for t in miss) or ", ".join(f"'{words.get(t, t)}'" for t in terms)
    n = sum(prof.body_counts.get(t, 0) for t in miss)
    body = f"the body mentions them {n} times" if n else "the body does not mention them"
    return f"Title, H1 and URL do not mention {shown}; {body}."


def evaluate(ctx):
    sec = fw.section(ctx, NAME)
    if not sec:
        raise fw.Skip("no ghost_query section in the ruleset")
    t = sec.get("thresholds") or {}
    gsc = ctx.get("gsc")
    if not gsc:
        raise fw.Skip("Search Console is not connected, so ghost queries cannot be found.")
    if "ghost_rows" not in gsc:
        raise fw.Skip("Needs a fresh Search Console pull.")
    rows = list(gsc.get("ghost_rows") or [])
    if len(rows) < int(t.get("min_rows", 50)):
        raise fw.Skip("Not enough Search Console data yet.")

    weights = {k: float(v) for k, v in (t.get("weights") or {}).items()} or {"title": 3, "h1": 3, "slug": 2, "heading": 2, "lead": 1.5, "body": 0.5}
    syn = _synonyms(ctx, sec)
    brand = _brand_terms(ctx)
    site_host = _host_of(ctx.get("base") or "") or _host_of("https://" + (ctx.get("host") or ""))
    redirect_map = {fw.norm_url(k): v for k, v in ((ctx.get("crawl") or {}).get("redirect_map") or {}).items()}

    profiles = {}
    for p in ctx.get("ok_pages") or []:
        if p.get("noindex"):
            continue
        pr = PageProfile(p, weights, syn, int(t.get("body_cap_words", 3000)))
        profiles.setdefault(fw.norm_url(pr.url), pr)
    index = {}
    for key, pr in profiles.items():
        for s in pr.all_stems():
            index.setdefault(s, set()).add(key)

    def find_profile(url):
        k = fw.norm_url(url)
        k = fw.norm_url(redirect_map.get(k, url)) if k in redirect_map else k
        if k in profiles:
            return profiles[k]
        pg = (ctx.get("pages_by_url") or {}).get(k)
        return profiles.get(fw.norm_url(pg.get("final_url") or pg.get("url"))) if pg else None

    agg = _aggregate(rows)
    min_pos, min_imp = float(t.get("min_position", 20)), float(t.get("min_impressions", 20))
    max_words = int(t.get("max_query_words", 10))
    cands = []
    for q in sorted(agg):
        a = agg[q]
        if a["position"] is None or a["position"] <= min_pos or a["impressions"] < min_imp:
            continue
        if len(tokens(q)) > max_words or is_brand(q, brand):
            continue
        terms = core_terms(q, syn)
        if not terms:
            continue
        picked = a["page_list"][0]
        if site_host and _host_of(picked["page"]) != site_host:
            continue
        a["terms"], a["picked"] = terms, picked
        cands.append(a)
    if not cands:
        # Real data, just no qualifying search: an honest empty result, so old recs can close.
        return {"findings": [], "checked": ["ghost_query.new_page", "ghost_query.link_existing"],
                "notes": ["No search past position %g with %g or more impressions qualifies." % (min_pos, min_imp)]}

    # Cluster: union find over candidates by core term overlap.
    jac = float(t.get("cluster_jaccard", 0.6))
    parent = list(range(len(cands)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    for i in range(len(cands)):
        si = set(cands[i]["terms"])
        for j in range(i + 1, len(cands)):
            sj = set(cands[j]["terms"])
            inter = len(si & sj)
            union = len(si | sj) or 1
            same_page = cands[i]["picked"]["page"] == cands[j]["picked"]["page"]
            if inter / union >= jac or (same_page and inter and (si <= sj or sj <= si)):
                ri, rj = find(i), find(j)
                if ri != rj:
                    parent[max(ri, rj)] = min(ri, rj)
    groups = {}
    for i, c in enumerate(cands):
        groups.setdefault(find(i), []).append(c)

    cov_min, hit_min = float(t.get("mismatch_coverage", 0.45)), float(t.get("mismatch_topic_hit", 0.5))
    ex_cov, ex_hit = float(t.get("exists_coverage", 0.7)), float(t.get("exists_topic_hit", 0.66))
    curve = sec.get("ctr_curve") or t.get("ctr_curve") or {}
    target_pos = float(t.get("target_position", 5))
    max_members = int(t.get("max_cluster_members", 10))
    window_days = (gsc.get("ghost_meta") or {}).get("window_days") or gsc.get("window_days")
    country = (gsc.get("country") or {}).get("code") if isinstance(gsc.get("country"), dict) else gsc.get("country")

    results, checked_keys = [], []
    for members in groups.values():
        members.sort(key=lambda m: (-m["impressions"], m["query"]))
        head = members[0]
        terms = head["terms"]
        words = {}
        for tok in tokens(head["query"]):
            s = syn.get(stem(tok), stem(tok))
            words.setdefault(s, tok)
        imp = sum(m["impressions"] for m in members)
        clk = sum(m["clicks"] for m in members)
        pos = round(sum(m["position"] * m["impressions"] for m in members) / imp, 1) if imp else None
        picked_url = head["picked"]["page"]
        checked_keys.append(head["query"])
        prof = find_profile(picked_url)
        if prof is not None:
            cov, hit = prof.coverage(terms), prof.topic_hit(terms)
            confidence = "high"
        else:
            slug = {syn.get(s, s) for s in stems(_slug_text(picked_url))}
            hit = sum(1 for x in terms if x in slug) / len(terms)
            cov = min(1.0, sum(weights.get("slug", 2) for x in terms if x in slug) / (3 * len(terms)))
            confidence = "low"
        if cov >= cov_min and hit >= hit_min:
            continue  # the picked page is about the search: not a ghost
        # Exists elsewhere: another page already covers the query.
        cand_keys = set()
        for s in terms:
            cand_keys |= index.get(s, set())
        picked_key = fw.norm_url(prof.url) if prof else fw.norm_url(picked_url)
        best, best_cov, best_hit = None, 0.0, 0.0
        for k in sorted(cand_keys):
            if k == picked_key:
                continue
            c, h = profiles[k].coverage(terms), profiles[k].topic_hit(terms)
            if (c, h) > (best_cov, best_hit):
                best, best_cov, best_hit = profiles[k], c, h
        exists = best is not None and best_cov >= ex_cov and best_hit >= ex_hit
        ctr = round(clk / imp, 4) if imp else 0.0
        gain = max(0.0, ctr_at(target_pos, curve) - ctr_at(pos or 100, curve)) if curve else 0.0
        opportunity = round(imp * gain, 2)
        results.append({
            "kind": "link_existing" if exists else "new_page",
            "query": head["query"], "impressions": int(imp), "clicks": int(clk), "position": pos, "ctr": ctr,
            "window_days": window_days, "country": country,
            "picked_page": picked_url, "picked_title": prof.title_text if prof else None,
            "picked_coverage": round(cov, 3), "picked_topic_hit": round(hit, 3),
            "mismatch_reason": _reason(prof, terms, words, picked_url),
            "best_page": best.url if exists else None, "best_coverage": round(best_cov, 3) if exists else None,
            "cluster": [{"query": m["query"], "impressions": int(m["impressions"]), "clicks": int(m["clicks"]), "position": m["position"]}
                        for m in members[:max_members]],
            "proposed": {"title": _title_case_keep(head["query"]), "slug": slugify(head["query"]), "anchor": head["query"]},
            "opportunity": opportunity, "confidence": confidence,
            "snapshot_id": str(gsc.get("_id")) if gsc.get("_id") is not None else None, "crawl_id": str(ctx.get("crawl_id")) if ctx.get("crawl_id") else None,
        })

    results.sort(key=lambda r: (-r["opportunity"], -r["impressions"], r["query"]))
    keep = results[: int(t.get("max_findings", 15))]
    n = len(keep)
    findings = []
    for i, r in enumerate(keep):
        if i < max(1, n // 3) and r["impressions"] >= int(t.get("p1_min_impressions", 200)) and r["opportunity"] > 0:
            prio = 1
        elif i < max(1, (2 * n) // 3):
            prio = 2
        else:
            prio = 3
        rid = "ghost_query.link_existing" if r["kind"] == "link_existing" else "ghost_query.new_page"
        f = fw.finding_from_spec(ctx, NAME, rid, r["picked_page"], metrics=r, query=r["query"], severity=prio,
                                 search=r["query"], picked_page=r["picked_page"], best_page=r["best_page"] or "", impressions=r["impressions"],
                                 position=r["position"])
        f["query"] = r["query"]
        findings.append(f)
    notes = []
    cut = (gsc.get("ghost_meta") or {}).get("cut_reason")
    if cut:
        notes.append(cut)
    if window_days and int(window_days) < int(t.get("window_days", 90)):
        notes.append(f"Search Console window is {window_days} days, shorter than {t.get('window_days', 90)}.")
    # Every rule ran on real data, so both may resolve open recs whose query no longer qualifies.
    return {"findings": findings, "checked": ["ghost_query.new_page", "ghost_query.link_existing"], "notes": notes}
