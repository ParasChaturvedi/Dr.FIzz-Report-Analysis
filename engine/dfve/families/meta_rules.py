"""Meta rules (TODO 5.2, spec Stage 04 "Meta"): the title starts with the page's
target keyword, uses a pipe and not a dash between its parts, shows no past year
and makes no claim the page does not source; the meta description opens with the
answer, not with the brand or filler.

Title and description lengths (50 to 60 and 120 to 160 characters) are the core
rules title.too_long / title.too_short / meta.too_long / meta.too_short, read
from crawl.thresholds in the ruleset, so each check has exactly one rule.

Only indexable pages with HTML are checked. Every finding carries the measured
text. Years, numbers and claims are flagged for review; only keyword order,
separators and the description opening get suggested copy (apply_field)."""
from __future__ import annotations

import re

from .. import families as fw
from ._textutil import find_years, norm_text

NAME = "meta_rules"
SEPARATOR_SPLIT = re.compile(r"\s*[|:\u2013\u2014]\s*|\s+-\s+")


def _indexable(ctx) -> list[dict]:
    return [p for p in ctx.get("ok_pages") or [] if not p.get("noindex")]


def _target_keywords(ctx) -> dict:
    """{normalised target url: [keyword, ...]} from the newest ve_targets batch, in shortlist order."""
    out: dict = {}
    for t in ctx.get("targets") or []:
        if t.get("kind") == "keyword" and t.get("target_url") and t.get("key"):
            ks = out.setdefault(fw.norm_url(t["target_url"]), [])
            if t["key"] not in ks:
                ks.append(t["key"])
    return out


def _page_keywords(page: dict, kw_by_url: dict) -> list[str]:
    for u in (page.get("final_url"), page.get("url")):
        if u and fw.norm_url(u) in kw_by_url:
            return kw_by_url[fw.norm_url(u)]
    return []


def _brand_names(ctx) -> list[str]:
    p = ctx.get("profile") or {}
    names = [p.get("brand_name"), p.get("legal_name"), *(p.get("old_names") or [])]
    return sorted({n.strip() for n in names if isinstance(n, str) and len(n.strip()) >= 2}, key=len, reverse=True)


def _tail(title: str, keyword: str, brands: list[str]) -> str:
    """The part of the current title to keep after the keyword: its last part that is not the keyword, else the brand."""
    parts = [x.strip() for x in SEPARATOR_SPLIT.split(title) if x and x.strip()]
    for part in reversed(parts):
        if norm_text(keyword) not in norm_text(part):
            return part
    return brands[0] if brands else "your brand"


def _sourced(page: dict, claim: str, markers: list[str]) -> bool | None:
    """True when a main content paragraph that repeats the claim also links out or names a source.
    None when the crawl has no paragraph text for the page (cannot tell)."""
    paras = page.get("main_paragraphs")
    if paras is None:
        return None
    c = claim.lower()
    for para in paras:
        text = (para.get("text") or "").lower()
        if c not in text:
            continue
        if any(not l.get("internal") for l in para.get("links") or []) or any(m in text for m in markers):
            return True
    return False


def evaluate(ctx):
    sec = fw.section(ctx, NAME)
    if not sec:
        raise fw.Skip("no meta_rules section in the ruleset")
    t = sec.get("thresholds") or {}
    pages = _indexable(ctx)
    if not pages:
        raise fw.Skip("no indexable pages in the crawl")
    now_year = ctx["now"].year
    kw_by_url = _target_keywords(ctx)
    brands = _brand_names(ctx)
    sep = re.compile(t["separator_pattern"])
    claim_re = re.compile(t["claim_pattern"], re.I)
    listicle = re.compile(t["listicle_before"])
    filler = re.compile(t["filler_pattern"], re.I)
    markers = [m.lower() for m in t.get("source_markers") or []]
    out, notes = [], []
    checked = [f"{NAME}.dash_separator", f"{NAME}.stale_year_title", f"{NAME}.unsourced_claim", f"{NAME}.answer_first"]
    if kw_by_url:
        checked.append(f"{NAME}.keyword_first")
    else:
        notes.append("keyword first was not checked: there are no keyword targets yet (they are built by the AI answer run).")
    if not brands:
        notes.append("description opening checked for filler only: the business profile has no brand name.")
    unsourced_unknown = 0

    for p in pages:
        u = p["url"]
        title = (p.get("title") or "").strip()
        meta = (p.get("meta_description") or "").strip()
        kws = _page_keywords(p, kw_by_url)

        # keyword first
        if title and kws:
            kw = kws[0]
            nt, nk = norm_text(title), norm_text(kw)
            pos = nt.find(nk) if nk else -1
            if nk and (pos < 0 or pos > t["keyword_first_max_offset"]):
                where = "does not use it" if pos < 0 else f"uses it only after {pos} characters"
                out.append(fw.finding_from_spec(
                    ctx, NAME, f"{NAME}.keyword_first", u, selector="title", apply_field="seo_title",
                    metrics={"keyword": kw, "title": title, "title_length": len(title), "keyword_offset": pos if pos >= 0 else None,
                             "page_target_keywords": kws[:t["max_keywords_in_evidence"]], "targets_run_id": str(ctx.get("targets_run_id"))},
                    query=kw, keyword=kw, title=title, where=where, tail=_tail(title, kw, brands)))

        # pipe, not dash
        if title and sep.search(title):
            suggested = re.sub(r"\s*(?:" + t["separator_pattern"] + r")\s*", " | ", title).strip(" |")
            out.append(fw.finding_from_spec(ctx, NAME, f"{NAME}.dash_separator", u, selector="title", apply_field="seo_title",
                                            metrics={"title": title, "separators": [m.group(0).strip() for m in sep.finditer(title)]},
                                            title=title, suggested=suggested))

        # no stale year in the title
        years = [y for y in find_years(title, t["year_pattern"], t.get("year_ignore_before"))
                 if t["min_year"] <= y["year"] < now_year]
        if title and years:
            y = max(years, key=lambda y: y["year"])
            out.append(fw.finding_from_spec(ctx, NAME, f"{NAME}.stale_year_title", u, selector="title",
                                            metrics={"title": title, "years": [x["raw"] for x in years], "current_year": now_year},
                                            title=title, year=y["raw"], current_year=now_year))

        # no unsourced claim in the title or description
        claims, fields = [], []
        for field, text in (("title", title), ("meta description", meta)):
            for m in claim_re.finditer(text):
                word = m.group(0).strip()
                if word.lower() == "best" and (listicle.search(text[:m.start()]) or any("best" in k.lower().split() for k in kws)):
                    continue  # "10 best ..." lists and a target keyword that itself says best are not claims about the business
                src = _sourced(p, word, markers)
                if src is None:
                    unsourced_unknown += 1
                    continue
                if not src:
                    claims.append({"field": field, "claim": word, "text": text})
                    if field not in fields:
                        fields.append(field)
        if claims:
            out.append(fw.finding_from_spec(
                ctx, NAME, f"{NAME}.unsourced_claim", u, selector="title" if fields == ["title"] else "meta[name=description]" if fields == ["meta description"] else "title, meta[name=description]",
                metrics={"claims": claims[:10], "external_link_count": p.get("external_link_count")},
                field=" and ".join(fields), claim='", "'.join(dict.fromkeys(c["claim"] for c in claims)), text=claims[0]["text"]))

        # description opens with the answer
        if meta:
            opening = None
            m = filler.match(meta)
            if m:
                opening = f'filler wording ("{meta[:m.end()].strip()}")'
            else:
                low = meta.lower()
                for b in brands:
                    if low.startswith(b.lower()) and (len(low) == len(b) or not low[len(b)].isalnum()):
                        opening = f'the brand name ("{meta[:len(b)]}")'
                        break
            if opening:
                out.append(fw.finding_from_spec(ctx, NAME, f"{NAME}.answer_first", u, selector="meta[name=description]", apply_field="seo_description",
                                                metrics={"meta": meta, "meta_length": len(meta), "opening": opening},
                                                opening=opening, meta=meta))
    if unsourced_unknown:
        checked.remove(f"{NAME}.unsourced_claim")  # some claims could not be checked, so open claim recs stay as they are
        notes.append(f"{unsourced_unknown} claim(s) were not checked: the crawl has no paragraph text for those pages.")
    return {"findings": out, "checked": checked, "notes": notes}
