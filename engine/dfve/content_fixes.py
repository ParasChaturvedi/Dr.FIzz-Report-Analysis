"""Content fixes the plugin can write into a page (GOAL-07).

The copywriter (copywriter.py, inside the monthly Claude limits) writes the ready text
for content-family findings: an answer-first intro, an FAQ block and internal link
anchors. This module turns that stored text into the exact change the WordPress plugin
takes on its signed content route (docs/content-changes-contract.md in the plugin repo,
fields.json version 3) and stamps it on the open recommendation as `content_change`.

No Claude call is made here: the text is the copy already written and checked. When the
copy is not written yet (this month's Claude budget or the run size was reached), the
change says so honestly and waits; nothing is invented to fill it.

Not built as an automatic change, with the reason on the rec:
  evidence blocks  facts and sources must come from the business, never from a model;
  image alt text   needs someone (or a reviewed vision step) to see each image.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from urllib.parse import urlsplit

from .db import col

FIELDS_VERSION = 3          # the plugin's fields.json version this contract was built against
MIN_PLUGIN = "0.7.0"
OPEN = ("proposed", "approved", "applied_not_fixed")
ANSWER_MAX = 1200
FAQ_MAX = 20

MANUAL = {
    "evidence.": "An evidence block needs facts and sources from the business itself, so DoctorFizz does not write it. "
                 "Add the source or case study by hand.",
    "img.alt_missing": "Alt text needs someone to look at each image, so it is not written automatically. Add it in the media library.",
}
WAITING = "The text for this change is not written yet. It is written in the next copy run inside this month's Claude budget."

_FAQ = re.compile(r"Q:\s*(.+?)\nA:\s*(.+?)(?=\n\s*\nQ:|\Z)", re.S)
_ANCHOR = re.compile(r'^On (\S+), link to (\S+) with the anchor text "(.+?)"', re.M)


def parse_faq(text: str) -> list[dict]:
    return [{"question": q.strip(), "answer": a.strip()} for q, a in _FAQ.findall(text or "") if q.strip() and a.strip()][:FAQ_MAX]


def parse_anchors(text: str) -> list[dict]:
    return [{"source": s, "target": t, "anchor": a} for s, t, a in _ANCHOR.findall(text or "")]


def _change_id(rec_id: str, i: int | None = None) -> str:
    """The plugin's recommendation_id: 1 to 40 of A-Z a-z 0-9 _ - (it becomes the insert marker)."""
    base = re.sub(r"[^A-Za-z0-9_-]", "", str(rec_id))[:36] or "rec"
    return base if i is None else f"{base}-{i}"


def _manual_reason(rule_id: str) -> str | None:
    for k, v in MANUAL.items():
        if rule_id == k or (k.endswith(".") and rule_id.startswith(k)):
            return v
    return None


def build(rec: dict) -> dict | None:
    """The content_change for one rec, or None when the rec is not a content fix."""
    rid = rec.get("rule_id") or ""
    kind = rec.get("copy_kind")
    manual = _manual_reason(rid)
    if manual:
        return {"status": "manual", "reason": manual, "fields_version": FIELDS_VERSION}
    if kind not in ("answer_first", "faq", "anchors"):
        if not rec.get("copy") and rec.get("copy_note") and (rid.startswith(("answer_first.", "faq.", "internal_links.", "linking."))
                                                             or rid in ("geo.faq_schema_missing", "gsc.question_gap")):
            return {"status": "waiting_copy", "reason": rec.get("copy_note") or WAITING, "fields_version": FIELDS_VERSION}
        return None
    text = rec.get("copy") or ""
    cid = str(rec.get("_id") or rec.get("id") or "")
    target = {"url": rec.get("url"), "post_id": rec.get("post_id")}
    if kind == "answer_first":
        t = text.strip()
        if not t or len(t) > ANSWER_MAX:
            return {"status": "manual", "reason": "The suggested intro is empty or longer than the plugin takes; add it by hand.", "fields_version": FIELDS_VERSION}
        changes = [{"change_id": _change_id(cid), **target, "field": "answer_first", "value": {"text": t}}]
    elif kind == "faq":
        items = parse_faq(text)
        if not items:
            return {"status": "manual", "reason": "The suggested FAQ could not be read into questions and answers; add it by hand.", "fields_version": FIELDS_VERSION}
        changes = [{"change_id": _change_id(cid), **target, "field": "faq_block", "value": {"items": items}}]
    else:
        # Only links whose source and target are on the rec's own site: copy text is never trusted to name an outside
        # host or a page on another site, so anything else is dropped rather than sent to the plugin.
        links = [a for a in parse_anchors(text) if _same_host(a["source"], rec.get("url")) and _same_host(a["target"], rec.get("url"))]
        if not links:
            return {"status": "manual", "reason": "No usable link in the suggested text; add it by hand.", "fields_version": FIELDS_VERSION}
        # The link is written on the SOURCE page (the anchor text must already be on it), pointing at the target.
        changes = [{"change_id": _change_id(cid, i), "url": a["source"], "post_id": rec.get("post_id") if _same(a["source"], rec.get("url")) else None,
                    "field": "internal_link", "value": {"anchor": a["anchor"], "url": a["target"]}} for i, a in enumerate(links)]
    return {"status": "ready", "fields_version": FIELDS_VERSION, "min_plugin": MIN_PLUGIN, "changes": changes,
            "copy_written_at": rec.get("copy_written_at")}


def _same_host(a, b) -> bool:
    h = lambda u: (urlsplit(u or "").hostname or "").lower().removeprefix("www.")  # noqa: E731
    return bool(h(a)) and h(a) == h(b) and (urlsplit(a).scheme in ("http", "https"))


def _same(a, b) -> bool:
    n = lambda u: (u or "").split("#")[0].rstrip("/").lower()  # noqa: E731
    return bool(a) and n(a) == n(b)


def stamp(site_id: str, now: datetime | None = None) -> dict:
    """Write content_change on every open rec of the site. Approved changes keep the change they were approved
    with (the owner saw that before and after), so only proposed and applied_not_fixed recs are rebuilt."""
    now = now or datetime.now(timezone.utc)
    rc = col("ve_recommendations")
    counts = {"ready": 0, "manual": 0, "waiting_copy": 0}
    for r in rc.find({"site_id": site_id, "status": {"$in": list(OPEN)}},
                     {"rule_id": 1, "copy": 1, "copy_kind": 1, "copy_note": 1, "copy_written_at": 1, "url": 1, "post_id": 1, "status": 1, "content_change": 1}):
        if r["status"] == "approved" and (r.get("content_change") or {}).get("status") == "ready":
            counts["ready"] += 1
            continue
        cc = build(r)
        if cc is None:
            if r.get("content_change"):
                rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$unset": {"content_change": ""}})
            continue
        counts[cc["status"]] = counts.get(cc["status"], 0) + 1
        if {k: v for k, v in (r.get("content_change") or {}).items() if k != "built_at"} != cc:
            rc.update_one({"_id": r["_id"], "status": r["status"]}, {"$set": {"content_change": {**cc, "built_at": now}}})
    return counts
