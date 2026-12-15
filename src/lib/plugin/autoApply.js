// src/lib/plugin/autoApply.js
// AUTO-APPLY database side. Setting: ve_site_settings { auto_apply, auto_apply_max, auto_apply_by, auto_apply_at }
// (default off). Audit and every attempt: ve_auto_apply_log { site_id, event, ... , at }.
// Pure rules: autoApplyCore.js.
import { ObjectId } from "mongodb";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { autoApplyConfig, clampMax, cleanResult, isRetryable, pendingAutoItems, refusalText, AUTO_REPORT_MAX, AUTO_RESEND_MIN } from "@/lib/plugin/autoApplyCore";
import { recordContentApplied, settleRecApplied } from "@/lib/plugin/contentApply";

export const AUTO_LOG = "ve_auto_apply_log";
const bare = (h) => String(h || "").toLowerCase().replace(/^www\./, "");

export async function readAutoApply(siteId) {
  const c = await veCol(VE.siteSettings);
  const doc = c ? await c.findOne({ site_id: siteId }, { projection: { auto_apply: 1, auto_apply_max: 1, auto_apply_by: 1, auto_apply_at: 1 } }) : null;
  return autoApplyConfig(doc);
}

async function logEvent(doc) {
  const c = await veCol(AUTO_LOG);
  if (c) await c.insertOne({ ...doc, at: doc.at || new Date() }).catch(() => {});
}

// Owner or admin (the caller checks access). Every switch is written to the auto apply log.
export async function setAutoApply({ site, on, max, by, now = new Date() }) {
  if (typeof on !== "boolean") return { error: "Send on: true or false." };
  const c = await veCol(VE.siteSettings);
  if (!c) return { error: "DB unavailable" };
  const set = { auto_apply: on, host: bare(site.host), auto_apply_by: by || null, auto_apply_at: now };
  if (max != null) set.auto_apply_max = clampMax(max);
  const before = await c.findOneAndUpdate({ site_id: site.site_id }, { $set: set, $setOnInsert: { site_id: site.site_id } }, { upsert: true, returnDocument: "before" });
  const prev = (before && typeof before === "object" && "value" in before && "ok" in before ? before.value : before)?.auto_apply === true;
  await logEvent({ site_id: site.site_id, event: "setting", on, previous: prev, max_per_run: set.auto_apply_max ?? null, by: by || null, at: now });
  return { ok: true, auto_apply: on, previous: prev };
}

// What the dashboard (app and plugin, read only there) shows.
export async function autoApplyView(siteId, limit = 20) {
  const cfg = await readAutoApply(siteId);
  const c = await veCol(AUTO_LOG);
  const rows = c ? await c.find({ site_id: siteId }).sort({ at: -1 }).limit(limit).toArray() : [];
  const lastPull = rows.find((r) => r.event === "pull") || (c ? await c.findOne({ site_id: siteId, event: "pull" }, { sort: { at: -1 } }) : null);
  return { ...cfg, last_pull_at: lastPull?.at || null,
    recent: rows.filter((r) => r.event !== "pull").map(({ _id, site_id, by, ...x }) => ({ ...x, by_plugin: by === "auto:plugin" })),
    updated_by: undefined };
}

// Signed pull from the plugin. Marks served changes "sent" so a second cron run does not send them twice.
export async function pullAutoApply(site, { now = new Date() } = {}) {
  const cfg = await readAutoApply(site.site_id);
  if (!cfg.enabled) {
    await logEvent({ site_id: site.site_id, event: "pull", served: 0, enabled: false, killed: cfg.killed, at: now });
    return { ok: true, enabled: false, killed: cfg.killed, switched_on: cfg.switched_on, max_per_run: cfg.max_per_run, items: [],
      note: cfg.killed ? "Auto apply is paused for every website by DoctorFizz." : "Auto apply is off for this website. The owner can switch it on in DoctorFizz." };
  }
  const recs = await veCol(VE.recommendations);
  const list = await recs.find({ site_id: site.site_id, status: "approved", "content_change.status": "ready" }).limit(500).toArray();
  const items = pendingAutoItems(list, { meta: site.meta, max: cfg.max_per_run, now: now.getTime() });
  // Atomic claim: two overlapping pulls cannot both be served the same change. The filter re-checks, in the same
  // write, that the rec is still approved, the pinned hash is unchanged and no recent "sent" claim exists.
  const resendCutoff = new Date(now.getTime() - AUTO_RESEND_MIN * 60000);
  const claimed = [];
  for (const it of items) {
    const p = `content_change.changes.${it.index}`;
    const r = await recs.updateOne({
      _id: new ObjectId(it.rec_id), site_id: site.site_id, status: "approved", "content_change.status": "ready",
      [`${p}.change_id`]: it.change_id, [`${p}.preview.before_hash`]: it.expect_hash,
      $or: [{ [`${p}.auto.state`]: { $ne: "sent" } }, { [`${p}.auto.hash`]: { $ne: it.expect_hash } }, { [`${p}.auto.at`]: { $lt: resendCutoff } }],
    }, { $set: { [`${p}.auto`]: { state: "sent", at: now, hash: it.expect_hash } } });
    if (r && r.modifiedCount === 1) claimed.push(it);
  }
  await logEvent({ site_id: site.site_id, event: "pull", served: claimed.length, enabled: true, at: now });
  return { ok: true, enabled: true, killed: false, switched_on: true, max_per_run: cfg.max_per_run, items: claimed };
}

// Signed report: every attempt, applied or not. Applied ones get the same bookkeeping as a manual apply.
export async function reportAutoApply(site, results, { now = new Date() } = {}) {
  if (!Array.isArray(results) || !results.length) return { status: 400, body: { ok: false, error: "Send results: [...]" } };
  if (results.length > AUTO_REPORT_MAX) return { status: 400, body: { ok: false, error: `At most ${AUTO_REPORT_MAX} results per report.` } };
  const recs = await veCol(VE.recommendations);
  const out = [];
  const touched = new Map();
  for (const raw of results) {
    const c = cleanResult(raw);
    if (!c.ok) { out.push({ ok: false, error: c.error }); continue; }
    const r = c.result;
    const rec = await recs.findOne({ _id: new ObjectId(r.rec_id), site_id: site.site_id });
    const ch = rec?.content_change?.changes?.[r.index];
    if (!rec || !ch || ch.change_id !== r.change_id) { out.push({ ok: false, rec_id: r.rec_id, index: r.index, error: "change not found" }); continue; }
    const hash = ch.preview?.before_hash || null;
    const base = { site_id: site.site_id, event: "attempt", rec_id: r.rec_id, change_id: r.change_id, index: r.index, field: ch.field,
      url: r.url || ch.url || null, outcome: r.outcome, code: r.code, by: "auto:plugin", at: now };
    if (r.outcome === "applied" || r.outcome === "already_applied") {
      if (ch.applied && !ch.rolled_back_at) {
        await logEvent({ ...base, reason: "already recorded" });
        out.push({ ok: true, rec_id: r.rec_id, index: r.index, state: "applied" });
        continue;
      }
      const { live } = await recordContentApplied({ site, rec, index: r.index, d: r, by: "auto:plugin", auto: true, now });
      await recs.updateOne({ _id: rec._id }, { $unset: { [`content_change.changes.${r.index}.auto`]: "" } });
      touched.set(r.rec_id, rec._id);
      await logEvent({ ...base, live_check: live?.status || null, live_reason: live?.reason || null, log_id: r.log_id, indexnow: r.indexnow ? !!r.indexnow.ok : null });
      out.push({ ok: true, rec_id: r.rec_id, index: r.index, state: "applied", live_check: live?.status || null });
      continue;
    }
    const reason = refusalText(r.code, r.message);
    const state = r.outcome === "failed" && isRetryable(r.code) ? "failed" : "refused";
    const set = { [`content_change.changes.${r.index}.auto`]: { state, reason, code: r.code, at: now, hash } };
    // Same as a manual apply: a changed page drops the pinned version, so it must be previewed and approved again.
    const update = r.code === "dfve_content_changed" ? { $set: set, $unset: { [`content_change.changes.${r.index}.preview`]: "" } } : { $set: set };
    await recs.updateOne({ _id: rec._id }, update);
    await logEvent({ ...base, outcome: state, reason });
    out.push({ ok: true, rec_id: r.rec_id, index: r.index, state, reason });
  }
  for (const id of touched.values()) await settleRecApplied(id, now);
  return { status: 200, body: { ok: true, results: out } };
}

