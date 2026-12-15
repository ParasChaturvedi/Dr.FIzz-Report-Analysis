"""Job ghost_draft: write the draft of a new page for one ghost query recommendation.

Payload {rec_id}. The page title is the search itself, the sections come from the real
queries of the cluster (Search Console) and, when already cached, People Also Ask rows
from a stored SERP pull (no new paid call). Facts come only from the site's own crawl
text and business profile. Claude is called through paid_cache.claude_create, so the
site's monthly Claude limit and the global limit apply (budget.CapReached = no call).

The result is stored on the recommendation (ghost.draft) and as a content change with
field ghost_page. The plugin creates it in WordPress as a DRAFT; nothing is published.
"""
from __future__ import annotations

import html
import json
import re
from datetime import datetime, timezone

from bson import ObjectId

from . import budget, config, copywriter
from .db import col

MAX_SOURCE_CHARS = 6000
WORDS = (400, 1400)


def _now():
    return datetime.now(timezone.utc)


def _paa(site_id: str, query: str) -> list[str]:
    """People Also Ask questions already cached for this query (any stored SERP row). Never a paid call."""
    out = []
    q = (query or "").strip().lower()
    for doc in col("ve_paid_cache").find({"site_id": site_id, "kind": {"$regex": "serp"}, "status": "ok"}, {"inputs": 1, "data": 1}).limit(200):
        kw = str(((doc.get("inputs") or {}).get("keyword")) or "").strip().lower()
        if kw != q:
            continue
        for item in ((doc.get("data") or {}).get("items") or []):
            if isinstance(item, dict) and item.get("type") == "people_also_ask":
                for el in item.get("items") or []:
                    t = (el or {}).get("title")
                    if isinstance(t, str) and t.strip() and t.strip() not in out:
                        out.append(t.strip())
    return out[:8]


def brief(rec: dict, crawl: dict | None, profile: dict | None, paa: list[str]) -> dict:
    """The writing brief: title, slug, sections and the only facts the writer may use."""
    m = (rec.get("evidence") or {}).get("metrics") or {}
    prop = m.get("proposed") or {}
    query = m.get("query") or rec.get("query")
    sections = []
    for c in m.get("cluster") or []:
        q = c.get("query")
        if q and q != query and q not in sections:
            sections.append(q)
    for q in paa:
        if q not in sections:
            sections.append(q)
    src = []
    for p in (crawl or {}).get("pages") or []:
        txt = " ".join(x.get("text", "") for x in p.get("main_paragraphs") or [] if isinstance(x, dict))
        if txt:
            src.append(f"[{p.get('url')}] {txt}")
    facts = copywriter.profile_facts(profile) if profile else {}
    source = (json.dumps(facts, ensure_ascii=False) + "\n" + "\n".join(src))[:MAX_SOURCE_CHARS]
    return {"query": query, "title": prop.get("title") or query, "slug": prop.get("slug"), "sections": sections[:8], "source": source,
            "picked_page": m.get("picked_page")}


PROMPT = (
    "Write the body of a new web page for the search below. Rules:\n"
    "1. Answer first: the first sentence answers the search and contains it word for word.\n"
    "2. Use the sections given as H2 headings (rephrase only for grammar). Add no other topics.\n"
    "3. Use only facts in source_data. Do not invent numbers, prices, dates, names, reviews or claims. If the source does not say it, leave it out.\n"
    "4. No em dashes or en dashes. Plain words. Between {lo} and {hi} words.\n"
    "5. HTML only with h2, h3, p, ul, ol, li, strong, em. No h1 (the title is the H1), no inline styles, no scripts.\n"
    'Answer with one JSON object only: {{"content_html": "...", "excerpt": "one sentence summary, under 160 characters"}}\n\n'
)


def check(b: dict, out: dict) -> tuple[dict | None, str | None]:
    """Deterministic gate: (clean draft, None) or (None, reason)."""
    if not isinstance(out, dict) or not isinstance(out.get("content_html"), str):
        return None, "The writer returned no page text."
    body = copywriter.no_dashes(out["content_html"]).strip()
    body = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", body, flags=re.S | re.I)
    body = re.sub(r"<(?!/?(h2|h3|p|ul|ol|li|strong|em)\b)[^>]+>", "", body, flags=re.I)
    body = re.sub(r"<(h2|h3|p|ul|ol|li|strong|em)\s[^>]*>", r"<\1>", body, flags=re.I)
    text = html.unescape(re.sub(r"<[^>]+>", " ", body))
    words = len(text.split())
    if words < WORDS[0]:
        return None, f"The draft has {words} words, under {WORDS[0]}."
    first = copywriter._first_sentence(text)
    if b["query"].lower() not in re.sub(r"\s+", " ", first.lower()):
        return None, "The first sentence does not contain the search."
    bad = copywriter.invented_numbers(text, b["source"] + " " + " ".join(b["sections"]) + " " + b["query"])
    if bad:
        return None, "The draft has numbers that are not in the site's own text: " + ", ".join(sorted(bad))[:200] + "."
    excerpt = copywriter.no_dashes(str(out.get("excerpt") or "")).strip()[:160]
    return {"content_html": body, "excerpt": excerpt, "words": words}, None


def _write(b: dict) -> tuple[dict | None, str | None]:
    cl, note = copywriter.client()
    if not cl:
        return None, note
    req = {"search": b["query"], "title": b["title"], "sections": b["sections"], "source_data": b["source"]}
    prompt = PROMPT.format(lo=WORDS[0], hi=WORDS[1]) + json.dumps(req, ensure_ascii=False)
    try:
        data = copywriter._call(cl, copywriter.system_prompt(copywriter.KIND_SKILLS["answer_first"]), prompt, 6000)
    except budget.CapReached:
        return None, "This month's Claude budget for this site is used up. Try again next month or raise the limit."
    except Exception as e:  # noqa: BLE001 - credit out, rate limit, bad JSON
        return None, f"The draft could not be written ({type(e).__name__})."
    return check(b, data)


def run(job: dict, lease=None, writer=None) -> dict:
    """writer(brief) -> (draft, reason); tests pass their own. Default: Claude through the copywriter."""
    site_id = job["site_id"]
    rec_id = (job.get("payload") or {}).get("rec_id")
    try:
        _id = ObjectId(str(rec_id))
    except Exception:  # noqa: BLE001
        return {"skipped": "bad rec id"}
    rc = col("ve_recommendations")
    rec = rc.find_one({"_id": _id, "site_id": site_id})
    if not rec or not str(rec.get("rule_id") or "").startswith("ghost_query."):
        return {"skipped": "Not a ghost query recommendation."}
    if (rec.get("ghost") or {}).get("page", {}).get("post_id"):
        return {"skipped": "A draft page already exists for this search."}
    crawl = col("ve_crawls").find_one({"site_id": site_id, "status": "ok"}, sort=[("created_at", -1)])
    from . import profile as profile_mod
    prof = profile_mod.latest(site_id)
    b = brief(rec, crawl, prof, _paa(site_id, rec.get("query")))
    draft, reason = (writer or _write)(b)
    t = _now()
    if not draft:
        rc.update_one({"_id": _id}, {"$set": {"ghost.status": "draft_failed", "ghost.draft_error": reason, "ghost.updated_at": t}})
        return {"ok": False, "reason": reason}
    change_id = f"gq{str(_id)[-12:]}p"
    value = {"title": b["title"], "slug": b["slug"], "content_html": draft["content_html"], "excerpt": draft["excerpt"], "rec_id": str(_id)}
    rc.update_one({"_id": _id}, {"$set": {
        "ghost.status": "draft_ready", "ghost.draft": {**value, "words": draft["words"], "written_at": t, "model": config.COPY_MODEL,
                                                       "sections": b["sections"]},
        "ghost.draft_error": None, "ghost.updated_at": t,
        "ghost.page_change": {"change_id": change_id, "field": "ghost_page", "value": value},
    }})
    return {"ok": True, "rec_id": str(_id), "words": draft["words"]}
