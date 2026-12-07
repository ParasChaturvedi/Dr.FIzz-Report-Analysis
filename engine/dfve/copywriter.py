"""Suggested replacement titles and meta descriptions (the LLM writes copy only;
the rules decide what is wrong). Uses only text found on the page itself, so no
new facts, prices or claims are invented. If Claude is unavailable the
recommendations still ship, just without suggested text (and without 1-click apply)."""
from __future__ import annotations

import json
import re

from . import config

LIMITS = {"seo_title": (30, 60), "seo_description": (70, 160)}
BATCH = 25


def write(items: list[dict]) -> tuple[dict, str | None]:
    """items: [{key, field, url, title, meta, h1, excerpt, keyword}] → ({key: text}, note)."""
    if not items:
        return {}, None
    if not config.ANTHROPIC_API_KEY:
        return {}, "Suggested text is off: no Anthropic API key on the engine."
    try:
        import anthropic
    except ImportError:
        return {}, "Suggested text is off: the anthropic package is not installed."
    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    out, note = {}, None
    for i in range(0, len(items), BATCH):
        chunk = items[i:i + BATCH]
        lines = []
        for it in chunk:
            lo, hi = LIMITS[it["field"]]
            lines.append(json.dumps({
                "key": it["key"], "write": "SEO title" if it["field"] == "seo_title" else "meta description",
                "length": f"{lo} to {hi} characters", "url": it["url"], "current_title": it.get("title"),
                "current_meta": it.get("meta"), "h1": it.get("h1"), "page_text_excerpt": (it.get("excerpt") or "")[:500],
                "include_keyword": it.get("keyword"),
            }, ensure_ascii=False))
        prompt = (
            "You write SEO titles and meta descriptions for web pages.\n"
            "Rules: use only facts present in the given page data; never invent numbers, prices, awards, locations or claims. "
            "Plain, specific, human wording. No em dashes or en dashes. No clickbait. Respect the character range. "
            "If include_keyword is set, use it naturally once.\n"
            'Answer with a JSON object only: {"<key>": "<text>", ...} for every item.\n\nItems (one JSON per line):\n' + "\n".join(lines)
        )
        try:
            msg = client.messages.create(model=config.COPY_MODEL, max_tokens=4000, messages=[{"role": "user", "content": prompt}])
            text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
            m = re.search(r"\{.*\}", text, re.S)
            data = json.loads(m.group(0)) if m else {}
        except Exception as e:  # credit out, rate limit, bad JSON: ship without copy
            note = f"Suggested text could not be written ({type(e).__name__}). Recommendations are shown without it."
            break
        for it in chunk:
            v = data.get(it["key"])
            if not isinstance(v, str):
                continue
            v = re.sub(r"\s*[–—]\s*", ", ", v.strip()).strip('"')
            lo, hi = LIMITS[it["field"]]
            if lo - 10 <= len(v) <= hi:
                out[it["key"]] = v
    return out, note
