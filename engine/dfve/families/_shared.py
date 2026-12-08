"""Helpers shared by the intent, answer_first, evidence and internal_links families.

Everything here is deterministic: page kind comes from the URL, the WordPress post
type and the page's schema types; query intent comes from the query words, the SERP
features DataForSEO stored and, last, DataForSEO's own intent label. Nothing is
guessed by a model. (Module name starts with "_" so the framework does not load it
as a family.)"""
from __future__ import annotations

import math
import re
from functools import lru_cache
from urllib.parse import urlsplit

from . import norm_url

_WORDS = re.compile(r"[a-z0-9]+(?:'[a-z]+)?")


def words(text: str) -> list[str]:
    return _WORDS.findall((text or "").lower())


def tokens(text: str) -> frozenset[str]:
    """Stemmed content words (stop words and generic words like "services" dropped), as target.py matches them.
    Cached: internal_links compares every money page keyword with every page's text."""
    return _tokens_cached(text or "")


@lru_cache(maxsize=8192)
def _tokens_cached(text: str) -> frozenset:
    from ..shortlist import _tokens
    return frozenset(_tokens(text))


def has_phrase(text_words: list[str], phrase: str) -> bool:
    p = words(phrase)
    n = len(p)
    if not n:
        return False
    return any(text_words[i:i + n] == p for i in range(len(text_words) - n + 1))


def matched(text_words: list[str], vocab) -> list[str]:
    """The entries of vocab (single words or phrases) that occur in the text, in vocab order."""
    return [v for v in (vocab or []) if has_phrase(text_words, v)]


def path_of(url: str) -> str:
    return (urlsplit(url or "").path or "/").lower()


def slug_words(url: str) -> list[str]:
    return words(re.sub(r"[^a-z0-9]+", " ", path_of(url)))


def page_text(page: dict) -> str:
    return " ".join([page.get("title") or "", " ".join(page.get("h1") or []), " ".join(slug_words(page.get("url") or ""))])


def indexable(page: dict) -> bool:
    if page.get("noindex"):
        return False
    can = page.get("canonical")
    return not can or norm_url(can) == norm_url(page.get("final_url") or page.get("url") or "")


def is_home(ctx: dict, page: dict) -> bool:
    return path_of(page.get("final_url") or page.get("url")) in ("", "/")


def home_page(ctx: dict) -> dict | None:
    base = ctx.get("base")
    if base:
        p = ctx.get("pages_by_url", {}).get(norm_url(base))
        if p and p.get("status") == 200:
            return p
    return next((p for p in ctx.get("ok_pages") or [] if is_home(ctx, p)), None)


def inventory_by_url(ctx: dict) -> dict:
    out = {}
    for it in ctx.get("inventory") or []:
        if it.get("url"):
            out.setdefault(norm_url(it["url"]), it)
    return out


def token_hits(keyword: str, text: str, share: float = 0.67) -> tuple[bool, int, int]:
    """(matches, hits, keyword words): a text matches when it holds at least `share` of the
    keyword's content words and at least min(2, words) of them (the target.py rule)."""
    kt = tokens(keyword)
    if not kt:
        return False, 0, 0
    hits = len(kt & tokens(text))
    need = max(min(2, len(kt)), math.ceil(share * len(kt)))
    return hits >= need, hits, len(kt)


# ---------------- page kind ----------------

def page_kind(ctx: dict, page: dict, conf: dict, inv: dict | None = None) -> tuple[str, list[str]]:
    """(kind, reasons). kind is one of home, archive, blog_post, product, software, service,
    pricing, comparison, location, contact, about, page. conf is the families yaml block
    holding page_kinds (url segments and schema types per kind)."""
    from ..crawl import is_blog_post_url
    pk = conf.get("page_kinds") or {}
    url = page.get("final_url") or page.get("url") or ""
    if is_home(ctx, page):
        return "home", ["URL is the site root"]
    segs = [s for s in path_of(url).split("/") if s]
    seg_words = set(w for s in segs for w in re.split(r"[^a-z0-9]+", s) if w)
    if any(s in set(pk.get("archive_segments") or []) for s in segs):
        return "archive", ["URL is a tag, category, author or paged archive"]
    it = (inv if inv is not None else inventory_by_url(ctx)).get(norm_url(url))
    wp_type = (it or {}).get("type")
    types = {str(t) for t in page.get("schema_types") or []}
    blog_urls = ctx.get("_blog_urls")
    if blog_urls is None:  # computed once per analysis (ctx is built fresh for every run)
        blog_urls = ctx["_blog_urls"] = {norm_url(b.get("url") or "") for b in (ctx.get("crawl") or {}).get("blog_inventory") or []}

    def schema_hit(kind):
        return sorted(types & set(pk.get(f"{kind}_schema") or []))

    if wp_type == "post":
        return "blog_post", ["WordPress post type is post"]
    if wp_type in set(pk.get("product_post_types") or []):
        return "product", [f"WordPress post type is {wp_type}"]
    if is_blog_post_url(url) or norm_url(url) in blog_urls:
        return "blog_post", ["URL is in the blog section, the RSS feed or the post sitemap"]
    for kind in ("software", "product", "service"):
        hit = schema_hit(kind)
        if hit:
            return kind, [f"schema type {', '.join(hit)}"]
    hit = schema_hit("blog_post")  # Article and BlogPosting: weaker than a URL segment, used only after them
    for kind in ("pricing", "comparison", "service", "product", "software", "location", "contact", "about"):
        seg_hit = sorted(seg_words & set(pk.get(f"{kind}_segments") or []))
        if seg_hit:
            return kind, [f"URL contains {', '.join(seg_hit)}"]
    if hit:
        return "blog_post", [f"schema type {', '.join(hit)}"]
    services = (ctx.get("profile") or {}).get("services") or []
    for s in services:
        if isinstance(s, str) and s.strip() and token_hits(s, page_text(page))[0]:
            return "service", [f'title, H1 or URL matches the service "{s.strip()}" in the business profile']
    return "page", ["no blog, product, service or pricing signal"]


# ---------------- query intent ----------------

def offering(text: str, conf: dict) -> tuple[str | None, str | None]:
    """("service" | "software" | None, the word that decided). The head of the noun phrase
    wins: the last offering word before the first " for ", " to ", ":" or "|"."""
    vocab = conf.get("offering_words") or {}
    head = re.split(r"\s(?:for|to|with|in|near)\s|[:|]", (text or "").lower(), maxsplit=1)[0]
    found = None
    for w in words(head):
        for kind in ("service", "software"):
            if w in set(vocab.get(kind) or []):
                found = (kind, w)
    return found if found else (None, None)


def query_intent(query: str, conf: dict, *, serp_features=None, dfs_intent=None, brand_terms=(), places=()) -> tuple[str | None, dict]:
    """(intent, evidence). intent is navigational, local, transactional, commercial,
    informational or None (no signal). Order: brand name, local words or local SERP
    features, transactional words or shopping features, a leading question word,
    commercial words, informational words, informational SERP features, and last the
    DataForSEO intent label. evidence names the words or features that decided."""
    iw = conf.get("intent_words") or {}
    sf = conf.get("serp_feature_intent") or {}
    qw = words(query)
    feats = [str(f) for f in (serp_features or [])]
    brand = [b for b in brand_terms if b and has_phrase(qw, b)]
    if brand:
        return "navigational", {"method": "brand_name", "matched": brand}
    local = matched(qw, iw.get("local")) + [p for p in places if p and has_phrase(qw, p)]
    local_f = [f for f in feats if f in set(sf.get("local") or [])]
    if local or local_f:
        return "local", {"method": "words" if local else "serp_features", "matched": local or local_f}
    trans = matched(qw, iw.get("transactional"))
    trans_f = [f for f in feats if f in set(sf.get("transactional") or [])]
    if trans or trans_f:
        return "transactional", {"method": "words" if trans else "serp_features", "matched": trans or trans_f}
    if qw and qw[0] in set(iw.get("question_starts") or []):
        return "informational", {"method": "question_word", "matched": [qw[0]]}
    comm = matched(qw, iw.get("commercial"))
    if comm:
        return "commercial", {"method": "words", "matched": comm}
    info = matched(qw, iw.get("informational"))
    if info:
        return "informational", {"method": "words", "matched": info}
    info_f = [f for f in feats if f in set(sf.get("informational") or [])]
    if info_f:
        return "informational", {"method": "serp_features", "matched": info_f}
    if dfs_intent in ("informational", "navigational", "commercial", "transactional"):
        return dfs_intent, {"method": "dataforseo_intent", "matched": [dfs_intent]}
    return None, {"method": None, "matched": []}


def brand_terms(ctx: dict) -> list[str]:
    from ..profile import names
    out = [n.lower() for n in names(ctx.get("profile"))]
    return [n for n in out if n]


def places(ctx: dict) -> list[str]:
    from ..profile import locations
    out = []
    for loc in locations(ctx.get("profile")):
        for c in loc.get("cities") or []:
            if isinstance(c, str) and c.strip():
                out.append(c.strip().lower())
    return out


def keyword_facts(ctx: dict) -> dict:
    """{keyword: {"serp_features", "intent"}} from the keyword shortlist and DataForSEO ranked keywords (stored provider data)."""
    out = {}
    for it in list(ctx.get("keywords") or []) + list(ctx.get("ranked_keywords") or []):
        k = (it.get("keyword") or "").strip().lower()
        if not k:
            continue
        cur = out.setdefault(k, {"serp_features": None, "intent": None})
        cur["serp_features"] = cur["serp_features"] or it.get("serp_features")
        cur["intent"] = cur["intent"] or it.get("intent")
    return out


# ---------------- targets ----------------

def _weight(t: dict) -> tuple:
    m = t.get("metrics") or {}
    pos = m.get("position")
    return (m.get("volume") or 0, m.get("impressions") or 0, -(pos if isinstance(pos, (int, float)) else 1000))


def optimise_targets_by_url(ctx: dict) -> dict:
    """{normalised target url: [keyword targets, heaviest first]} for optimise targets. Prompt targets
    are added (after keywords) using their source query, so a page only targeted by prompts still has one."""
    out: dict = {}
    for t in ctx.get("targets") or []:
        if t.get("action") != "optimise" or not t.get("target_url"):
            continue
        if t.get("kind") == "keyword":
            out.setdefault(norm_url(t["target_url"]), []).append(t)
    for k in out:
        out[k].sort(key=_weight, reverse=True)
    for t in ctx.get("targets") or []:
        if t.get("action") == "optimise" and t.get("target_url") and t.get("kind") == "prompt":
            key = norm_url(t["target_url"])
            if key not in out and (t.get("source_query") or t.get("text")):
                out.setdefault(key, []).append(t)
    return out


def target_query(t: dict) -> str:
    if t.get("kind") == "keyword":
        return (t.get("key") or t.get("text") or "").strip().lower()
    return (t.get("source_query") or t.get("text") or "").strip().lower()
