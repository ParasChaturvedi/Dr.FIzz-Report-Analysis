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
  const set = { status: decision, decided_at: now, decided_by: by, exception };
  // The page version this approval was given on: the post_content hash the plugin returned in its signed
  // preview of the content change. Only when a preview exists; never made up (null = the plugin asks to re-approve).
  set.approved_hash = decision === "approved" ? approvedHashOf(rec) : null;
  return { set };
}

// Content fields whose apply needs the approved page version (plugin expect_hash).
export const HASH_FIELDS = ["answer_first", "faq_block", "evidence_block"];
const SHA256 = /^[0-9a-f]{64}$/i;

// The post_content sha256 recorded by the plugin's signed preview for this rec's content field, or null.
export function approvedHashOf(rec) {
  const field = rec?.apply?.field;
  if (!HASH_FIELDS.includes(field)) return null;
  const changes = Array.isArray(rec?.content_change?.changes) ? rec.content_change.changes : [];
  const pid = rec?.post_id != null ? String(rec.post_id) : null;
  const ch = changes.find((c) => c?.field === field && (pid == null || c.post_id == null || String(c.post_id) === pid));
  const h = ch?.preview?.before_hash;
  return SHA256.test(String(h || "")) ? String(h).toLowerCase() : null;
}

// rec.apply as the plugin dashboard gets it: with expect_hash for an approved content-field rec whose
// approval recorded the page hash; without it otherwise.
export function applyWithExpectHash(rec) {
  const a = rec?.apply;
  if (!a || typeof a !== "object") return a ?? null;
  const { expect_hash, ...rest } = a;
  const h = rec.status === "approved" && HASH_FIELDS.includes(a.field) && SHA256.test(String(rec.approved_hash || "")) ? String(rec.approved_hash).toLowerCase() : null;
  return h ? { ...rest, expect_hash: h } : rest;
}
