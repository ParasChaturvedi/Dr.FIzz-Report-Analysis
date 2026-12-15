// src/lib/credits/core.js
// Client credits (owner decision 2026-12-15): every paid action in the report tool, the engine and the plugin spends
// the client's credits instead of a client facing dollar cap. Design: docs/visibility-engine/CREDITS-DESIGN.md.
//
// No "@/..." imports: every read and write goes through the col(name) function the caller passes, so node --test
// runs this file against drfizz_paritytest and the engine (engine/dfve/credits.py) mirrors the same documents.
//
//   ve_credit_accounts { user_id (unique), allowance_monthly, allowance_left, allowance_month "YYYY-MM", topup_left,
//                        created_at, updated_at }
//                        allowance is spent first, reset lazily each month (idempotent); top ups never expire.
//   ve_credit_ledger   insert only. { kind, user_id, credits, from_allowance, from_topup, action, qty, hold_id,
//                        site_id, host, by, at, note }. kind: grant_topup | set_allowance | allowance_reset | hold |
//                        settle | release | shadow_block. Unique (hold_id, kind) so a settle or release twice is a no op.
//   ve_credit_prices   { action (unique), credits (null = not set: blocked), updated_by, updated_at }
//   ve_credit_price_audit { action, from, to, by, at }
//   ve_credit_holds    { hold_id (unique), user_id, action, qty, credits, from_allowance, from_topup, status
//                        open|settled|released, created_at, expires_at, month, site_id, host, job_id }
//
// Reserve is ONE atomic findOneAndUpdate that only matches when allowance_left + topup_left covers the cost, so two
// requests at once with credits for one cannot both pass. Settle and release flip the hold out of "open" first, so a
// repeat does nothing. A sweeper releases expired holds (a job that never reported back).
import crypto from "node:crypto";

export const ACCOUNTS = "ve_credit_accounts";
export const LEDGER = "ve_credit_ledger";
export const PRICES = "ve_credit_prices";
export const PRICE_AUDIT = "ve_credit_price_audit";
export const HOLDS = "ve_credit_holds";

export const OUT_OF_CREDITS = "Out of credits. Ask your DoctorFizz admin for more.";
export const PRICE_NOT_SET = "Not available yet";
export const UNCHECKED = "Credits could not be checked. Try again in a minute.";
export const HOLD_TTL_MS = 6 * 60 * 60 * 1000;   // engine jobs; = engine/dfve/credits.py HOLD_TTL
export const ROUTE_HOLD_TTL_MS = 15 * 60 * 1000; // a request that holds and settles in the same call
export const MAX_CREDITS = 1_000_000;
// 1 credit = USD 0.01 of real cost (suggested price only; the key admin sets every price).
export const USD_PER_CREDIT = 0.01;
export const SUGGESTED_MARGIN = 2.5;

// Every paid action. unit: what one quantity is. Labels are client safe (no dollar amounts anywhere).
export const ACTIONS = [
  { key: "report_full", label: "Full report", unit: "report" },
  { key: "geo_prompt_run", label: "AI prompt run", unit: "prompt" },
  { key: "strategic_plan", label: "Strategic plan", unit: "plan" },
  { key: "gmb", label: "Google Business Profile check", unit: "check" },
  { key: "validate_inputs", label: "Input check", unit: "check" },
  { key: "business_taxonomy", label: "Business category suggestions", unit: "request" },
  { key: "ai_analyze", label: "AI analysis", unit: "analysis" },
  { key: "content_generate", label: "Content generation", unit: "generation" },
  { key: "content_suggest", label: "Content suggestions", unit: "request" },
  { key: "content_meta", label: "Meta tags", unit: "request" },
  { key: "plagiarism", label: "Plagiarism check", unit: "check" },
  { key: "keywords_suggest", label: "Keyword suggestions", unit: "request" },
  { key: "keywords_page_suggest", label: "Page keyword suggestions", unit: "request" },
  { key: "competitors_suggest", label: "Competitor suggestions", unit: "request" },
  { key: "onboarding_bootstrap", label: "Website setup", unit: "setup" },
  { key: "plugin_refresh", label: "Data refresh", unit: "refresh" },
  { key: "plugin_first_pull", label: "First data pull", unit: "pull" },
  { key: "plugin_scheduled_cycle", label: "Monthly data update", unit: "cycle" },
  { key: "content_ai_research", label: "Content AI keyword research", unit: "request" },
  { key: "content_ai_suggest", label: "Content AI suggestions", unit: "request" },
  { key: "content_ai_write", label: "Content AI writing", unit: "paragraph" },
  { key: "trends", label: "Keyword trends", unit: "keyword set" },
  { key: "ghost_draft", label: "Draft page for an AI question", unit: "draft" },
];
export const actionOf = (k) => ACTIONS.find((a) => a.key === k) || null;

export const enforcing = (env = process.env) => String(env.CREDITS_ENFORCE || "").trim() === "1";
export const monthKey = (d = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const int = (x) => { const n = Math.floor(Number(x)); return Number.isFinite(n) ? n : NaN; };
const newHoldId = () => `ch_${crypto.randomBytes(12).toString("hex")}`;
const docOf = (r) => (r && typeof r === "object" && "value" in r && "ok" in r ? r.value : r);

export class CreditError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "CreditError";
    this.code = code; // "OUT_OF_CREDITS" | "PRICE_NOT_SET" | "NO_ACCOUNT_USER" | "UNCHECKED"
    Object.assign(this, extra);
  }
}
export const isCreditError = (e) => e?.name === "CreditError";

let indexed = false;
export async function ensureCreditIndexes(col) {
  if (indexed) return;
  const [a, l, p, h] = await Promise.all([col(ACCOUNTS), col(LEDGER), col(PRICES), col(HOLDS)]);
  if (!a || !l || !p || !h) return;
  await Promise.all([
    a.createIndex({ user_id: 1 }, { unique: true }),
    l.createIndex({ hold_id: 1, kind: 1 }, { unique: true, partialFilterExpression: { hold_id: { $type: "string" } } }),
    l.createIndex({ user_id: 1, at: -1 }),
    p.createIndex({ action: 1 }, { unique: true }),
    h.createIndex({ hold_id: 1 }, { unique: true }),
    h.createIndex({ status: 1, expires_at: 1 }),
  ]);
  indexed = true;
}

// ── prices ────────────────────────────────────────────────────────────────────────────────────────────────────
// { action: credits|null } for every action (a missing doc is null = not set).
export async function getPrices(col) {
  const pc = await col(PRICES);
  const rows = pc ? await pc.find({}).toArray() : [];
  const out = {};
  for (const a of ACTIONS) out[a.key] = null;
  for (const r of rows) if (r.action in out) out[r.action] = Number.isFinite(r.credits) ? r.credits : null;
  return out;
}
export async function priceOf(col, action) {
  const pc = await col(PRICES);
  const r = pc ? await pc.findOne({ action }) : null;
  return Number.isFinite(r?.credits) ? r.credits : null;
}
// credits: a whole number >= 0, or null to block the action again.
export async function setPrice(col, { action, credits, by, now = new Date() }) {
  if (!actionOf(action)) return { error: "Unknown action." };
  const v = credits === null || credits === "" ? null : int(credits);
  if (v !== null && (!Number.isFinite(v) || v < 0 || v > MAX_CREDITS)) return { error: `Use a whole number from 0 to ${MAX_CREDITS}, or clear it.` };
  await ensureCreditIndexes(col);
  const pc = await col(PRICES); const au = await col(PRICE_AUDIT);
  if (!pc || !au) return { error: "DB unavailable" };
  const before = docOf(await pc.findOneAndUpdate({ action }, { $set: { credits: v, updated_by: by, updated_at: now } }, { upsert: true, returnDocument: "before" }));
  const from = Number.isFinite(before?.credits) ? before.credits : null;
  await au.insertOne({ action, from, to: v, by, at: now });
  return { ok: true, action, credits: v, previous: from };
}

// ── accounts ──────────────────────────────────────────────────────────────────────────────────────────────────
// Lazy monthly reset: when allowance_month is not this month, allowance_left becomes allowance_monthly. Idempotent
// (the filter only matches an old month), and the reset is one ledger row per user and month.
export async function rollMonth(col, userId, now = new Date()) {
  const ac = await col(ACCOUNTS);
  if (!ac) return null;
  const m = monthKey(now);
  const r = docOf(await ac.findOneAndUpdate(
    { user_id: userId, allowance_month: { $ne: m } },
    [{ $set: { allowance_left: { $ifNull: ["$allowance_monthly", 0] }, allowance_month: m, updated_at: now } }],
    { returnDocument: "after" }));
  if (r) {
    const lc = await col(LEDGER);
    await lc?.insertOne({ kind: "allowance_reset", user_id: userId, credits: r.allowance_left || 0, month: m, at: now, by: "system" });
  }
  return r;
}

export async function balance(col, userId, now = new Date()) {
  const ac = await col(ACCOUNTS);
  if (!ac || !userId) return null;
  await rollMonth(col, userId, now);
  const a = await ac.findOne({ user_id: userId });
  const hc = await col(HOLDS);
  const held = hc ? await hc.aggregate([{ $match: { user_id: userId, status: "open" } }, { $group: { _id: null, c: { $sum: "$credits" }, n: { $sum: 1 } } }]).toArray() : [];
  const allowance_left = a?.allowance_left || 0, topup_left = a?.topup_left || 0;
  return { user_id: userId, allowance_monthly: a?.allowance_monthly || 0, allowance_left, topup_left, available: allowance_left + topup_left,
    held: held[0]?.c || 0, open_holds: held[0]?.n || 0, month: monthKey(now) };
}

// Monthly allowance (credits per month). Applies now: this month's allowance_left moves by the difference, never below 0.
export async function setAllowance(col, { userId, monthly, by, now = new Date() }) {
  const v = int(monthly);
  if (!userId) return { error: "Choose a user." };
  if (!Number.isFinite(v) || v < 0 || v > MAX_CREDITS) return { error: `Use a whole number from 0 to ${MAX_CREDITS}.` };
  await ensureCreditIndexes(col);
  const ac = await col(ACCOUNTS); const lc = await col(LEDGER);
  if (!ac || !lc) return { error: "DB unavailable" };
  await ac.updateOne({ user_id: userId }, { $setOnInsert: { user_id: userId, allowance_monthly: 0, allowance_left: 0, topup_left: 0, allowance_month: monthKey(now), created_at: now } }, { upsert: true });
  await rollMonth(col, userId, now);
  const before = docOf(await ac.findOneAndUpdate({ user_id: userId },
    [{ $set: { allowance_left: { $max: [0, { $add: ["$allowance_left", { $subtract: [v, "$allowance_monthly"] }] }] }, allowance_monthly: v, updated_at: now } }],
    { returnDocument: "before" }));
  await lc.insertOne({ kind: "set_allowance", user_id: userId, credits: v, from: before?.allowance_monthly || 0, at: now, by });
  return { ok: true, monthly: v, previous: before?.allowance_monthly || 0 };
}

// One time top up (never expires). credits > 0.
export async function grantTopup(col, { userId, credits, by, note = null, now = new Date() }) {
  const v = int(credits);
  if (!userId) return { error: "Choose a user." };
  if (!Number.isFinite(v) || v <= 0 || v > MAX_CREDITS) return { error: `Use a whole number from 1 to ${MAX_CREDITS}.` };
  await ensureCreditIndexes(col);
  const ac = await col(ACCOUNTS); const lc = await col(LEDGER);
  if (!ac || !lc) return { error: "DB unavailable" };
  await ac.updateOne({ user_id: userId }, { $setOnInsert: { user_id: userId, allowance_monthly: 0, allowance_left: 0, allowance_month: monthKey(now), created_at: now }, $inc: { topup_left: v }, $set: { updated_at: now } }, { upsert: true });
  await lc.insertOne({ kind: "grant_topup", user_id: userId, credits: v, at: now, by, note: note ? String(note).slice(0, 200) : null });
  return { ok: true, credits: v };
}

// ── holds ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Reserve price x qty for userId. Returns { ok, hold_id, credits } or { ok:false, code, error }.
// Shadow mode (CREDITS_ENFORCE unset): a refusal is written as a shadow_block ledger row and the call goes ahead
// ({ ok:true, shadow:true, hold_id:null }); a reserve that fits is held and settled as normal.
export async function reserve(col, { userId, action, qty = 1, siteId = null, host = null, jobId = null, by = null, ttlMs = ROUTE_HOLD_TTL_MS, enforce = enforcing(), now = new Date() }) {
  if (!actionOf(action)) return { ok: false, code: "UNKNOWN_ACTION", error: "Unknown action." };
  const q = Math.max(1, int(qty) || 1);
  const refuse = async (code, error, extra = {}) => {
    if (!enforce) {
      const lc = await col(LEDGER);
      await lc?.insertOne({ kind: "shadow_block", user_id: userId || null, action, qty: q, code, site_id: siteId, host, at: now, by, ...extra });
      return { ok: true, shadow: true, hold_id: null, credits: 0, would_block: code };
    }
    return { ok: false, code, error, ...extra };
  };
  try {
    await ensureCreditIndexes(col);
    const unit = await priceOf(col, action);
    if (unit == null) return refuse("PRICE_NOT_SET", PRICE_NOT_SET);
    if (!userId) return refuse("NO_ACCOUNT_USER", OUT_OF_CREDITS);
    const need = unit * q;
    const ac = await col(ACCOUNTS); const hc = await col(HOLDS); const lc = await col(LEDGER);
    if (!ac || !hc || !lc) return refuse("UNCHECKED", UNCHECKED);
    const hold_id = newHoldId();
    if (need === 0) {
      await hc.insertOne({ hold_id, user_id: userId, action, qty: q, credits: 0, from_allowance: 0, from_topup: 0, status: "open", created_at: now, expires_at: new Date(now.getTime() + ttlMs), month: monthKey(now), site_id: siteId, host, job_id: jobId });
      return { ok: true, hold_id, credits: 0 };
    }
    await rollMonth(col, userId, now);
    // one atomic step: matches only when the balance covers need; allowance first, then top up.
    const before = docOf(await ac.findOneAndUpdate(
      { user_id: userId, $expr: { $gte: [{ $add: [{ $ifNull: ["$allowance_left", 0] }, { $ifNull: ["$topup_left", 0] }] }, need] } },
      [{ $set: {
        topup_left: { $subtract: [{ $ifNull: ["$topup_left", 0] }, { $max: [0, { $subtract: [need, { $ifNull: ["$allowance_left", 0] }] }] }] },
        allowance_left: { $max: [0, { $subtract: [{ $ifNull: ["$allowance_left", 0] }, need] }] },
        updated_at: now } }],
      { returnDocument: "before" }));
    if (!before) return refuse("OUT_OF_CREDITS", OUT_OF_CREDITS, { needed: need });
    const fa = Math.min(before.allowance_left || 0, need), ft = need - fa;
    await hc.insertOne({ hold_id, user_id: userId, action, qty: q, credits: need, from_allowance: fa, from_topup: ft, status: "open",
      created_at: now, expires_at: new Date(now.getTime() + ttlMs), month: monthKey(now), site_id: siteId, host, job_id: jobId });
    await lc.insertOne({ kind: "hold", hold_id, user_id: userId, action, qty: q, credits: need, from_allowance: fa, from_topup: ft, site_id: siteId, host, at: now, by });
    return { ok: true, hold_id, credits: need };
  } catch (e) {
    return refuse("UNCHECKED", UNCHECKED, { detail: String(e?.message || e).slice(0, 200) });
  }
}

// Put back part of a hold: top up portion first is NOT how it was taken, so refund allowance first only while the
// hold is from this month (a past month's allowance was already reset), the rest to top up.
async function refund(col, hold, credits, now) {
  if (credits <= 0) return { allowance: 0, topup: 0 };
  const sameMonth = hold.month === monthKey(now);
  const toA = sameMonth ? Math.min(credits, hold.from_allowance || 0) : 0;
  const toT = Math.min(credits - toA, hold.from_topup || 0);
  const ac = await col(ACCOUNTS);
  if (toA || toT) await ac.updateOne({ user_id: hold.user_id }, { $inc: { allowance_left: toA, topup_left: toT }, $set: { updated_at: now } });
  return { allowance: toA, topup: toT };
}

// Charge the hold. credits (optional, <= held): the real charge; the rest goes back. A repeat does nothing.
export async function settle(col, holdId, { credits = null, now = new Date(), by = null } = {}) {
  if (!holdId) return { ok: false, noop: true };
  const hc = await col(HOLDS); const lc = await col(LEDGER);
  const h = docOf(await hc.findOneAndUpdate({ hold_id: holdId, status: "open" }, { $set: { status: "settled", settled_at: now } }, { returnDocument: "before" }));
  if (!h) return { ok: false, noop: true };
  const charge = credits == null ? h.credits : Math.max(0, Math.min(h.credits, int(credits) || 0));
  const back = await refund(col, h, h.credits - charge, now);
  try { await lc.insertOne({ kind: "settle", hold_id: holdId, user_id: h.user_id, action: h.action, qty: h.qty, credits: charge, refunded: h.credits - charge, refund_to: back, site_id: h.site_id, host: h.host, job_id: h.job_id || null, at: now, by }); }
  catch (e) { if (e?.code !== 11000) throw e; }
  return { ok: true, credits: charge };
}

// Give the whole hold back (the action failed or never ran). A repeat does nothing.
export async function release(col, holdId, { reason = null, now = new Date(), by = null } = {}) {
  if (!holdId) return { ok: false, noop: true };
  const hc = await col(HOLDS); const lc = await col(LEDGER);
  const h = docOf(await hc.findOneAndUpdate({ hold_id: holdId, status: "open" }, { $set: { status: "released", released_at: now, release_reason: reason } }, { returnDocument: "before" }));
  if (!h) return { ok: false, noop: true };
  const back = await refund(col, h, h.credits, now);
  try { await lc.insertOne({ kind: "release", hold_id: holdId, user_id: h.user_id, action: h.action, qty: h.qty, credits: h.credits, refund_to: back, reason: reason ? String(reason).slice(0, 200) : null, site_id: h.site_id, host: h.host, job_id: h.job_id || null, at: now, by }); }
  catch (e) { if (e?.code !== 11000) throw e; }
  return { ok: true, credits: h.credits };
}

export async function attachJob(col, holdId, jobId) {
  if (!holdId || !jobId) return;
  const hc = await col(HOLDS);
  await hc?.updateOne({ hold_id: holdId }, { $set: { job_id: String(jobId) } });
}

// Release every open hold past expires_at. Returns how many.
export async function sweep(col, now = new Date()) {
  const hc = await col(HOLDS);
  if (!hc) return 0;
  const open = await hc.find({ status: "open", expires_at: { $lt: now } }, { projection: { hold_id: 1 } }).limit(500).toArray();
  let n = 0;
  for (const h of open) if ((await release(col, h.hold_id, { reason: "expired", now, by: "sweeper" })).ok) n++;
  return n;
}

export async function ledgerFor(col, { userId = null, limit = 200, before = null } = {}) {
  const lc = await col(LEDGER);
  if (!lc) return [];
  const q = {};
  if (userId) q.user_id = userId;
  if (before) q.at = { $lt: new Date(before) };
  return lc.find(q).sort({ at: -1 }).limit(Math.min(2000, Math.max(1, limit))).toArray();
}

// Client safe price list: { action, label, unit, credits|null, available }. Never a dollar amount.
export async function clientPrices(col) {
  const p = await getPrices(col);
  return ACTIONS.map((a) => ({ action: a.key, label: a.label, unit: a.unit, credits: p[a.key], available: p[a.key] != null }));
}

// Suggested price from an average real cost (USD): ceil(cost x margin / USD per credit). null when cost unknown.
export const suggestedCredits = (avgUsd, margin = SUGGESTED_MARGIN) =>
  avgUsd == null || !Number.isFinite(avgUsd) ? null : Math.max(1, Math.ceil((avgUsd * margin) / USD_PER_CREDIT));
