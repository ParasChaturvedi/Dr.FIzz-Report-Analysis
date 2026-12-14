"""Suggested copy for recommendations (the LLM writes copy only; the rules decide
what is wrong). Uses only text found on the page and in the finding's evidence,
so no new facts, prices or claims are invented. If Claude is unavailable the
recommendations still ship, just without suggested text (and without 1-click apply).

Kinds of copy (spec Stage 04, TODO 5.11), each written with pinned skill bundles
from dfve/skills/*.md:
  seo_title, seo_description  titles and meta descriptions (1-click apply)
  answer_first                the first 100 words of a page, answering its top query
  faq                         a question and answer block for AI extraction (not for
                              Google rich results: those were removed on 7 May 2026)
  anchors                     internal link anchor suggestions to real crawled URLs

Every draft goes through two gates before it is kept:
  1. deterministic checks: dashes rewritten, length limits, keyword first in titles,
     no number that is not in the input, anchor targets only from the candidate list;
  2. a second Claude pass with the content evaluator skill that can reject a draft.
     If that pass fails to run, drafts that passed the deterministic gate are kept."""
from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path

from . import config

LIMITS = {"seo_title": (30, 60), "seo_description": (70, 160)}  # fallback only: limits() reads the ruleset


def limits(kind: str) -> tuple[int, int]:
    """Character range for a title or description: the same thresholds the crawl rules check
    (rules/v1.yaml crawl.thresholds title_min/title_max, meta_min/meta_max), so suggested copy never fires them again."""
    try:
        from . import ruleset
        t = (ruleset.load().get("crawl") or {}).get("thresholds") or {}
        lo, hi = (t.get("title_min"), t.get("title_max")) if kind == "seo_title" else (t.get("meta_min"), t.get("meta_max"))
        if isinstance(lo, int) and isinstance(hi, int) and 0 < lo < hi:
            return lo, hi
    except Exception:  # noqa: BLE001 - a bad ruleset never stops copy
        pass
    return LIMITS[kind]
BATCH = 25
LONG_BATCH = 8
# Per copy run ceilings (they keep one run inside the job lease). How many items a run really takes is sized by
# the Claude budget left this month (plan(), ENG-15); items over the ceiling or the budget wait for the next run.
MAX_META = 400         # title and description drafts per copy run
MAX_LONG = 120         # answer-first, FAQ and anchor drafts per copy run
BUDGET_SHARE = 0.6     # at most this share of the Claude budget left this month goes on one copy run
EVAL_MIN_SCORE = 70
ANSWER_WORDS = (25, 100)
FAQ_ITEMS = (2, 6)
FAQ_ANSWER_WORDS = (15, 60)
ANCHOR_WORDS = (2, 8)
ANCHORS_MAX = 6
SKILLS_DIR = Path(__file__).resolve().parent / "skills"

# Which findings get which kind of copy. A finding may also carry copy_kind itself.
ANSWER_FIRST_PREFIXES = ("answer_first.",)
FAQ_RULES = {"geo.faq_schema_missing", "gsc.question_gap"}
FAQ_PREFIXES = ("faq.",)
ANCHOR_PREFIXES = ("internal_links.", "linking.", "links_cluster.")
# internal_links findings sit on the page that needs MORE links pointing to it: the anchors go on other pages.
INBOUND_PREFIXES = ("internal_links.",)
NO_COPY_RULES = {"internal_links.via_redirect"}  # the fix already lists each final URL; nothing to write
# internal_links findings whose links go OUT from the finding's page, to the pages the finding names.
OUTBOUND_RULES = {"internal_links.cluster_post_isolated"}
KIND_SKILLS = {
    "seo_title": ("seo-geo-content-writer-expert",),
    "seo_description": ("seo-geo-content-writer-expert",),
    "answer_first": ("seo-geo-content-writer-expert", "seo-geo-serp-gap-analyst", "seo-geo-citation-reverse-engineer"),
    "faq": ("seo-geo-content-writer-expert", "seo-geo-citation-reverse-engineer"),
    "anchors": ("seo-geo-linking-expert",),
}
GENERIC_ANCHORS = {"click here", "read more", "learn more", "here", "this page", "more", "link", "this", "find out more", "see more"}
_RANGE_DASH = re.compile(r"(?<=\d)\s*[\u2013\u2014]\s*(?=\d)")
_DASH = re.compile(r"\s*[\u2013\u2014]\s*")
_NUM = re.compile(r"\d+(?:[.,]\d+)*")
_BRACKET = re.compile(r"\[[^\]]{1,80}\]")


# ---------------- skills ----------------

@lru_cache(maxsize=None)
def skill(name: str) -> str:
    """The pinned prompt bundle of a skill (dfve/skills/<name>.md); empty if the file is missing."""
    p = SKILLS_DIR / f"{name}.md"
    return p.read_text(encoding="utf-8") if p.is_file() else ""


def system_prompt(names) -> str:
    return "\n\n".join(s for s in (skill(n) for n in names) if s)


# ---------------- deterministic post checks ----------------

def no_dashes(text: str) -> str:
    """Rewrite em and en dashes: '4 to 20' for numeric ranges, a comma otherwise."""
    if not isinstance(text, str):
        return text
    text = _RANGE_DASH.sub(" to ", text)
    return _DASH.sub(", ", text)


def numbers(text: str) -> set:
    """Every number written in digits, normalised (1,200 and 1200 are the same)."""
    out = set()
    for n in _NUM.findall(text or ""):
        n = n.replace(",", "").rstrip(".")
        out.add(str(int(n)) if n.isdigit() else n)  # 07 and 7 are the same number
    return out


def invented_numbers(out: str, source: str) -> set:
    """Numbers in the output that are not in the input. Bracketed placeholders are not facts."""
    return numbers(_BRACKET.sub(" ", out or "")) - numbers(source)


def _words(text: str) -> int:
    return len((text or "").split())


def _cut_words(text: str, max_words: int) -> str:
    """Cut to at most max_words, ending on a sentence boundary when one exists."""
    w = text.split()
    if len(w) <= max_words:
        return text
    cut = " ".join(w[:max_words])
    end = max(cut.rfind(". "), cut.rfind("? "), cut.rfind("! "))
    if cut.endswith((".", "?", "!")):
        return cut
    return cut[:end + 1] if end > len(cut) // 2 else cut.rstrip(",;:") + "."


def _first_sentence(text: str) -> str:
    m = re.split(r"(?<=[.!?])\s+", text.strip(), maxsplit=1)
    return m[0] if m else text


STOP = {"the", "and", "for", "with", "how", "what", "why", "when", "which", "who", "does", "can", "are", "is", "do", "much",
        "you", "your", "best", "near", "from", "into", "that", "this", "about", "a", "an", "of", "to", "in", "on", "or", "my"}


def _keyword_ok(text: str, keyword: str | None, *, within: float | None = None, share: float = 1.0) -> bool:
    """The keyword (or at least `share` of its content words) appears in text; with within, it starts in that share of the text."""
    if not keyword:
        return True
    t = text.lower()
    kw = keyword.lower().strip()
    if kw in t:
        pos = t.index(kw)
    else:
        toks = [w for w in re.findall(r"[a-z0-9]+", kw) if len(w) > 1 and w not in STOP]
        if not toks:
            return True
        found = [w for w in toks if re.search(r"\b" + re.escape(w), t)]
        if len(found) < max(1, round(len(toks) * share)):
            return False
        pos = min(re.search(r"\b" + re.escape(w), t).start() for w in found)
    return within is None or pos <= max(1, int(len(t) * within))


def meta_thresholds() -> dict:
    """The meta_rules family thresholds (rules/v1.yaml families.meta_rules.thresholds): the same values the crawl checks."""
    try:
        from . import ruleset
        return ((ruleset.load().get("families") or {}).get("meta_rules") or {}).get("thresholds") or {}
    except Exception:  # noqa: BLE001 - a bad ruleset never stops copy
        return {}


def _now_year() -> int:
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).year


def _norm_words(s: str | None) -> str:
    """Same normalising as the meta_rules family (families/_textutil.norm_text)."""
    return re.sub(r"[^0-9a-z]+", " ", (s or "").lower()).strip()


def meta_issues(item: dict, v: str) -> str | None:
    """The crawl rules a title or description draft would fire (G05): the same predicates as rules/v1.yaml
    meta_rules (keyword first within keyword_first_max_offset characters, pipe not dash, no past year,
    no unsourced claim, description opens with the answer) plus the striking distance keywords
    (kw.striking_distance_title: the keyword appears in the title). None when it passes."""
    kind = item_kind(item)
    t = meta_thresholds()
    now_year = item.get("now_year") or _now_year()
    if kind == "seo_title":
        kw = item.get("keyword")
        if kw:
            nk = _norm_words(kw)
            pos = _norm_words(v).find(nk) if nk else 0
            if pos < 0 or pos > int(t.get("keyword_first_max_offset", 3)):
                return "keyword not first in the title"
        for extra in item.get("include") or []:
            if extra and extra.lower() not in v.lower():
                return f'title does not use "{extra}"'
        if t.get("separator_pattern") and re.search(t["separator_pattern"], v):
            return "title uses a dash as separator"
    if t.get("year_pattern"):
        from .families._textutil import find_years
        years = [y for y in find_years(v, t["year_pattern"], t.get("year_ignore_before"))
                 if int(t.get("min_year", 2000)) <= y["year"] < now_year]
        if years:
            return "past year " + years[0]["raw"]
    if t.get("claim_pattern"):
        current = (item.get("title") if kind == "seo_title" else item.get("meta")) or ""
        kws = " ".join([item.get("keyword") or ""] + list(item.get("include") or [])).lower()
        for m in re.finditer(t["claim_pattern"], v, re.I):
            word = m.group(0).strip()
            if word.lower() == "best" and (re.search(t.get("listicle_before") or r"$^", v[:m.start()]) or "best" in kws.split()):
                continue
            if item.get("no_claims") or word.lower() not in current.lower():
                return f'claim "{word}" the page does not source'
    if kind == "seo_description":
        if t.get("filler_pattern") and re.match(t["filler_pattern"], v, re.I):
            return "description opens with filler"
        low = v.lower()
        for b in item.get("brands") or []:
            if low.startswith(b.lower()) and (len(low) == len(b) or not low[len(b)].isalnum()):
                return "description opens with the brand name"
    return None


def check(item: dict, draft):
    """Deterministic gate. Returns (clean_value, None) or (None, reason)."""
    kind = item_kind(item)
    src = item.get("_source") or source_text(item)
    if kind in LIMITS:
        if not isinstance(draft, str):
            return None, "not text"
        v = no_dashes(draft.strip().strip('"'))
        if kind == "seo_title":
            v = re.sub(r"\s+-\s+", " | ", v)  # pipe, not dash, as separator
        lo, hi = limits(kind)
        if not (lo <= len(v) <= hi):
            return None, f"length {len(v)} outside {lo} to {hi}"
        why = meta_issues(item, v)
        if why:
            return None, why
        bad = invented_numbers(v, src)
        if bad:
            return None, "number not in the page data: " + ", ".join(sorted(bad))
        return v, None
    if kind == "answer_first":
        text = draft.get("text") if isinstance(draft, dict) else draft
        if not isinstance(text, str):
            return None, "not text"
        v = _cut_words(no_dashes(" ".join(text.split())), ANSWER_WORDS[1])
        if _words(v) < ANSWER_WORDS[0]:
            return None, "too short"
        q = item.get("keyword")
        if q and not _keyword_ok(_first_sentence(v), q, share=0.5):
            return None, "first sentence does not answer the query"
        bad = invented_numbers(v, src)
        if bad:
            return None, "number not in the page data: " + ", ".join(sorted(bad))
        return v, None
    if kind == "faq":
        rows = draft.get("items") if isinstance(draft, dict) else draft
        if not isinstance(rows, list):
            return None, "no items"
        out = []
        for r in rows[:FAQ_ITEMS[1]]:
            if not isinstance(r, dict) or not isinstance(r.get("q"), str) or not isinstance(r.get("a"), str):
                continue
            q, a = no_dashes(" ".join(r["q"].split())), no_dashes(" ".join(r["a"].split()))
            a = _cut_words(a, FAQ_ANSWER_WORDS[1])
            if not q.endswith("?") or _words(a) < FAQ_ANSWER_WORDS[0]:
                continue
            if invented_numbers(q + " " + a, src) or re.search(r"rich (result|snippet)", q + " " + a, re.I):
                continue
            out.append({"q": q, "a": a})
        if len(out) < FAQ_ITEMS[0]:
            return None, "too few usable questions"
        return out, None
    if kind == "anchors":
        rows = draft.get("links") if isinstance(draft, dict) else draft
        if not isinstance(rows, list):
            return None, "no links"
        allowed = {c["url"] for c in item.get("candidates") or []}
        inbound = item.get("direction") == "inbound"
        out, seen = [], set()
        for r in rows:
            if not isinstance(r, dict):
                continue
            anchor = no_dashes(" ".join(str(r.get("anchor") or "").split())).strip(" .")
            if inbound:  # a link FROM a candidate page TO this page
                source, target = r.get("source"), item.get("url")
                pick = source
            else:
                source, target = item.get("url"), r.get("target")
                pick = target
            if pick not in allowed or pick == item.get("url") or pick in seen:
                continue
            if anchor.lower() in GENERIC_ANCHORS or not (ANCHOR_WORDS[0] <= _words(anchor) <= ANCHOR_WORDS[1]):
                continue
            if invented_numbers(anchor, src):
                continue
            seen.add(pick)
            out.append({"anchor": anchor, "source": source, "target": target, "reason": no_dashes(str(r.get("reason") or ""))[:160]})
            if len(out) >= ANCHORS_MAX:
                break
        if not out:
            return None, "no usable link"
        return out, None
    return None, "unknown kind"


def render(kind: str, value) -> str:
    """The ready-to-paste text stored on the recommendation."""
    if kind == "faq":
        return "\n\n".join(f"Q: {r['q']}\nA: {r['a']}" for r in value)
    if kind == "anchors":
        return "\n".join(f'On {r["source"]}, link to {r["target"]} with the anchor text "{r["anchor"]}"'
                         + (f" ({r['reason']})" if r.get("reason") else "") for r in value)
    return value


# ---------------- building items from findings ----------------

def copy_kind(finding: dict) -> str | None:
    """Which kind of copy a finding needs, or None (most findings need none)."""
    if finding.get("copy_kind") in KIND_SKILLS:
        return finding["copy_kind"]
    if finding.get("apply_field") in LIMITS:
        return finding["apply_field"]
    rid = finding.get("rule_id") or ""
    if rid.startswith(ANSWER_FIRST_PREFIXES):
        return "answer_first"
    if rid in FAQ_RULES or rid.startswith(FAQ_PREFIXES):
        return "faq"
    if rid.startswith(ANCHOR_PREFIXES) and rid not in NO_COPY_RULES:
        return "anchors"
    return None


def _norm(u: str) -> str:
    return (u or "").split("#")[0].rstrip("/").lower()


def _metric_urls(metrics: dict) -> list[str]:
    out = []

    def walk(v):
        if isinstance(v, str) and v.startswith(("http://", "https://")):
            out.append(v)
        elif isinstance(v, dict):
            for x in v.values():
                walk(x)
        elif isinstance(v, (list, tuple)):
            for x in v:
                walk(x)
    walk(metrics or {})
    return out


def _candidates(finding: dict, pages: list[dict]) -> list[dict]:
    """Internal link targets: real crawled pages (status 200), final URLs, never the page itself.
    URLs named in the finding's evidence come first; other crawled pages fill the list."""
    url = _norm(finding.get("url"))
    ok = {}
    for p in pages or []:
        if p.get("status") == 200 and p.get("word_count"):
            u = p.get("final_url") or p.get("url")
            if u and _norm(u) != url:
                ok.setdefault(_norm(u), {"url": u, "title": p.get("title"), "h1": (p.get("h1") or [None])[0]})
                if p.get("url"):
                    ok.setdefault(_norm(p["url"]), ok[_norm(u)])
    named = [ok[_norm(u)] for u in _metric_urls((finding.get("evidence") or {}).get("metrics")) if _norm(u) in ok]
    out, seen = [], set()
    for c in named + list(ok.values()):
        if c["url"] not in seen:
            seen.add(c["url"])
            out.append(c)
        if len(out) >= 25:
            break
    return out


def _inbound_candidates(finding: dict, pages: list[dict], keys=("suggested_sources", "cluster_pages_not_linking")) -> list[dict]:
    """Source pages for links pointing TO the finding's page (or, with other keys, the pages it should link to): only
    the real crawled pages the finding itself names in those evidence keys."""
    m = (finding.get("evidence") or {}).get("metrics") or {}
    named = [u for k in keys for u in (m.get(k) or []) if isinstance(u, str)]
    by = {}
    for p in pages or []:
        if p.get("status") == 200:
            for u in (p.get("url"), p.get("final_url")):
                if u:
                    by.setdefault(_norm(u), {"url": p.get("final_url") or p["url"], "title": p.get("title"), "h1": (p.get("h1") or [None])[0]})
    out, seen, me = [], set(), _norm(finding.get("url"))
    for u in named:
        c = by.get(_norm(u))
        if c and c["url"] not in seen and _norm(c["url"]) != me:
            seen.add(c["url"])
            out.append(c)
    return out[:12]


def build_item(key: str, finding: dict, page: dict | None, pages: list[dict] | None = None) -> dict | None:
    """The copy request for one new finding, or None when it needs no copy."""
    kind = copy_kind(finding)
    if not kind:
        return None
    page = page or {}
    metrics = (finding.get("evidence") or {}).get("metrics") or {}
    if kind in LIMITS:  # same shape as before 5.11
        return build_meta_item(key, [finding], page)
    item = {"key": key, "kind": kind, "url": finding.get("url"), "title": page.get("title"), "meta": page.get("meta_description"),
            "h1": (page.get("h1") or [None])[0], "headings": (page.get("h2") or [])[:12] + (page.get("h3") or [])[:8],
            "opening_text": (page.get("main_lead") or "")[:1200] or None,
            "keyword": finding.get("query") or metrics.get("query") or metrics.get("keyword") or metrics.get("top_query"),
            "problem": finding.get("problem"), "fix": finding.get("fix"),
            "evidence": json.dumps(metrics, ensure_ascii=False, default=str)[:1500],
            "competitor_source": finding.get("competitor_source")}
    if kind == "faq":
        qs = [q for q in (metrics.get("questions") or []) if isinstance(q, str)]
        if finding.get("rule_id") == "gsc.question_gap" and metrics.get("keyword"):
            qs = [metrics["keyword"]] + qs
        item["questions"] = qs[:FAQ_ITEMS[1]]
    if kind == "anchors":
        rid = finding.get("rule_id") or ""
        inbound = rid.startswith(INBOUND_PREFIXES) and rid not in OUTBOUND_RULES
        item["direction"] = "inbound" if inbound else "outbound"
        if rid in OUTBOUND_RULES:  # only the posts the finding names (its cluster), never any other crawled page
            item["candidates"] = _inbound_candidates(finding, pages or [], keys=("suggested_targets", "sibling_posts"))
        else:
            item["candidates"] = _inbound_candidates(finding, pages or []) if inbound else _candidates(finding, pages or [])
        if not item["candidates"]:
            return None  # no real target to link to: never guess a URL
    return item


def build_meta_item(key: str, findings: list[dict], page: dict | None, *, target_keyword: str | None = None,
                    brands: list[str] | None = None) -> dict:
    """One title or description copy request for every finding on one URL and field (G05): one text that passes all
    of them, so every rec on that page and field carries the same text and an apply never re-fires another rule.
    target_keyword: the page's target keyword (ve_targets), which the crawl wants at the start of the title."""
    page = page or {}
    kind = copy_kind(findings[0])
    kws = [((f.get("evidence") or {}).get("metrics") or {}).get("keyword") for f in findings]
    first = next((((f.get("evidence") or {}).get("metrics") or {}).get("keyword") for f in findings
                  if f.get("rule_id") == "meta_rules.keyword_first"), None)
    keyword = target_keyword or first or next((k for k in kws if k), None)
    include = []
    for k in kws:
        if k and _norm_words(k) != _norm_words(keyword) and k not in include:
            include.append(k)
    item = {"key": key, "field": kind, "url": findings[0]["url"], "title": page.get("title"),
            "meta": page.get("meta_description"), "h1": (page.get("h1") or [None])[0],
            "excerpt": " ".join((page.get("h2") or [])[:6]), "keyword": keyword}
    if kind == "seo_title" and include:
        item["include"] = include[:3]
    rids = sorted({f.get("rule_id") for f in findings if f.get("rule_id")})
    if len(rids) > 1 or len(findings) > 1:
        item["rules"] = rids
    if "meta_rules.unsourced_claim" in rids:
        item["no_claims"] = True
    if kind == "seo_description" and brands:
        item["brands"] = list(brands)
    return item


def select(items: list[dict]) -> list[dict]:
    """Apply the per-run ceilings: titles and descriptions, long copy separately."""
    out, meta, long_ = [], 0, 0
    for it in items:
        if item_kind(it) in LIMITS:
            if meta < MAX_META:
                meta += 1
                out.append(it)
        elif long_ < MAX_LONG:
            long_ += 1
            out.append(it)
    return out


def item_kind(it: dict) -> str:
    return it.get("kind") or it.get("field")


def chunk_cost(kind: str, chunk: list[dict]) -> float:
    """Most one write call plus its review call can cost for this chunk (paid_cache.claude_estimate)."""
    from . import paid_cache
    prompt = WRITE_INSTRUCTIONS + "\n".join(json.dumps(_request(it), ensure_ascii=False, default=str) for it in chunk)
    w = paid_cache.claude_estimate(config.COPY_MODEL, {"messages": [{"role": "user", "content": prompt}],
                                                      "system": system_prompt(KIND_SKILLS.get(kind, ())),
                                                      "max_tokens": 4000 if kind in LIMITS else 6000})
    r = paid_cache.claude_estimate(config.COPY_MODEL, {"messages": [{"role": "user", "content": EVAL_INSTRUCTIONS + prompt}],
                                                      "system": skill("seo-geo-content-evaluator"), "max_tokens": 3000})
    return w + r


def plan(items: list[dict], allowance_usd: float) -> tuple[list[dict], list[dict]]:
    """(this run, backlog) for items already sorted by score impact (ENG-15). Items are taken in that order while the
    estimated cost of the chunks they open fits allowance_usd and the per-run ceilings; the rest wait for a later run.
    A cheaper kind further down the list may still fit after a dearer one did not."""
    take, later = [], []
    counts: dict = {}
    spent = 0.0
    for it in items:
        kind = item_kind(it)
        n = counts.get(kind, 0)
        if n >= (MAX_META if kind in LIMITS else MAX_LONG):
            later.append(it)
            continue
        size = BATCH if kind in LIMITS else LONG_BATCH
        cost = chunk_cost(kind, [it] * size) if n % size == 0 else 0.0
        if spent + cost > allowance_usd:
            later.append(it)
            continue
        spent += cost
        counts[kind] = n + 1
        take.append(it)
    return take, later


def source_text(it: dict) -> str:
    """All the input text a draft may draw facts from."""
    parts = [it.get(k) for k in ("url", "title", "meta", "h1", "excerpt", "opening_text", "keyword", "evidence", "competitor_source")]
    parts += list(it.get("headings") or []) + list(it.get("questions") or [])
    parts += [f"{c.get('url')} {c.get('title') or ''} {c.get('h1') or ''}" for c in it.get("candidates") or []]
    return " ".join(str(p) for p in parts if p)


# ---------------- prompts ----------------

def _request(it: dict) -> dict:
    kind = item_kind(it)
    if kind in LIMITS:
        lo, hi = limits(kind)
        req = {"key": it["key"], "write": "SEO title" if kind == "seo_title" else "meta description",
               "length": f"{lo} to {hi} characters", "url": it["url"], "current_title": it.get("title"),
               "current_meta": it.get("meta"), "h1": it.get("h1"), "page_text_excerpt": (it.get("excerpt") or "")[:500],
               "include_keyword": it.get("keyword")}
        # The checks the draft must pass (G05: the same ones the crawl runs), only when there is something extra to say.
        must = []
        if kind == "seo_title":
            if it.get("keyword"):
                must.append(f'start with "{it["keyword"]}"')
            must += [f'also use "{k}"' for k in it.get("include") or []]
            must.append("separate parts with a pipe, never a dash")
        else:
            must.append("open with the answer or offer, not with filler or the brand name")
        must.append(f"no year before {it.get('now_year') or _now_year()}")
        must.append("no claim such as best, leading or award winning" if it.get("no_claims")
                    else "no new claim such as best, leading or award winning")
        req["must"] = must
        if it.get("rules"):
            req["fixes_rules"] = it["rules"]
        return req
    base = {"key": it["key"], "url": it["url"], "page_title": it.get("title"), "meta": it.get("meta"), "h1": it.get("h1"),
            "headings": it.get("headings"), "opening_text": it.get("opening_text"), "query": it.get("keyword"), "problem": it.get("problem"), "evidence": it.get("evidence")}
    if kind == "answer_first":
        return {**base, "write": "answer-first opening paragraph",
                "rules": f"{ANSWER_WORDS[0]} to {ANSWER_WORDS[1]} words; the first sentence directly answers the query and names it; "
                         "facts only from this item; bracketed placeholders for missing facts",
                "answer_format": {"text": "..."}}
    if kind == "faq":
        return {**base, "write": "FAQ block for AI extraction", "questions_found_on_page": it.get("questions"),
                "rules": f"{FAQ_ITEMS[0]} to {FAQ_ITEMS[1]} questions phrased as people search; each answer {FAQ_ANSWER_WORDS[0]} to "
                         f"{FAQ_ANSWER_WORDS[1]} words, direct answer first; facts only from this item",
                "answer_format": {"items": [{"q": "...?", "a": "..."}]}}
    if it.get("direction") == "inbound":
        return {**base, "write": "internal link anchor suggestions", "link_target": it["url"], "source_candidates": it.get("candidates"),
                "rules": f"up to {ANCHORS_MAX} links, each placed on one page from source_candidates and pointing to link_target; "
                         f"anchor {ANCHOR_WORDS[0]} to {ANCHOR_WORDS[1]} descriptive words about link_target (its h1, title or query)",
                "answer_format": {"links": [{"source": "<source_candidates url>", "anchor": "...", "reason": "pillar | sibling | service"}]}}
    return {**base, "write": "internal link anchor suggestions", "candidates": it.get("candidates"),
            "rules": f"up to {ANCHORS_MAX} links; target must be a url from candidates; anchor {ANCHOR_WORDS[0]} to {ANCHOR_WORDS[1]} "
                     "descriptive words about the target page",
            "answer_format": {"links": [{"anchor": "...", "target": "<candidate url>", "reason": "pillar | sibling | service"}]}}


def item_hash(it: dict) -> str:
    """Content key of one copy item for the monthly copy cache: the request Claude would get (minus
    the run-local key), the model and the skill bundles. Same inputs in the same month: no new call."""
    import hashlib
    req = {k: v for k, v in _request(it).items() if k != "key"}
    kind = item_kind(it)
    bundle = hashlib.sha256(system_prompt(KIND_SKILLS.get(kind, ())).encode()).hexdigest()[:12]
    return hashlib.sha256(json.dumps({"req": req, "kind": kind, "model": config.COPY_MODEL, "skills": bundle},
                                     sort_keys=True, default=str, ensure_ascii=False).encode()).hexdigest()[:24]


WRITE_INSTRUCTIONS = (
    "Write the copy asked for in each item below, following the skill rules above.\n"
    "Hard rules: use only facts present in the item; never invent numbers, prices, rates, dates, awards, locations, sources or claims; "
    "where a needed fact is missing write a short bracketed placeholder such as [add your price range]. "
    "No em dashes or en dashes. FAQ blocks are for AI extraction only; never mention rich results.\n"
    'Answer with one JSON object only: {"<key>": <value>, ...} for every item, where value is a string for titles and '
    "descriptions and follows answer_format otherwise.\n\nItems (one JSON per line):\n"
)
EVAL_INSTRUCTIONS = (
    "Review each draft below against the evaluator rules above and the item's own rules and source data.\n"
    'Answer with one JSON object only: {"<key>": {"pass": true|false, "score": 0 to 100, "issues": ["..."]}, ...} for every draft.\n\n'
    "Drafts (one JSON per line):\n"
)


def _json(text: str) -> dict:
    m = re.search(r"\{.*\}", text or "", re.S)
    data = json.loads(m.group(0)) if m else {}
    return data if isinstance(data, dict) else {}


def _call(client, system: str, prompt: str, max_tokens: int) -> dict:
    kw = {"model": config.COPY_MODEL, "max_tokens": max_tokens, "messages": [{"role": "user", "content": prompt}]}
    if system:  # the skill bundles are the same on every call: let the API cache them
        kw["system"] = [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]
    from . import paid_cache
    msg = paid_cache.claude_create(client, "copy", **kw)  # inside the monthly Claude limits (ENG-07)
    return _json("".join(b.text for b in msg.content if getattr(b, "type", "") == "text"))


def client():
    """The Anthropic client, or (None, note) when copy cannot be written."""
    if not config.ANTHROPIC_API_KEY:
        return None, "Suggested text is off: no Anthropic API key on the engine."
    try:
        import anthropic
    except ImportError:
        return None, "Suggested text is off: the anthropic package is not installed."
    return anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY), None


def _evaluate(cl, chunk: list[dict], drafts: dict) -> tuple[dict, str | None]:
    """Second pass with the evaluator skill. Returns ({key: verdict}, note)."""
    lines = []
    for it in chunk:
        if it["key"] not in drafts:
            continue
        kind = item_kind(it)
        lines.append(json.dumps({"key": it["key"], "kind": kind, "draft": drafts[it["key"]], "focus_keyword": it.get("keyword"),
                                 "limits": ("{} to {} characters".format(*limits(kind)) if kind in LIMITS else None),
                                 "source_data": source_text(it)[:1500]}, ensure_ascii=False))
    if not lines:
        return {}, None
    try:
        return _call(cl, skill("seo-geo-content-evaluator"), EVAL_INSTRUCTIONS + "\n".join(lines), 3000), None
    except Exception as e:  # noqa: BLE001 - the deterministic gate already ran
        return {}, f"The copy review pass did not run ({type(e).__name__}); drafts passed the built-in checks only."


def write(items: list[dict]) -> tuple[dict, str | None]:
    """items from build_item() → ({key: ready-to-paste text}, note)."""
    if not items:
        return {}, None
    cl, note = client()
    if not cl:
        return {}, note
    out, notes = {}, []
    groups: dict = {}
    for it in items:
        it["_source"] = source_text(it)
        groups.setdefault(item_kind(it), []).append(it)
    for kind, group in groups.items():
        size = BATCH if kind in LIMITS else LONG_BATCH
        system = system_prompt(KIND_SKILLS.get(kind, ()))
        for i in range(0, len(group), size):
            chunk = group[i:i + size]
            prompt = WRITE_INSTRUCTIONS + "\n".join(json.dumps(_request(it), ensure_ascii=False) for it in chunk)
            try:
                data = _call(cl, system, prompt, 4000 if kind in LIMITS else 6000)
            except Exception as e:  # credit out, rate limit, bad JSON: ship without copy
                notes.append(f"Suggested text could not be written ({type(e).__name__}). Recommendations are shown without it.")
                return out, " ".join(dict.fromkeys(notes))
            drafts = {}
            for it in chunk:
                v, _why = check(it, data.get(it["key"]))
                if v is not None:
                    drafts[it["key"]] = v
            verdicts, enote = _evaluate(cl, chunk, drafts)
            if enote:
                notes.append(enote)
            for k, v in drafts.items():
                vd = verdicts.get(k)
                if isinstance(vd, dict) and (vd.get("pass") is False or (isinstance(vd.get("score"), (int, float)) and vd["score"] < EVAL_MIN_SCORE)):
                    continue  # rejected by the review pass
                out[k] = render(kind, v)
    for it in items:
        it.pop("_source", None)
    return out, (" ".join(dict.fromkeys(notes)) or None)
