"""ve_jobs queue: claim with a lease, heartbeat while running, retry a job whose
worker died (expired lease) up to MAX_ATTEMPTS. The app enqueues; workers claim.
A job that failed and is queued again waits next_attempt_at (backoff RETRY_BACKOFF x
4^(attempts - 1): 5, 20 minutes) before it can be claimed (ENG-14).

Several workers may run at once (ENG-22): claim is atomic, the paid-call holds live in
Mongo (budget.py) and the scheduler runs under a Mongo lock (try_lock). Jobs are claimed
by priority first (PRIORITY_HIGH for manual and first-connect jobs, PRIORITY_NORMAL for
scheduled re-runs), then oldest first. Jobs queued by older app code have no priority
field and are claimed as high priority (the app only queues manual and first jobs).

Job: { type, site_id, host, payload, status: queued|running|done|failed,
       attempts, lease_until, worker_id, heartbeat_at, progress, result, error,
       created_at, started_at, finished_at, requested_by, reason, priority }"""
from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone

from pymongo import ReturnDocument

from . import config, credits
from .db import col

OPEN = ["queued", "running"]
# Search Console + GA4 (+ Tag Manager) and Bing Webmaster pulls a person queued from the app (B9-01). The app
# (src/lib/plugin/engineJobs.js enqueuePull) inserts them with priority PRIORITY_HIGH, one open job per site and
# type; the worker runs them through google_pull.google_job / bing_job, which call the app's engine routes.
GOOGLE_PULL = "google_pull"
BING_PULL = "bing_pull"
PULL_TYPES = (GOOGLE_PULL, BING_PULL)
RETRY_BACKOFF = timedelta(minutes=5)
PRIORITY_HIGH = 10  # manual runs and the first analysis of a newly connected site
PRIORITY_NORMAL = 0  # scheduled re-runs (weekly, daily, monthly) and follow ups


def priority_for(requested_by: str, reason: str) -> int:
    """Manual jobs (anything not queued by the engine scheduler) and first runs go before scheduled re-runs."""
    return PRIORITY_HIGH if (requested_by or "engine") != "engine" or reason == "first" else PRIORITY_NORMAL


def backoff(attempts: int) -> timedelta:
    return RETRY_BACKOFF * (4 ** max(0, attempts - 1))


def now() -> datetime:
    return datetime.now(timezone.utc)


def enqueue(job_type: str, site_id: str, host: str, payload: dict | None = None, requested_by: str = "engine", reason: str = "",
            not_before: datetime | None = None, exclude_id=None, priority: int | None = None) -> dict:
    """Queue a job unless the same type is already open for this site. not_before: the job is not claimed before
    then (next_attempt_at). exclude_id: a running job that queues its own follow up (it is open, but not a duplicate)."""
    q = {"type": job_type, "site_id": site_id, "status": {"$in": OPEN}}
    if exclude_id is not None:
        q["_id"] = {"$ne": exclude_id}
    existing = col("ve_jobs").find_one(q)
    if existing:
        return existing
    doc = {
        "type": job_type, "site_id": site_id, "host": host, "payload": payload or {},
        "status": "queued", "attempts": 0, "lease_until": None, "worker_id": None,
        "heartbeat_at": None, "progress": None, "result": None, "error": None,
        "created_at": now(), "started_at": None, "finished_at": None,
        "requested_by": requested_by, "reason": reason,
        "priority": priority if priority is not None else priority_for(requested_by, reason),
        **({"next_attempt_at": not_before} if not_before else {}),
    }
    doc["_id"] = col("ve_jobs").insert_one(doc).inserted_id
    return doc


def claim(worker_id: str, types: list[str]) -> dict | None:
    t = now()
    # A job queued without a priority (older app code) would sort after every numbered job: give it the high one.
    col("ve_jobs").update_many({"status": {"$in": OPEN}, "priority": {"$exists": False}}, {"$set": {"priority": PRIORITY_HIGH}})
    return col("ve_jobs").find_one_and_update(
        {
            "type": {"$in": types},
            "attempts": {"$lt": config.MAX_ATTEMPTS},
            "$and": [{"$or": [{"status": "queued"}, {"status": "running", "lease_until": {"$lt": t}}]},
                     {"$or": [{"next_attempt_at": None}, {"next_attempt_at": {"$lte": t}}]}],
        },
        {
            "$set": {"status": "running", "worker_id": worker_id, "lease_until": t + timedelta(seconds=config.LEASE_SECONDS),
                     "heartbeat_at": t, "started_at": t, "error": None},
            "$inc": {"attempts": 1},
        },
        sort=[("priority", -1), ("created_at", 1)],
        return_document=ReturnDocument.AFTER,
    )


def try_lock(name: str, owner: str, seconds: int) -> bool:
    """A named lease in ve_locks: True when this owner holds it now (taken, renewed, or the last holder's
    lease ran out). Lets several workers run while only one of them runs the scheduler at a time."""
    from pymongo.errors import DuplicateKeyError
    t = now()
    try:
        doc = col("ve_locks").find_one_and_update(
            {"_id": name, "$or": [{"until": {"$lt": t}}, {"owner": owner}]},
            {"$set": {"owner": owner, "until": t + timedelta(seconds=seconds), "at": t}},
            upsert=True, return_document=ReturnDocument.AFTER)
    except DuplicateKeyError:  # another worker holds it (the upsert lost the race on _id)
        return False
    return bool(doc and doc.get("owner") == owner)


def reap() -> int:
    """Jobs whose worker died on the last allowed attempt are marked failed (their credit hold is given back)."""
    q = {"status": "running", "lease_until": {"$lt": now()}, "attempts": {"$gte": config.MAX_ATTEMPTS}}
    dead = list(col("ve_jobs").find(q, {"payload.credit_hold_id": 1}))
    r = col("ve_jobs").update_many(
        {**q, "_id": {"$in": [j["_id"] for j in dead]}},
        {"$set": {"status": "failed", "finished_at": now(), "error": "The worker stopped before finishing, three times. Run it again."}},
    )
    for j in dead:
        credits.release(credits.hold_of(j), "worker stopped")
    return r.modified_count


class Lease:
    """Keeps a claimed job's lease alive from a background thread."""

    def __init__(self, job: dict, worker_id: str):
        self.job_id = job["_id"]
        self.worker_id = worker_id
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._run, daemon=True)

    def __enter__(self):
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join(timeout=5)

    def _run(self):
        while not self._stop.wait(config.HEARTBEAT_SECONDS):
            t = now()
            col("ve_jobs").update_one(
                {"_id": self.job_id, "worker_id": self.worker_id, "status": "running"},
                {"$set": {"heartbeat_at": t, "lease_until": t + timedelta(seconds=config.LEASE_SECONDS)}},
            )

    def progress(self, step: str, detail: str = "") -> None:
        col("ve_jobs").update_one(
            {"_id": self.job_id, "worker_id": self.worker_id},
            {"$set": {"progress": {"step": step, "detail": detail, "at": now()}}},
        )


def finish(job: dict, worker_id: str, result: dict) -> bool:
    r = col("ve_jobs").update_one(
        {"_id": job["_id"], "worker_id": worker_id, "status": "running"},
        {"$set": {"status": "done", "result": result, "finished_at": now(), "lease_until": None}},
    )
    if r.modified_count == 1:
        credits.settle(credits.hold_of(job))  # client credits: the job ran, the hold is charged
    return r.modified_count == 1


def fail(job: dict, worker_id: str, error: str, retry: bool) -> None:
    status = "queued" if retry and job.get("attempts", 0) < config.MAX_ATTEMPTS else "failed"
    col("ve_jobs").update_one(
        {"_id": job["_id"], "worker_id": worker_id},
        {"$set": {"status": status, "error": error[:500], "lease_until": None,
                  "finished_at": now() if status == "failed" else None,
                  "next_attempt_at": now() + backoff(job.get("attempts", 0)) if status == "queued" else None}},
    )
    if status == "failed":
        credits.release(credits.hold_of(job), f"job failed: {error[:120]}")  # refund on a failed job
