// node --test scripts/test-plan-view.mjs
// Plan to 100 and analysis view (src/lib/plugin/planView.js, GOAL-11 and GOAL-12): shapes the engine's stored plan
// and check lists, never works out a number, and says why when a report has no plan.
import test from "node:test";
import assert from "node:assert/strict";
import { FIX_BY_LABELS, buildPlanView, checkRow } from "../src/lib/plugin/planView.js";

const DASH = /[–—]/;
const ev = (n, urls = []) => ({ finding_count: n, urls, queries: [] });
const week = {
  week_start: new Date("2027-03-15T00:00:00Z"), score_method: "opt-2", ruleset_version: "v1-abc",
  seo_score: 72, seo_score_value: 72, seo_score_status: "complete", seo_coverage: 1, seo_score_partial_label: null,
  geo_score: null, geo_score_value: 40, geo_score_status: "partial", geo_coverage: 0.5, geo_score_partial_label: "partial: AI readiness only",
  seo_checks: { technical: { score: 60, weight: 50, coverage: 1, checks: [
    { rule_id: "site.sitemap_missing", name: "Sitemap", scope: "site", checked: true, failing: 1, denominator: 1, pass_share: 0, points: 12.5, fix_by: "manual", evidence: ev(1, ["https://a.example/"]) },
    { rule_id: "site.lang_missing", name: "Language", scope: "site", checked: true, failing: 0, denominator: 1, pass_share: 1, fix_by: "theme", evidence: ev(0) },
    { rule_id: "gsc.not_indexed", name: "Indexed", scope: "page", checked: false, reason: "Search Console data was not part of the last analysis", fix_by: "manual" },
  ] }, on_page: { score: 84, weight: 50, coverage: 1, checks: [
    { rule_id: "title.missing", name: "Title", scope: "page", checked: true, failing: 2, denominator: 10, pass_share: 0.8, points: 3.1, fix_by: "approve_apply", open_recs: 2, evidence: ev(2, ["https://a.example/x/"]) },
    { rule_id: "meta.x", name: "X", scope: "page", accepted: true, checked: true, failing: 0, reason: "owner said so" },
  ] } },
  geo_checks: { readiness: { score: 40, weight: 50, coverage: 1, checks: [
    { rule_id: "geo.llms_txt_missing", name: "llms.txt", scope: "site", checked: true, failing: 1, denominator: 1, pass_share: 0, points: 20, fix_by: "plugin_auto", evidence: ev(1) },
  ] } },
  plan_to_100: {
    note: "Steps are every failing check, most points first.",
    seo: { current: 72, reachable: 100, complete: true, coverage: 1, status: "complete",
      steps: [{ part: "technical", rule_id: "site.sitemap_missing", name: "Sitemap", points: 12.5, fix_by: "manual", expected_score: 85, evidence: ev(1, ["https://a.example/"]) },
              { part: "on_page", rule_id: "title.missing", name: "Title", points: 3.1, fix_by: "approve_apply", expected_score: 88, evidence: ev(2) }],
      not_checked: [{ part: "technical", rule_id: "gsc.not_indexed", name: "Indexed", reason: "not connected" }],
      by_fix_by: { manual: { label: "By hand", steps: 1, points: 12.5, expected_score: 85 } }, automatic_expected_score: 75 },
    geo: { current: 40, reachable: 99, complete: false, steps: [], not_checked: [] },
  },
};

test("no weekly report: empty with a reason", () => {
  const v = buildPlanView(null);
  assert.equal(v.empty, true);
  assert.ok(v.reason && !DASH.test(v.reason));
});

test("plan steps keep the engine's numbers and add labels", () => {
  const v = buildPlanView(week);
  assert.equal(v.week_start, "2027-03-15T00:00:00.000Z");
  const p = v.scores.seo.plan;
  assert.deepEqual(p.steps.map((s) => [s.step, s.rule_id, s.points, s.expected_score]), [[1, "site.sitemap_missing", 12.5, 85], [2, "title.missing", 3.1, 88]]);
  assert.equal(p.steps[1].fix_by_label, FIX_BY_LABELS.approve_apply);
  assert.equal(p.steps[0].part_name, "Technical");
  assert.deepEqual(p.steps[0].evidence.urls, ["https://a.example/"]);
  assert.equal(p.automatic_expected_score, 75);
  assert.equal(p.by_fix_by.manual.steps, 1);
  assert.equal(p.not_checked[0].part_name, "Technical");
  // older plans without the groups stay null, never a guess
  assert.equal(v.scores.geo.plan.by_fix_by, null);
  assert.equal(v.scores.geo.plan.automatic_expected_score, null);
  assert.equal(v.scores.geo.score, null);
  assert.equal(v.scores.geo.partial_label, "partial: AI readiness only");
});

test("analysis view: every check pass, fail, did not run or marked not applicable, with evidence", () => {
  const a = buildPlanView(week).scores.seo.analysis;
  assert.deepEqual(a.counts, { pass: 1, fail: 2, not_checked: 1, not_applicable: 0, accepted: 1 });
  const rows = Object.fromEntries(a.parts.technical.checks.map((c) => [c.rule_id, c]));
  assert.equal(rows["site.sitemap_missing"].result, "fail");
  assert.equal(rows["site.sitemap_missing"].points, 12.5);
  assert.deepEqual(rows["site.sitemap_missing"].evidence.urls, ["https://a.example/"]);
  assert.equal(rows["site.lang_missing"].result, "pass");
  assert.equal(rows["site.lang_missing"].points, 0);
  assert.equal(rows["gsc.not_indexed"].result, "not_checked");
  assert.ok(rows["gsc.not_indexed"].reason);
  assert.equal(a.parts.on_page.checks[1].result, "accepted");
  assert.equal(a.parts.technical.name, "Technical");
});

test("a report without a stored plan says so", () => {
  const v = buildPlanView({ ...week, plan_to_100: undefined });
  assert.equal(v.scores.seo.plan, null);
  assert.ok(v.scores.seo.plan_note && !DASH.test(v.scores.seo.plan_note));
  assert.equal(checkRow({ rule_id: "x", checked: true, failing: 0 }).fix_by_label, "not recorded");
  for (const l of Object.values(FIX_BY_LABELS)) assert.ok(!DASH.test(l));
});
