// src/lib/plugin/suiteChange.js
// Change records the plugin sends for edits a person made in its SEO suite (editor panel, classic
// meta box, bulk edit, redirects screen): source "seo_suite". They are not DoctorFizz applies, so
// they carry no recommendation and skip the approved text checks, but they go in the same change
// log (ve_changes) with the editing user and before/after, labelled with their source.
// No "@/..." imports, so node --test can load this file.

export const SUITE_SOURCE = "seo_suite";
export const SUITE_SUBSOURCES = Object.freeze(["manual", "bulk"]);
// Fields a live page check can read back (the served title and meta description).
export const LIVE_CHECK_FIELDS = Object.freeze(["seo_title", "seo_description"]);

export const isSuiteRecord = (b) => !!b && b.source === SUITE_SOURCE;

const s = (v, n) => (v == null ? null : String(v).slice(0, n));

// { ok: true } or { ok: false, status, error }. Only "applied" and "rolled_back" are records; there is
// nothing to check before a suite edit (the person already saved it).
export function validateSuiteRecord(b) {
  if (!isSuiteRecord(b)) return { ok: false, status: 400, error: "not a suite record" };
  if (!["applied", "rolled_back"].includes(b.action)) return { ok: false, status: 400, error: "bad action" };
  if (typeof b.field !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(b.field)) return { ok: false, status: 400, error: "bad field" };
  if (b.recommendation_id) return { ok: false, status: 400, error: "A suite edit is not a recommendation apply." };
  if (typeof b.url !== "string" || !/^https?:\/\//i.test(b.url)) return { ok: false, status: 400, error: "bad url" };
  return { ok: true };
}

// The stored fields that only suite records have.
export function suiteFields(b) {
  const sub = SUITE_SUBSOURCES.includes(b?.suite_source) ? b.suite_source : null;
  const cid = Number(b?.change_id);
  return { source: SUITE_SOURCE, suite_source: sub, plugin_change_id: Number.isInteger(cid) && cid > 0 ? cid : null };
}

// Label for the change log: who made it and where.
export function sourceLabel(c) {
  if (c?.source !== SUITE_SOURCE) return "DoctorFizz recommendation";
  return c.suite_source === "bulk" ? "SEO suite, bulk edit" : "SEO suite, manual edit";
}

export const byLogin = (by) => `wordpress:${s(by, 120) || "unknown"}`;
