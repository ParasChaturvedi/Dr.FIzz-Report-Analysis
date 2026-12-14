"""Freshness and facts (TODO 5.3, spec Stage 04 "Freshness and facts").

freshness.old_year
    Past year tokens in the H1, H2, H3, meta description and opening text (the
    title has its own rule, meta_rules.stale_year_title). The reference year is
    the current year, or the title's year when that is later ("stale 2025
    headings under 2026 titles"). Years in the opening text count only with a
    freshness word next to them, and "since 2010" style history is skipped.

freshness.fact_superseded
    Known rates from the versioned facts table (ve_facts, seeded from
    engine/rules/facts/<cc>.yaml with official sources) for the business
    profile's main country. A page is flagged when a sentence names a fact
    (one of its phrases) and states a value that a later version replaced, and
    the same sentence does not also state the current value.

Both are for human review only: apply_field is always None and the engine
never edits a year or a number."""
from __future__ import annotations

import re
from datetime import datetime

from .. import facts as facts_mod
from .. import families as fw
from .. import profile as profile_mod
from .. import ruleset
from ._textutil import excerpt, find_years, page_paragraphs

NAME = "freshness"


def _indexable(ctx) -> list[dict]:
    return [p for p in ctx.get("ok_pages") or [] if not p.get("noindex")]


_SYMBOLS = {"GBP": "£", "USD": "$", "INR": "₹"}


def _fmt_value(v: float, unit: str | None) -> str:
    if unit == "percent":
        return f"{v:g}%"
    sym = _SYMBOLS.get(unit or "")
    if sym:
        return f"{sym}{int(v):,}" if v == int(v) else f"{sym}{v:,.2f}"
    return f"{v:g}"


def _date(d) -> str:
    return d.strftime("%d %b %Y").lstrip("0") if isinstance(d, datetime) else str(d)


def _numbers(sentence: str, unit: str | None, t: dict) -> list[float]:
    if unit == "percent":
        return [float(m.group(1)) for m in re.finditer(t["percent_pattern"], sentence, re.I)]
    out = []
    pat = (t.get("money_patterns") or {}).get(unit or "") or t["money_pattern"]
    for m in re.finditer(pat, sentence):
        out.append(float(m.group(1).replace(",", "") + (m.group(2) or "")))
    return out


def _old_years(ctx, t, p) -> tuple[list[dict], int]:
    now_year = ctx["now"].year
    title_years = [y["year"] for y in find_years(p.get("title") or "", t["year_pattern"], t.get("year_ignore_before")) if y["year"] <= now_year + 1]
    ref = max([now_year, *title_years])
    before, after = re.compile(t["lead_context_before"], re.I), re.compile(t["lead_context_after"], re.I)
    need_ctx = set(t.get("context_required_in") or [])
    spots = []
    for field, label in (t.get("fields") or {}).items():
        vals = p.get(field)
        texts = vals if isinstance(vals, list) else [vals]
        for text in texts:
            if not isinstance(text, str) or not text.strip():
                continue
            for y in find_years(text, t["year_pattern"], t.get("year_ignore_before")):
                if not (ref - t["lookback_years"] <= y["year"] < ref):
                    continue
                if field in need_ctx and not (before.search(text[:y["start"]]) or after.search(text[y["end"]:])):
                    continue
                spots.append({"field": label, "year": y["raw"], "text": excerpt(text, y["start"], y["end"], t["excerpt_chars"])})
    return spots, ref


def _fact_hits(p: dict, timeline: dict, t: dict, phrase_res: dict) -> list[dict]:
    sentences = []
    for para in page_paragraphs(p):
        sentences += [s for s in re.split(t["sentence_split"], para) if s.strip()]
    for tb in p.get("tables") or []:
        sentences += [r for r in str(tb).split("\n") if r.strip()]
    hits, seen = [], set()
    for key, fact in timeline.items():
        cur = fact["current"]
        cur_vals = facts_mod.values_of(cur)
        old = {}
        for v in fact["superseded"]:
            for x in facts_mod.values_of(v):
                if x not in cur_vals:
                    old[x] = v  # a later superseded version wins for the same figure
        if not old:
            continue
        for s in sentences:
            if not phrase_res[key].search(s):
                continue
            nums = _numbers(s, fact["unit"], t)
            if any(n in cur_vals for n in nums):
                continue  # the sentence also states today's figure (a before and after comparison)
            for n in nums:
                if n in old and (key, n) not in seen:
                    seen.add((key, n))
                    v = old[n]
                    hits.append({"key": key, "label": fact["label"], "found": _fmt_value(n, fact["unit"]), "found_value": n,
                                 "old_version": v["version"], "old_from": _date(v["valid_from"]),
                                 "current": _fmt_value(float(cur["value"]), fact["unit"]), "current_value": cur["value"],
                                 "current_version": cur["version"], "current_from": _date(cur["valid_from"]),
                                 "source_url": cur["source_url"], "excerpt": re.sub(r"\s+", " ", s).strip()[:t["excerpt_chars"]]})
    return hits


def evaluate(ctx):
    sec = fw.section(ctx, NAME)
    if not sec:
        raise fw.Skip("no freshness section in the ruleset")
    t = sec.get("thresholds") or {}
    pages = _indexable(ctx)
    if not pages:
        raise fw.Skip("no indexable pages in the crawl")
    out, notes = [], []
    checked = [f"{NAME}.old_year"]

    for p in pages:
        spots, ref = _old_years(ctx, t, p)
        if spots:
            shown = spots[:t["max_spots"]]
            out.append(fw.finding_from_spec(
                ctx, NAME, f"{NAME}.old_year", p["url"], selector=", ".join(dict.fromkeys(s["field"] for s in shown)),
                metrics={"reference_year": ref, "current_year": ctx["now"].year, "title": p.get("title"), "spots": shown, "spot_count": len(spots)},
                reference_year=ref, spots="; ".join(f'{s["field"]} "{s["text"]}" ({s["year"]})' for s in shown)))

    # facts table
    country = profile_mod.main_country(ctx.get("profile"))
    cc = facts_mod.country_code(country) if country else None
    if not country:
        notes.append("facts were not checked: the business profile has no country.")
    elif not cc:
        notes.append(f"facts were not checked: there is no facts table for {country} yet.")
    else:
        rows, src = facts_mod.for_country(cc)
        if src == "seed file":
            notes.append(f"facts read from the seed file: the ve_facts collection has no rows for {cc} yet (run python -m dfve.facts seed).")
        tl = facts_mod.timeline(rows, ctx["now"])
        if not tl:
            notes.append(f"facts were not checked: no fact versions for {cc} apply yet.")
        else:
            checked.append(f"{NAME}.fact_superseded")
            spec = sec["rules"][f"{NAME}.fact_superseded"]
            phrase_res = {k: re.compile(r"(?<!\w)(?:" + "|".join(re.escape(x) for x in f["phrases"]) + r")(?!\w)", re.I)
                          for k, f in tl.items() if f["phrases"]}
            tl = {k: f for k, f in tl.items() if k in phrase_res}
            for p in pages:
                hits = _fact_hits(p, tl, t, phrase_res)
                if not hits:
                    continue
                items = "; ".join(ruleset.fmt(spec["item"], **h) for h in hits)
                out.append(fw.finding_from_spec(
                    ctx, NAME, f"{NAME}.fact_superseded", p["url"], selector="main content",
                    metrics={"country": cc, "facts_source": src, "hits": hits},
                    items=items, sources=", ".join(dict.fromkeys(h["source_url"] for h in hits))))
    return {"findings": out, "checked": checked, "notes": notes}
