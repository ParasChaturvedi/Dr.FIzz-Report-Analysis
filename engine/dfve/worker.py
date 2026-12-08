"""Engine worker: claims analyze jobs and runs them; also queues the first
analysis for every newly connected site and a weekly re-run.

    python -m dfve.worker            # run forever
    python -m dfve.worker --once     # one scheduler pass + at most one job (tests)"""
from __future__ import annotations

import argparse
import logging
import os
import socket
import time
import traceback
from datetime import datetime, timedelta, timezone

from . import analyze, apply_followup, clarity_pull, config, geo, jobs, paid_cache, ranks, ui_check
from .db import col, ensure_indexes

log = logging.getLogger("dfve")
HANDLERS = {"analyze": analyze.run, "geo": geo.run, "ranks": ranks.run,
            "ui_copilot": ui_check.copilot_job, "ui_spot": ui_check.spot_job, "clarity": clarity_pull.run}
SCHEDULE_EVERY = 300
FOLLOWUP_EVERY = 60  # after-apply live checks and batched sitemap submits (apply_followup)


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
    for s in live_sites():
        n += schedule_ranks(s, due)
        n += schedule_ui(s)
        n += schedule_clarity(s)
        last = col("ve_jobs").find_one({"type": "analyze", "site_id": s["site_id"]}, sort=[("created_at", -1)])
        if last and (last["status"] in jobs.OPEN or last["created_at"] > due):
            continue
        jobs.enqueue("analyze", s["site_id"], s.get("host"), requested_by="engine", reason="weekly" if last else "first")
        n += 1
    return n


def schedule_ranks(s: dict, due: datetime) -> int:
    """Weekly rank check (spec decision 6), same cadence as the analysis: only when
    the rank checker is set up and the site has a keyword set, at most once a week."""
    if not ranks.configured() or not col("ve_keyword_sets").find_one({"site_id": s["site_id"]}, {"_id": 1}):
        return 0
    last = col("ve_jobs").find_one({"type": "ranks", "site_id": s["site_id"]}, sort=[("created_at", -1)])
    if last and (last["status"] in jobs.OPEN or last["created_at"] > due):
        return 0
    jobs.enqueue("ranks", s["site_id"], s.get("host"), requested_by="engine", reason="weekly" if last else "first")
    return 1


def schedule_clarity(s: dict) -> int:
    """Daily Microsoft Clarity pull (free API): only when Clarity is connected for the
    site, at most once per site per UTC day, counted from job creation."""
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
    with jobs.Lease(job, worker_id) as lease:
        try:
            # Claude calls made by this job are written to the cost ledger for its site.
            with paid_cache.claude_context(job["site_id"], job.get("host") or "", job["_id"]):
                result = HANDLERS[job["type"]](job, lease)
        except Exception as e:  # noqa: BLE001 - recorded on the job, then retried
            log.error("job %s failed: %s", job["_id"], traceback.format_exc())
            jobs.fail(job, worker_id, f"{type(e).__name__}: {e}", retry=True)
            return True
    jobs.finish(job, worker_id, result)
    log.info("job %s done %s", job["_id"], result)
    return True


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
        if not a.once and time.time() - last_follow > FOLLOWUP_EVERY:
            try:
                f = apply_followup.tick()
                if f.get("status") != "idle":
                    log.info("after-apply follow up %s", f)
            except Exception:  # noqa: BLE001
                log.error("after-apply follow up: %s", traceback.format_exc())
            last_follow = time.time()
        if not a.no_schedule and time.time() - last_sched > SCHEDULE_EVERY:
            try:
                jobs.reap()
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
