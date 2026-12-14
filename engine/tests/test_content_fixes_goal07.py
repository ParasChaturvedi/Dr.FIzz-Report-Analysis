"""GOAL-07: content changes built from the stored copy, in the plugin's fields.json v3 shape."""
from datetime import datetime, timezone

from bson import ObjectId

from dfve import content_fixes as cf
from dfve.db import col

SITE = "engine-test-goal07"


def _rec(**kw):
    return {"_id": ObjectId(), "site_id": SITE, "status": "proposed", "url": "https://a.test/svc/", "post_id": 7, **kw}


def test_answer_first_and_faq_shapes():
    r = _rec(rule_id="answer_first.missing", copy_kind="answer_first", copy="Acme fixes boilers the same day in Leeds.")
    cc = cf.build(r)
    assert cc["status"] == "ready" and cc["fields_version"] == 3
    ch = cc["changes"][0]
    assert ch["field"] == "answer_first" and ch["value"] == {"text": "Acme fixes boilers the same day in Leeds."}
    assert ch["post_id"] == 7 and len(ch["change_id"]) <= 40
    faq = cf.build(_rec(rule_id="faq.missing", copy_kind="faq", copy="Q: How long?\nA: One day.\n\nQ: Cost?\nA: From the quote."))
    assert faq["changes"][0]["value"] == {"items": [{"question": "How long?", "answer": "One day."}, {"question": "Cost?", "answer": "From the quote."}]}


def test_anchors_go_on_the_source_page():
    copy = ('On https://a.test/blog/x/, link to https://a.test/svc/ with the anchor text "boiler repair" (money page)\n'
            'On https://a.test/blog/y/, link to https://a.test/svc/ with the anchor text "same day repair"')
    cc = cf.build(_rec(rule_id="internal_links.orphan", copy_kind="anchors", copy=copy))
    assert [c["url"] for c in cc["changes"]] == ["https://a.test/blog/x/", "https://a.test/blog/y/"]
    assert cc["changes"][0]["value"] == {"anchor": "boiler repair", "url": "https://a.test/svc/"}
    assert cc["changes"][0]["post_id"] is None  # not the rec's own page
    assert cc["changes"][0]["change_id"] != cc["changes"][1]["change_id"]


def test_offsite_links_are_dropped():
    copy = ('On https://a.test/blog/x/, link to https://other.example/page/ with the anchor text "outside"\n'
            'On https://evil.example/p/, link to https://a.test/svc/ with the anchor text "wrong source"\n'
            'On https://www.a.test/blog/z/, link to https://a.test/svc/ with the anchor text "kept"')
    cc = cf.build(_rec(rule_id="internal_links.orphan", copy_kind="anchors", copy=copy))
    assert [c["value"]["anchor"] for c in cc["changes"]] == ["kept"]
    only_bad = cf.build(_rec(rule_id="internal_links.orphan", copy_kind="anchors",
                             copy='On https://a.test/x/, link to https://other.example/ with the anchor text "no"'))
    assert only_bad["status"] == "manual"


def test_honest_manual_and_waiting():
    assert cf.build(_rec(rule_id="evidence.unsourced_claims"))["status"] == "manual"
    assert cf.build(_rec(rule_id="img.alt_missing"))["status"] == "manual"
    w = cf.build(_rec(rule_id="answer_first.missing", copy=None, copy_note="Suggested text is written in the next copy run."))
    assert w["status"] == "waiting_copy" and "changes" not in w
    assert cf.build(_rec(rule_id="title.missing", copy_kind="seo_title", copy="x")) is None


def test_stamp_keeps_approved_change():
    rc = col("ve_recommendations")
    rc.delete_many({"site_id": SITE})
    a = _rec(rule_id="answer_first.missing", copy_kind="answer_first", copy="New text.")
    b = _rec(rule_id="answer_first.missing", copy_kind="answer_first", copy="Newer text.", status="approved",
             content_change={"status": "ready", "changes": [{"field": "answer_first", "value": {"text": "Approved text."}}]})
    rc.insert_many([a, b])
    out = cf.stamp(SITE, now=datetime.now(timezone.utc))
    assert out["ready"] == 2
    assert rc.find_one({"_id": a["_id"]})["content_change"]["changes"][0]["value"]["text"] == "New text."
    assert rc.find_one({"_id": b["_id"]})["content_change"]["changes"][0]["value"]["text"] == "Approved text."
    rc.delete_many({"site_id": SITE})
