// src/lib/plugin/autoApplyCore.js
// AUTO-APPLY (owner approval 2026-12-15): pure helpers, no imports beyond contentChangesCore, so node can test them.
//
// The plugin PULLS approved content changes on WP cron (no inbound port): POST /api/plugin/auto-apply
// { action: "pull" } returns at most max_per_run items, each carrying the exact apply body (expect_hash = the page
// version the owner previewed). The plugin applies each through its normal apply path (same checks: expect_hash,
// writer check, idempotent, rollback history, change log, live re-check, IndexNow) and reports every attempt with
// { action: "report", results: [...] }. Nothing is published: ghost_page changes create WordPress drafts only.
//
// Per change state (rec.content_change.changes[i].auto): { state: "sent"|"refused"|"failed", reason, code, at, hash }
//   sent     served to the plugin, no report yet (served again after AUTO_RESEND_MIN, the plugin is idempotent)
//   refused  the plugin refused (page changed, no writer, builder, ...): not served again until it is previewed again
//   failed   a passing problem (busy, clock, network): served again after AUTO_RETRY_MIN
// Applied changes use the same content_change.changes[i].applied record as a manual apply.
import { CONTENT_FIELDS, buildBody, contentGate, errorText } from "./contentChangesCore.js";

export const AUTO_APPLY_DEFAULT_MAX = 5;
export const AUTO_APPLY_HARD_MAX = 20;
export const AUTO_RESEND_MIN = 15;
export const AUTO_RETRY_MIN = 30;
export const AUTO_REPORT_MAX = 50;
// Codes worth trying again on the next run; every other refusal waits for the owner.
export const RETRY_CODES = ["dfve_busy", "dfve_clock", "network", "timeout"];
export const OUTCOMES = ["applied", "already_applied", "refused", "failed"];

// Kill switch for every site at once: DF_AUTO_APPLY_KILL=1 in the app environment.
export function autoApplyKilled(env = process.env) {
  return ["1", "true", "yes", "on"].includes(String(env?.DF_AUTO_APPLY_KILL || "").toLowerCase());
}

export function clampMax(n) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v) || v < 1) return AUTO_APPLY_DEFAULT_MAX;
  return Math.min(v, AUTO_APPLY_HARD_MAX);
}

// The effective setting for one site. Default OFF until the owner turns it on.
export function autoApplyConfig(settings, env = process.env) {
  const killed = autoApplyKilled(env);
  const on = settings?.auto_apply === true;
  return {
    enabled: on && !killed,
    switched_on: on,
    killed,
    max_per_run: clampMax(settings?.auto_apply_max),
    updated_at: settings?.auto_apply_at || null,
    updated_by: settings?.auto_apply_by || null,
  };
}

const ms = (d) => (d ? new Date(d).getTime() : 0);

// Why one change is or is not served to the plugin. { serve, state, text }.
// state: applied | rolled_back | not_approved | blocked | needs_preview | refused | failed | sent | waiting | off
export function autoStatusOf(rec, change, { meta = null, enabled = true, killed = false, now = Date.now() } = {}) {
  if (change?.applied && !change.rolled_back_at) {
    return { serve: false, state: "applied", text: change.applied.by_auto ? "Applied automatically" : "Applied" };
  }
  if (change?.rolled_back_at) return { serve: false, state: "rolled_back", text: "Rolled back. Not applied again automatically." };
  if (rec?.status !== "approved") return { serve: false, state: "not_approved", text: "Waiting for approval" };
  if (rec?.content_change?.status !== "ready") return { serve: false, state: "blocked", text: rec?.content_change?.reason || "No change the plugin can write." };
  const g = contentGate(meta, change?.field);
  if (!g.ok) return { serve: false, state: "blocked", text: `Refused: ${g.reason}` };
  const hash = change?.preview?.before_hash;
  if (!hash) return { serve: false, state: "needs_preview", text: "Waiting: preview the change once so the approved page version is pinned." };
  if (!enabled) return { serve: false, state: "off", text: killed ? "Paused for every website by DoctorFizz. Apply it by hand." : "Auto apply is off. Apply it by hand." };
  const a = change?.auto;
  if (a && a.hash === hash) {
    if (a.state === "refused") return { serve: false, state: "refused", text: `Refused: ${a.reason || "the plugin refused the change."}` };
    if (a.state === "failed") {
      const again = ms(a.at) + AUTO_RETRY_MIN * 60000;
      if (now < again) return { serve: false, state: "failed", text: `Failed: ${a.reason || "the plugin could not apply it."} Tried again automatically.` };
    }
    if (a.state === "sent" && now < ms(a.at) + AUTO_RESEND_MIN * 60000) return { serve: false, state: "sent", text: "Sent to the plugin. Waiting for its report." };
  }
  return { serve: true, state: "waiting", text: "Waiting for the plugin's next check" };
}

// The items the plugin applies on this run, oldest approval first, capped at max.
export function pendingAutoItems(recs, { meta = null, max = AUTO_APPLY_DEFAULT_MAX, now = Date.now() } = {}) {
  const list = [...(recs || [])].sort((a, b) => ms(a.decided_at || a.status_event_at) - ms(b.decided_at || b.status_event_at));
  const out = [];
  for (const rec of list) {
    const changes = rec?.content_change?.changes;
    if (!Array.isArray(changes)) continue;
    for (let i = 0; i < changes.length; i++) {
      if (out.length >= max) return out;
      const ch = changes[i];
      if (!autoStatusOf(rec, ch, { meta, enabled: true, now }).serve) continue;
      let body;
      try { body = buildBody("apply", ch, { expectHash: ch.preview.before_hash }); } catch { continue; }
      out.push({
        rec_id: String(rec._id), index: i, change_id: ch.change_id, field: ch.field,
        post_id: ch.post_id ? Number(ch.post_id) : null, url: ch.url || null, value: ch.value, expect_hash: ch.preview.before_hash,
        // ghost_page: the plugin creates a WordPress draft; DoctorFizz never publishes it.
        creates_draft: !!CONTENT_FIELDS[ch.field]?.new_post,
        approved_by: rec.decided_by || null, approved_at: rec.decided_at || null,
        body,
      });
    }
  }
  return out;
}

const s = (v, n) => (v == null ? null : String(v).slice(0, n));
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const HEX_RE = /^[0-9a-f]{24}$/i;

// One reported attempt, cleaned. { ok, result } | { ok: false, error }.
export function cleanResult(r) {
  if (!r || typeof r !== "object") return { ok: false, error: "bad result" };
  if (!HEX_RE.test(String(r.rec_id || ""))) return { ok: false, error: "bad rec_id" };
  if (!ID_RE.test(String(r.change_id || ""))) return { ok: false, error: "bad change_id" };
  const index = Number(r.index);
  if (!Number.isInteger(index) || index < 0 || index > 50) return { ok: false, error: "bad index" };
  if (!OUTCOMES.includes(r.outcome)) return { ok: false, error: "bad outcome" };
  const live = r.live_check && typeof r.live_check === "object" ? {
    status: s(r.live_check.status, 20), reason: s(r.live_check.reason, 300),
    http_code: Number.isFinite(Number(r.live_check.http_code)) ? Number(r.live_check.http_code) : null, editor: s(r.live_check.editor, 20),
  } : null;
  return { ok: true, result: {
    rec_id: String(r.rec_id), change_id: String(r.change_id), index, outcome: r.outcome,
    code: s(r.code, 60), message: s(r.message, 300),
    post_id: Number.isFinite(Number(r.post_id)) && Number(r.post_id) > 0 ? Number(r.post_id) : null, url: s(r.url, 2000),
    before_hash: s(r.before_hash, 64), after_hash: s(r.after_hash, 64), result: s(r.result, 40),
    log_id: r.log_id == null ? null : s(r.log_id, 40), live_check: live,
    purge: r.purge && typeof r.purge === "object" ? r.purge : null, indexnow: r.indexnow && typeof r.indexnow === "object" ? r.indexnow : null,
    event_id: s(r.event_id, 80), event_at: Number.isFinite(Number(r.event_at)) ? Number(r.event_at) : null,
  } };
}

// The owner-facing reason for a refusal or failure. A writer refusal carries the plugin's own
// Writers::resolve_error text in message, which is shown as sent.
export function refusalText(code, message) {
  if (code === "dfve_content_changed") return "The page was edited after this change was approved, so nothing was written. Preview it again and re-approve.";
  return errorText(code, message);
}

export function isRetryable(code) { return RETRY_CODES.includes(String(code || "")); }
