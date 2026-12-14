// src/lib/cost/anthropicRecon.js
// REF-06b: Anthropic invoice reconciliation (admins only). What Anthropic billed the organization, from the Admin
// Usage and Cost API (GET /v1/organizations/cost_report, daily UTC buckets, amounts in cents as decimal strings,
// grouped by description so token costs carry the model), next to the ledger's Claude total (ve_cost_events,
// provider anthropic, token usage x price) per UTC month and per model, with the difference.
//
// The key is env ANTHROPIC_ADMIN_KEY. It is only ever sent to api.anthropic.com in the x-api-key header: never
// logged, never returned, never part of an error text. No key: { configured: false }. Results are cached 1 hour.
// Months here are UTC months (Anthropic's buckets are UTC days), not the IST months of the rest of the Costs view.
import { getCollection } from "../cache/mongo.js";
import { EVENTS } from "./schema.js";
import { ANTHROPIC_SERVER_TOOL_USD, modelKey } from "./prices.js";

export const COST_REPORT_URL = "https://api.anthropic.com/v1/organizations/cost_report";
export const ANTHROPIC_VERSION = "2026-10-21";
const CACHE_MS = 3600 * 1000;
const MAX_PAGES = 12;
const r6 = (n) => Math.round(Number(n || 0) * 1e6) / 1e6;
const g = globalThis;

export const utcMonthKey = (d) => new Date(d).toISOString().slice(0, 7);
// First instant of the UTC month `back` months before the month of `now`.
export function utcMonthStart(now = new Date(), back = 0) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1));
}

// Model bucket of one cost report row: the model for token costs; web search and code execution as their own rows.
export function billedBucket(row) {
  if (row?.cost_type === "web_search") return "web_search";
  if (row?.cost_type === "code_execution") return "code_execution";
  if (row?.cost_type === "session_usage") return "session_usage";
  if (row?.model) return modelKey(row.model) || String(row.model);
  return "other";
}

// All cost report buckets between start and end (paged). Throws an Error with a short, key free message.
export async function fetchCostReport({ key, start, end, fetchImpl = fetch }) {
  const rows = [];
  let page = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const u = new URL(COST_REPORT_URL);
    u.searchParams.set("starting_at", start.toISOString());
    u.searchParams.set("ending_at", end.toISOString());
    u.searchParams.set("bucket_width", "1d");
    u.searchParams.set("limit", "31");
    u.searchParams.append("group_by[]", "description");
    if (page) u.searchParams.set("page", page);
    let r;
    try {
      r = await fetchImpl(u.toString(), { method: "GET", headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, "user-agent": "doctorfizz-cost-reconciliation/1.0" }, cache: "no-store" });
    } catch { throw new Error("Anthropic cost report could not be reached."); }
    if (!r.ok) throw new Error(`Anthropic cost report refused the request (HTTP ${r.status}).`);
    const d = await r.json().catch(() => null);
    if (!d || !Array.isArray(d.data)) throw new Error("Anthropic cost report returned an unexpected answer.");
    for (const b of d.data) for (const x of b.results || []) rows.push({ starting_at: b.starting_at, ...x });
    if (!d.has_more || !d.next_page) return { rows, complete: true };
    page = d.next_page;
  }
  return { rows, complete: false };
}

// Billed USD per UTC month and model bucket. amount is in cents (lowest currency unit), as a decimal string.
export function billedByMonth(rows) {
  const out = {};
  for (const x of rows || []) {
    if (x.currency && x.currency !== "USD") continue;
    const cents = Number(x.amount);
    if (!Number.isFinite(cents)) continue;
    const m = utcMonthKey(x.starting_at);
    const k = billedBucket(x);
    out[m] = out[m] || { total: 0, models: {} };
    out[m].total += cents / 100;
    out[m].models[k] = (out[m].models[k] || 0) + cents / 100;
  }
  return out;
}

// Ledger Claude spend per UTC month and model. Web search fees (priced into each call) are split out into
// "web_search", the way Anthropic bills them. extraMatch narrows the events (tests).
export async function ledgerClaudeByMonth({ start, end, extraMatch = {} }) {
  const ev = await getCollection(EVENTS);
  if (!ev) return null;
  const rows = await ev.aggregate([
    { $match: { provider: "anthropic", at: { $gte: start, $lt: end }, ...extraMatch } },
    { $group: {
      _id: { month: { $dateToString: { format: "%Y-%m", date: "$at", timezone: "UTC" } }, model: "$units.model", endpoint: "$endpoint" },
      usd: { $sum: { $ifNull: ["$real_cost_usd", 0] } },
      unknown: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$real_cost_usd", null] }, null] }, 1, 0] } },
      calls: { $sum: 1 },
      ws_priced: { $sum: { $cond: [{ $eq: [{ $ifNull: ["$real_cost_usd", null] }, null] }, 0, { $ifNull: ["$units.web_search_requests", 0] }] } },
    } },
  ]).toArray();
  const out = {};
  for (const r of rows) {
    const m = r._id.month;
    const raw = r._id.model || String(r._id.endpoint || "").split(":").pop() || "unknown";
    const k = modelKey(raw) || raw;
    const ws = (Number(r.ws_priced) || 0) * ANTHROPIC_SERVER_TOOL_USD.web_search_requests;
    out[m] = out[m] || { total: 0, unknown: 0, calls: 0, models: {} };
    out[m].total += r.usd;
    out[m].unknown += r.unknown;
    out[m].calls += r.calls;
    out[m].models[k] = out[m].models[k] || { usd: 0, unknown: 0, calls: 0 };
    out[m].models[k].usd += r.usd - ws;
    out[m].models[k].unknown += r.unknown;
    out[m].models[k].calls += r.calls;
    if (ws > 0) {
      out[m].models.web_search = out[m].models.web_search || { usd: 0, unknown: 0, calls: 0 };
      out[m].models.web_search.usd += ws;
    }
  }
  return out;
}

export function compareMonths(billed, ledger, months) {
  return months.map((m) => {
    const b = billed[m] || { total: 0, models: {} };
    const l = ledger[m] || { total: 0, unknown: 0, calls: 0, models: {} };
    const keys = [...new Set([...Object.keys(b.models), ...Object.keys(l.models)])];
    const models = keys.map((k) => {
      const bu = b.models[k] ?? 0, lu = l.models[k]?.usd ?? 0;
      return { model: k, billed_usd: r6(bu), ledger_usd: r6(lu), difference_usd: r6(bu - lu), ledger_unknown: l.models[k]?.unknown || 0, ledger_calls: l.models[k]?.calls || 0 };
    }).sort((x, y) => Math.abs(y.billed_usd) + Math.abs(y.ledger_usd) - Math.abs(x.billed_usd) - Math.abs(x.ledger_usd));
    return { month: m, billed_usd: r6(b.total), ledger_usd: r6(l.total), difference_usd: r6(b.total - l.total),
      difference_pct: b.total > 0 ? Math.round(((b.total - l.total) / b.total) * 1000) / 10 : null,
      ledger_unknown: l.unknown, ledger_calls: l.calls, models };
  });
}

// The reconciliation for the last `monthsBack` UTC months (this month included). Cached 1 hour per month span.
export async function anthropicReconciliation({ monthsBack = 3, now = new Date(), key = process.env.ANTHROPIC_ADMIN_KEY, fetchImpl = fetch, ledgerImpl = ledgerClaudeByMonth, useCache = true } = {}) {
  if (!key || !String(key).trim()) return { configured: false };
  const n = Math.min(12, Math.max(1, Number(monthsBack) || 3));
  const start = utcMonthStart(now, n - 1);
  const end = new Date(now);
  const months = Array.from({ length: n }, (_, i) => utcMonthKey(utcMonthStart(now, n - 1 - i)));
  const cacheKey = `${months[0]}..${months[n - 1]}`;
  const c = g.__dfAnthropicRecon;
  if (useCache && c && c.key === cacheKey && Date.now() - c.at < CACHE_MS) return { ...c.data, cached: true };
  let report;
  try { report = await fetchCostReport({ key: String(key).trim(), start, end, fetchImpl }); }
  catch (e) { return { configured: true, ok: false, error: e?.message || "Anthropic cost report unavailable." }; }
  const ledger = (await ledgerImpl({ start, end })) || {};
  const data = {
    configured: true, ok: true, months: compareMonths(billedByMonth(report.rows), ledger, months),
    complete: report.complete, generated_at: new Date().toISOString(), basis: "UTC months; Anthropic bills by UTC day and the latest day can be incomplete",
  };
  if (useCache) g.__dfAnthropicRecon = { key: cacheKey, at: Date.now(), data };
  return { ...data, cached: false };
}
