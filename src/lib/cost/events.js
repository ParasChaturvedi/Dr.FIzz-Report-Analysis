// src/lib/cost/events.js
// Writes the REF-06 cost ledger: ve_cost_events (one row per paid call) and ve_cost_pulls (running totals per pull,
// kept with $inc in the same call that inserts the event, upserted when missing so concurrent calls stay correct).
// Never throws: accounting must never break a report or a refresh. A call made with no cost scope is still recorded,
// under trigger "system" and pull id sys:<host>:<date>, never dropped.
import { getCollection } from "../cache/mongo.js";
import { currentScope } from "./context.js";
import { EVENTS, PULLS, bareHost, eventDoc, pullDoc, pullIncFor, systemPullId } from "./schema.js";

const g = globalThis;

export async function ensureCostIndexes() {
  if (g.__dfCostIdx) return true;
  try {
    const ev = await getCollection(EVENTS);
    const pu = await getCollection(PULLS);
    if (!ev || !pu) return false;
    await Promise.all([
      ev.createIndex({ pull_id: 1, at: 1 }),
      ev.createIndex({ user_id: 1, at: -1 }),
      ev.createIndex({ site_id: 1, at: -1 }),
      ev.createIndex({ host: 1, provider: 1, at: -1 }),
      ev.createIndex({ product: 1, at: -1 }),
      // Same name and options as engine/dfve/cost_events.py, so either side may create it first.
      ev.createIndex({ provider: 1, provider_request_id: 1 }, { unique: true, name: "uniq_provider_request", partialFilterExpression: { provider_request_id: { $type: "string" } } }),
      pu.createIndex({ user_id: 1, started_at: -1 }),
      pu.createIndex({ site_id: 1, started_at: -1 }),
      pu.createIndex({ host: 1, product: 1, started_at: -1 }),
      pu.createIndex({ started_at: -1 }),
      pu.createIndex({ status: 1, last_event_at: 1 }),
    ].map((p) => p.catch(() => null)));
    g.__dfCostIdx = true;
    return true;
  } catch {
    return false;
  }
}

// The scope to record under: the current one, else a system scope for this host.
function scopeOrSystem(host, product) {
  const s = currentScope();
  if (s?.pull_id) return s;
  return { pull_id: systemPullId(host || s?.host), product: product || s?.product || "report", trigger: "system",
    user_id: s?.user_id || null, user_email: s?.user_email || null, site_id: s?.site_id || null, host: host || s?.host || null };
}

async function bumpPull(pu, scope, ev) {
  const now = ev.at;
  const base = pullDoc({ pull_id: scope.pull_id, product: scope.product, trigger: scope.trigger,
    user: scope.user_id ? { id: scope.user_id, email: scope.user_email } : null, site_id: scope.site_id, host: ev.host || scope.host,
    report_id: scope.report_id, refresh_id: scope.refresh_id, job_ids: scope.job_id ? [scope.job_id] : [], refresh: !!scope.refresh, now });
  // Fields the $inc / $set / $addToSet below write must not be in $setOnInsert as well.
  const { _id, total_usd, unknown_cost_events, inexact_usd, events, by_provider, by_part, last_event_at, job_ids, ...onInsert } = base;
  void _id; void total_usd; void unknown_cost_events; void inexact_usd; void events; void by_provider; void by_part; void last_event_at; void job_ids;
  const update = { $setOnInsert: onInsert, $set: { last_event_at: now }, $inc: pullIncFor(ev) };
  if (scope.job_id) update.$addToSet = { job_ids: String(scope.job_id) };
  for (let i = 0; i < 2; i++) {
    try { await pu.updateOne({ _id: scope.pull_id }, update, { upsert: true }); return; }
    catch (e) { if (e?.code !== 11000 || i) throw e; } // two first events at once: the loser retries as an update
  }
}

// e: { part, provider, endpoint, units, provider_request_id, real_cost_usd, cost_source, price_ref, ok, http_status, error, host?, product? }
// Returns the event document, or null when nothing was written (no database, duplicate provider request id).
export async function recordCostEvent(e) {
  try {
    const scope = scopeOrSystem(e?.host, e?.product);
    const ev = eventDoc(scope, e || {}, new Date());
    const col = await getCollection(EVENTS);
    const pu = await getCollection(PULLS);
    if (!col || !pu) return null;
    await ensureCostIndexes();
    try { await col.insertOne(ev); }
    catch (err) {
      if (err?.code === 11000) return null; // the same provider request recorded already (a retry): count it once
      throw err;
    }
    await bumpPull(pu, scope, ev);
    return ev;
  } catch (err) {
    console.warn("[cost] event not recorded:", err?.message || err);
    return null;
  }
}

// A part served from cache at $0: a marker on the pull, not an event.
export async function markCached(part) {
  try {
    const s = currentScope();
    if (!s?.pull_id || !part) return;
    const pu = await getCollection(PULLS);
    if (!pu) return;
    await pu.updateOne({ _id: s.pull_id }, { $addToSet: { cached_parts: String(part).slice(0, 120) } });
  } catch { /* marker only */ }
}

export async function openPull(opts) {
  const doc = pullDoc(opts);
  try {
    const pu = await getCollection(PULLS);
    if (!pu) return doc;
    await ensureCostIndexes();
    await pu.insertOne(doc);
  } catch (e) {
    if (e?.code !== 11000) console.warn("[cost] pull not opened:", e?.message || e);
  }
  return doc;
}

export async function getPull(id) {
  try {
    const pu = await getCollection(PULLS);
    return pu && id ? await pu.findOne({ _id: String(id) }) : null;
  } catch { return null; }
}

export async function closePull(id, set = {}) {
  try {
    const pu = await getCollection(PULLS);
    if (!pu || !id) return false;
    const r = await pu.updateOne({ _id: String(id) }, { $set: { ...set, status: "closed", closed_at: new Date() } });
    return r.matchedCount > 0;
  } catch { return false; }
}

export async function updatePull(id, set = {}) {
  try {
    const pu = await getCollection(PULLS);
    if (!pu || !id) return false;
    await pu.updateOne({ _id: String(id) }, { $set: set });
    return true;
  } catch { return false; }
}

export { bareHost };
