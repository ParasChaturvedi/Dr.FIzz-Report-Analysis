"""Mongo access. The engine writes only ve_* collections; it reads plugin_sites, plugin_inventory and
plugin_api_keys, and (REF-06 cost attribution, cost_events.resolve_user) a narrow read of users {_id, email}."""
from __future__ import annotations

from functools import lru_cache

from pymongo import ASCENDING, DESCENDING, MongoClient

from . import config


@lru_cache(maxsize=1)
def client() -> MongoClient:
    if not config.MONGODB_URI:
        raise RuntimeError("MONGODB_URI is not set")
    return MongoClient(config.MONGODB_URI, serverSelectionTimeoutMS=15000, appname="dfve-engine", tz_aware=True)


def db():
    return client()[config.MONGODB_DB]


def col(name: str):
    return db()[name]


def ensure_indexes() -> None:
    col("ve_jobs").create_index([("status", ASCENDING), ("created_at", ASCENDING)])
    col("ve_jobs").create_index([("site_id", ASCENDING), ("type", ASCENDING), ("created_at", DESCENDING)])
    col("ve_jobs").create_index([("status", ASCENDING), ("priority", DESCENDING), ("created_at", ASCENDING)])
    # Paid-call holds of every worker (budget.reserve, ENG-22): a hold left by a dead process is removed after it expires.
    col("ve_budget_holds").create_index([("host", ASCENDING), ("provider", ASCENDING)])
    col("ve_budget_holds").create_index([("expires_at", ASCENDING)], expireAfterSeconds=0)
    col("ve_cost_ledger").create_index([("host", ASCENDING), ("provider", ASCENDING), ("at", DESCENDING)])
    col("ve_crawls").create_index([("site_id", ASCENDING), ("created_at", DESCENDING)])
    col("ve_crawl_pages").create_index([("crawl_id", ASCENDING)])
    col("ve_dfs_snapshots").create_index([("site_id", ASCENDING), ("kind", ASCENDING), ("created_at", DESCENDING)])
    col("ve_findings").create_index([("site_id", ASCENDING), ("crawl_id", ASCENDING)])
    col("ve_recommendations").create_index([("site_id", ASCENDING), ("status", ASCENDING), ("rule_id", ASCENDING), ("url", ASCENDING)])
    col("ve_targets").create_index([("site_id", ASCENDING), ("run_id", ASCENDING)])
    col("ve_targets").create_index([("site_id", ASCENDING), ("created_at", DESCENDING)])
    col("ve_baselines").create_index([("site_id", ASCENDING), ("keyword_set_version", ASCENDING), ("prompt_set_version", ASCENDING), ("complete", ASCENDING)])
    col("ve_llm_month_plans").create_index([("site_id", ASCENDING), ("month_start", ASCENDING), ("prompt_set_version", ASCENDING)])
    col("ve_platform_runs").create_index([("site_id", ASCENDING), ("month_start", ASCENDING)])
    # One stored run per (site, prompt set version, month, prompt, engine, run number) (ENG-06): each run is
    # upserted as its answer returns. Older docs with a repeated key (retried jobs before ENG-06) would stop
    # the index; that is logged, not fatal, and the upsert key still keeps new runs single.
    try:
        col("ve_platform_runs").create_index(
            [("site_id", ASCENDING), ("prompt_set_version", ASCENDING), ("month_start", ASCENDING), ("prompt_id", ASCENDING),
             ("engine", ASCENDING), ("run_number", ASCENDING)], unique=True, name="uniq_run",
            partialFilterExpression={"month_start": {"$exists": True}, "run_number": {"$exists": True}, "prompt_id": {"$exists": True}})
    except Exception as e:  # noqa: BLE001
        import logging
        logging.getLogger("dfve").warning("ve_platform_runs unique run index not made: %s", str(e)[:200])
    col("ve_bing_ranks").create_index([("site_id", ASCENDING), ("month_start", ASCENDING), ("keyword", ASCENDING), ("location", ASCENDING)], unique=True)
    col("ve_clarity_daily").create_index([("site_id", ASCENDING), ("device", ASCENDING), ("date", DESCENDING)])
    col("ve_clarity_pulls").create_index([("site_id", ASCENDING), ("project_id", ASCENDING), ("date", DESCENDING)])
    from . import cost_events, paid_cache
    paid_cache.ensure_indexes()
    # REF-06 cost ledger: ve_cost_events (one doc per paid call) and ve_cost_pulls (one doc per pull).
    cost_events.ensure_indexes()
