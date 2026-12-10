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
  assert.deepEqual(d.set, { status: "approved", decided_at: now, decided_by: "app:a@b.c", exception: null });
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
