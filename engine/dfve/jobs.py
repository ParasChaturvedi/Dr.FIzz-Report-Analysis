"""ve_jobs queue: claim with a lease, heartbeat while running, retry a job whose
worker died (expired lease) up to MAX_ATTEMPTS. The app enqueues; workers claim.

Job: { type, site_id, host, payload, status: queued|running|done|failed,
       attempts, lease_until, worker_id, heartbeat_at, progress, result, error,
       created_at, started_at, finished_at, requested_by, reason }"""
from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone

from pymongo import ReturnDocument

from . import config
from .db import col

OPEN = ["queued", "running"]


def now() -> datetime:
    return datetime.now(timezone.utc)


def enqueue(job_type: str, site_id: str, host: str, payload: dict | None = None, requested_by: str = "engine", reason: str = "") -> dict:
    """Queue a job unless the same type is already open for this site."""
    existing = col("ve_jobs").find_one({"type": job_type, "site_id": site_id, "status": {"$in": OPEN}})
    if existing:
        return existing
    doc = {
        "type": job_type, "site_id": site_id, "host": host, "payload": payload or {},
        "status": "queued", "attempts": 0, "lease_until": None, "worker_id": None,
        "heartbeat_at": None, "progress": None, "result": None, "error": None,
        "created_at": now(), "started_at": None, "finished_at": None,
        "requested_by": requested_by, "reason": reason,
    }
    doc["_id"] = col("ve_jobs").insert_one(doc).inserted_id
    return doc


def claim(worker_id: str, types: list[str]) -> dict | None:
    t = now()
    return col("ve_jobs").find_one_and_update(
        {
            "type": {"$in": types},
            "attempts": {"$lt": config.MAX_ATTEMPTS},
            "$or": [{"status": "queued"}, {"status": "running", "lease_until": {"$lt": t}}],
        },
        {
            "$set": {"status": "running", "worker_id": worker_id, "lease_until": t + timedelta(seconds=config.LEASE_SECONDS),
                     "heartbeat_at": t, "started_at": t, "error": None},
            "$inc": {"attempts": 1},
        },
        sort=[("created_at", 1)],
        return_document=ReturnDocument.AFTER,
    )


def reap() -> int:
    """Jobs whose worker died on the last allowed attempt are marked failed."""
    r = col("ve_jobs").update_many(
        {"status": "running", "lease_until": {"$lt": now()}, "attempts": {"$gte": config.MAX_ATTEMPTS}},
        {"$set": {"status": "failed", "finished_at": now(), "error": "The worker stopped before finishing, three times. Run it again."}},
    )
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
    return r.modified_count == 1


def fail(job: dict, worker_id: str, error: str, retry: bool) -> None:
    status = "queued" if retry and job.get("attempts", 0) < config.MAX_ATTEMPTS else "failed"
    col("ve_jobs").update_one(
        {"_id": job["_id"], "worker_id": worker_id},
        {"$set": {"status": status, "error": error[:500], "lease_until": None,
                  "finished_at": now() if status == "failed" else None}},
    )
