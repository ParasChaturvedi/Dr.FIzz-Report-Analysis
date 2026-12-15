// src/lib/plugin/contentApply.js
// Bookkeeping after the plugin applied one content change, shared by the manual apply
// (POST /api/plugin-sites/:siteId/content-changes) and auto apply (POST /api/plugin/auto-apply).
// ve_changes record, ve_live_checks for a confirmed live check, the change's applied record, and the
// rec moves to "applied" once every change on it is live.
import { VE, veCol } from "@/lib/plugin/dashboard";
import { AF } from "@/lib/plugin/applyFollowup";
import { liveCheckDoc } from "@/lib/plugin/contentChangesCore";

// d: what the plugin returned for the apply (before_hash, after_hash, result, log_id, live_check, purge, indexnow,
// event_id, event_at, post_id, url). by: "app:<email>" or "auto:plugin".
export async function recordContentApplied({ site, rec, index, d, by, auto = false, now = new Date() }) {
  const recs = await veCol(VE.recommendations);
  const changesCol = await veCol(VE.changes);
  const ch = rec.content_change.changes[index];
  const recId = String(rec._id);
  const live = d.live_check || null;
  await changesCol.insertOne({ site_id: site.site_id, action: "applied", kind: "content", recommendation_id: recId, change_id: ch.change_id,
    post_id: d.post_id || ch.post_id || null, url: d.url || ch.url, field: ch.field, before: d.before_hash || null, after: d.after_hash || null,
    value: ch.value, log_id: d.log_id ?? null, result: d.result, by, approved_by: rec.decided_by || null, approved_at: rec.decided_at || null,
    purge: d.purge || null, indexnow: d.indexnow || null, live_check: live, event_id: d.event_id || null, ...(auto ? { auto: true } : {}),
    at: d.event_at ? new Date(d.event_at * 1000) : now, received_at: now }).catch((e) => { if (e?.code !== 11000) throw e; });
  const lc = liveCheckDoc({ siteId: site.site_id, url: d.url || ch.url, field: ch.field, recId, changeId: ch.change_id, live, now });
  if (lc) await (await veCol(AF.live)).updateOne(lc.filter, lc.update, { upsert: true });
  await recs.updateOne({ _id: rec._id }, {
    $set: { [`content_change.changes.${index}.applied`]: { at: now, result: d.result, live_check: live?.status || null, live_reason: live?.reason || null, log_id: d.log_id ?? null, ...(auto ? { by_auto: true } : {}) } },
    $unset: { [`content_change.changes.${index}.rolled_back_at`]: "", ...(auto ? {} : { [`content_change.changes.${index}.auto`]: "" }) },
  });
  return { live };
}

// After a batch: the rec is "applied" once every change on it is applied and not rolled back.
export async function settleRecApplied(recId, now = new Date()) {
  const recs = await veCol(VE.recommendations);
  const fresh = await recs.findOne({ _id: recId }, { projection: { content_change: 1 } });
  const all = (fresh?.content_change?.changes || []).every((c) => c.applied && !c.rolled_back_at);
  if (all) await recs.updateOne({ _id: recId, status: "approved" }, { $set: { status: "applied", applied_at: now, status_event_at: now } });
  return all;
}
