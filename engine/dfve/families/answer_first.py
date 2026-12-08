"""Answer-first family (TODO 5.6, spec Stage 04 "Answer-first"): do the first 100
words of the page's main content answer the page's top query, with a number or a
direct statement?

For every optimise target page the top query is its heaviest keyword target (volume,
then impressions, then position); a page targeted only by prompts uses the prompt's
source query. The opening text is crawl.py's main_lead (paragraph and list text of the
main content, navigation and header left out). The check is plain text matching, no
model:

answer_first.terms_missing      too few of the query's head words (stemmed, stop
                                words, generic words and the profile's cities left
                                out) appear in the first 100 words.
answer_first.no_direct_answer   the head words are there, but no sentence in the first
                                100 words holds a head word together with a number
                                (required for cost, price, how much / many / long
                                queries) or a direct statement ("X is", "costs",
                                "ranges from", "we provide" ...).

Pages whose crawl has no main_lead (crawled before this field existed, or a page that
needs JavaScript and was not rendered) are not checked, so their recs stay as they are."""
from __future__ import annotations

import math
import re

from . import Skip, finding_from_spec, section
from . import _shared as sh

NAME = "answer_first"
FAMILY = "Content"
_SENT = re.compile(r"(?<=[.!?])\s+|\n+")


def _first_words(text: str, n: int) -> str:
    out, count = [], 0
    for line in (text or "").split("\n"):
        w = line.split()
        if not w:
            continue
        take = w[: n - count]
        out.append(" ".join(take))
        count += len(take)
        if count >= n:
            break
    return "\n".join(out)


def check(query: str, lead: str, conf: dict, places=()) -> dict:
    """Deterministic answer-first check of one opening text. Returns the evidence dict with
    "verdict": "ok" | "terms_missing" | "no_direct_answer" | "no_terms" (query has no head words)."""
    th = conf.get("thresholds") or {}
    n = int(th.get("lead_words", 100))
    opening = _first_words(lead, n)
    place_toks = set().union(*(sh.tokens(p) for p in places)) if places else set()
    head = sorted(sh.tokens(query) - place_toks)
    ev = {"query": query, "head_terms": head, "first_words": opening, "word_count": len(opening.split())}
    if not head:
        return {**ev, "verdict": "no_terms"}
    found = sorted(set(head) & sh.tokens(opening))
    need = max(min(2, len(head)), math.ceil(float(th.get("head_term_share", 0.6)) * len(head)))
    ev.update(terms_found=found, terms_needed=need)
    qw = sh.words(query)
    need_number = bool(sh.matched(qw, conf.get("number_query_words")))
    ev["needs_number"] = need_number
    num = re.compile(conf.get("number_pattern") or r"\d")
    direct = re.compile(conf.get("direct_pattern") or r"\b(is|are)\b", re.I)
    sentences = [s.strip() for s in _SENT.split(opening) if s.strip()]
    ev["opening_sentence"] = sentences[0][:300] if sentences else None
    ev["filler"] = sh.matched(sh.words(sentences[0]) if sentences else [], conf.get("filler_phrases"))
    if len(found) < need:
        return {**ev, "verdict": "terms_missing"}
    answer = None
    for s in sentences:
        if not (sh.tokens(s) & set(head)):
            continue
        if num.search(s) or (not need_number and direct.search(s)):
            answer = s
            break
    if answer:
        return {**ev, "verdict": "ok", "answer_sentence": answer[:300]}
    return {**ev, "verdict": "no_direct_answer"}


def evaluate(ctx: dict):
    conf = section(ctx, NAME)
    by_url = sh.optimise_targets_by_url(ctx)
    if not by_url:
        raise Skip("no optimise targets yet (they come from the geo run)")
    if not any("main_lead" in p for p in ctx.get("ok_pages") or []):
        raise Skip("this crawl has no opening text per page yet (main_lead); the next crawl adds it")
    places = sh.places(ctx)
    out, notes, unread, gone = [], [], 0, 0
    for key, targets in sorted(by_url.items()):
        page = ctx["pages_by_url"].get(key)
        if not page or page.get("status") != 200:
            gone += 1  # not in this crawl as a live page: its open rec may resolve
            continue
        if "main_lead" not in page or (page.get("needs_render") and not page.get("rendered")):
            unread += 1  # live but its text could not be read: do not resolve on missing data
            continue
        t = targets[0]
        q = sh.target_query(t)
        if not q:
            continue
        url = page.get("final_url") or page.get("url")
        ev = check(q, page.get("main_lead") or "", conf, places)
        prompt_id = t.get("key") if t.get("kind") == "prompt" else None
        ev["target_kind"] = t.get("kind")
        if ev["verdict"] == "terms_missing":
            out.append(finding_from_spec(
                ctx, NAME, "answer_first.terms_missing", url, query=q, prompt_id=prompt_id, metrics=ev, selector="main p",
                q=q, found=len(ev["terms_found"]), total=len(ev["head_terms"]),
                missing=", ".join(sorted(set(ev["head_terms"]) - set(ev["terms_found"])))))
        elif ev["verdict"] == "no_direct_answer":
            out.append(finding_from_spec(
                ctx, NAME, "answer_first.no_direct_answer", url, query=q, prompt_id=prompt_id, metrics=ev, selector="main p",
                q=q, what="a number" if ev["needs_number"] else "a number or a direct statement",
                opening=(ev.get("opening_sentence") or "")[:160]))
    if gone:
        notes.append(f"{gone} target page(s) were not in this crawl with status 200 and were not checked.")
    if unread:
        notes.append(f"{unread} target page(s) had no readable opening text in this crawl and were not checked; "
                     "no answer first recommendation was resolved this run.")
        return {"findings": out, "notes": notes, "checked": []}
    return {"findings": out, "notes": notes}
