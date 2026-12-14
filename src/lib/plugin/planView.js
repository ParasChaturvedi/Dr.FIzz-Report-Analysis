// src/lib/plugin/planView.js
// The plan to 100 and the analysis view of one weekly report (GOAL-11, GOAL-12), shaped for
// GET /api/plugin-sites/:siteId/plan. Nothing is worked out here: every number is the engine's
// (engine/dfve/scoring.py plan_to_100 and the per part check lists stored on ve_weekly_reports).
// Pure module (no database, no aliases) so scripts/test-plan-view.mjs can run it directly.

export const FIX_BY_LABELS = {
  plugin_auto: "The plugin applies it",
  approve_apply: "The plugin applies it after approval",
  theme: "Theme fix",
  manual: "By hand",
};
export const PART_NAMES = { technical: "Technical", on_page: "On page", readiness: "AI readiness", content: "Content" };
export const SCORE_NAMES = { seo: "SEO score", geo: "GEO score" };

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);
const fixLabel = (f) => FIX_BY_LABELS[f] || (f ? String(f).replace(/_/g, " ") : "not recorded");

// One check row of the analysis view: pass, fail, not_checked, not_applicable or accepted (marked not applicable
// by the owner with a reason), with the evidence the engine stored for it.
export function checkRow(c) {
  const result = c.accepted ? "accepted" : c.not_applicable ? "not_applicable" : !c.checked ? "not_checked" : c.failing ? "fail" : "pass";
  return {
    rule_id: c.rule_id, name: c.name || c.rule_id, scope: c.scope || null, result,
    failing: c.failing ?? null, denominator: c.denominator ?? null, pass_share: c.pass_share ?? null,
    points: result === "fail" ? c.points ?? null : 0, fix_by: c.fix_by || null, fix_by_label: fixLabel(c.fix_by),
    open_recs: c.open_recs || 0, evidence: c.evidence || null,
    reason: result === "pass" || result === "fail" ? null : c.reason || null,
  };
}

function analysisOf(checks) {
  const parts = {};
  const counts = { pass: 0, fail: 0, not_checked: 0, not_applicable: 0, accepted: 0 };
  for (const [part, det] of Object.entries(checks || {})) {
    const rows = (det?.checks || []).map(checkRow);
    for (const r of rows) counts[r.result] += 1;
    parts[part] = { name: PART_NAMES[part] || part, score: det?.score ?? null, weight: det?.weight ?? null, coverage: det?.coverage ?? null, checks: rows };
  }
  return { parts, counts };
}

function planOf(p) {
  if (!p) return null;
  return {
    current: p.current ?? null, reachable: p.reachable ?? null, complete: !!p.complete, coverage: p.coverage ?? null, status: p.status || null,
    reason: p.reason || null,
    steps: (p.steps || []).map((s, i) => ({ step: i + 1, ...s, part_name: PART_NAMES[s.part] || s.part, fix_by_label: fixLabel(s.fix_by), evidence: s.evidence || null })),
    not_checked: (p.not_checked || []).map((x) => ({ ...x, part_name: PART_NAMES[x.part] || x.part })),
    // by_fix_by and automatic_expected_score are absent on reports worked out before they were stored (null, never a guess).
    by_fix_by: p.by_fix_by || null,
    automatic_expected_score: p.automatic_expected_score ?? null,
  };
}

// buildPlanView(weeklyReport) -> { week_start, score_method, ruleset_version, note, scores: { seo, geo } } where each score is
// { name, score (published or null), value, status, coverage, partial_label, plan (or null with plan_note), analysis {parts, counts} }.
// Without a weekly report: { empty: true, reason }.
export function buildPlanView(w) {
  if (!w) return { empty: true, reason: "No weekly report yet. The plan to 100 is worked out with the first weekly report after the first analysis." };
  const scores = {};
  for (const k of ["seo", "geo"]) {
    const plan = planOf(w.plan_to_100?.[k]);
    scores[k] = {
      name: SCORE_NAMES[k], score: w[`${k}_score`] ?? null, value: w[`${k}_score_value`] ?? null, status: w[`${k}_score_status`] || null,
      coverage: w[`${k}_coverage`] ?? null, partial_label: w[`${k}_score_partial_label`] || null,
      plan, plan_note: plan ? null : "This weekly report was worked out before the plan to 100 was stored. It appears from the next weekly report.",
      analysis: analysisOf(w[`${k}_checks`]),
    };
  }
  return {
    week_start: iso(w.week_start), score_method: w.score_method || null, ruleset_version: w.ruleset_version || null,
    note: w.plan_to_100?.note || null, scores,
  };
}
