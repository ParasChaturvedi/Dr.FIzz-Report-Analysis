"""Small text helpers shared by the meta_rules, freshness and brand families.
The leading underscore keeps this module out of family discovery."""
from __future__ import annotations

import re


def norm_text(s: str | None) -> str:
    """Lower case, every run of non letters or digits turned into one space."""
    return re.sub(r"[^0-9a-z]+", " ", (s or "").lower()).strip()


def excerpt(text: str, start: int, end: int, width: int = 120) -> str:
    """The match with some text on each side, trimmed with "..."."""
    side = max(0, (width - (end - start)) // 2)
    a, b = max(0, start - side), min(len(text), end + side)
    out = re.sub(r"\s+", " ", text[a:b]).strip()
    return ("..." if a > 0 else "") + out + ("..." if b < len(text) else "")


def find_years(text: str, pattern: str, ignore_before: str | None = None) -> list[dict]:
    """Year tokens in text: [{"year": effective year, "raw": text, "start", "end"}].
    A span such as "2025/26" or "2025-2026" counts as its later year (a tax year
    2025/26 is current until April 2026). A second part that is not the next year
    (for example "2024-05" in a date) leaves the first year on its own."""
    out = []
    ign = re.compile(ignore_before, re.I) if ignore_before else None
    for m in re.finditer(pattern, text or ""):
        y = int(m.group(1))
        end = m.end(1)
        nxt = m.group(2) if m.lastindex and m.lastindex >= 2 else None
        if nxt:
            n = int(nxt) if len(nxt) == 4 else (y // 100) * 100 + int(nxt)
            if n == y + 1:
                y, end = n, m.end()
        if ign and ign.search(text[:m.start()]):
            continue
        out.append({"year": y, "raw": text[m.start():end], "start": m.start(), "end": end})
    return out


def page_paragraphs(page: dict) -> list[str]:
    """Main content paragraph texts (crawl main_paragraphs), or the opening text when that is all there is."""
    paras = [p.get("text") for p in page.get("main_paragraphs") or [] if isinstance(p, dict) and p.get("text")]
    if not paras and page.get("main_lead"):
        paras = [l for l in str(page["main_lead"]).split("\n") if l.strip()]
    return paras
