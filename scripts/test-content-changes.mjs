// node --test scripts/test-content-changes.mjs
// GOAL-08 / GOAL-15 pure helpers (src/lib/plugin/contentChangesCore.js). No network, no database.
import test from "node:test";
import assert from "node:assert/strict";
import { contentGate, sanitizeContentMeta, buildBody, lineDiff, compactDiff, liveCheckDoc, errorText, pointsText } from "../src/lib/plugin/contentChangesCore.js";

const meta = { plugin_version: "0.7.0", content_changes: { route: "doctorfizz/v1/content-changes", fields_version: 3, fields: ["answer_first", "faq_block", "internal_link"], enabled: true } };
const ch = { change_id: "65a1b2c3d4e5f6a7b8c9d0e1", post_id: 42, url: "https://a.test/x/", field: "answer_first", value: { text: "Hi." } };

test("gate follows the contract checklist", () => {
  assert.equal(contentGate(meta, "answer_first").ok, true);
  assert.equal(contentGate({ plugin_version: "0.7.0" }, "answer_first").ok, false);
  assert.equal(contentGate({ ...meta, plugin_version: "0.6.1" }, "faq_block").ok, false);
  assert.equal(contentGate({ ...meta, content_changes: { ...meta.content_changes, enabled: false } }, "faq_block").ok, false);
  assert.equal(contentGate({ ...meta, content_changes: { ...meta.content_changes, fields_version: 2 } }, "faq_block").ok, false);
  assert.equal(contentGate(meta, "image_alt").ok, false);
  assert.equal(contentGate(meta, "seo_title").ok, false);
});

test("meta is cleaned", () => {
  assert.equal(sanitizeContentMeta(null), null);
  assert.deepEqual(sanitizeContentMeta({ fields_version: "3", fields: ["answer_first", "evil"], enabled: false }), { route: null, fields_version: 3, fields: ["answer_first"], enabled: false });
});

test("bodies: apply needs the previewed hash, rollback carries no value", () => {
  const p = buildBody("preview", ch);
  assert.deepEqual(p, { action: "preview", fields_version: 3, recommendation_id: ch.change_id, object_type: "post", field: "answer_first", post_id: 42, value: { text: "Hi." } });
  assert.throws(() => buildBody("apply", ch), /Preview/);
  const a = buildBody("apply", ch, { expectHash: "a".repeat(64) });
  assert.equal(a.expect_hash, "a".repeat(64));
  assert.equal(a.live_check, true);
  const r = buildBody("rollback", ch);
  assert.equal(r.value, undefined);
  assert.throws(() => buildBody("apply", { ...ch, change_id: "bad id!" }, { expectHash: "a".repeat(64) }));
  assert.equal(buildBody("status", { ...ch, post_id: null }).url, "https://a.test/x/");
});

test("diff shows added lines with context", () => {
  const d = lineDiff("a\nb\nc", "a\nnew\nb\nc");
  assert.deepEqual(d.map((x) => x.op), ["same", "add", "same", "same"]);
  const long = Array.from({ length: 20 }, (_, i) => `l${i}`);
  const c = compactDiff(lineDiff(long.join("\n"), [...long.slice(0, 10), "X", ...long.slice(10)].join("\n")), 1);
  assert.ok(c.some((x) => x.op === "gap") && c.some((x) => x.op === "add" && x.text === "X"));
});

test("only a confirmed live check feeds the provisional rescore", () => {
  assert.equal(liveCheckDoc({ siteId: "s", url: "u", field: "faq_block", live: { status: "missing" } }), null);
  const d = liveCheckDoc({ siteId: "s", url: "u", field: "faq_block", recId: "r", changeId: "c", live: { status: "confirmed", http_code: 200 } });
  assert.equal(d.update.$set.status, "done");
  assert.equal(d.update.$set.last.status, "live");
  assert.deepEqual(d.update.$unset, { rechecked_at: "" });
});

test("owner text has no long dashes", () => {
  for (const c of ["dfve_content_changed", "dfve_edited", "x"]) assert.ok(!/[–—]/.test(errorText(c, "a — b")));
  assert.match(pointsText({ score_impact: { score: "seo", part: "on_page", points_total: 2.5 } }), /2\.5 SEO points \(on page\)/);
  assert.equal(pointsText({}), null);
  assert.ok(!/[–—]/.test(pointsText({ score_impact: { moves_score: false, reason: "results only" } })));
});
