// A human decision on a proposed recommendation (QA ENG-05), shared by the plugin route
// (/api/plugin/recommendations/decide) and the app (/api/plugin-sites/actions "decide").
//   approved        the plugin may apply it
//   rejected        not wanted; with a reason it is an accepted exception and leaves the score
//   not_applicable  the check does not apply to this page; a reason is required
// An accepted exception stores the evidence it was decided on. The engine (dfve/scoring.py) keeps it out of
// the SEO and GEO scores while the evidence is the same, and reopens the rec when the evidence changes.
export const DECISIONS = ["approved", "rejected", "not_applicable"];
// Statuses a person may decide on: a new rec, and an applied rec whose check still failed on the next crawl
// (the engine sets applied_not_fixed with new evidence and new suggested text, QA G06).
export const DECIDABLE = ["proposed", "applied_not_fixed"];
export const REASON_MIN = 10;
export const REASON_MAX = 500;

// Returns { error } or { set } for updateOne({ _id, site_id, status: "proposed" }, { $set: set }).
export function decisionUpdate({ decision, reason, by, rec, now = new Date() }) {
  if (!DECISIONS.includes(decision)) return { error: "decision must be approved, rejected or not_applicable" };
  const why = String(reason ?? "").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
  if (decision === "not_applicable" && why.length < REASON_MIN) {
    return { error: `Say why this does not apply (at least ${REASON_MIN} characters). The reason is shown next to the score.` };
  }
  if (decision === "rejected" && why && why.length < REASON_MIN) {
    return { error: `A reason needs at least ${REASON_MIN} characters, or leave it empty.` };
  }
  // A merged rec (QA G05: one rec for every rule on the page and field with the same text) is decided once for all
  // its rules: the exception also keeps each rule's evidence, so the engine reopens it when any of them changes.
  const merged = Array.isArray(rec?.members) && rec.members.length
    ? { rule_ids: rec.rule_ids || rec.members.map((m) => m.rule_id), member_evidence: rec.members.map((m) => ({ rule_id: m.rule_id, key: m.key, evidence: m.evidence ?? null })) }
    : {};
  const exception = decision !== "approved" && why
    ? { reason: why, decided_at: now, by, evidence: rec?.evidence ?? null, ...merged }
    : null;
  return { set: { status: decision, decided_at: now, decided_by: by, exception } };
}
