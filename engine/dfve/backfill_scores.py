"""Recompute the opt-2 SEO and GEO scores of past weekly reports (GOAL-05).

Each ve_weekly_reports row of a site that names a crawl (crawl_id) is scored again
with dfve/scoring.py from that crawl's stored findings and pages, so reports made
before opt-2 (or with an older scoring) can be compared with today's scores.
Nothing is fetched and no paid call is made: only stored data is read.

  data sources: a source counts as fresh for that week when the report itself
                read it (gsc_snapshot_id or gsc_snapshot_at, bing_snapshot_at,
                ga4_snapshot_id or ga4_snapshot_at); never a newer snapshot.
  exceptions:   the accepted exceptions stored on the recommendations today
                (decisions are not versioned), named in the backfill note.
  skipped:      a report without crawl_id, or whose crawl or findings are gone,
                is left unchanged and listed with the reason.

Dry run by default: prints what would change. --write stores the new score fields
(the same names measure.build writes) plus score_backfill {at, previous, note},
which keeps the old values. Refuses to run unless MONGODB_DB is a parity test
database (ends with "paritytest", or "paritytest_<n>" for a test session).

    python -m dfve.backfill_scores --site <site_id> [--write]"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone

from . import config, ruleset, scoring
from .db import col

NOTE = ("Scores recomputed with the current scoring from the findings of this report's crawl; accepted exceptions are "
        "today's decisions. The values before the backfill are in previous.")
SCORE_FIELDS = (("score", "score"), ("score_value", "value"), ("score_status", "status"), ("coverage", "coverage"),
                ("score_complete", "complete"), ("score_partial_label", "partial_label"), ("score_reason", "reason"),
                ("parts", "parts"), ("checks", "detail"), ("blockers", "blockers"))
KEEP = ("score_method", "seo_score", "geo_score", "seo_score_value", "geo_score_value", "seo_score_status", "geo_score_status")


class RefusedDatabase(RuntimeError):
    pass


def guard(db_name: str | None = None, confirm_db: str | None = None) -> str:
    """The database name, or RefusedDatabase unless it is a parity test database.
    A production database is allowed only when the caller repeats its exact name (--confirm-db)."""
    name = db_name if db_name is not None else config.MONGODB_DB
    if name and confirm_db and confirm_db == name:
        return name
    if not name or not re.search(r"paritytest(_\d+)?$", name):
        raise RefusedDatabase(f"backfill_scores runs only on a paritytest database, not {name!r}")
    return name


def _fresh(report: dict) -> set:
    out = set()
    if report.get("gsc_snapshot_id") or report.get("gsc_snapshot_at"):
        out.add("gsc")
    if report.get("bing_snapshot_at"):
        out.add("bing")
    if report.get("ga4_snapshot_id") or report.get("ga4_snapshot_at"):
        out.add("ga4")
    return out


def fields_for(sc: dict) -> dict:
    """The weekly report fields measure.build stores for a scoring.compute result."""
    return {"score_method": sc["method"], "score_weights": {"seo": sc["seo"]["weights"], "geo": sc["geo"]["weights"]},
            **{f"{k}_{f}": sc[k][src] for k in ("seo", "geo") for f, src in SCORE_FIELDS},
            "readiness_checks": ((sc["geo"]["detail"] or {}).get("readiness") or {}).get("checks") or [],
            "accepted_exceptions": sc["accepted_exceptions"], "reraised_exceptions": sc["reraised"],
            "unmapped_rules": sc["unmapped_rules"], "plan_to_100": scoring.plan_to_100(sc)}


def recompute(report: dict, exceptions: dict, recs: dict) -> tuple[dict | None, str | None]:
    """(new fields, None) or (None, reason it was skipped)."""
    cid = report.get("crawl_id")
    if not cid:
        return None, "the report names no crawl"
    crawl = col("ve_crawls").find_one({"_id": cid})
    if not crawl:
        return None, "the report's crawl is no longer stored"
    findings = list(col("ve_findings").find({"crawl_id": cid}, {"rule_id": 1, "family": 1, "url": 1, "evidence": 1}))
    crawled = set()
    for p in col("ve_crawl_pages").find({"crawl_id": cid}, {"url": 1, "final_url": 1}):
        crawled |= {scoring.norm_url(u) for u in (p.get("url"), p.get("final_url")) if u}
    if not findings and not crawled:
        return None, "the crawl's findings and pages are no longer stored"
    sc = scoring.compute(crawl, findings, exceptions=exceptions, fresh=_fresh(report), crawled_urls=crawled, recs=recs)
    return fields_for(sc), None


def run(site_id: str, write: bool = False, now: datetime | None = None, confirm_db: str | None = None) -> dict:
    """{db, site_id, write, reports: [{week_start, status, before, after, reason}]}."""
    name = guard(confirm_db=confirm_db)
    now = now or datetime.now(timezone.utc)
    exceptions = scoring.exceptions_of(col("ve_recommendations").find(
        scoring.exception_filter(site_id), scoring.EXCEPTION_PROJECTION))
    recs = scoring.open_recs_by_rule(col("ve_recommendations").find(
        {"site_id": site_id, "status": {"$in": list(scoring.OPEN_REC_STATUSES)}}, {"rule_id": 1, "rule_ids": 1, "members.rule_id": 1, "members.exception": 1, "status": 1, "apply": 1}))
    out = {"db": name, "site_id": site_id, "write": write, "reports": []}
    for rep in col("ve_weekly_reports").find({"site_id": site_id}).sort("week_start", 1):
        before = {k: rep.get(k) for k in KEEP}
        new, why = recompute(rep, exceptions, recs)
        row = {"week_start": rep.get("week_start"), "before": before, "after": None, "status": "skipped", "reason": why}
        if new:
            row["after"] = {k: new.get(k) for k in KEEP}
            row["status"] = "written" if write else "dry_run"
            if write:
                # A second backfill keeps the values from before the first one (the report's original scores).
                prev_vals = (rep.get("score_backfill") or {}).get("previous") or before
                col("ve_weekly_reports").update_one({"_id": rep["_id"]}, {"$set": {
                    **new, "score_backfill": {"at": now, "previous": prev_vals, "note": NOTE, "ruleset_version": ruleset.version()}}})
        out["reports"].append(row)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Recompute opt-2 scores of past weekly reports (paritytest databases only).")
    ap.add_argument("--site", required=True)
    ap.add_argument("--write", action="store_true", help="store the new scores (default: dry run)")
    ap.add_argument("--confirm-db", help="run on a non-paritytest database: repeat its exact name (owner approved backfills only)")
    a = ap.parse_args(argv)
    try:
        res = run(a.site, write=a.write, confirm_db=a.confirm_db)
    except RefusedDatabase as e:
        print(str(e), file=sys.stderr)
        return 2
    print(json.dumps(res, default=str, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
