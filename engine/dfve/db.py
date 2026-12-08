"""Mongo access. The engine writes only ve_* collections; it reads plugin_sites and plugin_inventory."""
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
    col("ve_bing_ranks").create_index([("site_id", ASCENDING), ("month_start", ASCENDING), ("keyword", ASCENDING), ("location", ASCENDING)], unique=True)
    col("ve_clarity_daily").create_index([("site_id", ASCENDING), ("device", ASCENDING), ("date", DESCENDING)])
    col("ve_clarity_pulls").create_index([("site_id", ASCENDING), ("project_id", ASCENDING), ("date", DESCENDING)])
    from . import paid_cache
    paid_cache.ensure_indexes()
