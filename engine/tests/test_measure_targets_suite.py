"""Row 104: SEO suite edits (source seo_suite) show on the per target timeline, labelled with their source."""
from datetime import datetime, timedelta, timezone

from dfve import measure_targets
from dfve.db import col

SID = "test-suite-timeline"


def test_suite_edits_in_timeline():
    c = col("ve_changes")
    c.delete_many({"site_id": SID})
    now = datetime.now(timezone.utc)
    try:
        c.insert_many([
            {"site_id": SID, "url": "https://acme.test/a/", "action": "applied", "at": now, "field": "seo_title", "source": "seo_suite", "suite_source": "bulk"},
            {"site_id": SID, "url": "https://acme.test/a", "action": "applied", "at": now - timedelta(days=1), "field": "seo_description", "recommendation_id": "r1"},
        ])
        out = measure_targets._changes_by_url(SID, now - timedelta(days=30))
        rows = out[measure_targets._norm("https://acme.test/a")]
        assert [r["source"] for r in rows] == ["seo_suite", "doctorfizz"]
        assert rows[0]["suite_source"] == "bulk"
    finally:
        c.delete_many({"site_id": SID})
