// src/lib/plugin/budget.js
// DataForSEO monthly cost cap per website (Visibility Engine, PDF p.6 cost control).
//
// Every website has a cap: DEFAULT_CAP_USD unless the admin set its own. The
// cap belongs to the website (bare host), not to a connection record, so it
// survives reconnects and new API keys. "Spent" is never estimated: it is the
// sum of real charges the engine wrote to ve_cost_ledger this calendar month
// (UTC). When spent reaches the cap the engine stops paid DataForSEO calls for
// that website until the next month.
import { getCollection } from "@/lib/cache/mongo";
import { bareHost } from "@/lib/plugin/apiKeys";
import { CLAUDE_GLOBAL_CAP_DEFAULT_USD, CLAUDE_SITE_CAP_DEFAULT_USD, SITE_DEFAULT_HOST, globalDefaultUsd, siteDefaultUsd } from "@/lib/cost/claudeCap";

export const DEFAULT_CAP_USD = 10; // Paras, 2026-12-07
export const MAX_CAP_USD = 1000;
// Claude (provider "anthropic") has one monthly limit across every website, app and engine together (ENG-07, owner
// 2026-12-14): the ve_cost_caps doc with host "*", else env CLAUDE_GLOBAL_CAP_USD, else this default. A website's
// Claude limit: its own ve_cost_caps doc, else the "*site*" doc (the admin's per website default), else env
// CLAUDE_SITE_CAP_USD, else DEFAULT_CLAUDE_CAP_USD. Mirrors engine/dfve/config.py CLAUDE_GLOBAL_CAP_USD /
// DEFAULT_CLAUDE_CAP_USD and engine/dfve/budget.py; scripts/test-claude-budget.mjs fails when they drift.
// The app enforces it before every Claude call in src/lib/cost/claudeCap.js.
export const CLAUDE_GLOBAL_CAP_USD = CLAUDE_GLOBAL_CAP_DEFAULT_USD; // 8
export const DEFAULT_CLAUDE_CAP_USD = CLAUDE_SITE_CAP_DEFAULT_USD;  // 3
export const GLOBAL_HOST = "*";
export { SITE_DEFAULT_HOST };

const capsCol = () => getCollection("ve_cost_caps");     // { host, provider, cost_cap_usd, updated_by, updated_at }
const ledgerCol = () => getCollection("ve_cost_ledger"); // { host, site_id, provider, usd, endpoint, job_id, at } (engine writes)

const monthKey = (d = new Date()) => d.toISOString().slice(0, 7); // YYYY-MM (UTC)
const monthStart = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

// Budgets for many hosts at once. Returns Map(host → budget).
export async function getBudgets(hosts, provider = "dataforseo") {
  const list = [...new Set((hosts || []).map((h) => bareHost(h || "")).filter(Boolean))];
  const out = new Map();
  const [cc, lc] = await Promise.all([capsCol(), ledgerCol()]);
  const caps = cc && list.length ? await cc.find({ host: { $in: list }, provider }).toArray() : [];
  // Claude: the admin's per website default ("*site*") when the website has no limit of its own.
  const siteDefaultDoc = provider === "anthropic" && cc ? await cc.findOne({ host: SITE_DEFAULT_HOST, provider }) : null;
  const providerDefault = provider === "anthropic" ? (siteDefaultDoc ? Number(siteDefaultDoc.cost_cap_usd) : siteDefaultUsd()) : DEFAULT_CAP_USD;
  // One pass: this month's spend and the all-time total per website.
  const since = monthStart();
  const spentRows = lc && list.length
    ? await lc.aggregate([
        { $match: { host: { $in: list }, provider } },
        { $group: {
          _id: "$host",
          total: { $sum: "$usd" },
          usd: { $sum: { $cond: [{ $gte: ["$at", since] }, "$usd", 0] } },
        } },
      ]).toArray()
    : [];
  const capBy = new Map(caps.map((c) => [c.host, c]));
  const spentBy = new Map(spentRows.map((r) => [r._id, r.usd]));
  const totalBy = new Map(spentRows.map((r) => [r._id, r.total]));
  for (const host of list) {
    const c = capBy.get(host);
    const cap = c ? Number(c.cost_cap_usd) : providerDefault;
    const spent = Math.round((spentBy.get(host) || 0) * 100) / 100;
    out.set(host, {
      host,
      provider,
      month: monthKey(),
      cost_cap_usd: cap,
      is_default: !c,
      spent_usd: spent,
      total_spent_usd: Math.round((totalBy.get(host) || 0) * 100) / 100,
      capped: spent >= cap,
      updated_by: c?.updated_by || null,
      updated_at: c?.updated_at || null,
    });
  }
  return out;
}

export async function getBudget(host, provider = "dataforseo") {
  return (await getBudgets([host], provider)).get(bareHost(host || "")) || null;
}

// This month's spend across every website for the provider, against the global limit (engine budget.get_global_budget).
// cc, lc: the ve_cost_caps and ve_cost_ledger collections (passed in so the test can use drfizz_paritytest).
export async function globalBudgetOf(cc, lc, provider = "anthropic", now = new Date()) {
  const c = cc ? await cc.findOne({ host: GLOBAL_HOST, provider }) : null;
  const rows = lc ? await lc.aggregate([
    { $match: { provider, at: { $gte: monthStart(now) } } },
    { $group: { _id: null, usd: { $sum: "$usd" } } },
  ]).toArray() : [];
  const cap = c ? Number(c.cost_cap_usd) : globalDefaultUsd();
  const spent = Math.round((rows[0]?.usd || 0) * 100) / 100;
  return { host: GLOBAL_HOST, provider, month: monthKey(now), cost_cap_usd: cap, is_default: !c, spent_usd: spent, capped: spent >= cap };
}

export async function getGlobalBudget(provider = "anthropic") {
  const [cc, lc] = await Promise.all([capsCol(), ledgerCol()]);
  if (!lc) return null;
  return globalBudgetOf(cc, lc, provider);
}

// Admin sets a website's cap. { ok } | { error }.
export async function setCap(host, usd, by, provider = "dataforseo") {
  const h = bareHost(host || "");
  if (!h || !h.includes(".")) return { error: "Unknown website." };
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0 || n > MAX_CAP_USD) return { error: `Enter a monthly cap between $0 and $${MAX_CAP_USD}.` };
  const cc = await capsCol();
  if (!cc) return { error: "DB unavailable" };
  await cc.updateOne(
    { host: h, provider },
    { $set: { host: h, provider, cost_cap_usd: Math.round(n * 100) / 100, updated_by: by || null, updated_at: new Date() } },
    { upsert: true }
  );
  return { ok: true };
}
