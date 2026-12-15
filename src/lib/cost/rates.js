// src/lib/cost/rates.js
// Five part real cost (owner 2026-12-15: "including expense of vps, moz, residential proxy, claude api"):
//   DataForSEO  provider reported USD on ve_cost_events
//   Claude      tokens x price on ve_cost_events (anthropic)
//   Moz         rows (units.rows on ve_cost_events, provider moz) x moz_usd_per_row
//   Proxy       bytes (units.bytes, provider proxy, DataImpulse) x proxy_usd_per_gb
//   VPS share   vps_usd_per_month split by engine job runtime: a job's share = its runtime / all engine job runtime
//               that month (ve_jobs started_at..finished_at)
// The three rates are admin editable (key admin) in ve_cost_rates, every change audited in ve_cost_rates_audit.
// A rate that is not set is "unknown" (null), never 0 and never invented.
// No "@/..." imports: col(name) is passed in so node --test runs this against drfizz_paritytest.
export const RATES = "ve_cost_rates";
export const RATES_AUDIT = "ve_cost_rates_audit";
export const RATE_KEYS = [
  { key: "vps_usd_per_month", label: "VPS cost per month (USD)", max: 100000 },
  { key: "moz_usd_per_row", label: "Moz plan rate per row (USD)", max: 10 },
  { key: "proxy_usd_per_gb", label: "Residential proxy (DataImpulse) per GB (USD)", max: 1000 },
];
export const PARTS = ["dataforseo", "anthropic", "moz", "proxy", "vps"];
const r6 = (x) => Math.round(x * 1e6) / 1e6;

export async function getRates(col) {
  const c = await col(RATES);
  const rows = c ? await c.find({}).toArray() : [];
  const out = {};
  for (const k of RATE_KEYS) out[k.key] = null;
  for (const r of rows) if (r.key in out && Number.isFinite(r.value)) out[r.key] = r.value;
  return out;
}

export async function setRate(col, { key, value, by, now = new Date() }) {
  const def = RATE_KEYS.find((k) => k.key === key);
  if (!def) return { error: "Unknown rate." };
  const v = value === null || value === "" ? null : Number(value);
  if (v !== null && (!Number.isFinite(v) || v < 0 || v > def.max)) return { error: `Use a number from 0 to ${def.max}, or clear it.` };
  const c = await col(RATES); const a = await col(RATES_AUDIT);
  if (!c || !a) return { error: "DB unavailable" };
  const before = await c.findOneAndUpdate({ key }, { $set: { value: v, updated_by: by, updated_at: now } }, { upsert: true, returnDocument: "before" });
  const prev = (before && "value" in before && "ok" in before ? before.value : before)?.value ?? null;
  await a.insertOne({ key, from: prev, to: v, by, at: now });
  return { ok: true, key, value: v, previous: prev };
}

const monthBounds = (d) => [new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))];

// Engine runtime seconds of every finished job in the month of `at` (the VPS share denominator).
export async function vpsMonthSeconds(col, at = new Date()) {
  const jc = await col("ve_jobs");
  if (!jc) return 0;
  const [from, to] = monthBounds(at);
  const r = await jc.aggregate([
    { $match: { finished_at: { $gte: from, $lt: to }, started_at: { $ne: null } } },
    { $group: { _id: null, ms: { $sum: { $subtract: ["$finished_at", "$started_at"] } } } },
  ]).toArray();
  return Math.max(0, (r[0]?.ms || 0) / 1000);
}

// VPS share of jobs (by runtime) in USD, or null when the VPS rate is not set.
export function vpsShareUsd(jobSeconds, monthSeconds, vpsUsdPerMonth) {
  if (vpsUsdPerMonth == null) return null;
  if (!monthSeconds || !jobSeconds) return 0;
  return r6((jobSeconds / monthSeconds) * vpsUsdPerMonth);
}

// Five part cost of a set of cost events and jobs. match: a ve_cost_events filter; jobMatch: a ve_jobs filter.
// Returns { parts: { dataforseo, anthropic, moz, proxy, vps } (USD or null = unknown), total, unknown: [part...],
// units: { moz_rows, proxy_bytes, vps_seconds } }.
export async function fiveParts(col, { match = {}, jobMatch = null, at = new Date(), rates = null } = {}) {
  const rt = rates || (await getRates(col));
  const ec = await col("ve_cost_events");
  const rows = ec ? await ec.aggregate([
    { $match: match },
    { $group: { _id: "$provider", usd: { $sum: { $ifNull: ["$real_cost_usd", 0] } }, rows: { $sum: { $ifNull: ["$units.rows", 0] } }, bytes: { $sum: { $ifNull: ["$units.bytes", 0] } }, n: { $sum: 1 } } },
  ]).toArray() : [];
  const by = Object.fromEntries(rows.map((r) => [r._id, r]));
  let vpsSeconds = 0;
  if (jobMatch) {
    const jc = await col("ve_jobs");
    const j = jc ? await jc.aggregate([{ $match: { ...jobMatch, finished_at: { $ne: null }, started_at: { $ne: null } } },
      { $group: { _id: null, ms: { $sum: { $subtract: ["$finished_at", "$started_at"] } } } }]).toArray() : [];
    vpsSeconds = (j[0]?.ms || 0) / 1000;
  }
  const mozRows = by.moz?.rows || 0, proxyBytes = by.proxy?.bytes || 0;
  const parts = {
    dataforseo: r6(by.dataforseo?.usd || 0),
    anthropic: r6(by.anthropic?.usd || 0),
    moz: mozRows === 0 ? 0 : rt.moz_usd_per_row == null ? null : r6(mozRows * rt.moz_usd_per_row),
    proxy: proxyBytes === 0 ? 0 : rt.proxy_usd_per_gb == null ? null : r6((proxyBytes / 1e9) * rt.proxy_usd_per_gb),
    vps: vpsSeconds === 0 ? 0 : vpsShareUsd(vpsSeconds, await vpsMonthSeconds(col, at), rt.vps_usd_per_month),
  };
  const unknown = PARTS.filter((p) => parts[p] == null);
  return { parts, total: r6(PARTS.reduce((a, p) => a + (parts[p] || 0), 0)), unknown,
    units: { moz_rows: mozRows, proxy_bytes: proxyBytes, vps_seconds: Math.round(vpsSeconds) } };
}
