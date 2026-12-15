// node --test scripts/test-auto-apply.mjs
// AUTO-APPLY pure rules (src/lib/plugin/autoApplyCore.js). No network, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { autoApplyConfig, autoApplyKilled, autoStatusOf, pendingAutoItems, cleanResult, refusalText, isRetryable, clampMax, AUTO_RESEND_MIN, AUTO_RETRY_MIN } from "../src/lib/plugin/autoApplyCore.js";

const meta = { plugin_version: "0.9.0", content_changes: { fields_version: 3, fields: ["answer_first", "faq_block", "ghost_page"], enabled: true } };
const H = "a".repeat(64);
const ch = (o = {}) => ({ change_id: "65a1b2c3d4e5f6a7b8c9d0e1", post_id: 42, url: "https://a.test/x/", field: "answer_first", value: { text: "Hi." }, preview: { before_hash: H }, ...o });
const rec = (o = {}, changes = [ch()]) => ({ _id: "65a1b2c3d4e5f6a7b8c9d0ff", status: "approved", decided_at: "2026-12-01T00:00:00Z", decided_by: "app:o@x.test", content_change: { status: "ready", changes }, ...o });
const NOW = Date.parse("2026-12-15T10:00:00Z");

test("default off; kill switch wins", () => {
  assert.equal(autoApplyConfig(null, {}).enabled, false);
  assert.equal(autoApplyConfig({ auto_apply: true }, {}).enabled, true);
  const k = autoApplyConfig({ auto_apply: true }, { DF_AUTO_APPLY_KILL: "1" });
  assert.equal(k.enabled, false); assert.equal(k.killed, true); assert.equal(k.switched_on, true);
  assert.equal(autoApplyKilled({}), false);
  assert.equal(clampMax(undefined), 5); assert.equal(clampMax(500), 20); assert.equal(clampMax(3), 3);
});

test("serves only approved, previewed, gated, not applied changes", () => {
  assert.equal(autoStatusOf(rec(), ch(), { meta, now: NOW }).serve, true);
  assert.equal(autoStatusOf(rec({ status: "proposed" }), ch(), { meta, now: NOW }).state, "not_approved");
  assert.equal(autoStatusOf(rec(), ch({ preview: null }), { meta, now: NOW }).state, "needs_preview");
  assert.equal(autoStatusOf(rec(), ch({ applied: { at: 1 } }), { meta, now: NOW }).state, "applied");
  assert.equal(autoStatusOf(rec(), ch({ rolled_back_at: 1 }), { meta, now: NOW }).state, "rolled_back");
  assert.equal(autoStatusOf(rec(), ch({ field: "image_alt" }), { meta, now: NOW }).state, "blocked");
  assert.equal(autoStatusOf(rec(), ch(), { meta, enabled: false, now: NOW }).state, "off");
});

test("refused waits for a new preview; failed and sent come back after their wait", () => {
  const at = new Date(NOW - 60000);
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "refused", reason: "no writer", hash: H, at } }), { meta, now: NOW + 864e5 }).state, "refused");
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "refused", hash: "b".repeat(64), at } }), { meta, now: NOW }).serve, true);
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "failed", hash: H, at } }), { meta, now: NOW }).state, "failed");
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "failed", hash: H, at } }), { meta, now: NOW + AUTO_RETRY_MIN * 60000 }).serve, true);
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "sent", hash: H, at } }), { meta, now: NOW }).state, "sent");
  assert.equal(autoStatusOf(rec(), ch({ auto: { state: "sent", hash: H, at } }), { meta, now: NOW + AUTO_RESEND_MIN * 60000 }).serve, true);
});

test("pending items carry the exact apply body and respect the cap", () => {
  const many = Array.from({ length: 8 }, (_, i) => rec({ _id: `65a1b2c3d4e5f6a7b8c9d0${String(i).padStart(2, "0")}` }));
  const items = pendingAutoItems(many, { meta, max: 3, now: NOW });
  assert.equal(items.length, 3);
  assert.equal(items[0].expect_hash, H);
  assert.equal(items[0].body.action, "apply");
  assert.equal(items[0].body.expect_hash, H);
  assert.equal(items[0].creates_draft, false);
  const g = pendingAutoItems([rec({}, [ch({ field: "ghost_page", post_id: null, url: null, value: { title: "T" } })])], { meta, now: NOW });
  assert.equal(g[0].creates_draft, true);
  assert.equal(pendingAutoItems([rec({ status: "proposed" })], { meta, now: NOW }).length, 0);
});

test("reports are cleaned; refusal text is honest", () => {
  assert.equal(cleanResult({ rec_id: "x", change_id: "a", index: 0, outcome: "applied" }).ok, false);
  assert.equal(cleanResult({ rec_id: "65a1b2c3d4e5f6a7b8c9d0ff", change_id: "a", index: 0, outcome: "deleted" }).ok, false);
  const c = cleanResult({ rec_id: "65a1b2c3d4e5f6a7b8c9d0ff", change_id: "abc", index: 0, outcome: "refused", code: "dfve_no_writer", message: "Your theme already prints this." });
  assert.equal(c.ok, true);
  assert.equal(refusalText(c.result.code, c.result.message), "Your theme already prints this.");
  assert.match(refusalText("dfve_content_changed"), /re-approve/);
  assert.equal(isRetryable("dfve_busy"), true); assert.equal(isRetryable("dfve_content_changed"), false);
  assert.ok(!/[–—]/.test(refusalText("x", "a — b")));
});
