// node --test scripts/test-apply-fields.mjs : #9 changes allowlist (mirrors engine rules.APPLY_FIELDS).
import test from "node:test";
import assert from "node:assert/strict";
import { APPLY_FIELDS, fieldAllowed, valueText } from "../src/lib/plugin/applyFields.js";

test("allowlist: text fields only", () => {
  assert.deepEqual(Object.keys(APPLY_FIELDS), ["seo_title", "seo_description", "answer_first"]);
  for (const f of ["faq_block", "evidence_block", "schema_jsonld", "llms_txt", "anchors", "x", undefined]) {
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
