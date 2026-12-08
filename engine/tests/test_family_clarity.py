"""Microsoft Clarity: tag detection in the crawl, the daily pull job (app call mocked)
and the clarity family over ve_clarity_daily rows. No Clarity or app API is called."""
import re
from datetime import datetime, timedelta, timezone

import pytest

from dfve import clarity_pull, crawl, families, worker
from dfve.db import col
from dfve.families import clarity
from _family_ctx import BASE, mkctx, page, run, target

DASH = re.compile("[–—]")
U = lambda p: BASE.rstrip("/") + p  # noqa: E731
SID = "engine-test-clarity"


def ev(pct=None, count=None, sessions=None):
    return {"sessions_pct": pct, "count": count, "sessions": sessions}


def row(path, date, sessions, *, rage=None, dead=None, qb=None, js=None, scroll=None, query=""):
    return {"url": U(path) + query, "device": "all", "date": date, "sessions": sessions, "scroll_depth": scroll,
            "engagement_time": {"total_s": 60, "active_s": 30},
            "rage_clicks": ev(rage) if rage is not None else None, "dead_clicks": ev(dead) if dead is not None else None,
            "quick_backs": ev(qb) if qb is not None else None, "js_errors": ev(js) if js is not None else None, "excessive_scroll": None}


def cctx(pages, rows, **kw):
    ctx = mkctx(pages, **kw)
    ctx["clarity"] = {"project_id": "abc123xyz", "since": "2026-11-10", "days": 28, "rows": rows}
    return ctx


def by(res, rule):
    return {f["url"]: f for f in res["findings"] if f["rule_id"] == rule}


def test_flags_money_page_with_real_numbers():
    pages = [page("/", title="Acme"), page("/services/payroll/", title="Payroll services", words=900),
             page("/blog/tips/", title="Tips", words=900)]
    rows = [row("/services/payroll/", "2026-12-01", 100, rage=10, dead=20, qb=10, js=1, scroll=18),
            row("/services/payroll/", "2026-12-02", 100, rage=4, dead=10, qb=10, js=1, scroll=22, query="?utm_source=x"),
            row("/blog/tips/", "2026-12-01", 500, rage=50, dead=50, qb=50, js=50, scroll=5)]
    res = run(clarity, "clarity", cctx(pages, rows))
    assert res["status"]["clarity"]["status"] == "ok"
    rage = by(res, "clarity.rage_clicks")
    assert list(rage) == [U("/services/payroll/")], "blog post is not a money page and not a target"
    f = rage[U("/services/payroll/")]
    m = f["evidence"]["metrics"]
    assert m["sessions"] == 200 and m["rage_clicks_pct"] == 7.0 and m["days_with_data"] == 2
    assert f["priority"] == 2 and f["family"] == "Engagement" and f["apply_field"] is None
    assert "https://clarity.microsoft.com/projects/view/abc123xyz/dashboard" in f["fix"] and "7%" in f["problem"]
    assert by(res, "clarity.dead_clicks")[U("/services/payroll/")]["evidence"]["metrics"]["dead_clicks_pct"] == 15.0
    assert not by(res, "clarity.quick_backs"), "10% is under 15%"
    assert not by(res, "clarity.js_errors")
    low = by(res, "clarity.low_scroll")[U("/services/payroll/")]
    assert low["evidence"]["metrics"]["scroll_depth"] == 20.0 and low["priority"] == 3, "20 is not below the very low mark"
    assert res["checked"]["clarity"] == {f"clarity.{r}" for r in clarity.RULES}
    for x in res["findings"]:
        assert not DASH.search(x["problem"] + x["fix"])


def test_target_page_min_sessions_and_missing_metrics():
    pages = [page("/guide/payroll-costs/", title="Payroll costs", words=200)]
    tg = [target("payroll costs", "/guide/payroll-costs/")]
    rows = [row("/guide/payroll-costs/", "2026-12-01", 150, js=20, scroll=10)]
    res = run(clarity, "clarity", cctx(pages, rows, targets=tg))
    js = by(res, "clarity.js_errors")[U("/guide/payroll-costs/")]
    assert js["priority"] == 1 and js["evidence"]["metrics"]["target_keyword"] == "payroll costs"
    assert not by(res, "clarity.low_scroll"), "short page: scroll not checked"
    # rage, dead and quick back were not in the data: not checked, so their open recs are not resolved
    assert res["checked"]["clarity"] == {"clarity.js_errors"}
    few = run(clarity, "clarity", cctx(pages, [row("/guide/payroll-costs/", "2026-12-01", 99, js=90)], targets=tg))
    assert not few["findings"] and few["checked"]["clarity"] == set()


def test_skip_when_not_connected_or_empty():
    ctx = mkctx([page("/", title="Acme")])
    ctx["clarity"] = None
    assert run(clarity, "clarity", ctx)["status"]["clarity"]["status"] == "skipped"
    ctx["clarity"] = {"project_id": "abc123xyz", "rows": [], "days": 28}
    st = run(clarity, "clarity", ctx)["status"]["clarity"]
    assert st["status"] == "skipped" and "no daily data" in st["note"]


def test_crawl_detects_clarity_tag():
    snippet = '<script>(function(c,l,a,r,i,t,y){t=l.createElement(r);t.src="https://www.clarity.ms/tag/"+i;})(window, document, "clarity", "script", "AbC123xyz");</script>'
    p = crawl.parse_page(U("/"), U("/"), f"<html><head>{snippet}</head><body><h1>x</h1></body></html>", "acme.test")
    assert p["clarity_tag"] is True and p["clarity_project_id"] == "abc123xyz"
    q = crawl.parse_page(U("/"), U("/"), '<html><head><script async src="https://www.clarity.ms/tag/zz99yy88"></script></head></html>', "acme.test")
    assert q["clarity_project_id"] == "zz99yy88"
    n = crawl.parse_page(U("/"), U("/"), "<html><body>no tag</body></html>", "acme.test")
    assert n["clarity_tag"] is False and n["clarity_project_id"] is None
    s = crawl.clarity_summary([{**p}, {**n}, {"url": "old crawl page"}])
    assert s == {"found": True, "project_ids": ["abc123xyz"], "pages_with_tag": 1, "pages_checked": 2}


# ---------------- database (drfizz_paritytest) ----------------

@pytest.fixture
def site():
    def wipe():
        for c in ("plugin_sites", "ve_connections", "ve_jobs", "ve_clarity_daily"):
            col(c).delete_many({"site_id": SID})
    wipe()
    col("plugin_sites").insert_one({"site_id": SID, "status": "connected", "host": "acme-clarity.test", "last_seen_at": datetime.now(timezone.utc)})
    yield col("plugin_sites").find_one({"site_id": SID})
    wipe()


class Resp:
    def __init__(self, status, data):
        self.status_code, self._d = status, data

    def json(self):
        return self._d


def test_daily_job_only_when_connected_and_once_a_day(site):
    assert worker.schedule_clarity(site) == 0, "not connected"
    col("ve_connections").insert_one({"site_id": SID, "provider": "clarity", "status": "connected", "clarity_project_id": "abc123xyz"})
    assert worker.schedule_clarity(site) == 1
    assert worker.schedule_clarity(site) == 0, "open job"
    col("ve_jobs").update_many({"site_id": SID, "type": "clarity"}, {"$set": {"status": "done"}})
    assert worker.schedule_clarity(site) == 0, "already ran today"
    col("ve_jobs").update_many({"site_id": SID, "type": "clarity"}, {"$set": {"created_at": clarity_pull.day_start() - timedelta(minutes=1)}})
    assert worker.schedule_clarity(site) == 1, "next UTC day"
    assert "clarity" in worker.HANDLERS


def test_pull_calls_the_app(site, monkeypatch):
    assert clarity_pull.pull(SID)["status"] == "skipped"
    col("ve_connections").insert_one({"site_id": SID, "provider": "clarity", "status": "connected", "clarity_project_id": "abc123xyz"})
    calls = []

    def post(url, json=None, headers=None, timeout=None):
        calls.append((url, json, headers))
        return Resp(200, {"ok": True, "result": {"status": "ok", "rows": 12, "error": None}, "skipped": None})

    monkeypatch.setattr(clarity_pull.httpx, "post", post)
    monkeypatch.setattr(clarity_pull, "engine_secret", lambda: "s" * 64)
    r = clarity_pull.pull(SID)
    assert r["status"] == "ok" and r["rows"] == 12
    assert calls[0][0].endswith("/api/engine/clarity-pull") and calls[0][1] == {"site_id": SID} and calls[0][2]["x-dfve-engine"] == "s" * 64
    monkeypatch.setattr(clarity_pull.httpx, "post", lambda *a, **k: Resp(403, {"error": "forbidden"}))
    assert clarity_pull.pull(SID)["status"] == "error"


def test_build_ctx_reads_last_28_days(site):
    today = datetime.now(timezone.utc).date()
    col("ve_connections").insert_one({"site_id": SID, "provider": "clarity", "status": "connected", "clarity_project_id": "abc123xyz",
                                      "updated_at": datetime.now(timezone.utc)})
    col("ve_clarity_daily").insert_many([
        {"site_id": SID, "project_id": "abc123xyz", "device": "all", "date": today.isoformat(), "url": U("/"), "sessions": 5},
        {"site_id": SID, "project_id": "abc123xyz", "device": "Mobile", "date": today.isoformat(), "url": U("/"), "sessions": 3},
        {"site_id": SID, "project_id": "abc123xyz", "device": "all", "date": (today - timedelta(days=40)).isoformat(), "url": U("/"), "sessions": 9},
        {"site_id": SID, "project_id": "old0project", "device": "all", "date": today.isoformat(), "url": U("/"), "sessions": 7},
    ])
    ctx = families.build_ctx(site, {"pages": [], "base": BASE})
    assert ctx["clarity"]["project_id"] == "abc123xyz" and [r["sessions"] for r in ctx["clarity"]["rows"]] == [5]
    col("ve_connections").delete_many({"site_id": SID})
    assert families.build_ctx(site, {"pages": [], "base": BASE})["clarity"] is None
