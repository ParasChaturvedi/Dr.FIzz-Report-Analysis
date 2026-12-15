"""ghost_draft job (stub writer, test database only) and the ghost measure track."""
from datetime import datetime, timedelta, timezone

from bson import ObjectId

from dfve import ghost_draft, measure_targets
from dfve.db import col

SITE = "engine-test-ghost"
LONG = " ".join(["We keep your books tidy and send monthly reports."] * 60)


def _rec(**extra):
    doc = {"site_id": SITE, "rule_id": "ghost_query.new_page", "status": "proposed", "query": "invoice template uk",
           "url": "https://acme.test/",
           "evidence": {"metrics": {"query": "invoice template uk", "picked_page": "https://acme.test/",
                                    "proposed": {"title": "Invoice template uk", "slug": "invoice-template-uk", "anchor": "invoice template uk"},
                                    "cluster": [{"query": "invoice template uk"}, {"query": "uk invoice templates"}]}}}
    doc.update(extra)
    return col("ve_recommendations").insert_one(doc).inserted_id


def test_check_gate():
    b = {"query": "invoice template uk", "sections": [], "source": "We send 12 reports a year."}
    ok, why = ghost_draft.check(b, {"content_html": "<p>An invoice template uk businesses use — lists the items.</p><p>" + LONG + "</p>", "excerpt": "x"})
    assert why is None and "—" not in ok["content_html"]
    bad, why = ghost_draft.check(b, {"content_html": "<p>Start here.</p><p>" + LONG + " invoice template uk</p>"})
    assert bad is None and "first sentence" in why
    bad, why = ghost_draft.check(b, {"content_html": "<p>An invoice template uk costs 49 pounds.</p><p>" + LONG + "</p>"})
    assert bad is None and "49" in why
    ok, _ = ghost_draft.check(b, {"content_html": "<p>An invoice template uk lists 12 items.</p><script>x()</script><div onclick=1><p>" + LONG + "</p></div>"})
    assert "<script" not in ok["content_html"] and "<div" not in ok["content_html"]


def test_job_writes_draft_change_and_failure():
    try:
        rid = _rec()
        seen = {}

        def writer(b):
            seen.update(b)
            return {"content_html": "<p>x</p>", "excerpt": "e", "words": 500}, None
        res = ghost_draft.run({"site_id": SITE, "payload": {"rec_id": str(rid)}}, writer=writer)
        assert res["ok"] is True
        assert seen["title"] == "Invoice template uk" and seen["sections"] == ["uk invoice templates"]
        g = col("ve_recommendations").find_one({"_id": rid})["ghost"]
        assert g["status"] == "draft_ready" and g["page_change"]["field"] == "ghost_page"
        assert g["page_change"]["value"]["slug"] == "invoice-template-uk" and g["page_change"]["value"]["rec_id"] == str(rid)

        rid2 = _rec(query="uk invoice")
        res = ghost_draft.run({"site_id": SITE, "payload": {"rec_id": str(rid2)}}, writer=lambda b: (None, "budget used up"))
        assert res["ok"] is False
        g2 = col("ve_recommendations").find_one({"_id": rid2})["ghost"]
        assert g2["status"] == "draft_failed" and g2["draft_error"] == "budget used up"

        other = col("ve_recommendations").insert_one({"site_id": SITE, "rule_id": "meta.title_missing"}).inserted_id
        assert "skipped" in ghost_draft.run({"site_id": SITE, "payload": {"rec_id": str(other)}}, writer=writer)
    finally:
        col("ve_recommendations").delete_many({"site_id": SITE})


def test_measure_row_and_track():
    snap = {"created_at": datetime.now(timezone.utc), "ghost_rows": [
        {"query": "invoice template uk", "page": "https://acme.test/invoice-template-uk/", "impressions": 300, "clicks": 4, "position": 14.0},
        {"query": "invoice template uk", "page": "https://acme.test/", "impressions": 100, "clicks": 0, "position": 30.0}]}
    row = measure_targets.ghost_query_row(snap, "invoice template uk", "https://acme.test/invoice-template-uk/")
    assert row["picked_is_new_page"] is True and row["position"] == 18.0 and row["new_page"]["clicks"] == 4
    assert measure_targets.ghost_query_row({"top_queries": []}, "x", None) is None
    assert measure_targets.ghost_query_row({"ghost_rows": []}, "x", None)["found"] is False
    try:
        rid = _rec(ghost={"page": {"url": "https://acme.test/invoice-template-uk/"},
                          "measure": {"started_at": datetime.now(timezone.utc) - timedelta(days=7), "baseline": {"position": 27.4}}})
        old = _rec(ghost={"measure": {"started_at": datetime.now(timezone.utc) - timedelta(days=120)}})
        out = measure_targets.ghost_tracks(SITE, snap)
        assert out == {"tracked": 1, "flipped": 1, "ended": 1}
        assert col("ve_recommendations").find_one({"_id": rid})["ghost"]["measure"]["latest"]["picked_is_new_page"] is True
        assert col("ve_recommendations").find_one({"_id": old})["ghost"]["measure"]["ended_at"]
    finally:
        col("ve_recommendations").delete_many({"site_id": SITE})
