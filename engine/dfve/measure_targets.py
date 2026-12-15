"""Stage 07 Measure, the comparison layer on top of the weekly report (measure.py):
deltas, CTR within position buckets, per target output, the timeline and the
per change verdicts. Every value is read from stored data; when either side of a
comparison is missing the change is None and reason_if_null says why.

Deltas (ve_weekly_reports.deltas): {vs_last_week: [...], vs_baseline: [...]}, one
entry per headline metric:
    {metric, current, previous, change, change_pct, period_current, period_previous,
     cadence ("weekly" or "monthly"), better ("higher" or "lower"), reason_if_null}
change = current minus previous (rates stay 0 to 1, so 0.05 is 5 points);
change_pct = change / previous * 100, None when previous is 0.
  Weekly metrics (free data, pulled every week): seo_score, geo_score, gsc_clicks,
  gsc_impressions, gsc_ctr, gsc_avg_position, rank_avg, rank_top3, rank_top10.
  "vs last week" is the previous weekly report.
  Monthly metrics (paid AI runs, 3 passes a month): citation_rate, mention_rate,
  share_of_voice and sov.<engine>. Their "vs last week" compares the report's AI
  month with the month before it (the newest weekly report of that month), so the
  labels are months, never weeks.
  vs_baseline: the newest complete frozen baseline (ve_baselines) of the site.
  Search metrics compare with the first weekly report of the baseline month
  (an incomplete baseline is used for them, and says so); AI rates compare with
  the baseline's per engine counts, share of voice with the newest weekly report
  of the baseline month. An incomplete baseline gives no AI delta. A baseline carried
  to newer prompt or keyword sets (ENG-09) compares AI rates on the shared prompts
  on both sides: those rows carry basis "shared_prompts" and prompts_shared.

CTR buckets (ve_weekly_reports.ctr_buckets): Search Console queries and pages are
put in a bucket by average position: 1 (under 1.5), 2 (under 2.5), 3 (under 3.5),
4-5 (under 5.5), 6-10 (under 10.5), 11-20 (under 20.5), 21+. CTR is compared only
for rows that sit in the same bucket on both sides; a row that changed bucket is
listed as "moved from X to Y" and never counted as a CTR change.

Per target (ve_target_metrics, one doc per week per target of the newest ve_targets
batch): Search Console with its position bucket, rank checker rank, Bing rank
(monthly), AI citations and mentions of the month (k of n per engine), AI referral
sessions, GA4 key events of the target page (key_events, PDF-04), CTR vs last week (same bucket only, ctr_vs_last_week) and deltas vs the
baseline (deltas_vs_baseline, CTR again same bucket only).

Timeline: stored on each weekly report (timeline, the last 26 weeks), rebuilt every
week from immutable records (weekly reports, AI passes, applied and rolled back
changes from the app's ve_changes, frozen baselines, ruleset changes). Stored
rather than built on read because the app and the PDF read one weekly report doc,
and the PDF is a record of what that week's report said.

Verdicts (ve_weekly_reports.change_verdicts): see verdict_for.

The 4 weekly runs rule (spec p.7, "judge a change on at least 4 weekly runs, not one"):
  change_verdicts   per applied change, "too early (k of 4 weeks)" until 4 weekly reports came in after it.
  target judgement  per target (ve_target_metrics.judgement, target_judgement): search side vs the baseline only
                    after 4 weekly reports after the baseline month, AI side after a full month of AI passes after it;
                    each target also carries the applied and rolled back changes on its page (changes, newest first).
  headline deltas   deltas.baseline_judgement {weeks_after_baseline, too_early, label}.
Every comparison carries CORRELATION_NOTE: a delta is correlation, not proof that a change caused it."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from . import llm_runs
from .db import col

CORRELATION_NOTE = "This is correlation, not proof that the change caused it."
TIMELINE_WEEKS = 26
VERDICT_WEEKS = 4  # weekly reports needed after a change before search metrics are judged
VERDICT_MONTHS = 1  # full months of AI passes needed after a change before AI metrics are judged
# Noise thresholds for verdicts: a metric moves only when the post change mean beats
# the pre change mean by at least this much.
NOISE = {
    "gsc_clicks": {"abs": 5, "rel": 0.20},       # at least 5 clicks and 20 percent
    "gsc_ctr": {"abs": 0.01, "rel": 0.20},       # at least 1 point and 20 percent, same bucket only
    "gsc_position": {"abs": 1.0},                # one position (lower is better)
    "rank": {"abs": 2.0},                        # two positions (lower is better)
    "citation_rate": {"abs": 0.15},              # 15 points of the month's cited runs
    "mention_rate": {"abs": 0.15},
}
VERDICT_METHOD = ("Search: Search Console is a rolling 28 day window, so the mean of up to 4 weekly reports before the week of the "
                  "change is set against the window of the 4th weekly report after it (the first one that is almost all after the "
                  "change); the rank checker rank uses the mean of the first 4 weekly reports after it. AI: the full month before the change month against the first full month after it. A metric "
                  "counts as better or worse only past its noise threshold (clicks: 5 and 20 percent; CTR: 1 point and 20 percent, "
                  "same position bucket only; Search Console position: 1; rank checker rank: 2; citation and mention rate: 15 points). "
                  "improved = at least one metric better and none worse; worse = at least one worse and none better; anything else "
                  "is no clear change.")
AI_REFERRAL_NOTE = ("The GA4 pull does not store sessions by landing page and source yet (ve_ga4_snapshots.ai_landing_pages), "
                    "so AI referral sessions per page are not known.")
BUCKETS = [(1.5, "1"), (2.5, "2"), (3.5, "3"), (5.5, "4-5"), (10.5, "6-10"), (20.5, "11-20")]
BUCKET_ORDER = ["1", "2", "3", "4-5", "6-10", "11-20", "21+"]
BUCKET_METHOD = ("Rows are bucketed by Search Console average position: 1 (under 1.5), 2 (under 2.5), 3 (under 3.5), 4-5 (under 5.5), "
                 "6-10 (under 10.5), 11-20 (under 20.5), 21+. CTR is compared only for rows in the same bucket on both sides; "
                 "a row that changed bucket is reported as moved, not as a CTR change.")

WEEKLY = [("seo_score", "higher"), ("geo_score", "higher"), ("gsc_clicks", "higher"), ("gsc_impressions", "higher"),
          ("gsc_ctr", "higher"), ("gsc_avg_position", "lower"), ("rank_avg", "lower"), ("rank_top3", "higher"), ("rank_top10", "higher")]
MONTHLY = [("citation_rate", "higher"), ("mention_rate", "higher"), ("share_of_voice", "higher")]


def _aware(d):
    return d if d is None or d.tzinfo else d.replace(tzinfo=timezone.utc)


def _norm(u: str | None) -> str:
    from .analyze import _norm as n
    return n(u or "")


def _path(u: str | None) -> str:
    p = urlsplit(u or "").path if "://" in (u or "") else (u or "").split("?")[0].split("#")[0]
    return (p.rstrip("/") or "/").lower()


def _wk(d) -> str | None:
    return f"week of {str(d)[:10]}" if d else None


def get_metric(doc: dict | None, metric: str):
    if not doc:
        return None
    if metric.startswith("sov."):
        return ((doc.get("sov_by_engine") or {}).get(metric[4:]) or {}).get("sov")
    if metric.startswith("rank_"):
        rs = doc.get("rank_summary") or {}
        return {"rank_avg": rs.get("avg_rank"), "rank_top3": rs.get("top3"), "rank_top10": rs.get("top10")}[metric]
    return doc.get(metric)


def delta(metric: str, cur, prev, period_current, period_previous, *, better="higher", cadence="weekly", reason=None) -> dict:
    d = {"metric": metric, "current": cur, "previous": prev, "change": None, "change_pct": None, "period_current": period_current,
         "period_previous": period_previous, "cadence": cadence, "better": better, "reason_if_null": None}
    if reason:
        d["reason_if_null"] = reason
    elif cur is None:
        d["reason_if_null"] = f"no {metric} value for {period_current or 'this period'}"
    elif prev is None:
        d["reason_if_null"] = f"no {metric} value for {period_previous or 'the earlier period'}"
    else:
        d["change"] = round(cur - prev, 4)
        d["change_pct"] = round((cur - prev) / prev * 100, 1) if prev else None
    return d


# ---------------- headline deltas ----------------

def _ai_month(doc: dict | None):
    return _aware(((doc or {}).get("ai_period") or {}).get("month_start")) if (doc or {}).get("runs") else None


def _newest_report_of_month(site_id: str, m, before_ws=None) -> dict | None:
    q = {"site_id": site_id, "ai_period.month_start": m, "runs": {"$gt": 0}}
    if before_ws is not None:
        q["week_start"] = {"$lt": before_ws}
    return col("ve_weekly_reports").find_one(q, sort=[("week_start", -1)])


def _engines(doc: dict | None, *others) -> list[str]:
    es = set((doc or {}).get("sov_by_engine") or {})
    for o in others:
        es |= set((o or {}).get("sov_by_engine") or {})
    return sorted(es)


def baseline_for(site_id: str) -> dict | None:
    b = col("ve_baselines").find_one({"site_id": site_id, "complete": True}, sort=[("created_at", -1)])
    return b or col("ve_baselines").find_one({"site_id": site_id}, sort=[("created_at", -1)])


def baseline_report(site_id: str, b: dict | None) -> dict | None:
    """The first weekly report of the baseline month (the search side of the baseline)."""
    if not b:
        return None
    start = _aware(b.get("month_start")) or llm_runs.week_start(_aware(b.get("created_at")))
    # Only a report of the baseline month itself; a later report would compare the site with itself.
    return col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": {"$gte": llm_runs.week_start(start),
                                                                                 "$lt": llm_runs.next_month_start(start)}},
                                             sort=[("week_start", 1)])


def _carried_pids(b: dict | None) -> set | None:
    """The baseline prompts still in the current prompt set when the baseline was carried to newer
    versions (target.freeze_baseline, ENG-09); None when it was not carried."""
    c = (b or {}).get("carried") or {}
    return set(c["prompt_ids"]) if c.get("prompt_ids") is not None else None


def _baseline_ai(b: dict) -> dict:
    pids = _carried_pids(b)
    if pids is not None:  # carried: rates on the prompts both sets share
        rows = [p for p in b.get("per_prompt") or [] if p.get("prompt_id") in pids]
        ans = sum(p.get("answered") or 0 for p in rows)
        return {"citation_rate": round(sum(p.get("cited_runs") or 0 for p in rows) / ans, 4) if ans else None,
                "mention_rate": round(sum(p.get("mentioned_runs") or 0 for p in rows) / ans, 4) if ans else None}
    pe = b.get("per_engine") or {}
    ans = sum(e.get("answered") or 0 for e in pe.values())
    return {"citation_rate": round(sum(e.get("cited") or 0 for e in pe.values()) / ans, 4) if ans else None,
            "mention_rate": round(sum(e.get("mentioned") or 0 for e in pe.values()) / ans, 4) if ans else None}


def _current_ai_shared(site_id: str, doc: dict, pids: set) -> dict:
    """The current side of the AI rates on the shared prompts only (ENG-09, carried baseline): the report's per_prompt
    rows whose prompt (ve_prompts.prompt_id, else its _id, else the prompt text) is in pids.
    {citation_rate, mention_rate, prompts_shared, prompts_shared_measured, answered}."""
    by_oid, by_text, _ = _prompt_maps(site_id, {doc.get("prompt_set_version")})
    by_str = {str(k): v for k, v in by_oid.items()}

    def pid(row):  # per_prompt rows hold str(ve_prompts._id); the baseline holds ve_prompts.prompt_id or str(_id)
        raw = None if row.get("prompt_id") is None else str(row["prompt_id"])
        return by_str.get(raw) or by_text.get((row.get("prompt") or "").lower()) or raw
    rows = [(pid(p), p) for p in doc.get("per_prompt") or []]
    rows = [(k, p) for k, p in rows if k in pids]
    ans = sum(p.get("runs") or 0 for _, p in rows)
    return {"citation_rate": round(sum(p.get("cited_runs") or 0 for _, p in rows) / ans, 4) if ans else None,
            "mention_rate": round(sum(p.get("mentioned_runs") or 0 for _, p in rows) / ans, 4) if ans else None,
            "prompts_shared": len(pids), "prompts_shared_measured": len({k for k, p in rows if p.get("runs")}), "answered": ans}


def _version_flag(b: dict, doc: dict) -> dict:
    """{version_changed, carried, version_note}: whether the report's prompt set differs from the
    baseline's (ENG-09), and on what share the comparison is made."""
    c = b.get("carried") or {}
    cur_ps = doc.get("prompt_set_version")
    changed = bool(c) or (cur_ps is not None and b.get("prompt_set_version") is not None and cur_ps != b.get("prompt_set_version"))
    note = None
    if c:
        note = (f"The keyword or prompt set changed since the baseline (now keyword set {c.get('keyword_set_version')}, prompt set "
                f"{c.get('prompt_set_version')}). AI rates vs the baseline use, on both sides, the {c.get('prompts_common')} of {c.get('prompts_baseline')} "
                f"baseline prompts still tracked; {c.get('keywords_common')} of {c.get('keywords_baseline')} baseline keywords are still tracked.")
    elif changed:
        note = "The prompt set changed since the baseline, so the comparison mixes different prompts."
    return {"version_changed": changed, "carried": {k: v for k, v in c.items() if k not in ("prompt_ids", "keywords")} or None,
            "version_note": note}


SCORES = ("seo_score", "geo_score")


def score_method(doc: dict | None) -> str:
    """The score method of a weekly report. Reports made before opt-2 carry none: their scores mixed in rankings
    and AI citations ("outcome-1")."""
    return (doc or {}).get("score_method") or "outcome-1"


def _method_reason(m: str, doc: dict, other: dict | None) -> str | None:
    if m in SCORES and other is not None and score_method(doc) != score_method(other):
        return (f"the score method changed ({score_method(other)} to {score_method(doc)}): the scores no longer include "
                "rankings and AI citations, so they are not compared")
    return None


def headline_deltas(site_id: str, doc: dict) -> dict:
    ws = doc["week_start"]
    prev = col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": {"$lt": ws}}, sort=[("week_start", -1)])
    last, base = [], []
    # weekly metrics vs last week
    for m, better in WEEKLY:
        if not prev:
            last.append(delta(m, get_metric(doc, m), None, _wk(ws), None, better=better, reason="no weekly report before this one"))
        else:
            last.append(delta(m, get_metric(doc, m), get_metric(prev, m), _wk(ws), _wk(prev["week_start"]), better=better,
                              reason=_method_reason(m, doc, prev)))
    # monthly metrics: this AI month vs the month before
    am = _ai_month(doc)
    cur_label = (doc.get("ai_period") or {}).get("period")
    pm = llm_runs.month_start(am - timedelta(days=1)) if am else None
    prev_m = _newest_report_of_month(site_id, pm, ws) if pm else None
    for m, better in MONTHLY + [(f"sov.{e}", "higher") for e in _engines(doc, prev_m)]:
        if not am:
            last.append(delta(m, None, None, cur_label, None, better=better, cadence="monthly", reason="no AI answer runs this month or last month"))
        elif not prev_m:
            last.append(delta(m, get_metric(doc, m), None, cur_label, llm_runs.month_label(pm), better=better, cadence="monthly",
                              reason=f"no weekly report holds AI runs for {llm_runs.month_label(pm)}"))
        else:
            last.append(delta(m, get_metric(doc, m), get_metric(prev_m, m), cur_label, llm_runs.month_label(pm), better=better, cadence="monthly"))

    b = baseline_for(site_id)
    brep = baseline_report(site_id, b)
    for m, better in WEEKLY:
        if not b:
            base.append(delta(m, get_metric(doc, m), None, _wk(ws), None, better=better, reason="no baseline has been frozen yet"))
        elif not brep:
            base.append(delta(m, get_metric(doc, m), None, _wk(ws), None, better=better, reason="no weekly report in the baseline month"))
        else:
            label = f"baseline, {_wk(brep['week_start'])}" + ("" if b.get("complete") else " (baseline month not complete)")
            base.append(delta(m, get_metric(doc, m), get_metric(brep, m), _wk(ws), label, better=better, reason=_method_reason(m, doc, brep)))
    bm = _aware((b or {}).get("month_start"))
    brep_ai = _newest_report_of_month(site_id, bm) if bm else None
    bai = _baseline_ai(b) if b and b.get("complete") else {}
    # Carried baseline: both sides of the AI rates use only the prompts the two sets share (ENG-09).
    shared_pids = _carried_pids(b) if b and b.get("complete") else None
    cur_shared = _current_ai_shared(site_id, doc, shared_pids) if shared_pids is not None and am else None
    for m, better in MONTHLY + [(f"sov.{e}", "higher") for e in _engines(doc, brep_ai)]:
        label = f"baseline, {llm_runs.month_label(bm)}" if bm else None
        if not b:
            reason = "no baseline has been frozen yet"
        elif not b.get("complete"):
            reason = "the baseline month does not have all its AI runs yet"
        elif not am:
            reason = "no AI answer runs this month or last month"
        else:
            reason = None
        if reason:
            base.append(delta(m, get_metric(doc, m), None, cur_label, label, better=better, cadence="monthly", reason=reason))
            continue
        prev_v = bai.get(m) if m in bai else get_metric(brep_ai, m)
        shared = cur_shared is not None and m in bai
        cur_v = cur_shared[m] if shared else get_metric(doc, m)
        if prev_v is not None:
            r = None if not (shared and cur_v is None) else "no answered AI run this month on the prompts shared with the baseline"
        elif m in bai:
            r = "the baseline month has no answered AI run"
        elif not brep_ai:
            r = f"no weekly report holds share of voice for {llm_runs.month_label(bm)}"
        else:
            r = f"no {m} value for {label}"
        row = delta(m, cur_v, prev_v, cur_label, label, better=better, cadence="monthly", reason=r)
        if shared:
            row.update(basis="shared_prompts", prompts_shared=cur_shared["prompts_shared"],
                       prompts_shared_measured=cur_shared["prompts_shared_measured"], all_prompts_value=get_metric(doc, m))
        base.append(row)
    # The 4 weekly runs rule (spec p.7) on the headline: deltas vs the baseline are shown every week, but a reading
    # of them is only fair after 4 weekly reports after the baseline month.
    after = baseline_after(b)
    k = col("ve_weekly_reports").count_documents({"site_id": site_id, "week_start": {"$gte": after, "$lte": ws}}) if after is not None else 0
    if after is not None and _aware(ws) >= after and not col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": ws}, {"_id": 1}):
        k += 1  # this week's report is being written
    judged = {"weeks_after_baseline": k, "weeks_needed": VERDICT_WEEKS, "too_early": k < VERDICT_WEEKS,
              "label": (None if not b else f"too early ({k} of {VERDICT_WEEKS} weeks)" if k < VERDICT_WEEKS
                        else f"{k} weekly reports after the baseline month, enough to read the change")}
    return {"vs_last_week": last, "vs_baseline": base, "baseline_judgement": judged, "note": CORRELATION_NOTE,
            "baseline": {"baseline_id": str(b["_id"]), "complete": bool(b.get("complete")), "period": b.get("period"),
                         "keyword_set_version": b.get("keyword_set_version"), "prompt_set_version": b.get("prompt_set_version"),
                         "search_week": brep["week_start"] if brep else None, **_version_flag(b, doc)} if b else None,
            "method": ("change = current minus previous; rates are 0 to 1 (0.05 = 5 points). AI metrics are monthly, so their "
                       "\"vs last week\" compares this AI month with the month before.")}


# ---------------- CTR within position buckets ----------------

def bucket(pos) -> str | None:
    if not isinstance(pos, (int, float)) or pos <= 0:
        return None
    return next((b for lim, b in BUCKETS if pos < lim), "21+")


def _rows(snap: dict | None, kind: str) -> dict:
    if kind == "queries":
        return {(q.get("query") or "").strip().lower(): q for q in (snap or {}).get("top_queries") or [] if q.get("query")}
    return {_norm(p.get("page")): p for p in (snap or {}).get("top_pages") or [] if p.get("page")}


def _ctr(clicks, imp):
    return round(clicks / imp, 4) if imp else None


def compare_buckets(cur: dict, prev: dict, label_cur, label_prev) -> dict:
    agg, moved, new = {}, [], 0
    for k, r in cur.items():
        p = prev.get(k)
        bc = bucket(r.get("position"))
        if not p:
            new += 1
            continue
        bp = bucket(p.get("position"))
        if bc is None or bp is None:
            continue
        if bc != bp:
            moved.append({"key": k, "from": bp, "to": bc, "label": f"moved from {bp} to {bc}", "impressions": r.get("impressions") or 0})
            continue
        a = agg.setdefault(bc, {"bucket": bc, "rows": 0, "clicks_current": 0, "impressions_current": 0, "clicks_previous": 0, "impressions_previous": 0})
        a["rows"] += 1
        a["clicks_current"] += r.get("clicks") or 0
        a["impressions_current"] += r.get("impressions") or 0
        a["clicks_previous"] += p.get("clicks") or 0
        a["impressions_previous"] += p.get("impressions") or 0
    out = []
    for b in BUCKET_ORDER:
        if b in agg:
            a = agg[b]
            a["ctr_current"], a["ctr_previous"] = _ctr(a["clicks_current"], a["impressions_current"]), _ctr(a["clicks_previous"], a["impressions_previous"])
            a["change"] = round(a["ctr_current"] - a["ctr_previous"], 4) if a["ctr_current"] is not None and a["ctr_previous"] is not None else None
            out.append(a)
    moved.sort(key=lambda x: -x["impressions"])
    return {"period_current": label_cur, "period_previous": label_prev, "buckets": out, "moved": moved[:100], "moved_count": len(moved),
            "new_rows": new, "gone_rows": sum(1 for k in prev if k not in cur), "reason_if_null": None}


def _snap(_id):
    return col("ve_gsc_snapshots").find_one({"_id": _id}) if _id else None


def gsc_snapshot_for_week(site_id: str, report: dict | None) -> dict | None:
    """The Search Console snapshot a weekly report used: its stored id, else (older reports) the newest
    good snapshot created before the end of that week."""
    if not report:
        return None
    if report.get("gsc_snapshot_id"):
        return _snap(report["gsc_snapshot_id"])
    end = report["week_start"] + timedelta(days=7)
    return col("ve_gsc_snapshots").find_one({"site_id": site_id, "status": "ok", "created_at": {"$lt": end}}, sort=[("created_at", -1)])


def ctr_buckets(site_id: str, doc: dict, gsc: dict | None) -> dict:
    out = {"method": BUCKET_METHOD}
    prev = col("ve_weekly_reports").find_one({"site_id": site_id, "week_start": {"$lt": doc["week_start"]}}, sort=[("week_start", -1)])
    psnap = gsc_snapshot_for_week(site_id, prev)
    b = baseline_for(site_id)
    bsnap = _snap((b or {}).get("gsc_snapshot_id"))
    for kind in ("queries", "pages"):
        sides = {}
        for name, other, why in (("vs_last_week", psnap, "no Search Console snapshot for last week" if prev else "no weekly report before this one"),
                                 ("vs_baseline", bsnap, "the baseline has no Search Console snapshot" if b else "no baseline has been frozen yet")):
            if not gsc:
                sides[name] = {"buckets": [], "reason_if_null": "no Search Console data this week"}
            elif not other:
                sides[name] = {"buckets": [], "reason_if_null": why}
            elif other["_id"] == gsc["_id"]:
                sides[name] = {"buckets": [], "reason_if_null": "no new Search Console pull since then, so the two sides are the same data"}
            else:
                sides[name] = compare_buckets(_rows(gsc, kind), _rows(other, kind), str(gsc.get("created_at"))[:10], str(other.get("created_at"))[:10])
        out[kind] = sides
    return out


# ---------------- per target ----------------

def latest_targets(site_id: str) -> list[dict]:
    t = col("ve_targets").find_one({"site_id": site_id}, sort=[("created_at", -1)])
    return list(col("ve_targets").find({"site_id": site_id, "run_id": t["run_id"]})) if t else []


def _prompt_maps(site_id: str, versions: set) -> tuple[dict, dict, dict]:
    by_oid, by_text, src = {}, {}, {}
    for p in col("ve_prompts").find({"site_id": site_id, "prompt_set_version": {"$in": sorted(v for v in versions if v is not None)}},
                                    {"prompt": 1, "prompt_id": 1, "source_query": 1, "parent_source_query": 1}):
        pid = p.get("prompt_id") or str(p["_id"])
        by_oid[p["_id"]] = pid
        by_text[(p.get("prompt") or "").lower()] = pid
        sq = (p.get("source_query") or p.get("parent_source_query") or "").strip().lower()
        if sq:
            src.setdefault(sq, set()).add(pid)
    return by_oid, by_text, src


def _ai_counts(runs: list[dict], pids: set) -> dict | None:
    if not pids:
        return None
    eng, tot = {}, {"runs": 0, "cited_runs": 0, "mentioned_runs": 0}
    for r in runs:
        if r.get("_pid") not in pids or r.get("has_answer") is False:
            continue
        e = eng.setdefault(r["engine"], {"runs": 0, "cited_runs": 0, "mentioned_runs": 0})
        for x in (e, tot):
            x["runs"] += 1
            x["cited_runs"] += bool(r.get("cited"))
            x["mentioned_runs"] += bool(r.get("mentioned"))
    for x in list(eng.values()) + [tot]:
        x["cited_label"] = f"{x['cited_runs']} of {x['runs']}" if x["runs"] else None
        x["mentioned_label"] = f"{x['mentioned_runs']} of {x['runs']}" if x["runs"] else None
        x["citation_rate"] = round(x["cited_runs"] / x["runs"], 4) if x["runs"] else None
        x["mention_rate"] = round(x["mentioned_runs"] / x["runs"], 4) if x["runs"] else None
    return {"per_engine": eng, **tot}


def _baseline_ai_counts(b: dict | None, pids: set) -> dict | None:
    if not b or not b.get("complete") or not pids:
        return None
    rows = [p for p in b.get("per_prompt") or [] if p.get("prompt_id") in pids]
    ans = sum(p.get("answered") or 0 for p in rows)
    if not ans:
        return None
    return {"citation_rate": round(sum(p.get("cited_runs") or 0 for p in rows) / ans, 4),
            "mention_rate": round(sum(p.get("mentioned_runs") or 0 for p in rows) / ans, 4)}


def _gsc_row(row: dict | None, scope: str) -> dict | None:
    if not row:
        return None
    imp, clicks = row.get("impressions"), row.get("clicks")
    return {"scope": scope, "clicks": clicks, "impressions": imp, "ctr": _ctr(clicks or 0, imp) if imp else None,
            "position": row.get("position"), "bucket": bucket(row.get("position"))}


def _latest_rank(site_id: str, keyword: str, loc) -> dict | None:
    q = {"site_id": site_id, "keyword": keyword, "source": "itzfizz_rank_checker"}
    c = col("ve_rank_checks").find_one({**q, "location": loc}, sort=[("checked_at", -1)]) if loc is not None else None
    c = c or col("ve_rank_checks").find_one(q, sort=[("checked_at", -1)])
    if not c:
        return None
    return {"rank": c.get("rank"), "url": c.get("url"), "checked_at": c.get("checked_at"), "source": "rank_checker", "error": c.get("error")}


def _bing(site_id: str, keyword: str, loc) -> dict | None:
    q = {"site_id": site_id, "keyword": keyword}
    b = col("ve_bing_ranks").find_one({**q, "location": loc}, sort=[("month_start", -1)]) if loc is not None else None
    b = b or col("ve_bing_ranks").find_one(q, sort=[("month_start", -1)])
    if not b:
        return None
    return {"rank": b.get("rank"), "url": b.get("url"), "month": llm_runs.month_label(_aware(b.get("month_start"))), "error": b.get("error"),
            "source": "bing_serp", "monthly": True}


def _ai_referrals(ga4: dict | None, url: str | None) -> tuple[int | None, str | None]:
    if not ga4:
        return None, "GA4 is not connected or has no data"
    if not url:
        return None, "the target has no page yet"
    rows = ga4.get("ai_landing_pages")
    if rows is None:
        return None, AI_REFERRAL_NOTE
    path = _path(url)
    return sum(r.get("sessions") or 0 for r in rows if _path(r.get("page")) == path), None


def _key_events(ga4: dict | None, url: str | None) -> tuple[int | None, str | None]:
    """GA4 key events of the target page (ga4.landing_pages[].key_events, matched by path like _ai_referrals)."""
    if not ga4:
        return None, "GA4 is not connected or has no data"
    if not url:
        return None, "the target has no page yet"
    path = _path(url)
    rows = [r for r in ga4.get("landing_pages") or [] if _path(r.get("page")) == path]
    if not rows:
        return None, "GA4 has no landing page row for this page in its window"
    vals = [r.get("key_events") for r in rows if isinstance(r.get("key_events"), (int, float))]
    if not vals:
        return None, "the GA4 pull did not store key events for this page"
    return sum(vals), None


def target_metrics(site: dict, doc: dict, runs: list[dict], gsc: dict | None, ga4: dict | None) -> dict:
    """Write ve_target_metrics for this week, one doc per target of the newest batch."""
    site_id, ws = site["site_id"], doc["week_start"]
    targets = latest_targets(site_id)
    if not targets:
        return {"targets": 0, "note": "no targets yet"}
    by_oid, by_text, src = _prompt_maps(site_id, {t.get("prompt_set_version") for t in targets} | {doc.get("prompt_set_version")})
    for r in runs:
        r["_pid"] = by_oid.get(r.get("prompt_id")) or by_text.get((r.get("prompt") or "").lower())
    gq, gp = _rows(gsc, "queries"), _rows(gsc, "pages")
    kw = col("ve_keyword_sets").find_one({"site_id": site_id}, sort=[("version", -1)])
    main = ((kw or {}).get("locations") or [None])[0]
    b = baseline_for(site_id)
    bkw = {(r.get("keyword"), r.get("location")): r for r in (b or {}).get("per_keyword") or []}
    ai_period = {k: (doc.get("ai_period") or {}).get(k) for k in ("month_start", "period", "passes_done", "runs_planned", "runs_complete")}
    run_id = targets[0]["run_id"]
    tm = col("ve_target_metrics")
    last = tm.find_one({"site_id": site_id, "week_start": {"$lt": ws}}, {"week_start": 1}, sort=[("week_start", -1)])
    prev_tm = {(d["kind"], d["key"], d.get("location")): d for d in tm.find({"site_id": site_id, "week_start": last["week_start"]},
                                                                           {"kind": 1, "key": 1, "location": 1, "gsc": 1, "week_start": 1})} if last else {}
    # Weeks after the baseline month per target (the 4 weekly runs rule) and the changes on each target page.
    after = baseline_after(b)
    hist: dict = {}
    if after is not None:
        for h in tm.find({"site_id": site_id, "week_start": {"$gte": after, "$lt": ws}},
                         {"kind": 1, "key": 1, "location": 1, "rank": 1, "gsc": 1, "week_start": 1}).sort("week_start", 1):
            hist.setdefault((h["kind"], h["key"], h.get("location")), []).append(h)
    chg = _changes_by_url(site_id, ws - timedelta(weeks=TIMELINE_WEEKS))
    n = 0
    for t in targets:
        kind, key, loc, url = t["kind"], t["key"], t.get("location"), t.get("target_url")
        reasons = {}
        if kind == "keyword":
            gsc_m = _gsc_row(gq.get(key), "query") if loc in (None, main) else None
            if not gsc_m:
                reasons["gsc"] = ("no Search Console data this week" if not gsc else
                                  "Search Console is site wide, so only the main location is measured" if loc not in (None, main) else
                                  "Search Console shows no impressions for this query")
            rank = _latest_rank(site_id, key, loc)
            if not rank:
                reasons["rank"] = "the rank checker has not checked this keyword yet"
            bing = _bing(site_id, key, loc)
            if not bing:
                reasons["bing_rank"] = "no monthly Bing rank for this keyword"
            pids = src.get(key) or set()
            if not pids:
                reasons["citations"] = "no prompt of the set comes from this keyword"
        else:
            gsc_m = _gsc_row(gp.get(_norm(url)), "page") if url else None
            if not gsc_m:
                reasons["gsc"] = "the prompt has no target page yet" if not url else ("no Search Console data this week" if not gsc else "Search Console shows no impressions for this page")
            rank, bing = None, None
            reasons["rank"] = reasons["bing_rank"] = "prompts have no Google or Bing rank"
            pids = {key}
        ai = _ai_counts(runs, pids)
        if pids and (ai is None or not ai["runs"]):
            reasons["citations"] = "no answered AI run for this target in the report's AI month"
        refs, rr = _ai_referrals(ga4, url)
        if rr:
            reasons["ai_referral_sessions"] = rr
        kev, kr = _key_events(ga4, url)
        if kr:
            reasons["key_events"] = kr
        # deltas vs the baseline
        dl = []
        blabel = f"baseline, {b.get('period')}" if b else None
        if kind == "keyword":
            br = bkw.get((key, loc))
            nob = "no baseline has been frozen yet" if not b else ("the baseline has no row for this keyword" if not br else None)
            cur_rank = (rank or {}).get("rank")
            if nob:
                rr_ = nob
            elif br.get("rank_source") != "rank_checker":
                rr_ = f"the baseline rank came from {br.get('rank_source') or 'nowhere'}, not the rank checker, so they do not compare"
            elif not rank:
                rr_ = "no rank checker result this week"
            else:
                rr_ = None
            dl.append(delta("rank", cur_rank, (br or {}).get("rank"), _wk(ws), blabel, better="lower", reason=rr_))
            for m, f, better in (("gsc_clicks", "clicks", "higher"), ("gsc_impressions", "impressions", "higher"), ("gsc_position", "position", "lower")):
                dl.append(delta(m, (gsc_m or {}).get(f), (br or {}).get(m), _wk(ws), blabel, better=better, reason=nob))
            bb, cb = bucket((br or {}).get("gsc_position")), (gsc_m or {}).get("bucket")
            ctr_r = nob or (f"moved from {bb} to {cb}" if bb and cb and bb != cb else None)
            dl.append({**delta("gsc_ctr", (gsc_m or {}).get("ctr"), (br or {}).get("gsc_ctr"), _wk(ws), blabel, reason=ctr_r), "bucket": cb,
                       "bucket_previous": bb, "moved": bool(bb and cb and bb != cb)})
        bai = _baseline_ai_counts(b, pids)
        for m in ("citation_rate", "mention_rate"):
            reason = ("no baseline has been frozen yet" if not b else "the baseline month does not have all its AI runs yet" if not b.get("complete")
                      else "no prompt for this target" if not pids else "the baseline has no answered run for this target" if not bai else None)
            dl.append(delta(m, (ai or {}).get(m), (bai or {}).get(m), ai_period.get("period"), blabel, cadence="monthly", reason=reason))
        page_changes = chg.get(_norm(url), []) if url else []
        last_applied = next((c["at"] for c in page_changes if c["action"] == "applied"), None)
        judgement = target_judgement(b, kind, bkw.get((key, loc)) if kind == "keyword" else None, hist.get((kind, key, loc), []),
                                     {"rank": rank, "gsc": gsc_m}, ai_period, dl, last_applied, ws)
        out = {"site_id": site_id, "week_start": ws, "kind": kind, "key": key, "location": loc, "text": t.get("text"), "target_url": url,
               "judgement": judgement, "changes": page_changes[:10], "changes_count": len(page_changes), "note": CORRELATION_NOTE,
               "ctr_vs_last_week": ctr_vs(gsc_m, prev_tm.get((kind, key, loc)), _wk(ws), _wk(last["week_start"]) if last else None),
               "action": t.get("action"), "target_run_id": run_id, "ai_period": ai_period,
               "citations": {"per_engine": {e: {k: v[k] for k in ("runs", "cited_runs", "cited_label", "citation_rate")} for e, v in ai["per_engine"].items()},
                             "runs": ai["runs"], "cited_runs": ai["cited_runs"], "cited_label": ai["cited_label"], "citation_rate": ai["citation_rate"]} if ai else None,
               "mentions": {"per_engine": {e: {k: v[k] for k in ("runs", "mentioned_runs", "mentioned_label", "mention_rate")} for e, v in ai["per_engine"].items()},
                            "runs": ai["runs"], "mentioned_runs": ai["mentioned_runs"], "mentioned_label": ai["mentioned_label"], "mention_rate": ai["mention_rate"]} if ai else None,
               "prompt_ids": sorted(pids), "rank": rank, "bing_rank": bing, "gsc": gsc_m, "ai_referral_sessions": refs, "key_events": kev,
               "deltas_vs_baseline": dl, "reasons_if_null": reasons, "created_at": llm_runs._now()}
        tm.update_one({"site_id": site_id, "week_start": ws, "kind": kind, "key": key, "location": loc}, {"$set": out}, upsert=True)
        n += 1
    # A rerun in the same week with a new target batch replaces this week's docs.
    tm.delete_many({"site_id": site_id, "week_start": ws, "target_run_id": {"$ne": run_id}})
    for r in runs:
        r.pop("_pid", None)
    return {"targets": n, "target_run_id": str(run_id)}


TARGET_JUDGE_METHOD = (
    "Each target is judged against the frozen baseline only after at least 4 weekly reports after the baseline month "
    "(before that it is too early). Search: the rank checker rank is the mean of the last 4 weekly ranks; Search Console "
    "clicks, position and CTR use this week's 28 day window; CTR is compared only when the position bucket is the same "
    "on both sides. AI: the citation and mention rate of a full month of AI passes after the baseline month. "
    "The noise thresholds are the same as for the change verdicts.")


def baseline_after(b: dict | None):
    """The first week that counts as after the baseline: the start of the month after the baseline month."""
    if not b:
        return None
    m = _aware(b.get("month_start")) or llm_runs.month_start(_aware(b.get("created_at")))
    return llm_runs.next_month_start(m) if m else None


def _judge_or_null(metric, pre, post, better, reason=None):
    if reason:
        return {"metric": metric, "before": pre, "after": post, "change": None, "direction": None, "reason_if_null": reason}
    return judge(metric, pre, post, better)


def target_judgement(b: dict | None, kind: str, br: dict | None, history: list[dict], cur: dict, ai_period: dict,
                     deltas: list[dict], last_change_at=None, ws=None) -> dict:
    """Per target verdict vs the baseline (spec p.7: judge a change on at least 4 weekly runs, not one).
    history: this target's ve_target_metrics docs of earlier weeks after the baseline month, oldest first.
    cur: this week's values {rank, gsc}. Returns {search, ai, weeks_since_last_change, note, method}."""
    after = baseline_after(b)
    k = len(history) + (1 if b and ws is not None and after is not None and _aware(ws) >= after else 0)
    s = {"weeks_after": min(k, VERDICT_WEEKS), "weeks_needed": VERDICT_WEEKS, "verdict": None, "metrics": [], "reason_if_null": None}
    if not b:
        s["reason_if_null"] = "no baseline has been frozen yet"
    elif kind != "keyword":
        s["reason_if_null"] = "the baseline holds Search Console and rank rows for keywords only, so a prompt is judged on AI answers"
    elif not br:
        s["reason_if_null"] = "the baseline has no row for this keyword"
    elif k < VERDICT_WEEKS:
        s["verdict"] = f"too early ({k} of {VERDICT_WEEKS} weeks)"
    else:
        last4 = [*(h.get("rank") or {} for h in history[-(VERDICT_WEEKS - 1):]), cur.get("rank") or {}]
        rk = _mean([x.get("rank") for x in last4 if not x.get("error")])
        rr = None if br.get("rank_source") == "rank_checker" else \
            f"the baseline rank came from {br.get('rank_source') or 'nowhere'}, not the rank checker, so they do not compare"
        g = cur.get("gsc") or {}
        s["metrics"].append(_judge_or_null("rank", br.get("rank"), rk, "lower", rr))
        s["metrics"].append(judge("gsc_clicks", br.get("gsc_clicks"), g.get("clicks")))
        s["metrics"].append(judge("gsc_position", br.get("gsc_position"), g.get("position"), "lower"))
        bb, cb = bucket(br.get("gsc_position")), g.get("bucket")
        s["metrics"].append(_judge_or_null("gsc_ctr", br.get("gsc_ctr"), g.get("ctr"), "higher",
                                           f"moved from {bb} to {cb}" if bb and cb and bb != cb else None))
        s["verdict"] = combine(s["metrics"])
        if s["verdict"] is None:
            s["reason_if_null"] = "no rank or Search Console value on both sides"

    a = {"months_after": 0, "months_needed": VERDICT_MONTHS, "verdict": None, "metrics": [], "reason_if_null": None,
         "period": (ai_period or {}).get("period")}
    am = _aware((ai_period or {}).get("month_start"))
    rows = {x["metric"]: x for x in deltas if x.get("metric") in ("citation_rate", "mention_rate")}
    full = (ai_period or {}).get("passes_done") is not None and (ai_period or {}).get("passes_done", 0) >= \
        ((ai_period or {}).get("runs_planned") or llm_runs.RUNS_PER_MONTH)
    if not b:
        a["reason_if_null"] = "no baseline has been frozen yet"
    elif not b.get("complete"):
        a["reason_if_null"] = "the baseline month does not have all its AI runs yet"
    elif any((r.get("reason_if_null") or "") == "no prompt for this target" for r in rows.values()):
        a["reason_if_null"] = "no prompt for this target"
    elif am is None or after is None or am < after or not full:
        a["verdict"] = f"too early (0 of {VERDICT_MONTHS} full month)"
    else:
        a["months_after"] = 1
        a["metrics"] = [judge(m, (rows.get(m) or {}).get("previous"), (rows.get(m) or {}).get("current")) for m in ("citation_rate", "mention_rate")]
        a["verdict"] = combine(a["metrics"])
        if a["verdict"] is None:
            a["reason_if_null"] = next((r.get("reason_if_null") for r in rows.values() if r.get("reason_if_null")), None) or \
                "no answered AI run for this target on one side"
    wslc = None
    if last_change_at is not None and ws is not None:
        wslc = max(0, (_aware(ws) - llm_runs.week_start(_aware(last_change_at))).days // 7)
    return {"search": s, "ai": a, "weeks_since_last_change": wslc, "note": CORRELATION_NOTE, "method": TARGET_JUDGE_METHOD}


def _changes_by_url(site_id: str, since) -> dict:
    """Applied and rolled back changes per normalised URL, newest first (the per target annotations)."""
    out: dict = {}
    for c in col("ve_changes").find({"site_id": site_id, "action": {"$in": ["applied", "rolled_back"]}, "at": {"$gte": since}},
                                    {"before": 0, "after": 0}).sort("at", -1).limit(5000):
        out.setdefault(_norm(c.get("url")), []).append(
            {"action": c["action"], "at": _aware(c["at"]), "week_start": llm_runs.week_start(_aware(c["at"])), "field": c.get("field"),
             "recommendation_id": c.get("recommendation_id"), "change_id": str(c["_id"]),
             # SEO suite edits (a person in the plugin's editor, meta box, bulk edit or redirects) are change records
             # too (source seo_suite, sent by SuiteSync.php); the timeline says which kind each one is.
             "source": c.get("source") or "doctorfizz", "suite_source": c.get("suite_source")})
    return out


def ctr_vs(cur: dict | None, prev_doc: dict | None, label_cur, label_prev) -> dict:
    """One target's Search Console CTR against last week's ve_target_metrics doc, same position bucket only."""
    pg = (prev_doc or {}).get("gsc")
    bc, bp = (cur or {}).get("bucket"), (pg or {}).get("bucket")
    reason = ("no target metrics for last week" if not prev_doc else
              f"moved from {bp} to {bc}" if bc and bp and bc != bp else None)
    return {**delta("gsc_ctr", (cur or {}).get("ctr"), (pg or {}).get("ctr"), label_cur, label_prev, reason=reason),
            "bucket": bc, "bucket_previous": bp, "moved": bool(bc and bp and bc != bp)}


# ---------------- timeline ----------------

def timeline(site_id: str, ws, weeks: int = TIMELINE_WEEKS) -> list[dict]:
    since = ws - timedelta(weeks=weeks - 1)
    ev = []
    changes = list(col("ve_changes").find({"site_id": site_id, "action": {"$in": ["applied", "rolled_back"]}, "at": {"$gte": since}},
                                          {"before": 0, "after": 0}).sort("at", 1))
    per_week = {}
    for c in changes:
        per_week[llm_runs.week_start(_aware(c["at"]))] = per_week.get(llm_runs.week_start(_aware(c["at"])), 0) + 1
        ev.append({"type": "change_" + c["action"], "at": _aware(c["at"]), "url": c.get("url"), "field": c.get("field"),
                   "recommendation_id": c.get("recommendation_id"), "change_id": str(c["_id"]),
             # SEO suite edits (a person in the plugin's editor, meta box, bulk edit or redirects) are change records
             # too (source seo_suite, sent by SuiteSync.php); the timeline says which kind each one is.
             "source": c.get("source") or "doctorfizz", "suite_source": c.get("suite_source")})
    last_rs = last_sm = None
    for r in col("ve_weekly_reports").find({"site_id": site_id, "week_start": {"$gte": since, "$lte": ws}}).sort("week_start", 1):
        w = _aware(r["week_start"])
        if last_rs is not None and r.get("ruleset_version") and r.get("ruleset_version") != last_rs:
            ev.append({"type": "ruleset_changed", "at": w, "from": last_rs, "to": r.get("ruleset_version")})
        last_rs = r.get("ruleset_version") or last_rs
        if last_sm is not None and score_method(r) != last_sm:
            ev.append({"type": "score_method_changed", "at": w, "from": last_sm, "to": score_method(r)})
        last_sm = score_method(r)
        ev.append({"type": "weekly_report", "at": w, "week_start": w, "seo_score": r.get("seo_score"), "geo_score": r.get("geo_score"),
                   "score_method": score_method(r), "seo_score_status": r.get("seo_score_status"), "geo_score_status": r.get("geo_score_status"),
                   "rank_top10_share": ((r.get("results") or {}).get("rankings") or {}).get("top10_share"),
                   "gsc_clicks": r.get("gsc_clicks"), "gsc_impressions": r.get("gsc_impressions"), "citation_rate": r.get("citation_rate"),
                   "mention_rate": r.get("mention_rate"), "share_of_voice": r.get("share_of_voice"),
                   "ai_period": (r.get("ai_period") or {}).get("period"), "changes_in_week": per_week.get(w, 0)})
    passes = col("ve_platform_runs").aggregate([
        {"$match": {"site_id": site_id, "captured_at": {"$gte": since}, "month_start": {"$ne": None}}},
        {"$group": {"_id": {"m": "$month_start", "k": {"$ifNull": ["$run_number", 1]}}, "first": {"$min": "$captured_at"},
                    "last": {"$max": "$captured_at"}, "runs": {"$sum": 1}, "engines": {"$addToSet": "$engine"}}}])
    for p in passes:
        ev.append({"type": "ai_pass", "at": _aware(p["first"]), "last_at": _aware(p["last"]), "period": llm_runs.month_label(_aware(p["_id"]["m"])),
                   "pass": p["_id"]["k"], "runs": p["runs"], "engines": sorted(p["engines"])})
    for b in col("ve_baselines").find({"site_id": site_id, "complete": True, "created_at": {"$gte": since}}, {"per_prompt": 0, "per_keyword": 0}):
        ev.append({"type": "baseline_frozen", "at": _aware(b["created_at"]), "period": b.get("period"),
                   "keyword_set_version": b.get("keyword_set_version"), "prompt_set_version": b.get("prompt_set_version")})
    ev.sort(key=lambda e: (e["at"], e["type"]))
    return ev[-500:]


# ---------------- verdicts ----------------

def _mean(xs):
    xs = [x for x in xs if isinstance(x, (int, float))]
    return round(sum(xs) / len(xs), 4) if xs else None


def judge(metric: str, pre, post, better: str = "higher") -> dict:
    out = {"metric": metric, "before": pre, "after": post, "change": None, "direction": None}
    if pre is None or post is None:
        out["reason_if_null"] = "no value on one side"
        return out
    ch = round(post - pre, 4)
    out["change"] = ch
    nz = NOISE[metric]
    gain = ch if better == "higher" else -ch
    need = max(nz["abs"], nz.get("rel", 0) * abs(pre))
    out["direction"] = "better" if gain >= need else "worse" if -gain >= need else "flat"
    return out


def combine(parts: list[dict]) -> str | None:
    dirs = [p["direction"] for p in parts if p.get("direction")]
    if not dirs:
        return None
    if "better" in dirs and "worse" not in dirs:
        return "improved"
    if "worse" in dirs and "better" not in dirs:
        return "worse"
    return "no clear change"


def _page_week(site_id: str, report: dict, url: str, cache: dict) -> dict | None:
    key = report["week_start"]
    if key not in cache:
        cache[key] = gsc_snapshot_for_week(site_id, report)
    snap = cache[key]
    return _rows(snap, "pages").get(_norm(url)) if snap else None


def verdict_for(site_id: str, change: dict, reports: list[dict], now_month, rolled_back_at=None, cache=None) -> dict:
    """Search part: needs VERDICT_WEEKS weekly reports after the week of the change; before that
    "too early (k of 4 weeks)". AI part: needs one full month of AI passes after the change month."""
    cache = {} if cache is None else cache
    at = _aware(change["at"])
    cw = llm_runs.week_start(at)
    url = change.get("url")
    pre = [r for r in reports if _aware(r["week_start"]) < cw][-VERDICT_WEEKS:]
    post = [r for r in reports if _aware(r["week_start"]) > cw]
    if rolled_back_at:
        post = [r for r in post if _aware(r["week_start"]) <= llm_runs.week_start(rolled_back_at)]
    out = {"change_id": str(change["_id"]), "url": url, "field": change.get("field"), "recommendation_id": change.get("recommendation_id"),
           "applied_at": at, "rolled_back_at": rolled_back_at, "note": CORRELATION_NOTE, "method": VERDICT_METHOD}
    k = len(post)
    s = {"weeks_after": min(k, VERDICT_WEEKS), "verdict": None, "metrics": [], "reason_if_null": None}
    if k < VERDICT_WEEKS:
        s["verdict"] = f"too early ({k} of {VERDICT_WEEKS} weeks)"
        if rolled_back_at:
            s["reason_if_null"] = "rolled back before 4 weekly reports came in"
    elif not pre:
        s["reason_if_null"] = "no weekly report before the change, so there is nothing to compare with"
    else:
        post = post[:VERDICT_WEEKS]
        pre_rows = [_page_week(site_id, r, url, cache) for r in pre]
        # Each Search Console snapshot covers the 28 days before its pull, so the first 3 reports after the change
        # still hold mostly days before it. Only the 4th report's window is compared (ranks are point checks: all 4).
        post_rows = [_page_week(site_id, post[-1], url, cache)]
        pc = _mean([(x or {}).get("clicks") for x in pre_rows])
        qc = _mean([(x or {}).get("clicks") for x in post_rows])
        pp = _mean([(x or {}).get("position") for x in pre_rows])
        qp = _mean([(x or {}).get("position") for x in post_rows])
        s["metrics"].append(judge("gsc_clicks", pc, qc))
        s["metrics"].append(judge("gsc_position", pp, qp, "lower"))
        pctr = _mean([_ctr(x.get("clicks") or 0, x.get("impressions")) for x in pre_rows if x and x.get("impressions")])
        qctr = _mean([_ctr(x.get("clicks") or 0, x.get("impressions")) for x in post_rows if x and x.get("impressions")])
        if bucket(pp) and bucket(qp) and bucket(pp) != bucket(qp):
            s["metrics"].append({"metric": "gsc_ctr", "before": pctr, "after": qctr, "change": None, "direction": None,
                                 "reason_if_null": f"moved from {bucket(pp)} to {bucket(qp)}"})
        else:
            s["metrics"].append(judge("gsc_ctr", pctr, qctr))
        # rank checker ranks of keyword targets on this page
        tq = {"site_id": site_id, "kind": "keyword", "target_url": {"$ne": None}}
        def ranks(ws_list):
            vals = [((d.get("rank") or {}).get("rank")) for d in col("ve_target_metrics").find({**tq, "week_start": {"$in": ws_list}})
                    if _norm(d.get("target_url")) == _norm(url)]
            return _mean(vals)
        s["metrics"].append(judge("rank", ranks([r["week_start"] for r in pre]), ranks([r["week_start"] for r in post]), "lower"))
        s["verdict"] = combine(s["metrics"])
        if s["verdict"] is None:
            s["reason_if_null"] = "no Search Console or rank data for this page on both sides"
        s["window_before"] = [str(r["week_start"])[:10] for r in pre]
        s["window_after"] = [str(r["week_start"])[:10] for r in post]
        s["search_console_after"] = str(post[-1]["week_start"])[:10]
    out["search"] = s

    # AI: the full month before the change month vs the first full month after it.
    cm = llm_runs.month_start(at)
    after_m = llm_runs.next_month_start(cm)
    before_m = llm_runs.month_start(cm - timedelta(days=1))
    a = {"months_after": 0, "verdict": None, "metrics": [], "reason_if_null": None,
         "period_before": llm_runs.month_label(before_m), "period_after": llm_runs.month_label(after_m)}
    rep_after = _newest_report_of_month(site_id, after_m)
    done = rep_after and (rep_after.get("ai_period") or {}).get("passes_done", 0) >= ((rep_after.get("ai_period") or {}).get("runs_planned") or llm_runs.RUNS_PER_MONTH)
    if rolled_back_at and _aware(rolled_back_at) < llm_runs.next_month_start(after_m):
        a["reason_if_null"] = "rolled back before a full month of AI runs came in after the change"
        a["verdict"] = f"too early (0 of {VERDICT_MONTHS} full month)"
    elif not done:
        a["verdict"] = f"too early (0 of {VERDICT_MONTHS} full month)"
    else:
        a["months_after"] = 1
        rep_before = _newest_report_of_month(site_id, before_m)
        def ai_rates(rep):
            if not rep:
                return None, None
            docs = [d for d in col("ve_target_metrics").find({"site_id": site_id, "kind": "prompt", "week_start": rep["week_start"]})
                    if _norm(d.get("target_url")) == _norm(url) and d.get("citations")]
            n_ = sum(d["citations"]["runs"] for d in docs)
            if not n_:
                return None, None
            return (round(sum(d["citations"]["cited_runs"] for d in docs) / n_, 4),
                    round(sum(d["mentions"]["mentioned_runs"] for d in docs) / n_, 4))
        bc, bm_ = ai_rates(rep_before)
        ac, am_ = ai_rates(rep_after)
        a["metrics"] = [judge("citation_rate", bc, ac), judge("mention_rate", bm_, am_)]
        a["verdict"] = combine(a["metrics"])
        if a["verdict"] is None:
            a["reason_if_null"] = ("no AI prompt targets this page" if ac is None and bc is None else
                                   f"no AI runs for this page's prompts in {a['period_before']}" if bc is None else
                                   f"no AI runs for this page's prompts in {a['period_after']}")
    out["ai"] = a
    return out


def change_verdicts(site_id: str, ws, limit: int = 100) -> list[dict]:
    since = ws - timedelta(weeks=52)
    applied = list(col("ve_changes").find({"site_id": site_id, "action": "applied", "at": {"$gte": since}}, {"before": 0, "after": 0})
                   .sort("at", -1).limit(limit))
    if not applied:
        return []
    rollbacks = list(col("ve_changes").find({"site_id": site_id, "action": "rolled_back", "at": {"$gte": since}}, {"at": 1, "recommendation_id": 1, "url": 1, "field": 1}))
    reports = list(col("ve_weekly_reports").find({"site_id": site_id, "week_start": {"$lte": ws}},
                                                 {"week_start": 1, "gsc_snapshot_id": 1}).sort("week_start", 1))
    cache, out = {}, []
    for c in applied:
        at = _aware(c["at"])
        rb = [_aware(r["at"]) for r in rollbacks if _aware(r["at"]) > at and (
            (c.get("recommendation_id") and r.get("recommendation_id") == c.get("recommendation_id"))
            or (_norm(r.get("url")) == _norm(c.get("url")) and r.get("field") == c.get("field")))]
        out.append(verdict_for(site_id, c, reports, llm_runs.month_start(ws), min(rb) if rb else None, cache))
    return out


# ---------------- report level helpers used by measure.build ----------------

def gsc_extras(gsc: dict | None) -> dict:
    """Site CTR and the impression weighted average position of the stored queries."""
    if not gsc:
        return {"gsc_ctr": None, "gsc_avg_position": None}
    t = gsc.get("totals") or {}
    rows = [q for q in gsc.get("top_queries") or [] if isinstance(q.get("position"), (int, float)) and q.get("impressions")]
    imp = sum(q["impressions"] for q in rows)
    return {"gsc_ctr": _ctr(t.get("clicks") or 0, t.get("impressions")) if t.get("impressions") else None,
            "gsc_avg_position": round(sum(q["position"] * q["impressions"] for q in rows) / imp, 2) if imp else None}


def rank_summary(site_id: str, kw: dict | None, now) -> dict | None:
    """This week's rank checker results for the main location's shortlist (checks of the last 8 days)."""
    if not kw:
        return None
    main = (kw.get("locations") or [None])[0]
    keys = {(it.get("keyword") or "").strip().lower() for it in kw.get("items") or [] if it.get("location") in (None, main)}
    latest = {}
    for c in col("ve_rank_checks").find({"site_id": site_id, "source": "itzfizz_rank_checker", "checked_at": {"$gte": now - timedelta(days=8)}}).sort("checked_at", 1):
        k = (c.get("keyword") or "").strip().lower()
        if k in keys and not c.get("error"):
            latest[k] = c
    if not latest:
        return None
    ranks = [c.get("rank") for c in latest.values() if isinstance(c.get("rank"), (int, float))]
    return {"keywords_checked": len(latest), "keywords_total": len(keys), "ranked": len(ranks),
            "top3": sum(1 for r in ranks if r <= 3), "top10": sum(1 for r in ranks if r <= 10),
            "avg_rank": round(sum(ranks) / len(ranks), 1) if ranks else None,
            "checked_at": max(_aware(c["checked_at"]) for c in latest.values()), "source": "rank_checker"}



# ---------------- ghost queries (2026-12-15) ----------------

GHOST_MEASURE_DAYS = 90


def ghost_query_row(gsc: dict | None, query: str, new_page: str | None) -> dict | None:
    """One query in a snapshot's ghost_rows: totals, the page Google picks now, and the new page's own row.
    None when the snapshot has no ghost_rows (older pull). A query past page 1 that left ghost_rows
    (it now ranks inside the kept band or not at all) comes back with found False."""
    if not gsc or "ghost_rows" not in gsc:
        return None
    rows = [r for r in gsc.get("ghost_rows") or [] if r.get("query") == query]
    if not rows:
        # Still check top_queries (page 1 rows live there): the query may have moved up.
        for q in gsc.get("top_queries") or []:
            if q.get("query") == query:
                pages = q.get("pages") or [{"page": q.get("page"), "impressions": q.get("impressions"), "clicks": q.get("clicks"), "position": q.get("position")}]
                rows = [{"query": query, **p} for p in pages]
                break
    if not rows:
        return {"found": False, "snapshot_at": gsc.get("created_at")}
    imp = sum(float(r.get("impressions") or 0) for r in rows)
    clk = sum(float(r.get("clicks") or 0) for r in rows)
    pos = round(sum(float(r.get("position") or 0) * float(r.get("impressions") or 0) for r in rows) / imp, 1) if imp else None
    top = sorted(rows, key=lambda r: (-float(r.get("impressions") or 0), float(r.get("position") or 999)))[0]
    mine = next((r for r in rows if new_page and _norm(r.get("page")) == _norm(new_page)), None)
    return {"found": True, "impressions": int(imp), "clicks": int(clk), "position": pos, "picked_page": top.get("page"),
            "new_page": ({"impressions": int(mine.get("impressions") or 0), "clicks": int(mine.get("clicks") or 0), "position": mine.get("position")}
                         if mine else None),
            "picked_is_new_page": bool(new_page and _norm(top.get("page")) == _norm(new_page)), "snapshot_at": gsc.get("created_at")}


def ghost_tracks(site_id: str, gsc: dict | None, now=None) -> dict:
    """Weekly: for every ghost rec with a published page, the query now vs its baseline. Stored on the rec
    (ghost.measure.latest) and returned for the weekly report. Ends GHOST_MEASURE_DAYS after publish."""
    now = now or datetime.now(timezone.utc)
    out = {"tracked": 0, "flipped": 0, "ended": 0}
    if not gsc:
        return out
    rc = col("ve_recommendations")
    for r in rc.find({"site_id": site_id, "rule_id": {"$regex": "^ghost_query\\."}, "ghost.measure.started_at": {"$ne": None}},
                     {"query": 1, "ghost": 1}):
        g = r.get("ghost") or {}
        ms = g.get("measure") or {}
        started = _aware(ms.get("started_at"))
        if not started or ms.get("ended_at"):
            continue
        if (now - started).days > GHOST_MEASURE_DAYS:
            rc.update_one({"_id": r["_id"]}, {"$set": {"ghost.measure.ended_at": now}})
            out["ended"] += 1
            continue
        row = ghost_query_row(gsc, r.get("query"), (g.get("page") or {}).get("url"))
        if row is None:
            continue
        rc.update_one({"_id": r["_id"]}, {"$set": {"ghost.measure.latest": row, "ghost.measure.updated_at": now}})
        out["tracked"] += 1
        out["flipped"] += 1 if row.get("picked_is_new_page") else 0
    return out
