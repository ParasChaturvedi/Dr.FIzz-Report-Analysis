"""Evidence family (TODO 5.7, spec Stage 04 "Evidence"): is there first-party proof
(case study, own data) or a named source near each claim?

Reads crawl.py's main_paragraphs (paragraph and list text of the main content with the
links inside each block). A claim is a statistic (a percentage, "3 out of 4", "2x
faster", "5 million"), a research phrase ("studies show", "experts say") or a
superlative ("leading", "#1", "award-winning"); the patterns are in the yaml. A claim
counts as sourced when the same paragraph has an outbound link, a link to one of the
profile's case studies, a named source ("according to HMRC", "a survey by Xero",
"(ONS, 2025)") or first-party data ("our analysis of", "we surveyed").

evidence.unsourced_claims        a page with claims that have no source in their paragraph.
evidence.case_study_not_linked   the business profile lists case studies, but a money
                                 page or optimise target page links to none of them.

Plain pattern matching, no model; nothing on the page is edited. Pages without
main_paragraphs (crawled before the field existed, or not rendered) are not checked."""
from __future__ import annotations

import re

from . import Skip, finding_from_spec, norm_url, section
from . import _shared as sh

NAME = "evidence"
FAMILY = "Content"


def _compile(conf: dict):
    c = conf.get("claims") or {}
    claim = {k: [re.compile(p, re.I) for p in c.get(k) or []] for k in ("statistic", "research", "superlative")}
    ignore = [re.compile(p, re.I) for p in conf.get("ignore") or []]
    src = conf.get("sources") or {}
    named = [re.compile(p) for p in src.get("named") or []]
    first_party = [re.compile(p, re.I) for p in src.get("first_party") or []]
    return claim, ignore, named, first_party


def claims_in(text: str, claim: dict, ignore: list) -> list[dict]:
    """Every claim match in a paragraph: [{kind, match, snippet}]."""
    clean = text
    for rx in ignore:
        clean = rx.sub(lambda m: " " * len(m.group(0)), clean)
    out, seen = [], set()
    for kind, rxs in claim.items():
        for rx in rxs:
            for m in rx.finditer(clean):
                if m.start() in seen:
                    continue
                seen.add(m.start())
                a, b = max(0, m.start() - 80), min(len(text), m.end() + 80)
                out.append({"kind": kind, "match": text[m.start():m.end()].strip(), "snippet": text[a:b].strip()})
    return out


def source_in(para: dict, text: str, named: list, first_party: list, case_norms: set) -> str | None:
    """Why the paragraph counts as sourced, or None."""
    for l in para.get("links") or []:
        if not l.get("internal"):
            return "outbound link"
        if case_norms and norm_url(l.get("url") or "") in case_norms:
            return "case study link"
    for rx in named:
        if rx.search(text):
            return "named source"
    for rx in first_party:
        if rx.search(text):
            return "first-party data"
    return None


def evaluate(ctx: dict):
    conf = section(ctx, NAME)
    th = conf.get("thresholds") or {}
    pages = [p for p in ctx.get("ok_pages") or [] if "main_paragraphs" in p]
    if not pages:
        raise Skip("this crawl has no paragraph text per page yet (main_paragraphs); the next crawl adds it")
    claim, ignore, named, first_party = _compile(conf)
    intent_conf = section(ctx, "intent")  # page_kinds live in the intent block
    inv = sh.inventory_by_url(ctx)
    targets = sh.optimise_targets_by_url(ctx)
    case_studies = [u for u in ((ctx.get("profile") or {}).get("case_studies") or []) if isinstance(u, str) and u.strip()]
    case_norms = {norm_url(u) for u in case_studies}
    money_kinds = set(conf.get("money_kinds") or [])
    max_examples = int(th.get("max_examples", 5))
    out, notes = [], []
    unread = sum(1 for p in ctx.get("ok_pages") or [] if "main_paragraphs" not in p)
    for page in pages:
        url = page.get("final_url") or page.get("url")
        key = norm_url(url)
        kind, _ = sh.page_kind(ctx, page, intent_conf, inv)
        if kind in ("archive", "contact"):
            continue
        tg = targets.get(key) or []
        q = sh.target_query(tg[0]) if tg else None
        unsourced, total = [], 0
        for para in page.get("main_paragraphs") or []:
            text = para.get("text") or ""
            found = claims_in(text, claim, ignore)
            if not found:
                continue
            total += len(found)
            if source_in(para, text, named, first_party, case_norms):
                continue
            unsourced += found
        if len(unsourced) >= int(th.get("min_claims", 1)):
            high = len(unsourced) >= int(th.get("high_count", 5)) or bool(tg) or kind in money_kinds
            kinds = sorted({c["kind"] for c in unsourced})
            out.append(finding_from_spec(
                ctx, NAME, "evidence.unsourced_claims", url, query=q, severity=2 if high else 3, selector="main p",
                metrics={"unsourced_claims": len(unsourced), "claims": total, "claim_kinds": kinds, "page_kind": kind,
                         "examples": unsourced[:max_examples], "case_studies_in_profile": len(case_studies)},
                count=len(unsourced), total=total, example=unsourced[0]["match"]))
        if case_norms and (tg or kind in money_kinds) and key not in case_norms:
            links = {norm_url(l) for l in page.get("internal_links") or []}
            links |= {norm_url(l.get("url") or "") for para in page.get("main_paragraphs") or [] for l in para.get("links") or []}
            if not links & case_norms:
                out.append(finding_from_spec(
                    ctx, NAME, "evidence.case_study_not_linked", url, query=q, selector="a[href]",
                    metrics={"case_studies": case_studies[:10], "case_study_count": len(case_studies), "page_kind": kind,
                             "internal_links_checked": len(page.get("internal_links") or [])},
                    n=len(case_studies), first=case_studies[0]))
    if not case_norms:
        notes.append("No case study URLs in the business profile, so case study links were not checked.")
    checked = ["evidence.unsourced_claims"] + (["evidence.case_study_not_linked"] if case_norms else [])
    if unread:
        notes.append(f"{unread} page(s) had no paragraph text in this crawl and were not checked; no evidence recommendation was resolved this run.")
        checked = []
    return {"findings": out, "notes": notes, "checked": checked}
