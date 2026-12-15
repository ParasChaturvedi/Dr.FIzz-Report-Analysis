"""Engine worker: claims analyze jobs and runs them; also queues the first
analysis for every newly connected site and a weekly re-run.

    python -m dfve.worker            # run forever
    python -m dfve.worker --once     # one scheduler pass + at most one job (tests)

Several workers may run at once (ENG-22): start more processes (each claims jobs
atomically, paid-call holds are shared in Mongo, and the scheduler and the
after-apply follow up run in one worker at a time under a Mongo lock)."""
from __future__ import annotations

import argparse
import logging
import os
import socket
import time
import traceback
from datetime import datetime, timedelta, timezone

from . import analyze, apply_followup, clarity_pull, config, cost_events, credits, geo, ghost_draft, google_pull, jobs, paid_cache, ranks, recheck, ui_check
from .db import col, ensure_indexes

log = logging.getLogger("dfve")
HANDLERS = {"analyze": analyze.run, "geo": geo.run, "ranks": ranks.run,
            "ui_copilot": ui_check.copilot_job, "ui_spot": ui_check.spot_job, "clarity": clarity_pull.run,
            "recheck": recheck.run,
            # Ghost query page draft, queued by the owner (app or plugin), inside the Claude caps.
            "ghost_draft": ghost_draft.run,
            # Pulls a person queued from the Sites page (B9-01); the app calls back into its engine routes.
            jobs.GOOGLE_PULL: google_pull.google_job, jobs.BING_PULL: google_pull.bing_job}
SCHEDULE_EVERY = 300
FAILED_RETRY_AFTER = timedelta(hours=24)  # a failed analysis is queued again a day later, not a week later (ENG-14)
FOLLOWUP_EVERY = 60  # after-apply live checks and batched sitemap submits (apply_followup)
SCHEDULER_LOCK = "scheduler"
FOLLOWUP_LOCK = "apply_followup"


def live_sites():
    cutoff = datetime.now(timezone.utc) - timedelta(days=3)
    keys = {k["key_id"]: k for k in col("plugin_api_keys").find({}, {"key_id": 1, "status": 1, "expires_at": 1})}
    now = datetime.now(timezone.utc)
    # WordPress sites are live while the plugin checks in; sites added by URL
    # (platform "other", no plugin) are live once their ownership is verified.
    q = {"status": "connected", "$or": [{"last_seen_at": {"$gte": cutoff}}, {"platform": "other", "verified": True}]}
    for s in col("plugin_sites").find(q):
        k = keys.get(s.get("key_id"))
        if not k or k.get("status") != "active":
            continue
        exp = k.get("expires_at")
        if exp and (exp if exp.tzinfo else exp.replace(tzinfo=timezone.utc)) <= now:
            continue
        yield s


def schedule() -> int:
    """First analysis for new sites, then every REANALYZE_DAYS."""
    n = 0
    due = datetime.now(timezone.utc) - timedelta(days=config.REANALYZE_DAYS)
    try:
        credits.sweep()  # every tick: holds past expiry go back even when no site is due (also /api/cron/credits-sweep)
    except Exception:
        log.exception("credit sweep failed")
    for s in live_sites():
        n += schedule_ranks(s, due)
        n += schedule_ui(s)
        n += schedule_clarity(s)
        n += schedule_recheck(s)
        last = col("ve_jobs").find_one({"type": "analyze", "site_id": s["site_id"]}, sort=[("created_at", -1)])
        reason = analyze_reason(last, due)
        if not reason:
            continue
        # client credits: the monthly data update is charged once per website and month; short of credits
        # (CREDITS_ENFORCE=1) the scheduled run is skipped and the cached data stays.
        held = credits.reserve_scheduled_cycle(s)
        if not held.get("ok"):
            continue
        payload = {"credit_hold_id": held["hold_id"]} if held.get("hold_id") else None
        job = jobs.enqueue("analyze", s["site_id"], s.get("host"), payload=payload, requested_by="engine", reason=reason)
        if held.get("hold_id"):
            if (job.get("payload") or {}).get("credit_hold_id") == held["hold_id"]:
                credits.attach(held["hold_id"], job.get("_id"))
            else:
                credits.release(held["hold_id"], "already queued")
        n += 1
    return n


def analyze_reason(last: dict | None, due: datetime, now: datetime | None = None) -> str | None:
    """Why a new analysis is queued now, or None. First analysis, then every REANALYZE_DAYS; a failed
    analysis is queued again FAILED_RETRY_AFTER after it failed instead of waiting a week (ENG-14)."""
    if not last:
        return "first"
    now = now or datetime.now(timezone.utc)

    def aware(d):
        return d.replace(tzinfo=timezone.utc) if d is not None and d.tzinfo is None else d
    fin = aware(last.get("finished_at"))
    if last.get("status") == "failed" and fin and fin <= now - FAILED_RETRY_AFTER:
        return "retry after failure"
    if last.get("status") in jobs.OPEN or aware(last["created_at"]) > due:
        return None
    return "weekly"


def schedule_ranks(s: dict, due: datetime) -> int:
    """Weekly rank check (spec decision 6), same cadence as the analysis: only when
    the rank checker is set up and the site has a keyword set, at most once a week."""
    if not ranks.configured() or not col("ve_keyword_sets").find_one({"site_id": s["site_id"]}, {"_id": 1}):
        return 0
    if not credits.covered(s["site_id"]):  # client credits: part of the paid monthly data update
        return 0
    last = col("ve_jobs").find_one({"type": "ranks", "site_id": s["site_id"]}, sort=[("created_at", -1)])
    if last and (last["status"] in jobs.OPEN or last["created_at"] > due):
        return 0
    jobs.enqueue("ranks", s["site_id"], s.get("host"), requested_by="engine", reason="weekly" if last else "first")
    return 1


def schedule_recheck(s: dict) -> int:
    """Provisional score after applied fixes (ENG-16): when a change was confirmed live on the public page
    after the latest full crawl, re-check only the changed pages (dfve/recheck.py). Free: the site's own pages."""
    if not recheck.due(s["site_id"]):
        return 0
    if col("ve_jobs").find_one({"type": "recheck", "site_id": s["site_id"], "status": {"$in": jobs.OPEN}}, {"_id": 1}):
        return 0
    # High priority: it is quick, and the user is waiting to see the applied fix count.
    jobs.enqueue("recheck", s["site_id"], s.get("host"), requested_by="engine", reason="applied fix live", priority=jobs.PRIORITY_HIGH)
    return 1


def schedule_clarity(s: dict) -> int:
    """Daily Microsoft Clarity pull (free API): only when Clarity is connected for the
    site, at most once per site per UTC day, counted from job creation.
    Daily on purpose, an exception to the weekly rule for free data (ENG-21): the Clarity
    Data Export API returns only the last 1 to 3 days, so a weekly pull would lose 4 to 6
    days of every week. Recorded in docs/visibility-engine/TODO-NEXT.md for the owner."""
    if not clarity_pull.connected(s["site_id"]):
        return 0
    last = col("ve_jobs").find_one({"type": "clarity", "site_id": s["site_id"]}, sort=[("created_at", -1)])
    if last and (last["status"] in jobs.OPEN or last["created_at"] >= clarity_pull.day_start()):
        return 0
    jobs.enqueue("clarity", s["site_id"], s.get("host"), requested_by="engine", reason="daily")
    return 1


def schedule_ui(s: dict) -> int:
    """Monthly Copilot runs (6.6) and the monthly UI spot check (6.7) on the VPS browser:
    only when the collector is set up and the site has a prompt set, at most once per
    site per calendar month each, counted from job creation."""
    if not col("ve_prompt_sets").find_one({"site_id": s["site_id"], "status": "active"}, {"_id": 1}):
        return 0
    if not credits.covered(s["site_id"]):  # client credits: part of the paid monthly data update
        return 0
    n = 0
    for kind, job_type in ui_check.JOB_TYPES.items():
        if not ui_check.enabled(kind):
            continue
        last = col("ve_jobs").find_one({"type": job_type, "site_id": s["site_id"]}, sort=[("created_at", -1)])
        if last and (last["status"] in jobs.OPEN or last["created_at"] >= ui_check.period_start(kind)):
            continue
        jobs.enqueue(job_type, s["site_id"], s.get("host"), payload={"kind": kind}, requested_by="engine",
                     reason="monthly")
        n += 1
    return n


def work_one(worker_id: str) -> bool:
    job = jobs.claim(worker_id, list(HANDLERS))
    if not job:
        return False
    log.info("job %s %s site=%s attempt=%s", job["_id"], job["type"], job["site_id"], job["attempts"])
    scope = stamp_cost_scope(job)
    with jobs.Lease(job, worker_id) as lease:
        try:
            # Paid calls made by this job are written to the cost ledgers for its site: ve_cost_ledger (caps) through
            # the Claude site context, and ve_cost_events / ve_cost_pulls (REF-06) through the cost scope.
            with cost_events.cost_scope(scope), paid_cache.claude_context(job["site_id"], job.get("host") or "", job["_id"]):
                result = HANDLERS[job["type"]](job, lease)
        except Exception as e:  # noqa: BLE001 - recorded on the job, then retried
            log.error("job %s failed: %s", job["_id"], traceback.format_exc())
            jobs.fail(job, worker_id, f"{type(e).__name__}: {e}", retry=True)
            if scope and job.get("attempts", 0) >= config.MAX_ATTEMPTS:
                cost_events.close_if_done(scope["pull_id"], job["_id"])
            return True
    # Clients never see a cost (REF-05/06): money fields of the result go to result.internal (admin only).
    result = cost_events.client_safe(result)
    jobs.finish(job, worker_id, result)
    if scope:
        cost_events.close_if_done(scope["pull_id"], job["_id"])
    log.info("job %s done %s", job["_id"], result)
    return True


def stamp_cost_scope(job: dict) -> dict | None:
    """The job's cost scope (cost_events.pull_for_job), written onto its payload (pull_id, trigger, user) so a job it
    queues again (inventory wait, retries) and the geo job after it join the same pull. Never raises."""
    try:
        scope = cost_events.pull_for_job(job)
    except Exception as e:  # noqa: BLE001
        log.warning("cost scope not set for job %s: %s", job.get("_id"), type(e).__name__)
        return None
    try:
        fields = cost_events.payload_fields(scope)
        p = job.get("payload")
        new = {k: v for k, v in fields.items() if (p or {}).get(k) != v}
        if new:
            # A job queued with no payload object gets one (a $set into a null payload would fail).
            upd = {f"payload.{k}": v for k, v in new.items()} if isinstance(p, dict) else {"payload": dict(new)}
            col("ve_jobs").update_one({"_id": job["_id"]}, {"$set": upd})
            job["payload"] = {**(p or {}), **new}
    except Exception as e:  # noqa: BLE001
        log.warning("cost scope not stamped on job %s: %s", job.get("_id"), type(e).__name__)
    return scope


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--no-schedule", action="store_true")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    worker_id = f"{socket.gethostname()}:{os.getpid()}"
    ensure_indexes()
    last_sched = 0.0
    last_follow = 0.0
    while True:
        if not a.once and time.time() - last_follow > FOLLOWUP_EVERY and jobs.try_lock(FOLLOWUP_LOCK, worker_id, FOLLOWUP_EVERY * 2):
            try:
                f = apply_followup.tick()
                if f.get("status") != "idle":
                    log.info("after-apply follow up %s", f)
            except Exception:  # noqa: BLE001
                log.error("after-apply follow up: %s", traceback.format_exc())
            last_follow = time.time()
        if not a.no_schedule and time.time() - last_sched > SCHEDULE_EVERY and jobs.try_lock(SCHEDULER_LOCK, worker_id, SCHEDULE_EVERY * 2):
            try:
                jobs.reap()
                cost_events.close_stale()
                q = schedule()
                if q:
                    log.info("queued %s analysis job(s)", q)
            except Exception:  # noqa: BLE001
                log.error("scheduler: %s", traceback.format_exc())
            last_sched = time.time()
        did = work_one(worker_id)
        if a.once:
            return
        if not did:
            time.sleep(10)


if __name__ == "__main__":
    main()
