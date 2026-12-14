// node --test scripts/test-suite-changes.mjs : SEO suite change records (plugin source "seo_suite", QA PDF-07).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isSuiteRecord, validateSuiteRecord, suiteFields, sourceLabel, byLogin, LIVE_CHECK_FIELDS } from "../src/lib/plugin/suiteChange.js";

const rec = { action: "applied", source: "seo_suite", suite_source: "manual", change_id: 42, post_id: 5, url: "https://example.test/p5/", field: "seo_title", before: "Old", after: "New", by: "editor1", event_id: "abcdef12-3456" };

test("a suite record is accepted with any plugin field name", () => {
  assert.equal(isSuiteRecord(rec), true);
  assert.deepEqual(validateSuiteRecord(rec), { ok: true });
  for (const f of ["focus_keyword", "robots_noindex", "redirect", "canonical"]) assert.equal(validateSuiteRecord({ ...rec, field: f }).ok, true);
});

test("bad suite records answer 400 (the plugin drops them, never undoes the edit)", () => {
  for (const bad of [{ action: "check" }, { field: "Bad Field" }, { field: "" }, { url: "javascript:x" }, { url: null }, { recommendation_id: "65a0" }]) {
    const r = validateSuiteRecord({ ...rec, ...bad });
    assert.equal(r.ok, false); assert.equal(r.status, 400);
  }
  assert.equal(validateSuiteRecord({ ...rec, source: "x" }).ok, false);
});

test("stored source fields and labels", () => {
  assert.deepEqual(suiteFields(rec), { source: "seo_suite", suite_source: "manual", plugin_change_id: 42 });
  assert.deepEqual(suiteFields({ ...rec, suite_source: "evil", change_id: "x" }), { source: "seo_suite", suite_source: null, plugin_change_id: null });
  assert.equal(sourceLabel({ source: "seo_suite", suite_source: "bulk" }), "SEO suite, bulk edit");
  assert.equal(sourceLabel({ source: "seo_suite", suite_source: "manual" }), "SEO suite, manual edit");
  assert.equal(sourceLabel({}), "DoctorFizz recommendation");
  assert.equal(byLogin("editor1"), "wordpress:editor1");
  assert.equal(byLogin(""), "wordpress:unknown");
  for (const l of [sourceLabel({}), sourceLabel(rec), sourceLabel({ source: "seo_suite", suite_source: "bulk" })]) assert.ok(!/[–—]/.test(l));
  assert.deepEqual([...LIVE_CHECK_FIELDS], ["seo_title", "seo_description"]);
});

test("route wiring: suite records skip the approved text checks and store source and user", () => {
  const src = readFileSync(new URL("../src/app/api/plugin/changes/route.js", import.meta.url), "utf8");
  assert.match(src, /const suite = isSuiteRecord\(b\)/);
  assert.match(src, /suite \? validateSuiteRecord\(b\) : fieldAllowed/);
  assert.match(src, /const applying = !suite &&/);
  assert.match(src, /\.\.\.\(suite \? suiteFields\(b\) : \{ source: "doctorfizz" \}\)/);
  assert.match(src, /by: `wordpress:\$\{s\(b\.by, 120\)/);
  assert.match(src, /afterChange\(site, doc, \{ liveCheck \}\)/);
  const ui = readFileSync(new URL("../src/app/components/admin/SitesPanel.js", import.meta.url), "utf8");
  assert.match(ui, /\{sourceLabel\(c\)\}/);
});
