// node --test scripts/test-apply-fields.mjs : #9 changes allowlist (mirrors engine rules.APPLY_FIELDS).
import test from "node:test";
import assert from "node:assert/strict";
import { APPLY_FIELDS, fieldAllowed, valueText, sameApplied, applyKey } from "../src/lib/plugin/applyFields.js";

test("allowlist: text fields plus the structured FAQ and evidence blocks from 0.7.0", () => {
  assert.deepEqual(Object.keys(APPLY_FIELDS), ["seo_title", "seo_description", "answer_first", "faq_block", "evidence_block"]);
  for (const f of ["faq_block", "evidence_block"]) {
    assert.equal(APPLY_FIELDS[f], "0.7.0");
    assert.equal(fieldAllowed(f, "check", "0.6.2").status, 409);
    assert.equal(fieldAllowed(f, "check", null).status, 409);
    assert.equal(fieldAllowed(f, "applied", "0.7.0").ok, true);
    assert.equal(fieldAllowed(f, "rolled_back", "0.6.2").ok, true);
  }
  for (const f of ["schema_jsonld", "llms_txt", "anchors", "x", undefined]) {
    assert.equal(fieldAllowed(f, "check", "9.9.9").status, 400);
  }
});

test("answer_first needs plugin 0.7.0 to write; rollback always accepted", () => {
  assert.equal(fieldAllowed("seo_title", "check", null).ok, true);
  assert.equal(fieldAllowed("answer_first", "check", null).status, 409);
  assert.equal(fieldAllowed("answer_first", "applied", "0.6.2").status, 409);
  assert.equal(fieldAllowed("answer_first", "applied", "0.7.0").ok, true);
  assert.equal(fieldAllowed("answer_first", "rolled_back", "0.6.2").ok, true);
  assert.ok(!/[–—]/.test(fieldAllowed("answer_first", "check", "0.6.2").error));
});

test("content values compare by their text", () => {
  assert.equal(valueText({ text: "Hello" }), "Hello");
  assert.equal(valueText("Hi"), "Hi");
  assert.equal(valueText(null), null);
});

test("structured values compare by their parts, not their JSON text", () => {
  const approved = { items: [{ question: "Do you ship abroad?", answer: "Yes, to 40 countries." }] };
  const sent = JSON.stringify({ heading: "", items: [{ question: "Do you ship abroad?", answer: "Yes, to <strong>40</strong> countries." }] });
  assert.equal(sameApplied("faq_block", approved, sent), true);
  assert.equal(sameApplied("faq_block", approved, JSON.stringify({ items: [{ question: "Do you ship?", answer: "Yes." }] })), false);
  assert.equal(sameApplied("faq_block", approved, "Q: Do you ship abroad?"), false);
  const cite = { claim_anchor: "Rated 4.8 of 5", source_text: "Trustpilot", source_url: "https://t.example/r" };
  assert.equal(sameApplied("evidence_block", cite, JSON.stringify(cite)), true);
  assert.equal(sameApplied("evidence_block", cite, JSON.stringify({ ...cite, source_url: "https://other.example/" })), false);
  assert.equal(applyKey("evidence_block", "not json"), null);
  assert.equal(sameApplied("seo_title", "A &amp; B", "A & B"), true);
});
