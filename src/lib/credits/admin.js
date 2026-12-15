// src/lib/credits/admin.js
// Admin side of client credits: per user balances, the price table with the live average real cost (all five cost
// parts) and a suggested price, the margin view (credits charged vs real cost) and the ledger CSV.
// No "@/..." imports (col passed in) so node --test can run it.
import * as core from "./core.js";
import { fiveParts, getRates } from "../cost/rates.js";

// Pull triggers whose closed ve_cost_pulls give a real average per action (only actions one pull maps onto).
export const ACTION_PULL_TRIGGER = { plugin_refresh: { product: "plugin", trigger: "refresh" }, plugin_first_pull: { product: "plugin", trigger: "first_pull" },
  plugin_scheduled_cycle: { product: "plugin", trigger: "scheduled" }, report_full: { product: "report", trigger: "first_pull" } };

// Average five part real cost per action from the last `limit` closed pulls with events. null = no data yet.
export async function averageCosts(col, { limit = 20 } = {}) {
  const pc = await col("ve_cost_pulls");
  const rates = await getRates(col);
  const out = {};
  for (const a of core.ACTIONS) out[a.key] = { avg_usd: null, samples: 0, unknown: [] };
  if (!pc) return out;
  for (const [action, q] of Object.entries(ACTION_PULL_TRIGGER)) {
    const pulls = await pc.find({ ...q, status: "closed", events: { $gt: 0 } }, { projection: { _id: 1, job_ids: 1, started_at: 1 } }).sort({ started_at: -1 }).limit(limit).toArray();
    if (!pulls.length) continue;
    let sum = 0; const unknown = new Set();
    for (const p of pulls) {
      const ids = (p.job_ids || []).map(String);
      const f = await fiveParts(col, { match: { pull_id: p._id }, jobMatch: ids.length ? { $expr: { $in: [{ $toString: "$_id" }, ids] } } : null, at: p.started_at || new Date(), rates });
      sum += f.total; f.unknown.forEach((u) => unknown.add(u));
    }
    out[action] = { avg_usd: Math.round((sum / pulls.length) * 1e6) / 1e6, samples: pulls.length, unknown: [...unknown] };
  }
  return out;
}

export async function priceTable(col) {
  const [prices, avgs] = await Promise.all([core.getPrices(col), averageCosts(col)]);
  return core.ACTIONS.map((a) => ({ ...a, credits: prices[a.key], avg_real_usd: avgs[a.key].avg_usd, samples: avgs[a.key].samples,
    unknown_parts: avgs[a.key].unknown, suggested_credits: core.suggestedCredits(avgs[a.key].avg_usd) }));
}

// Margin of one month: per user credits settled (and their USD value at USD_PER_CREDIT) vs the five part real cost
// of that user's events and engine jobs.
export async function marginView(col, { month = core.monthKey() } = {}) {
  const [y, m] = month.split("-").map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1)), to = new Date(Date.UTC(y, m, 1));
  const lc = await col(core.LEDGER);
  const charged = lc ? await lc.aggregate([{ $match: { kind: "settle", at: { $gte: from, $lt: to } } },
    { $group: { _id: "$user_id", credits: { $sum: "$credits" } } }]).toArray() : [];
  const ec = await col("ve_cost_events");
  const spenders = ec ? await ec.distinct("user_id", { at: { $gte: from, $lt: to }, user_id: { $ne: null } }) : [];
  const users = [...new Set([...charged.map((c) => c._id), ...spenders].filter(Boolean))];
  const sc = await col("plugin_sites");
  const rates = await getRates(col);
  const rows = [];
  for (const uid of users) {
    const sites = sc ? (await sc.find({ linked_user_id: { $in: [uid] } }, { projection: { site_id: 1 } }).toArray()).map((s) => s.site_id) : [];
    const f = await fiveParts(col, { match: { user_id: uid, at: { $gte: from, $lt: to } }, jobMatch: sites.length ? { site_id: { $in: sites }, finished_at: { $gte: from, $lt: to } } : null, at: from, rates });
    const credits = charged.find((c) => c._id === uid)?.credits || 0;
    const value = Math.round(credits * core.USD_PER_CREDIT * 1e4) / 1e4;
    rows.push({ user_id: uid, credits_charged: credits, credits_value_usd: value, real: f.parts, real_total_usd: f.total, unknown_parts: f.unknown,
      margin_usd: f.unknown.length ? null : Math.round((value - f.total) * 1e4) / 1e4, units: f.units });
  }
  return { month, usd_per_credit: core.USD_PER_CREDIT, rates, rows };
}

const csvCell = (v) => { const s = v == null ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const LEDGER_COLUMNS = ["at", "kind", "user_id", "action", "qty", "credits", "from_allowance", "from_topup", "refunded", "hold_id", "site_id", "host", "job_id", "by", "reason", "note"];
export const ledgerCsv = (rows) => [LEDGER_COLUMNS.join(","), ...rows.map((r) => LEDGER_COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\n");
