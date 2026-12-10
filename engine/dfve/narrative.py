"""Written narrative for the weekly report and for pages with open recommendations
(spec Stage 04/05, TODO 5.14). Claude writes the words only; every number in the
narrative must already be in the facts passed in, or the narrative is rejected.

  weekly: where the scores stand against 100 and what is left (the stored
          plan_to_100: top steps, reachable score, checks that did not run), what
          moved since last week and why (from the stored data), and the top 3
          actions (taken from the open recommendations, highest priority first).
          Stored on ve_weekly_reports.narrative.
  pages:  2 to 3 sentences per page with open recommendations. Stored in
          ve_page_narratives {site_id, url, text, ruleset_version, created_at, week_start}.

The facts are worked out here in code (deltas, percentages), so the model never
computes a number. Skipped with a note when there is no Anthropic key or the API
call fails (credit out, rate limit).

Monthly (owner decision 2026-12-08, Claude is paid): the weekly narrative is written
once a month, from the first weekly report of the month; later weekly reports that
month carry the same text with its own date (created_at) and the week it was written
from (source_week_start), so it is never shown as this week's. Page narratives are
written once per URL per month (ve_page_narratives keyed by month_start). An attempt
that was paid but rejected by the checks is recorded in ve_paid_cache, so it is not
paid for again until next month."""
from __future__ import annotations

import hashlib
import json
import re

from . import config, copywriter, paid_cache, ruleset
from .db import col

PAGE_MAX = 25
PAGE_BATCH = 10
PAGE_SENTENCES = (2, 3)
RECS_PER_PAGE = 6
TOP_ACTIONS = 3
PLAN_STEPS = 5  # plan to 100 steps passed to the model per score
PLAN_NOT_CHECKED = 8
OPEN = ["proposed", "approved", "applied_not_fixed"]
WEEKLY_FIELDS = ("seo_score", "geo_score", "citation_rate", "mention_rate", "share_of_voice", "runs", "runs_checked", "runs_no_answer",
                 "avg_rank", "keywords_ranked",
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

def plan_facts(doc: dict, prev: dict | None) -> dict | None:
    """The plan to 100 (GOAL-11) cut for the narrative: per score where it stands (current), what is reachable,
    how many steps are left with the first PLAN_STEPS, the checks that did not run, and what moved since last
    week (checks that failed last week and pass now, new failing checks). None when the report has no plan."""
    plan = doc.get("plan_to_100")
    if not plan:
        return None
    pplan = (prev or {}).get("plan_to_100") or {}
    out = {}
    for s in ("seo", "geo"):
        p = plan.get(s) or {}
        steps = p.get("steps") or []
        ids = {x["rule_id"] for x in steps}
        prev_steps = (pplan.get(s) or {}).get("steps")
        moved = None
        if prev_steps is not None:
            pids = {x["rule_id"]: x for x in prev_steps}
            # Fixed only when this week's check ran and passes: a check that did not run, was marked not applicable,
            # or whose score had no crawl this week is not fixed.
            passing = {x.get("rule_id") for d in (doc.get(f"{s}_checks") or {}).values() for x in (d or {}).get("checks") or []
                       if x.get("checked") and x.get("pass_share") == 1 and not x.get("accepted") and not x.get("not_applicable")}
            moved = {"fixed_since_last_week": [pids[r]["name"] for r in pids if r not in ids and r in passing][:PLAN_STEPS],
                     "new_failing_checks": [x["name"] for x in steps if x["rule_id"] not in pids][:PLAN_STEPS]}
        out[s] = {"current": p.get("current"), "reachable": p.get("reachable"), "all_checks_ran": p.get("complete"),
                  "steps_left": len(steps),
                  "top_steps": [{k: x.get(k) for k in ("name", "points", "failing", "denominator", "expected_score", "fix_by", "open_recs")}
                                for x in steps[:PLAN_STEPS]],
                  "not_checked": [{"name": x.get("name"), "reason": x.get("reason")} for x in (p.get("not_checked") or [])[:PLAN_NOT_CHECKED]],
                  "not_checked_count": len(p.get("not_checked") or []), "moved": moved, "reason_if_no_score": p.get("reason")}
    return out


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
            # Scores worked out with another method (rankings and AI citations were inside them before opt-2) are not compared.
            if k in ("seo_score", "geo_score") and prev and (doc.get("score_method") or "outcome-1") != (prev.get("score_method") or "outcome-1"):
                d = None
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
        "score_method": doc.get("score_method") or "outcome-1",
        "score_note": ("The SEO and GEO scores count only checks DoctorFizz and the plugin can fix, so 100 is reachable; "
                       "rankings, AI citations and mentions are results, reported next to the scores.") if doc.get("score_method") else None,
        "seo_score_status": doc.get("seo_score_status"), "geo_score_status": doc.get("geo_score_status"),
        "engines": {e: {k: v.get(k) for k in ("runs", "cited", "mentioned")} for e, v in (doc.get("engines") or {}).items()},
        "changes_applied_since_last_week": changes,
        # Where the site stands against 100 and what is left (GOAL-14); None when there is no plan yet.
        "plan_to_100": plan_facts(doc, prev),
        "runs_note": ("runs counts answered AI runs; runs_checked also counts the runs_no_answer runs where no AI answer came back"
                      if doc.get("runs_checked") is not None else None),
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
    msg = paid_cache.claude_create(cl, "narrative", model=config.COPY_MODEL, max_tokens=max_tokens,
                                   system=[{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
                                   messages=[{"role": "user", "content": prompt}])
    return copywriter._json("".join(b.text for b in msg.content if getattr(b, "type", "") == "text"))


def write_weekly(cl, facts: dict) -> tuple[dict | None, str | None]:
    prompt = ("Facts (JSON):\n" + json.dumps(facts, default=str, ensure_ascii=False) + "\n\n"
              "Write: 'summary' (2 to 4 sentences: where the SEO and GEO scores stand against 100, from plan_to_100 current and reachable; "
              "if plan_to_100 is null say the plan to 100 is not available yet because there is no recent site crawl), "
              "'left' (1 to 3 sentences: what is left, from plan_to_100 top_steps with their expected_score, and the checks in "
              "not_checked that did not run and why; if nothing is left say so), 'changed' (2 to 4 sentences: what moved since "
              "last week, from change and plan_to_100 moved, and what the data shows about why; if there is no last week, say this is "
              "the first report; if runs and runs_checked differ, say the difference is runs_no_answer runs with no AI answer), and 'actions' "
              f"(exactly {TOP_ACTIONS} short imperative sentences taken from top_open_recommendations, in that order; fewer if fewer exist).\n"
              'Answer with one JSON object only: {"summary": "...", "left": "...", "changed": "...", "actions": ["...", "..."]}')
    data = _call(cl, prompt, 1500)
    summary, left, changed = _clean(data.get("summary")), _clean(data.get("left")), _clean(data.get("changed"))
    actions = [_clean(a) for a in (data.get("actions") or []) if isinstance(a, str) and a.strip()][:TOP_ACTIONS]
    if not summary:
        return None, "The weekly narrative came back empty."
    text = summary + ("\n\n" + left if left else "") + ("\n\n" + changed if changed else "") + ("\n\nTop actions:\n" + "\n".join(f"- {a}" for a in actions) if actions else "")
    bad = check_numbers(text, facts)
    if bad:
        return None, "The weekly narrative was rejected: it used numbers that are not in the report (" + ", ".join(sorted(bad)[:5]) + ")."
    return {"text": text, "summary": summary, "left": left, "changed": changed, "actions": actions}, None


def write_pages(cl, pages: list[dict], paid: set | None = None) -> tuple[dict, list[str]]:
    """({url: text}, notes). paid, when given, gets the url of every page whose Claude answer came back
    (so was paid for), whether or not its text passed the checks. A failed call stops the rest and is noted."""
    out, notes, rejected = {}, [], 0
    for i in range(0, len(pages), PAGE_BATCH):
        chunk = pages[i:i + PAGE_BATCH]
        keyed = {str(j): p for j, p in enumerate(chunk)}
        prompt = ("Pages with open recommendations (JSON, keyed):\n" + json.dumps(keyed, default=str, ensure_ascii=False) + "\n\n"
                  f"For each key write {PAGE_SENTENCES[0]} to {PAGE_SENTENCES[1]} sentences for the site owner: what is holding this page "
                  "back and what to fix first. Use only these facts.\n"
                  'Answer with one JSON object only: {"<key>": "<text>", ...}')
        before = paid_cache.claude_calls()
        try:
            data = _call(cl, prompt, 3000)
        except Exception as e:  # noqa: BLE001 - keep the pages already written; the rest wait for a later job
            if paid is not None and paid_cache.claude_calls() > before:
                paid.update(p["url"] for p in chunk)
            notes.append(f"Some page summaries could not be written ({type(e).__name__}).")
            break
        if paid is not None:
            paid.update(p["url"] for p in chunk)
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
    now = paid_cache._now()
    ms = paid_cache.month_start(now)
    rv = ruleset.version()
    host = site.get("host") or ""
    wr = col("ve_weekly_reports")
    try:
        # Weekly narrative: once a month. A narrative already written this month is carried onto this week's report
        # with its own date and source week, so it is never shown as this week's.
        month_nar = None
        for w in wr.find({"site_id": site_id, "narrative.month_start": ms}).sort("week_start", 1):
            month_nar = w["narrative"]
            break
        own = (doc.get("narrative") or {})
        if month_nar:
            if own.get("created_at") != month_nar.get("created_at"):
                wr.update_one({"site_id": site_id, "week_start": doc["week_start"]}, {"$set": {"narrative": {**month_nar, "reused": True}}})
            res["weekly_cached"] = True
        elif paid_cache.get(site_id, "claude_narrative_weekly", "month"):
            res["notes"].append("This month's written summary was rejected by the checks; the next one is written with the monthly "
                                f"update on {paid_cache.next_month_start(now).date().isoformat()}.")
        else:
            facts = weekly_facts(site_id, doc)
            calls_before = paid_cache.claude_calls()
            try:
                nar, n = write_weekly(cl, facts)
            except Exception:
                # A paid answer that could not be read (bad JSON) is not paid for again this month.
                if paid_cache.claude_calls() > calls_before:
                    paid_cache.put(site_id, host, "claude_narrative_weekly", "month", inputs={"week_start": doc["week_start"]},
                                   status="empty", data={"note": "the answer could not be read"}, now=now)
                raise
            # The call was paid either way: a rejected narrative is recorded so it is not paid for again this month.
            paid_cache.put(site_id, host, "claude_narrative_weekly", "month", inputs={"week_start": doc["week_start"]},
                           status="ok" if nar else "empty", data={"note": n}, now=now)
            if nar:
                wr.update_one({"site_id": site_id, "week_start": doc["week_start"]}, {"$set": {"narrative": {
                    **nar, "input_hash": _hash(facts), "ruleset_version": rv, "model": config.COPY_MODEL, "created_at": now,
                    "month_start": ms, "source_week_start": doc["week_start"], "reused": False}}})
                res["weekly"] = True
            if n:
                res["notes"].append(n)
        # Page narratives: once per URL per month. A page whose recs change later in the month keeps its dated text.
        pages = page_facts(site_id)
        done = {d["url"] for d in col("ve_page_narratives").find({"site_id": site_id, "month_start": ms}, {"url": 1})}
        todo = [(p, _hash(p)) for p in pages if p["url"] not in done
                and not paid_cache.get(site_id, "claude_page_narrative", paid_cache.key_hash({"url": p["url"]}), now)]
        if done & {p["url"] for p in pages}:
            res["pages_cached"] = len(done & {p["url"] for p in pages})
        if todo:
            paid_urls: set = set()
            texts, pnotes = write_pages(cl, [p for p, _ in todo], paid_urls)
            res["notes"] += pnotes
            for p, ph in todo:
                if p["url"] in texts:
                    col("ve_page_narratives").update_one(
                        {"site_id": site_id, "url": p["url"], "month_start": ms},
                        {"$set": {"text": texts[p["url"]], "ruleset_version": rv, "created_at": now, "input_hash": ph,
                                  "model": config.COPY_MODEL, "week_start": doc["week_start"]}},
                        upsert=True)
                    res["pages"] += 1
                elif p["url"] in paid_urls:  # paid but rejected by the checks: not asked again this month
                    paid_cache.put(site_id, host, "claude_page_narrative", paid_cache.key_hash({"url": p["url"]}),
                                   inputs={"url": p["url"]}, status="empty", now=now)
    except Exception as e:  # noqa: BLE001 - credit out, rate limit, bad JSON: the report ships without words
        res["notes"].append(f"The written summary could not be written ({type(e).__name__}). The report is shown without it.")
    return res
