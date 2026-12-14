// node --test scripts/test-rec-decision.mjs
// Rec decisions (src/lib/plugin/recDecision.js, QA ENG-05): not applicable needs a reason, a rejection with a
// reason is an accepted exception, and the exception keeps the evidence it was decided on.
import test from "node:test";
import assert from "node:assert/strict";
import { DECISIONS, REASON_MIN, decisionUpdate } from "../src/lib/plugin/recDecision.js";

const rec = { evidence: { metrics: { word_count: 120 }, selector: null } };
const now = new Date("2027-03-17T10:00:00Z");
const DASH = /[–—]/;

test("approve stores no exception", () => {
  const d = decisionUpdate({ decision: "approved", reason: "looks right to me", by: "app:a@b.c", rec, now });
  assert.deepEqual(d.set, { status: "approved", decided_at: now, decided_by: "app:a@b.c", exception: null, approved_hash: null });
});

test("not applicable needs a reason and stores the evidence it was decided on", () => {
  for (const reason of [undefined, "", "   ", "short"]) {
    const d = decisionUpdate({ decision: "not_applicable", reason, by: "x", rec, now });
    assert.ok(d.error && !DASH.test(d.error), String(reason));
  }
  const d = decisionUpdate({ decision: "not_applicable", reason: "  Contact page,\n short on purpose  ", by: "wordpress:ann", rec, now });
  assert.equal(d.set.status, "not_applicable");
  assert.deepEqual(d.set.exception, { reason: "Contact page, short on purpose", decided_at: now, by: "wordpress:ann", evidence: rec.evidence });
});

test("reject without a reason keeps counting, with a reason it is an exception", () => {
  assert.equal(decisionUpdate({ decision: "rejected", by: "x", rec, now }).set.exception, null);
  assert.ok(decisionUpdate({ decision: "rejected", reason: "no", by: "x", rec, now }).error);
  const d = decisionUpdate({ decision: "rejected", reason: "We keep the brand title on purpose", by: "x", rec, now });
  assert.equal(d.set.exception.reason, "We keep the brand title on purpose");
  assert.equal(d.set.exception.evidence, rec.evidence);
});

test("unknown decisions are refused and long reasons are cut", () => {
  assert.ok(decisionUpdate({ decision: "resolved", by: "x", rec, now }).error);
  assert.deepEqual(DECISIONS, ["approved", "rejected", "not_applicable"]);
  const d = decisionUpdate({ decision: "not_applicable", reason: "x".repeat(900), by: "x", rec: null, now });
  assert.equal(d.set.exception.reason.length, 500);
  assert.equal(d.set.exception.evidence, null);
  assert.ok(REASON_MIN >= 10);
});

// QA G06: an applied change whose check still fails on the next crawl (applied_not_fixed) is decided again.
test("applied_not_fixed recs can be decided again", async () => {
  const { DECIDABLE } = await import("../src/lib/plugin/recDecision.js");
  assert.deepEqual(DECIDABLE, ["proposed", "applied_not_fixed"]);
});

// QA G05: a merged rec (one rec for every rule on the page and field with the same text) is decided once for all its
// rules; the exception keeps every rule's evidence so the engine reopens it when any of them changes.
test("a decision on a merged rec covers every rule it carries", () => {
  const members = [
    { rule_id: "title.too_short", key: ["title.too_short", "https://s.com/a/", null, null, null], evidence: { metrics: { length: 4 } } },
    { rule_id: "title.duplicate", key: ["title.duplicate", "https://s.com/a/", null, null, null], evidence: { metrics: { urls: 2 } } },
  ];
  const merged = { evidence: members[0].evidence, rule_ids: ["title.too_short", "title.duplicate"], members };
  const d = decisionUpdate({ decision: "not_applicable", reason: "Brand title kept on purpose", by: "app:a@b.c", rec: merged, now });
  assert.equal(d.set.status, "not_applicable");
  assert.deepEqual(d.set.exception.rule_ids, ["title.too_short", "title.duplicate"]);
  assert.deepEqual(d.set.exception.member_evidence, members.map((m) => ({ rule_id: m.rule_id, key: m.key, evidence: m.evidence })));
  assert.equal(decisionUpdate({ decision: "approved", by: "x", rec: merged, now }).set.exception, null);
  // A plain rec stores exactly what it did before.
  assert.equal("member_evidence" in decisionUpdate({ decision: "not_applicable", reason: "Brand title kept on purpose", by: "x", rec, now }).set.exception, false);
});

// expect_hash for content fields: the page hash recorded at approval, from the plugin's signed preview.
import { approvedHashOf, applyWithExpectHash } from "../src/lib/plugin/recDecision.js";
test("approval records the previewed page hash for content fields", () => {
  const H = "AB".repeat(32);
  const rec = { status: "proposed", post_id: 42, apply: { field: "answer_first", value: "x" },
    content_change: { changes: [{ field: "faq_block", post_id: 42, preview: { before_hash: "c".repeat(64) } }, { field: "answer_first", post_id: 42, preview: { before_hash: H } }] } };
  assert.equal(decisionUpdate({ decision: "approved", by: "t", rec }).set.approved_hash, H.toLowerCase());
  assert.equal(decisionUpdate({ decision: "rejected", by: "t", rec }).set.approved_hash, null);
  assert.equal(approvedHashOf({ ...rec, content_change: { changes: [{ field: "answer_first", post_id: 42 }] } }), null, "no preview, no hash");
  assert.equal(approvedHashOf({ ...rec, apply: { field: "seo_title" } }), null, "not a content field");
  assert.equal(approvedHashOf({ ...rec, content_change: { changes: [{ field: "answer_first", post_id: 42, preview: { before_hash: "zz" } }] } }), null, "bad hash");
});
test("dashboard apply carries expect_hash only for approved content recs with a recorded hash", () => {
  const H = "d".repeat(64);
  assert.deepEqual(applyWithExpectHash({ status: "approved", approved_hash: H, apply: { field: "evidence_block", value: "v" } }), { field: "evidence_block", value: "v", expect_hash: H });
  assert.deepEqual(applyWithExpectHash({ status: "proposed", approved_hash: H, apply: { field: "evidence_block", value: "v" } }), { field: "evidence_block", value: "v" });
  assert.deepEqual(applyWithExpectHash({ status: "approved", apply: { field: "faq_block", value: "v", expect_hash: "e".repeat(64) } }), { field: "faq_block", value: "v" }, "never passes an unrecorded hash");
  assert.deepEqual(applyWithExpectHash({ status: "approved", approved_hash: H, apply: { field: "seo_title", value: "v" } }), { field: "seo_title", value: "v" });
  assert.equal(applyWithExpectHash({ status: "approved", apply: null }), null);
});
