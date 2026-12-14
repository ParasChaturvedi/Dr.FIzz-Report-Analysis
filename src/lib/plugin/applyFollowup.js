// src/lib/plugin/applyFollowup.js
// What happens after the plugin reports an applied (or rolled back) change:
//  1. Sitemap resubmit to Google Search Console (sitemaps.submit, needs the
//     manage scope), at most once per site per hour: several applies inside the
//     hour are batched into one later submit (ve_apply_sitemap, one doc per site).
//  2. The changed URL goes on the "Request Indexing" list (ve_indexing_queue).
//     Google has no public API to request indexing of normal pages, so the user
//     submits them in Search Console URL Inspection and marks them requested.
//  3. Live check: the public page is fetched and its <title> or meta description
//     compared with the applied text, right away, then +10 min and +1 h while a
//     page cache still serves the old text (ve_live_checks). The result is stored
//     on the change as live_check. Later checks and batched submits are run by the
//     engine worker through /api/engine/apply-followup (no Vercel cron exists).
// Every call here is free (Search Console API, the site's own page).
import { ObjectId } from "mongodb";
import { getCollection } from "@/lib/cache/mongo";
import { canWrite, getGoogleConn, resubmitSitemaps } from "@/lib/plugin/googleSite";
import { LIVE_CHECK_OFFSETS_MS, checkChangeLive, sameSite } from "@/lib/plugin/liveCheck";
import { assertPublicHost } from "@/lib/plugin/sites";

export const SITEMAP_DEBOUNCE_MS = 60 * 60 * 1000;
export const AF = { sitemap: "ve_apply_sitemap", indexing: "ve_indexing_queue", live: "ve_live_checks" };
const col = (n) => getCollection(n);
const RECONNECT = "Allow sitemap resubmit: connect Google again from the Google card and accept Search Console management.";

let idxReady = false;
async function ensureIndexes() {
  if (idxReady) return;
  idxReady = true;
  try {
    await (await col(AF.sitemap))?.createIndex({ site_id: 1 }, { unique: true });
    await (await col(AF.indexing))?.createIndex({ site_id: 1, requested_at: 1, added_at: -1 });
    await (await col(AF.live))?.createIndex({ status: 1, next_due_at: 1 });
    await (await col(AF.live))?.createIndex({ site_id: 1, url: 1, field: 1, status: 1 });
  } catch { /* indexes are an optimisation */ }
}

// ---------- 1. sitemap resubmit (debounced) ----------

// Submits now when the last after-apply submit is older than an hour; otherwise
// leaves the site pending so processDue() submits once when the hour is up.
export async function sitemapAfterChange(site, changeId, { now = new Date() } = {}) {
  const c = await col(AF.sitemap);
  if (!c) return { status: "error", note: "Database unavailable." };
  const conn = await getGoogleConn(site.site_id);
  const blocked = !conn || !conn.gsc_property ? { status: "no_google", note: "Google Search Console is not connected for this website, so the sitemap was not resubmitted." }
    : !canWrite(conn) ? { status: "needs_permission", note: RECONNECT } : null;
  if (blocked) {
    await c.updateOne({ site_id: site.site_id }, { $set: { last_result: { ...blocked, at: now } }, $setOnInsert: { last_submit_at: null } }, { upsert: true });
    return blocked;
  }
  await c.updateOne({ site_id: site.site_id }, { $setOnInsert: { last_submit_at: null, pending: false } }, { upsert: true });
  await c.updateOne({ site_id: site.site_id, pending: { $ne: true } }, { $set: { pending_since: now } });
  await c.updateOne({ site_id: site.site_id }, { $set: { pending: true, updated_at: now }, ...(changeId ? { $addToSet: { pending_change_ids: changeId } } : {}) });
  return submitIfDue(site, conn, { now });
}

// Claims the pending submit atomically (two applies at once submit once).
async function submitIfDue(site, conn, { now = new Date() } = {}) {
  const c = await col(AF.sitemap);
  const cutoff = new Date(now.getTime() - SITEMAP_DEBOUNCE_MS);
  // mongodb driver 7: findOneAndUpdate returns the document itself (or null).
  const doc = await c.findOneAndUpdate(
    { site_id: site.site_id, pending: true, $or: [{ last_submit_at: null }, { last_submit_at: { $lte: cutoff } }] },
    { $set: { pending: false, last_submit_at: now, pending_change_ids: [], pending_since: null } },
    { returnDocument: "before" });
  if (!doc) {
    const cur = await c.findOne({ site_id: site.site_id });
    const due = cur?.last_submit_at ? new Date(new Date(cur.last_submit_at).getTime() + SITEMAP_DEBOUNCE_MS) : null;
    const r = { status: "batched", note: `Sitemap was sent less than an hour ago; this change goes in the next submit${due ? ` at ${due.toISOString()}` : ""}.`, at: now, due_at: due };
    await c.updateOne({ site_id: site.site_id }, { $set: { last_result: r } });
    return r;
  }
  let res;
  try {
    const r = await resubmitSitemaps(site, conn, "after_apply");
    res = r.error ? { status: /manage Search Console/i.test(r.error) ? "needs_permission" : "error", note: r.error }
      : { status: (r.results || []).some((x) => x.ok && !x.engine) ? "submitted" : "error", results: r.results || [], note: null };
  } catch (e) {
    res = { status: "error", note: `Search Console: ${String(e?.message || e).slice(0, 200)}` };
  }
  if (res.status === "needs_permission") res.note = RECONNECT;
  const out = { ...res, at: now, change_ids: doc.pending_change_ids || [] };
  // A failed submit stays pending for the next run (still at most once an hour),
  // up to 3 tries in a row; the next applied change starts again.
  const retry = res.status === "error" && (doc.fail_count || 0) < 2;
  await c.updateOne({ site_id: site.site_id }, { $set: { last_result: out, fail_count: res.status === "error" ? (doc.fail_count || 0) + 1 : 0, ...(retry ? { pending: true, pending_since: doc.pending_since || now } : {}) },
    ...(retry ? { $addToSet: { pending_change_ids: { $each: doc.pending_change_ids || [] } } } : {}) });
  return out;
}

// ---------- 2. Request Indexing list ----------

// One open row per page: a newer change on a page not yet requested refreshes it.
export async function queueIndexing(site, doc, { now = new Date() } = {}) {
  const c = await col(AF.indexing);
  if (!c || !doc.url) return null;
  // Only pages of this website go on the list (the URL comes from the plugin).
  if (!sameSite(doc.url, site.host)) return null;
  const inspection = await latestInspection(site.site_id, doc.url);
  const set = { change_id: doc._id ? String(doc._id) : null, reason: doc.action === "rolled_back" ? `rolled back ${fieldName(doc.field)}` : `new ${fieldName(doc.field)}`, added_at: now, url_inspection: inspection };
  await c.updateOne({ site_id: site.site_id, url: doc.url, requested_at: null }, { $set: set, $setOnInsert: { requested_by: null } }, { upsert: true });
  return set;
}
const fieldName = (f) => (f === "seo_title" ? "SEO title" : "meta description");

// Latest URL Inspection result for a page, from the newest Google pull that has one.
async function latestInspection(siteId, url) {
  const g = await col("ve_gsc_snapshots");
  if (!g) return null;
  const snap = await g.findOne({ site_id: siteId, "index_status.0": { $exists: true } }, { sort: { created_at: -1 }, projection: { index_status: 1, created_at: 1 } });
  return inspectionFor(snap, url);
}
const pathKey = (u) => { try { const x = new URL(String(u)); return `${x.hostname.replace(/^www\./, "")}${x.pathname.replace(/\/+$/, "") || "/"}`; } catch { return null; } };
export function inspectionFor(snap, url) {
  const k = pathKey(url);
  const r = k && (snap?.index_status || []).find((x) => pathKey(x.url) === k);
  return r ? { verdict: r.verdict || null, coverage: r.coverage || null, last_crawl: r.last_crawl || null, inspected_at: snap.created_at || null } : null;
}

export async function markRequested(siteId, ids, by, { now = new Date() } = {}) {
  const c = await col(AF.indexing);
  if (!c) return { error: "Database unavailable." };
  const oids = (Array.isArray(ids) ? ids : []).slice(0, 200).map((x) => { try { return new ObjectId(String(x)); } catch { return null; } }).filter(Boolean);
  if (!oids.length) return { error: "Choose at least one URL." };
  const r = await c.updateMany({ _id: { $in: oids }, site_id: siteId, requested_at: null }, { $set: { requested_at: now, requested_by: by } });
  return { ok: true, marked: r.modifiedCount };
}

// ---------- 3. live check ----------

export async function scheduleLiveCheck(site, doc, { now = new Date() } = {}) {
  const c = await col(AF.live);
  if (!c || !doc.url || !doc._id) return null;
  // A newer change on the same page and field makes older pending checks moot.
  await c.updateMany({ site_id: site.site_id, url: doc.url, field: doc.field, status: "pending" }, { $set: { status: "superseded", superseded_by: String(doc._id), updated_at: now } });
  const row = { site_id: site.site_id, host: site.host || null, change_id: String(doc._id), url: doc.url, field: doc.field,
    expected: doc.after ?? "", previous: doc.before ?? "", keyword: await recKeyword(doc.recommendation_id), attempts: 0, max_attempts: LIVE_CHECK_OFFSETS_MS.length,
    status: "pending", next_due_at: now, claimed_until: null, created_at: now, updated_at: now };
  const ins = await c.insertOne(row);
  return { ...row, _id: ins.insertedId };
}

// The page's target keyword when the applied recommendation is the keyword first rule, so the live
// check runs that rule on the served title. Null for every other rec (a striking distance keyword
// only has to appear, not lead, so it is not checked here).
export function keywordOfRec(r) {
  const KF = "meta_rules.keyword_first";
  // A merged rec (QA G05) covers several rules on one page and field: the keyword first rule may be any member.
  const m = r?.rule_id === KF ? r : (r?.members || []).find((x) => x?.rule_id === KF);
  const k = m ? m.evidence?.metrics?.keyword || m.query || r?.query || null : null;
  return k ? String(k).slice(0, 200) : null;
}

async function recKeyword(recId) {
  if (!recId) return null;
  try {
    const r = await (await col("ve_recommendations"))?.findOne({ _id: new ObjectId(String(recId)) }, { projection: { rule_id: 1, query: 1, "evidence.metrics.keyword": 1, members: 1 } });
    return keywordOfRec(r);
  } catch { return null; }
}

// Runs one check on a claimed row, writes live_check on the change, and either
// finishes the row or sets the next due time (+10 min, +1 h from creation).
async function runCheck(row, { fetchImpl, now = new Date() } = {}) {
  const c = await col(AF.live);
  const r = await checkChangeLive({ url: row.url, field: row.field, after: row.expected, before: row.previous, keyword: row.keyword || null }, row.host, { fetchImpl, assertHost: assertPublicHost });
  const attempts = (row.attempts || 0) + 1;
  const live_check = { status: r.status, seen_value: r.seen_value == null ? null : String(r.seen_value).slice(0, 2000), error: r.error || null, checked_at: now, attempts, final: false,
    rule_issues: r.rule_issues || [], passes_rules: r.passes_rules ?? null, tag_count: r.tag_count ?? null, duplicate_tags: r.duplicate_tags || [] };
  const next = LIVE_CHECK_OFFSETS_MS[attempts];
  const done = r.status === "live" || next == null;
  live_check.final = done;
  if (!done) live_check.next_check_at = new Date(new Date(row.created_at).getTime() + next);
  const changes = await col("ve_changes");
  try { await changes?.updateOne({ _id: new ObjectId(row.change_id) }, { $set: { live_check } }); } catch { /* bad id */ }
  await c.updateOne({ _id: row._id }, { $set: { attempts, last: live_check, status: done ? "done" : "pending", next_due_at: done ? null : live_check.next_check_at, claimed_until: null, updated_at: now } });
  return live_check;
}

async function claimDue(now) {
  const c = await col(AF.live);
  if (!c) return null;
  return c.findOneAndUpdate(
    { status: "pending", next_due_at: { $lte: now }, $or: [{ claimed_until: null }, { claimed_until: { $lt: now } }] },
    { $set: { claimed_until: new Date(now.getTime() + 120000) } }, { sort: { next_due_at: 1 }, returnDocument: "after" });
}

// ---------- entry points ----------

// Called from /api/plugin/changes inside after(): never throws.
export async function afterChange(site, doc, { fetchImpl, liveCheck = true } = {}) {
  const out = {};
  try { await ensureIndexes(); } catch {}
  try { out.indexing = await queueIndexing(site, doc); } catch (e) { out.indexing_error = String(e?.message || e).slice(0, 200); }
  try { out.sitemap = await sitemapAfterChange(site, doc._id ? String(doc._id) : null); } catch (e) { out.sitemap_error = String(e?.message || e).slice(0, 200); }
  if (liveCheck) try {
    const row = await scheduleLiveCheck(site, doc);
    if (row) {
      const now = new Date();
      const r = await (await col(AF.live)).findOneAndUpdate({ _id: row._id, status: "pending", claimed_until: null }, { $set: { claimed_until: new Date(now.getTime() + 120000) } }, { returnDocument: "after" });
      if (r) out.live_check = await runCheck(r, { fetchImpl, now });
    }
  } catch (e) { out.live_error = String(e?.message || e).slice(0, 200); }
  return out;
}

// Called by the engine worker (about once a minute when something is due):
// due live checks and batched sitemap submits whose hour is up. Time boxed.
export async function processDue({ fetchImpl, budgetMs = 45000, maxChecks = 20 } = {}) {
  const started = Date.now();
  const out = { live_checks: 0, sitemaps: 0, errors: [] };
  try { await ensureIndexes(); } catch {}
  for (let i = 0; i < maxChecks && Date.now() - started < budgetMs; i++) {
    const row = await claimDue(new Date());
    if (!row) break;
    try { await runCheck(row, { fetchImpl, now: new Date() }); out.live_checks += 1; } catch (e) { out.errors.push(String(e?.message || e).slice(0, 160)); }
  }
  const sc = await col(AF.sitemap);
  const cutoff = new Date(Date.now() - SITEMAP_DEBOUNCE_MS);
  const due = sc ? await sc.find({ pending: true, $or: [{ last_submit_at: null }, { last_submit_at: { $lte: cutoff } }] }, { projection: { site_id: 1 } }).limit(10).toArray() : [];
  const sites = await getCollection("plugin_sites");
  for (const d of due) {
    if (Date.now() - started > budgetMs) break;
    try {
      const site = await sites.findOne({ site_id: d.site_id });
      const conn = site ? await getGoogleConn(site.site_id) : null;
      if (!site || !conn?.gsc_property || !canWrite(conn)) {
        const last_result = !site ? { status: "error", note: "Website not found.", at: new Date() }
          : conn?.gsc_property ? { status: "needs_permission", note: RECONNECT, at: new Date() }
          : { status: "no_google", note: "Google Search Console is not connected for this website.", at: new Date() };
        await sc.updateOne({ _id: d._id }, { $set: { pending: false, last_result } });
        continue;
      }
      await submitIfDue(site, conn);
      out.sitemaps += 1;
    } catch (e) { out.errors.push(String(e?.message || e).slice(0, 160)); }
  }
  return out;
}

// For the dashboard: Request Indexing rows (open first) and the sitemap state.
export async function afterApplyDashboard(siteId, gscSnap, gscProperty) {
  const [ic, sc, lc] = await Promise.all([col(AF.indexing), col(AF.sitemap), col(AF.live)]);
  const rows = ic ? await ic.find({ site_id: siteId }).sort({ requested_at: 1, added_at: -1 }).limit(200).toArray() : [];
  const sm = sc ? await sc.findOne({ site_id: siteId }) : null;
  const pendingChecks = lc ? await lc.countDocuments({ site_id: siteId, status: "pending" }) : 0;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    gsc_property: gscProperty || null,
    indexing: rows.map((r) => ({
      id: String(r._id), url: r.url, change_id: r.change_id || null, reason: r.reason || null, added_at: iso(r.added_at),
      requested_at: iso(r.requested_at), requested_by: r.requested_by || null,
      // The newest Google pull wins over the value stored when the row was added.
      url_inspection: inspectionFor(gscSnap, r.url) || r.url_inspection || null,
    })),
    sitemap: sm ? { pending: !!sm.pending, pending_changes: (sm.pending_change_ids || []).length, last_submit_at: iso(sm.last_submit_at),
      next_submit_at: sm.pending && sm.last_submit_at ? iso(new Date(new Date(sm.last_submit_at).getTime() + SITEMAP_DEBOUNCE_MS)) : null,
      last_result: sm.last_result ? { ...sm.last_result, at: iso(sm.last_result.at), due_at: iso(sm.last_result.due_at) } : null } : null,
    live_checks_pending: pendingChecks,
  };
}
