"""Written narrative for the weekly report and for pages with open recommendations
(spec Stage 04/05, TODO 5.14). Claude writes the words only; every number in the
narrative must already be in the facts passed in, or the narrative is rejected.

  weekly: what changed since last week, why (from the stored data), and the top 3
          actions (taken from the open recommendations, highest priority first).
          Stored on ve_weekly_reports.narrative.
  pages:  2 to 3 sentences per page with open recommendations. Stored in
          ve_page_narratives {site_id, url, text, ruleset_version, created_at, week_start}.

The facts are worked out here in code (deltas, percentages), so the model never
computes a number. Skipped with a note when there is no Anthropic key or the API
call fails (credit out, rate limit). A narrative is only rewritten when its facts
changed (input_hash), so reruns in the same week cost nothing."""
from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timezone

from . import config, copywriter, ruleset
from .db import col

PAGE_MAX = 25
PAGE_BATCH = 10
PAGE_SENTENCES = (2, 3)
RECS_PER_PAGE = 6
TOP_ACTIONS = 3
OPEN = ["proposed", "approved"]
WEEKLY_FIELDS = ("seo_score", "geo_score", "citation_rate", "mention_rate", "share_of_voice", "runs", "avg_rank", "keywords_ranked",
                 "keywords_total", "gsc_clicks", "gsc_impressions", "bing_clicks", "bing_impressions", "ga4_sessions", "ai_referral_sessions")
RATES = {"citation_rate", "mention_rate", "share_of_voice"}
SYSTEM = (
    "You write short, plain summaries of an SEO and GEO (AI search) weekly report for a business owner.\n"
    "Rules:\n"
    "- Use ONLY the facts in the JSON you are given. Never invent, estimate, round differently or compute a number. "
    "Write every number exactly as it appears in the facts. If a fact is null or missing, say it is not measured yet; never guess it.\n"
    "- Never claim a cause the facts do not show. A change in a number is a correlation with the listed changes, not proof.\n"
    "- No em dashes or en dashes anywhere. Use a comma, colon, parentheses, a full stop, or the word 'to'.\n"
    "- FAQ blocks are only for AI extraction and answer engines; FAQ rich results were removed from Google for most sites on 7 May 2026.\n"
    "- Plain words, no hype, no tell words (delve, leverage, unlock, elevate, seamless, robust).\n"
)


def _hash(obj) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()[:16]


def _pct(v):
    return None if v is None else f"{round(v * 100, 1):g}%"


def _delta(a, b):
    if a is None or b is None:
        return None
    d = round(a - b, 1)
    return int(d) if d == int(d) else d


def check_numbers(text: str, facts) -> set:
    """Numbers written in text that are not in the facts (empty set = fine)."""
    return copywriter.numbers(text) - copywriter.numbers(json.dumps(facts, default=str, ensure_ascii=False))


def _clean(text) -> str:
    return copywriter.no_dashes(" ".join(str(text or "").split()))


def _sentences(text: str) -> list[str]:
    return [s for s in re.split(r"(?<=[.!?])\s+", text.strip()) if s]


# ---------------- facts (code, not the model) ----------------

def weekly_facts(site_id: str, doc: dict) -> dict:
    prev = col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": {"$lt": doc["week_start"]}}, sort=[("week_start", -1)])
    this, last, change = {}, {}, {}
    for k in WEEKLY_FIELDS:
        a, b = doc.get(k), (prev or {}).get(k)
        if k in RATES:
            this[k], last[k] = _pct(a), _pct(b)
            d = _delta(a * 100 if a is not None else None, b * 100 if b is not None else None)
            change[k] = None if d is None else f"{d:+g} points"
        else:
            this[k], last[k] = a, b
            d = _delta(a, b)
            change[k] = None if d is None else f"{d:+g}"
    recs = list(col("ve_recommendations").find({"site_id": site_id, "status": {"$in": OPEN}},
                                              {"problem": 1, "fix": 1, "priority": 1, "url": 1, "family": 1, "rule_id": 1})
                .sort([("priority", 1), ("created_at", 1)]).limit(TOP_ACTIONS))
    since = (prev or {}).get("created_at")
    changes = []
    if since:
        changes = [{"url": c.get("url"), "field": c.get("field"), "applied_on": str(c.get("at"))[:10]}
                   for c in col("ve_changes").find({"site_id": site_id, "action": "applied", "at": {"$gte": since}}).sort("at", -1).limit(10)]
    return {
        "week_start": str(doc["week_start"])[:10], "previous_week_start": str(prev["week_start"])[:10] if prev else None,
        "this_week": this, "last_week": last if prev else None, "change": change if prev else None,
        "seo_parts": doc.get("seo_parts"), "geo_parts": doc.get("geo_parts"), "missing": doc.get("missing") or [],
        "engines": {e: {k: v.get(k) for k in ("runs", "cited", "mentioned")} for e, v in (doc.get("engines") or {}).items()},
        "changes_applied_since_last_week": changes,
        "top_open_recommendations": [{"priority": r.get("priority"), "area": r.get("family"), "url": r.get("url"),
                                      "problem": r.get("problem"), "fix": r.get("fix")} for r in recs],
    }


def page_facts(site_id: str, limit: int = PAGE_MAX) -> list[dict]:
    by_url: dict = {}
    for r in col("ve_recommendations").find({"site_id": site_id, "status": {"$in": OPEN}, "url": {"$ne": None}},
                                           {"url": 1, "problem": 1, "priority": 1, "family": 1}).sort([("priority", 1), ("created_at", 1)]):
        by_url.setdefault(r["url"], []).append({"priority": r.get("priority"), "area": r.get("family"), "problem": r.get("problem")})
    ranked = sorted(by_url.items(), key=lambda kv: (min(x["priority"] or 3 for x in kv[1]), -len(kv[1])))[:limit]
    return [{"url": u, "open_recommendations": len(rs), "recommendations": rs[:RECS_PER_PAGE]} for u, rs in ranked]


# ---------------- writing ----------------

def _call(cl, prompt: str, max_tokens: int) -> dict:
    msg = cl.messages.create(model=config.COPY_MODEL, max_tokens=max_tokens,
                             system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
                             messages=[{"role": "user", "content": prompt}])
    return copywriter._json("".join(b.text for b in msg.content if getattr(b, "type", "") == "text"))


def write_weekly(cl, facts: dict) -> tuple[dict | None, str | None]:
    prompt = ("Facts (JSON):\n" + json.dumps(facts, default=str, ensure_ascii=False) + "\n\n"
              "Write: 'summary' (2 to 4 sentences: where the SEO and GEO scores stand), 'changed' (2 to 4 sentences: what changed since "
              "last week and what the data shows about why; if there is no last week, say this is the first report), and 'actions' "
              f"(exactly {TOP_ACTIONS} short imperative sentences taken from top_open_recommendations, in that order; fewer if fewer exist).\n"
              'Answer with one JSON object only: {"summary": "...", "changed": "...", "actions": ["...", "..."]}')
    data = _call(cl, prompt, 1500)
    summary, changed = _clean(data.get("summary")), _clean(data.get("changed"))
    actions = [_clean(a) for a in (data.get("actions") or []) if isinstance(a, str) and a.strip()][:TOP_ACTIONS]
    if not summary:
        return None, "The weekly narrative came back empty."
    text = summary + ("\n\n" + changed if changed else "") + ("\n\nTop actions:\n" + "\n".join(f"- {a}" for a in actions) if actions else "")
    bad = check_numbers(text, facts)
    if bad:
        return None, "The weekly narrative was rejected: it used numbers that are not in the report (" + ", ".join(sorted(bad)[:5]) + ")."
    return {"text": text, "summary": summary, "changed": changed, "actions": actions}, None


def write_pages(cl, pages: list[dict]) -> tuple[dict, list[str]]:
    out, notes, rejected = {}, [], 0
    for i in range(0, len(pages), PAGE_BATCH):
        chunk = pages[i:i + PAGE_BATCH]
        keyed = {str(j): p for j, p in enumerate(chunk)}
        prompt = ("Pages with open recommendations (JSON, keyed):\n" + json.dumps(keyed, default=str, ensure_ascii=False) + "\n\n"
                  f"For each key write {PAGE_SENTENCES[0]} to {PAGE_SENTENCES[1]} sentences for the site owner: what is holding this page "
                  "back and what to fix first. Use only these facts.\n"
                  'Answer with one JSON object only: {"<key>": "<text>", ...}')
        data = _call(cl, prompt, 3000)
        for k, p in keyed.items():
            t = _clean(data.get(k))
            s = _sentences(t)
            if len(s) < PAGE_SENTENCES[0]:
                rejected += 1
                continue
            t = " ".join(s[:PAGE_SENTENCES[1]])
            if check_numbers(t, p):
                rejected += 1
                continue
            out[p["url"]] = t
    if rejected:
        notes.append(f"{rejected} page summary(ies) were rejected by the checks (sentence count or numbers not in the data).")
    return out, notes


def build(site: dict, doc: dict) -> dict:
    """Write the weekly and page narratives for a stored weekly report. Never raises; returns {"weekly": bool, "pages": n, "notes": [...]}."""
    site_id = site["site_id"]
    res = {"weekly": False, "pages": 0, "notes": []}
    cl, note = copywriter.client()
    if not cl:
        res["notes"].append(note.replace("Suggested text", "The written summary"))
        return res
    now = datetime.now(timezone.utc)
    rv = ruleset.version()
    try:
        facts = weekly_facts(site_id, doc)
        h = _hash(facts)
        if ((doc.get("narrative") or {}).get("input_hash")) != h:
            nar, n = write_weekly(cl, facts)
            if nar:
                col("ve_weekly_reports").update_one({"site_id": site_id, "week_start": doc["week_start"]}, {"$set": {"narrative": {
                    **nar, "input_hash": h, "ruleset_version": rv, "model": config.COPY_MODEL, "created_at": now}}})
                res["weekly"] = True
            if n:
                res["notes"].append(n)
        pages = page_facts(site_id)
        todo = []
        for p in pages:
            ph = _hash(p)
            last = col("ve_page_narratives").find_one({"site_id": site_id, "url": p["url"]}, sort=[("created_at", -1)])
            if not last or last.get("input_hash") != ph:
                todo.append((p, ph))
        if todo:
            texts, pnotes = write_pages(cl, [p for p, _ in todo])
            res["notes"] += pnotes
            for p, ph in todo:
                if p["url"] in texts:
                    col("ve_page_narratives").update_one(
                        {"site_id": site_id, "url": p["url"], "week_start": doc["week_start"]},
                        {"$set": {"text": texts[p["url"]], "ruleset_version": rv, "created_at": now, "input_hash": ph, "model": config.COPY_MODEL}},
                        upsert=True)
                    res["pages"] += 1
    except Exception as e:  # noqa: BLE001 - credit out, rate limit, bad JSON: the report ships without words
        res["notes"].append(f"The written summary could not be written ({type(e).__name__}). The report is shown without it.")
    return res
