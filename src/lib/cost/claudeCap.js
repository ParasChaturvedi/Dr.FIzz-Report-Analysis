// src/lib/cost/claudeCap.js
// One monthly Claude limit for the whole product (owner, 2026-12-14: "make sure we dont spend a lot on Claude").
//
// The app and the engine read and write the SAME numbers, so there is one global figure:
//   ve_cost_caps    { host: "*", provider: "anthropic" }       the global monthly limit (all websites, app + engine)
//                   { host: "*site*", provider: "anthropic" }  the default monthly limit of one website
//                   { host: <bare host>, provider: "anthropic"} a website's own limit (overrides the default)
//   ve_cost_ledger  { host, site_id, provider: "anthropic", usd, endpoint, at }  real spend (engine budget.record and
//                   this module both write it; the caps sum it since the 1st of the month, UTC)
//   ve_budget_holds { host, provider, usd, owner, at, expires_at } money held for calls in flight (engine budget.reserve
//                   writes the same shape, so app calls and engine calls see each other)
// With no admin doc the limits fall back to env CLAUDE_GLOBAL_CAP_USD (default 8) and CLAUDE_SITE_CAP_USD (default 3),
// the same defaults as engine/dfve/config.py (DFVE_CLAUDE_GLOBAL_CAP_USD / DFVE_CLAUDE_CAP_USD).
//
// Reserve before the call with a worst case estimate (input characters / 3.5 at the input or cache write price, plus
// max_tokens of output, plus web search requests), refuse when spent + held + estimate would pass a limit, record the
// real charge after. A refused call is written to ve_claude_capped so the admin Costs view can count it.
// No "@/..." imports: client.js and the GEO modules load this from plain Node scripts too.
import os from "node:os";
import { getCollection } from "../cache/mongo.js";
import { currentScope } from "./context.js";
import { bareHost } from "./schema.js";
import { ANTHROPIC_PRICES, ANTHROPIC_SERVER_TOOL_USD, claudeUsd, modelKey } from "./prices.js";

export const PROVIDER = "anthropic";
export const GLOBAL_HOST = "*";          // = engine budget.GLOBAL
export const SITE_DEFAULT_HOST = "*site*"; // = engine budget.SITE_DEFAULT
export const CLAUDE_GLOBAL_CAP_DEFAULT_USD = 8; // = engine config CLAUDE_GLOBAL_CAP_USD default
export const CLAUDE_SITE_CAP_DEFAULT_USD = 3;   // = engine config DEFAULT_CLAUDE_CAP_USD default
export const MAX_CLAUDE_CAP_USD = 1000;
export const CAP_MESSAGE = "AI write-up paused: monthly AI budget reached";
export const UNCHECKED_MESSAGE = "AI write-up paused: the monthly AI budget could not be checked";
export const HOLD_TTL_MS = 30 * 60 * 1000; // = engine budget.HOLD_TTL
const WEB_SEARCH_DEFAULT_MAX_USES = 5;      // = engine paid_cache.WEB_SEARCH_DEFAULT_MAX_USES
const OWNER = `app:${os.hostname()}:${process.pid}`;

export const CAPS = "ve_cost_caps";
export const LEDGER = "ve_cost_ledger";
export const HOLDS = "ve_budget_holds";
export const CAPPED = "ve_claude_capped";
export const CAP_AUDIT = "ve_cost_cap_audit";

export class ClaudeCapError extends Error {
  constructor({ limit, budget = null, estimate = 0, message = CAP_MESSAGE }) {
    super(message);
    this.name = "ClaudeCapError";
    this.code = "CLAUDE_CAP_REACHED";
    this.limit = limit; // "site" | "global" | "unchecked"
    this.budget = budget;
    this.estimate = estimate;
  }
}
export const isClaudeCapError = (e) => e?.code === "CLAUDE_CAP_REACHED";

const envUsd = (name, def) => {
  const n = Number(String(process.env[name] ?? "").trim());
  return String(process.env[name] ?? "").trim() !== "" && Number.isFinite(n) && n >= 0 ? n : def;
};
export const globalDefaultUsd = () => envUsd("CLAUDE_GLOBAL_CAP_USD", CLAUDE_GLOBAL_CAP_DEFAULT_USD);
export const siteDefaultUsd = () => envUsd("CLAUDE_SITE_CAP_USD", CLAUDE_SITE_CAP_DEFAULT_USD);

export const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const r4 = (x) => Math.round((Number(x) || 0) * 1e4) / 1e4;

// ── worst case estimate (mirrors engine paid_cache.claude_estimate) ─────────────────────────────────────────────
// A model missing from the price card is priced at the dearest card entry, so an unknown model is never under counted.
function dearest() {
  let best = null;
  for (const p of Object.values(ANTHROPIC_PRICES)) if (!best || p.output > best.output || (p.output === best.output && p.input > best.input)) best = p;
  return best;
}
export function priceFor(model) {
  const k = modelKey(model);
  return k ? ANTHROPIC_PRICES[k] : dearest();
}
const card = (p, tokens) => (p.long && tokens > p.long.over_tokens ? p.long : p);
const chars = (x) => (!x ? 0 : typeof x === "string" ? x.length : JSON.stringify(x).length);

export function estimateClaudeUsd(model, params = {}) {
  const p = priceFor(model);
  let plain = chars(params.messages || []) + chars(params.tools || []);
  let cached = 0;
  const sys = params.system;
  if (Array.isArray(sys)) {
    for (const b of sys) {
      const t = b && typeof b === "object" && typeof b.text === "string" ? b.text : b;
      if (b && typeof b === "object" && b.cache_control) cached += chars(t); else plain += chars(t);
    }
  } else if (sys) plain += chars(sys);
  if (params.cache_control) { cached += plain; plain = 0; }
  const c = card(p, (plain + cached) / 3.5);
  let usd = (plain / 3.5 * c.input + cached / 3.5 * c.cache_write + (Number(params.max_tokens) || 0) * c.output) / 1e6;
  for (const t of params.tools || []) {
    if (t && typeof t === "object" && String(t.type || "").startsWith("web_search")) usd += (Number(t.max_uses) || WEB_SEARCH_DEFAULT_MAX_USES) * ANTHROPIC_SERVER_TOOL_USD.web_search_requests;
  }
  return Math.round(usd * 1e6) / 1e6;
}

// Real charge of a finished call; a model missing from the card is charged at the dearest rate (caps never under count;
// the REF-06 event still records it as "unknown").
export function actualClaudeUsd(model, usage) {
  const known = claudeUsd(model, usage);
  if (known != null) return known;
  if (!usage) return 0;
  const p = dearest();
  const u = usage;
  const usd = ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output + (u.cache_creation_input_tokens || 0) * p.cache_write + (u.cache_read_input_tokens || 0) * p.cache_read) / 1e6
    + (u.server_tool_use?.web_search_requests || 0) * ANTHROPIC_SERVER_TOOL_USD.web_search_requests;
  return Math.round(usd * 1e6) / 1e6;
}

// ── collections (injectable for the tests, which use drfizz_paritytest) ───────────────────────────────────────────
async function defaultCols() {
  const [caps, ledger, holds, capped] = await Promise.all([getCollection(CAPS), getCollection(LEDGER), getCollection(HOLDS), getCollection(CAPPED)]);
  return { caps, ledger, holds, capped };
}

// The three limits: { global, site_default, site } each { cap, is_default }.
export async function claudeLimits(cols, host) {
  const h = bareHost(host || "");
  const docs = cols.caps ? await cols.caps.find({ provider: PROVIDER, host: { $in: [GLOBAL_HOST, SITE_DEFAULT_HOST, ...(h ? [h] : [])] } }).toArray() : [];
  const by = new Map(docs.map((d) => [d.host, d]));
  const g = by.get(GLOBAL_HOST), sd = by.get(SITE_DEFAULT_HOST), s = h ? by.get(h) : null;
  const siteDefault = sd ? Number(sd.cost_cap_usd) : siteDefaultUsd();
  return {
    global: { cap: g ? Number(g.cost_cap_usd) : globalDefaultUsd(), is_default: !g, updated_by: g?.updated_by || null, updated_at: g?.updated_at || null },
    site_default: { cap: siteDefault, is_default: !sd, updated_by: sd?.updated_by || null, updated_at: sd?.updated_at || null },
    site: h ? { host: h, cap: s ? Number(s.cost_cap_usd) : siteDefault, is_default: !s } : null,
  };
}

export async function spentUsd(cols, host = null, now = new Date()) {
  if (!cols.ledger) return 0;
  const match = { provider: PROVIDER, at: { $gte: monthStart(now) } };
  if (host) match.host = bareHost(host);
  const rows = await cols.ledger.aggregate([{ $match: match }, { $group: { _id: null, usd: { $sum: "$usd" } } }]).toArray();
  return r4(rows[0]?.usd || 0);
}

export async function heldUsd(cols, host = null, excludeId = null) {
  if (!cols.holds) return 0;
  const q = { provider: PROVIDER, expires_at: { $gt: new Date() } };
  if (host) q.host = bareHost(host);
  if (excludeId) q._id = { $ne: excludeId };
  const rows = await cols.holds.aggregate([{ $match: q }, { $group: { _id: null, usd: { $sum: "$usd" } } }]).toArray();
  return r4(rows[0]?.usd || 0);
}

async function noteCapped(cols, doc) {
  try {
    const s = currentScope();
    await cols.capped?.insertOne({ ...doc, product: s?.product || null, pull_id: s?.pull_id || null, user_email: s?.user_email || null, at: new Date() });
  } catch { /* counting only */ }
}

// Hold the estimate, then check (hold first, like the engine, so two callers reserving at once both see each other:
// at worst both are refused, never both let through). Returns the hold { id, cols } or throws ClaudeCapError.
export async function reserveClaude({ host = "", estimate = 0, part = null } = {}, injected = null) {
  const cols = injected || (await defaultCols().catch(() => ({})));
  const h = bareHost(host || "") || "";
  if (!cols.ledger || !cols.holds) {
    // No database: the spend cannot be checked, so no money is spent (fail closed).
    throw new ClaudeCapError({ limit: "unchecked", estimate, message: UNCHECKED_MESSAGE });
  }
  const t = new Date();
  const ins = await cols.holds.insertOne({ host: h, provider: PROVIDER, usd: Number(estimate) || 0, owner: OWNER, part, at: t, expires_at: new Date(t.getTime() + HOLD_TTL_MS) });
  const id = ins.insertedId;
  try {
    const lim = await claudeLimits(cols, h);
    if (h) {
      const spent = await spentUsd(cols, h), held = await heldUsd(cols, h, id);
      if (spent + held + estimate > lim.site.cap) {
        const budget = { host: h, cap: lim.site.cap, spent: r4(spent + held) };
        await noteCapped(cols, { limit: "site", host: h, part, estimate_usd: estimate, cap_usd: budget.cap, spent_usd: budget.spent });
        throw new ClaudeCapError({ limit: "site", budget, estimate });
      }
    }
    const gSpent = await spentUsd(cols), gHeld = await heldUsd(cols, null, id);
    if (gSpent + gHeld + estimate > lim.global.cap) {
      const budget = { host: GLOBAL_HOST, cap: lim.global.cap, spent: r4(gSpent + gHeld) };
      await noteCapped(cols, { limit: "global", host: h || null, part, estimate_usd: estimate, cap_usd: budget.cap, spent_usd: budget.spent });
      throw new ClaudeCapError({ limit: "global", budget, estimate });
    }
  } catch (e) {
    await cols.holds.deleteOne({ _id: id }).catch(() => {});
    throw e;
  }
  return { id, cols, host: h };
}

export async function releaseClaude(hold) {
  if (!hold?.id) return;
  try { await hold.cols.holds.deleteOne({ _id: hold.id }); } catch { /* the hold expires on its own */ }
}

// The caps ledger row (engine budget.record shape). No host: counts against the global limit only.
export async function recordClaudeSpend({ host = "", site_id = null, usd = 0, endpoint = "", job_id = null } = {}, injected = null) {
  if (!(usd > 0)) return;
  try {
    const cols = injected || (await defaultCols());
    await cols.ledger?.insertOne({ host: bareHost(host || "") || "", site_id: site_id || null, provider: PROVIDER, usd: Number(usd), endpoint: String(endpoint || "").slice(0, 160), job_id: job_id ? String(job_id) : null, source: "app", at: new Date() });
  } catch (e) { console.warn("[claude-cap] spend not recorded:", e?.message || e); }
}

// Run one Claude call inside the limits. fn() makes the call and returns the Anthropic message.
// opts: { model, params (the request body), meta: { domain, part, label, api } }
// record: false = check and hold only (the caller's owner records the real charge, e.g. the engine for the VPS
// Claude GEO engine), so the spend is never written twice and the call still cannot pass a limit.
export async function withClaudeBudget({ model, params, meta = {}, record = true }, fn, injected = null) {
  const scope = currentScope();
  const host = bareHost(meta.domain || scope?.host || "") || "";
  const part = String(meta.part || meta.label || meta.api || "claude").slice(0, 80);
  const estimate = estimateClaudeUsd(model, params);
  const hold = await reserveClaude({ host, estimate, part }, injected);
  try {
    const msg = await fn();
    const used = msg?.model || model;
    if (record) await recordClaudeSpend({ host, site_id: scope?.site_id || null, usd: actualClaudeUsd(used, msg?.usage), endpoint: `${used}:${part}`, job_id: scope?.job_id || null }, hold.cols);
    return msg;
  } finally {
    await releaseClaude(hold);
  }
}

// ── admin (Costs area) ────────────────────────────────────────────────────────────────────────────────────────────
// This month's state: limits, spend, holds and refused ("capped") calls.
export async function claudeCapStatus(injected = null, now = new Date()) {
  const cols = injected || (await defaultCols());
  if (!cols.ledger) return null;
  const lim = await claudeLimits(cols, null);
  const since = monthStart(now);
  const [spent, held, capped] = await Promise.all([
    spentUsd(cols, null, now), heldUsd(cols),
    cols.capped ? cols.capped.aggregate([
      { $match: { at: { $gte: since } } },
      { $facet: {
        total: [{ $count: "n" }],
        by_limit: [{ $group: { _id: "$limit", n: { $sum: 1 } } }],
        by_part: [{ $group: { _id: "$part", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }],
        by_host: [{ $group: { _id: "$host", n: { $sum: 1 } } }, { $sort: { n: -1 } }, { $limit: 20 }],
        last: [{ $sort: { at: -1 } }, { $limit: 1 }, { $project: { _id: 0, at: 1 } }],
      } },
    ]).toArray() : [{}],
  ]);
  const f = capped[0] || {};
  const rows = (a) => (a || []).map((r) => ({ key: r._id ?? null, count: r.n }));
  return {
    month: since.toISOString().slice(0, 7),
    global: { ...lim.global, spent_usd: spent, held_usd: held, capped: spent >= lim.global.cap },
    site_default: lim.site_default,
    env_defaults: { global: globalDefaultUsd(), site: siteDefaultUsd() },
    capped: { total: f.total?.[0]?.n || 0, by_limit: rows(f.by_limit), by_part: rows(f.by_part), by_host: rows(f.by_host), last_at: f.last?.[0]?.at || null },
  };
}

// Set the global or the per website default limit. which: "global" | "site_default". { ok, from, to } | { error }.
export async function setClaudeCap(which, usd, by, injected = null) {
  const host = which === "global" ? GLOBAL_HOST : which === "site_default" ? SITE_DEFAULT_HOST : null;
  if (!host) return { error: "Unknown limit." };
  const n = Number(usd);
  if (String(usd ?? "").trim() === "" || !Number.isFinite(n) || n < 0 || n > MAX_CLAUDE_CAP_USD) return { error: `Enter a monthly limit between $0 and $${MAX_CLAUDE_CAP_USD}.` };
  const cols = injected || { caps: await getCollection(CAPS), audit: await getCollection(CAP_AUDIT) };
  if (!cols.caps) return { error: "Database unavailable." };
  const prev = await cols.caps.findOne({ host, provider: PROVIDER });
  const from = prev ? Number(prev.cost_cap_usd) : which === "global" ? globalDefaultUsd() : siteDefaultUsd();
  const to = Math.round(n * 100) / 100;
  await cols.caps.updateOne({ host, provider: PROVIDER }, { $set: { host, provider: PROVIDER, cost_cap_usd: to, updated_by: by || null, updated_at: new Date() } }, { upsert: true });
  try { await cols.audit?.insertOne({ provider: PROVIDER, which, host, from_usd: from, to_usd: to, from_default: !prev, by: by || null, at: new Date() }); } catch { /* the activity log has it too */ }
  return { ok: true, from, to };
}
