"""Brand consistency (TODO 5.4, spec Stage 04 "Brand"): the brand name and legal
name from the business profile used the same way in the title, meta description,
headings, body copy, footer, tables, JSON-LD schema, llms.txt and crawled data
files (CSV, JSON, text): files crawled as pages and same host files the pages
load outside their HTML (crawl.fetch_data_files). Spots in a data file have
where "data_file" and the file URL.

brand.old_name          an old name from the profile still appears
brand.spelling_variant  the brand written with other spacing or punctuation
                        ("Acenteus-CCA", "AcenteusCCA"), or other capitals when
                        the brand has inner capitals ("Doctorfizz" for "DoctorFizz")
brand.schema_name       an Organization type node whose name or legalName is
                        neither the brand nor the legal name

Every finding lists the exact spots (where, matched text, excerpt). Names come
only from the profile a person saved; with no brand or legal name the family is
skipped. Nothing is edited: fixes are for review."""
from __future__ import annotations

import re

from .. import families as fw
from ._textutil import excerpt, page_paragraphs

NAME = "brand"
DATA_FILE = "data_file"  # evidence location of text read from a CSV or JSON file (with the file URL on the spot)


def _loose(name: str) -> str:
    """A pattern for a name whose parts (words, and the halves of an inner capital) may be joined by
    spaces, hyphens, dots, underscores or nothing."""
    spaced = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", name)  # "DoctorFizz" also matches "Doctor Fizz"
    parts = [re.escape(x) for x in re.split(r"[^0-9A-Za-z&]+", spaced) if x]
    return r"(?<![0-9A-Za-z])" + r"[\s\-_.]*".join(parts) + r"(?![0-9A-Za-z])"


def _texts(p: dict) -> list[tuple[str, str]]:
    """(where, text) for every place on a page the family reads."""
    out = []
    for field, label in (("title", "title"), ("meta_description", "meta description"), ("og_title", "og:title")):
        if p.get(field):
            out.append((label, p[field]))
    for h in ("h1", "h2", "h3"):
        out += [(h.upper(), x) for x in p.get(h) or [] if x]
    out += [("body", x) for x in page_paragraphs(p)]
    out += [("table", x) for x in p.get("tables") or [] if x]
    if p.get("footer_text"):
        out.append(("footer", p["footer_text"]))
    for s in p.get("schema_names") or []:
        out.append((f'schema {s.get("type") or "node"} {s.get("field")}', s.get("value") or ""))
    if p.get("data_text"):
        out.append((DATA_FILE, p["data_text"]))
    return out


class _Matcher:
    def __init__(self, brand: str | None, legal: str | None, olds: list[str], t: dict):
        self.current = [n for n in (brand, legal) if n]
        self.olds = [o for o in olds if o and o.casefold() not in {c.casefold() for c in self.current}]
        self.pats = [(re.compile(_loose(n), re.I), "current", n) for n in self.current] + [(re.compile(_loose(o), re.I), "old", o) for o in self.olds]
        self.before, self.after = re.compile(t["address_before"], re.I), re.compile(t["address_after"], re.I)

    def matches(self, text: str) -> list[dict]:
        """Non overlapping matches, the longest first at each place (so an old name that contains the brand, or the reverse, is told apart)."""
        cands = []
        for rx, kind, name in self.pats:
            for m in rx.finditer(text):
                cands.append((m.start(), -(m.end() - m.start()), m.end(), kind, name))
        cands.sort()
        out, last = [], -1
        for start, _neg, end, kind, name in cands:
            if start < last:
                continue
            if self.before.search(text[max(0, start - 4):start]) or self.after.search(text[end:end + 6]):
                last = end
                continue  # part of a web address or email
            out.append({"start": start, "end": end, "text": text[start:end], "kind": kind, "name": name})
            last = end
        return out

    def is_variant(self, found: str) -> bool:
        """True when a match of a current name is not written exactly as the profile has it."""
        if found in self.current:
            return False
        for c in self.current:
            if found.casefold() == c.casefold():
                # Capitals only: a variant only for brands with inner capitals, and all capitals is styling.
                return bool(re.search(r"[a-z][A-Z]", c)) and found != found.upper()
        return True


def _label(where: str) -> str:
    """Location label for the problem text shown to users ("data file", not the "data_file" key)."""
    return "data file" if where == DATA_FILE else where


def _file(page: dict) -> dict:
    """{"data_file": {url, content_type, referenced_by, via}} for a data file source, else {}."""
    return {"data_file": page["data_file"]} if page.get("data_file") else {}


def evaluate(ctx):
    sec = fw.section(ctx, NAME)
    if not sec:
        raise fw.Skip("no brand section in the ruleset")
    t = sec.get("thresholds") or {}
    prof = ctx.get("profile") or {}
    brand = (prof.get("brand_name") or "").strip() or None
    legal = (prof.get("legal_name") or "").strip() or None
    olds = [o.strip() for o in prof.get("old_names") or [] if isinstance(o, str) and len(o.strip()) >= 2]
    if not brand and not legal:
        raise fw.Skip("the business profile has no brand name or legal name")
    brand = brand or legal
    mt = _Matcher(brand, legal, olds, t)
    org_types = set(t.get("schema_org_types") or [])
    width, cap = t["excerpt_chars"], t["max_spots"]

    ok_ids = {id(p) for p in ctx.get("ok_pages") or []}
    sources = [(p["url"], _texts(p), p) for p in ctx.get("pages") or [] if p.get("url") and (id(p) in ok_ids or p.get("data_text"))]
    crawl = ctx.get("crawl") or {}
    llms = crawl.get("llms_txt_text")
    if llms and ctx.get("base"):
        sources.append((ctx["base"].rstrip("/") + "/llms.txt", [("llms.txt", llms)], {}))
    # CSV and JSON files the pages load outside their HTML (crawl.fetch_data_files): only files whose text was read.
    have = {u for u, _t, _p in sources}
    for f in crawl.get("data_files") or []:
        if f.get("url") and f.get("text") and f["url"] not in have:
            have.add(f["url"])
            sources.append((f["url"], [(DATA_FILE, f["text"])], {"data_file": {k: f.get(k) for k in ("url", "content_type", "referenced_by", "via")}}))

    out = []
    for url, texts, page in sources:
        old_spots, var_spots, schema_bad = {}, [], None
        for where, text in texts:
            for m in mt.matches(text):
                spot = {"where": where, "text": m["text"], "excerpt": excerpt(text, m["start"], m["end"], width)}
                if where == DATA_FILE:
                    spot["file_url"] = url
                if m["kind"] == "old":
                    old_spots.setdefault(m["name"], []).append(spot)
                elif mt.is_variant(m["text"]):
                    var_spots.append(spot)
        for s in page.get("schema_names") or []:
            types = {x.strip() for x in str(s.get("type") or "").split(",")}
            if schema_bad or not (types & org_types) or s.get("field") not in ("name", "legalName"):
                continue
            v = s.get("value") or ""
            hit = mt.matches(v)
            if not (hit and hit[0]["start"] == 0 and hit[0]["end"] >= len(v.rstrip(" .,"))):
                schema_bad = {"type": s.get("type"), "field": s.get("field"), "value": v}
        for old, spots in old_spots.items():
            out.append(fw.finding_from_spec(
                ctx, NAME, f"{NAME}.old_name", url, selector=", ".join(dict.fromkeys(s["where"] for s in spots)),
                metrics={"old_name": old, "brand": brand, "legal_name": legal, "count": len(spots), "spots": spots[:cap], **_file(page)},
                old_name=old, brand=brand, legal=legal or brand, count=len(spots),
                spots="; ".join(f'{_label(s["where"])}: "{s["excerpt"]}"' for s in spots[:cap])))
        if var_spots:
            variants = list(dict.fromkeys(s["text"] for s in var_spots))
            out.append(fw.finding_from_spec(
                ctx, NAME, f"{NAME}.spelling_variant", url, selector=", ".join(dict.fromkeys(s["where"] for s in var_spots)),
                metrics={"brand": brand, "legal_name": legal, "variants": variants, "count": len(var_spots), "spots": var_spots[:cap], **_file(page)},
                brand=brand, legal=legal or brand, variants=", ".join(f'"{v}"' for v in variants),
                spots="; ".join(f'{_label(s["where"])}: "{s["excerpt"]}"' for s in var_spots[:cap])))
        if schema_bad:
            out.append(fw.finding_from_spec(
                ctx, NAME, f"{NAME}.schema_name", url, selector="script[type=application/ld+json]",
                metrics={**schema_bad, "brand": brand, "legal_name": legal},
                brand=brand, legal=legal or brand, **schema_bad))

    # One rec per (rule, url): two old names on one page are merged into one finding.
    seen, uniq = set(), []
    for f in out:
        k = fw.rec_key(f)
        if k in seen:
            first = next(x for x in uniq if fw.rec_key(x) == k)
            first["evidence"]["metrics"].setdefault("more_old_names", []).append(f["evidence"]["metrics"])
            first["problem"] += " " + f["problem"]
            continue
        seen.add(k)
        uniq.append(f)
    checked = [f"{NAME}.spelling_variant", f"{NAME}.schema_name"] + ([f"{NAME}.old_name"] if mt.olds else [])
    notes = [] if mt.olds else ["old names were not checked: the business profile lists none."]
    if not llms:
        notes.append("llms.txt text was not checked: the crawl found no llms.txt.")
    df = (crawl.get("discovery") or {}).get("data_files")
    if isinstance(df, dict) and df.get("not_fetched_count"):
        notes.append(f'{df["not_fetched_count"]} data files referenced by pages were not checked (not read by the crawl; '
                     "each is listed with its reason in the crawl discovery).")
    return {"findings": uniq, "checked": checked, "notes": notes}
