// src/lib/cost/adminLedger.js
// Admin only reads of the REF-06 cost ledger (the routes check the admin session; nothing here is client facing).
// Months are IST months. A cost that is not known is null and is shown as "unknown", never as $0.
import { getCollection } from "../cache/mongo.js";
import { EVENTS, PULLS, COST_SOURCE_LABELS, bareHost } from "./schema.js";
import { istMonthKey, istMonthRange, formatIST, IST_TZ } from "./ist.js";
import { partLabel } from "./parts.js";
import { UNSTAGED, stageLabel, stageOrder, REPORT_STAGES } from "./stages.js";

const r6 = (n) => (n == null ? null : Math.round(Number(n) * 1e6) / 1e6);

// Filters from query params: user_id, site_id, host, product, trigger, month (YYYY-MM, IST).
export function pullFilter(sp) {
  const f = {};
  const g = (k) => (sp.get(k) || "").trim();
  if (g("user_id")) f.user_id = g("user_id") === "none" ? null : g("user_id");
  if (g("site_id")) f.site_id = g("site_id");
  if (g("host")) f.host = bareHost(g("host"));
  if (["plugin", "report"].includes(g("product"))) f.product = g("product");
  if (g("trigger")) f.trigger = g("trigger");
  const m = istMonthRange(g("month"));
  if (m) f.started_at = { $gte: m.start, $lt: m.end };
  return f;
}
export function eventFilter(sp) {
  const f = pullFilter(sp);
  if (f.started_at) { f.at = f.started_at; delete f.started_at; }
  return f;
}

// The money of a pull or event as the admin table shows it.
export function costView(usd, unknown = 0) {
  if (usd == null) return { usd: null, text: "unknown", unknown: true };
  return { usd: r6(usd), text: `$${Number(usd).toFixed(usd < 1 ? 4 : 2)}${unknown ? " + unknown" : ""}`, unknown: unknown > 0 };
}

export function sourceText(e) {
  if (e.real_cost_usd == null && e.cost_source === "units_x_contract_rate") return "unknown (rate not set)";
  if (e.real_cost_usd == null) return "unknown";
  return COST_SOURCE_LABELS[e.cost_source] || e.cost_source;
}

const pullRow = (p) => ({
  id: p._id, at: p.started_at, at_ist: formatIST(p.started_at), product: p.product, trigger: p.trigger,
  user_id: p.user_id || null, user_email: p.user_email || null, site_id: p.site_id || null, host: p.host || null,
  report_id: p.report_id || null, refresh_id: p.refresh_id || null, job_ids: p.job_ids || [], status: p.status,
  total_usd: r6(p.total_usd || 0), events: p.events || 0, unknown_cost_events: p.unknown_cost_events || 0, inexact_usd: r6(p.inexact_usd || 0),
  cached_parts: p.cached_parts || [], unauthenticated: !!p.unauthenticated,
});

export async function listPulls(sp) {
  const pu = await getCollection(PULLS);
  if (!pu) return null;
  const f = pullFilter(sp);
  const limit = Math.min(200, Math.max(10, Number(sp.get("limit") || 50)));
  const page = Math.max(0, Number(sp.get("page") || 0));
  const [rows, total] = await Promise.all([
    pu.find(f).sort({ started_at: -1 }).skip(page * limit).limit(limit).toArray(),
    pu.countDocuments(f),
  ]);
  return { pulls: rows.map(pullRow), total, page, limit };
}

// One pull with its events, grouped by part.
export async function pullDetail(id) {
  const [pu, ev] = await Promise.all([getCollection(PULLS), getCollection(EVENTS)]);
  if (!pu || !ev) return null;
  const p = await pu.findOne({ _id: String(id) });
  if (!p) return { pull: null };
  const events = await ev.find({ pull_id: p._id }).sort({ at: 1 }).limit(5000).toArray();
  const parts = new Map();
  for (const e of events) {
    const k = e.part || "unknown";
    if (!parts.has(k)) parts.set(k, { part: k, label: partLabel(k), usd: 0, unknown: 0, inexact: false, events: [] });
    const g = parts.get(k);
    if (e.real_cost_usd == null) g.unknown += 1; else g.usd += e.real_cost_usd;
    if (e.real_cost_usd != null && !e.exact) g.inexact = true;
    g.events.push({ at: e.at, at_ist: formatIST(e.at), provider: e.provider, endpoint: e.endpoint, units: e.units || {},
      cost_usd: r6(e.real_cost_usd), cost_source: e.cost_source, source_text: sourceText(e), exact: !!e.exact,
      provider_request_id: e.provider_request_id || null, ok: e.ok !== false, error: e.error || null, job_id: e.job_id || null, stage: e.stage || null });
  }
  return { pull: pullRow(p), parts: [...parts.values()].map((g) => ({ ...g, usd: r6(g.usd) })), stages: stageBreakdown(events) };
}

// REF-06c: one report from onboarding step 1 to the final report, stage by stage in run order, each with its parts,
// and a running total. Events with no stage (plugin pulls, calls from before stages were recorded) come last.
export function stageBreakdown(events) {
  const by = new Map();
  for (const e of events || []) {
    const id = e.stage || UNSTAGED;
    if (!by.has(id)) by.set(id, { stage: id, label: id === UNSTAGED ? "No stage recorded" : stageLabel(id),
      phase: REPORT_STAGES.find((s) => s.id === id)?.phase || null, usd: 0, unknown: 0, calls: 0, inexact: false, parts: new Map() });
    const g = by.get(id);
    g.calls += 1;
    if (e.real_cost_usd == null) g.unknown += 1; else g.usd += e.real_cost_usd;
    if (e.real_cost_usd != null && !e.exact) g.inexact = true;
    const k = e.part || "unknown";
    if (!g.parts.has(k)) g.parts.set(k, { part: k, label: partLabel(k), usd: 0, unknown: 0, calls: 0 });
    const pp = g.parts.get(k);
    pp.calls += 1;
    if (e.real_cost_usd == null) pp.unknown += 1; else pp.usd += e.real_cost_usd;
  }
  const rows = [...by.values()].sort((a, b) => stageOrder(a.stage) - stageOrder(b.stage));
  let running = 0, runningUnknown = 0;
  const stages = rows.map((g) => {
    running += g.usd; runningUnknown += g.unknown;
    return { stage: g.stage, label: g.label, phase: g.phase, usd: r6(g.usd), unknown: g.unknown, calls: g.calls, inexact: g.inexact,
      running_usd: r6(running), running_unknown: runningUnknown,
      parts: [...g.parts.values()].map((x) => ({ ...x, usd: r6(x.usd) })).sort((a, b) => (b.usd || 0) - (a.usd || 0)) };
  });
  return { stages, total_usd: r6(running), unknown: runningUnknown, calls: rows.reduce((a, g) => a + g.calls, 0) };
}

// Month totals per user and per site (IST month), from the pulls.
export async function monthSummary(sp) {
  const pu = await getCollection(PULLS);
  if (!pu) return null;
  const month = /^\d{4}-\d{2}$/.test(sp.get("month") || "") ? sp.get("month") : istMonthKey();
  const f = pullFilter(new URLSearchParams({ ...Object.fromEntries(sp.entries()), month }));
  const sum = (key) => pu.aggregate([
    { $match: f },
    { $group: { _id: key, usd: { $sum: "$total_usd" }, pulls: { $sum: 1 }, unknown: { $sum: "$unknown_cost_events" }, inexact: { $sum: "$inexact_usd" },
      email: { $first: "$user_email" }, host: { $first: "$host" } } },
    { $sort: { usd: -1 } }, { $limit: 500 },
  ]).toArray();
  const [byUser, bySite, byProduct] = await Promise.all([sum("$user_id"), sum({ $ifNull: ["$site_id", "$host"] }), sum("$product")]);
  const total = byProduct.reduce((a, x) => a + (x.usd || 0), 0);
  const unknown = byProduct.reduce((a, x) => a + (x.unknown || 0), 0);
  const pulls = byProduct.reduce((a, x) => a + (x.pulls || 0), 0);
  return {
    month, total_usd: r6(total), unknown_cost_events: unknown, pulls,
    by_product: byProduct.map((x) => ({ product: x._id, usd: r6(x.usd), pulls: x.pulls, unknown: x.unknown })),
    by_user: byUser.map((x) => ({ user_id: x._id, user_email: x.email || null, usd: r6(x.usd), pulls: x.pulls, unknown: x.unknown, inexact_usd: r6(x.inexact) })),
    by_site: bySite.map((x) => ({ key: x._id, host: x.host || null, usd: r6(x.usd), pulls: x.pulls, unknown: x.unknown, inexact_usd: r6(x.inexact) })),
  };
}

// This month and all time per user, for the Users area.
export async function costPerUser(userIds = null, now = new Date()) {
  const pu = await getCollection(PULLS);
  if (!pu) return {};
  const m = istMonthRange(istMonthKey(now));
  const match = userIds ? { user_id: { $in: userIds.map(String) } } : { user_id: { $ne: null } };
  const rows = await pu.aggregate([
    { $match: match },
    { $group: { _id: "$user_id", all_usd: { $sum: "$total_usd" }, all_unknown: { $sum: "$unknown_cost_events" },
      month_usd: { $sum: { $cond: [{ $and: [{ $gte: ["$started_at", m.start] }, { $lt: ["$started_at", m.end] }] }, "$total_usd", 0] } },
      month_unknown: { $sum: { $cond: [{ $and: [{ $gte: ["$started_at", m.start] }, { $lt: ["$started_at", m.end] }] }, "$unknown_cost_events", 0] } },
      pulls: { $sum: 1 } } },
  ]).toArray();
  return Object.fromEntries(rows.map((r) => [String(r._id), { month_usd: r6(r.month_usd), all_usd: r6(r.all_usd), month_unknown: r.month_unknown, all_unknown: r.all_unknown, pulls: r.pulls }]));
}

// CSV, one row per event.
const CSV_HEAD = ["pull_id", "date_time_ist", "product", "trigger", "user_email", "host", "site_id", "stage", "part", "provider", "endpoint", "units", "cost_usd", "cost_source", "exact", "provider_request_id"];
export const csvCell = (v) => {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // no spreadsheet formulas
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export async function* csvRows(sp) {
  const ev = await getCollection(EVENTS);
  yield CSV_HEAD.join(",") + "\r\n";
  if (!ev) return;
  const cur = ev.find(eventFilter(sp)).sort({ at: 1 }).limit(200000);
  for await (const e of cur) {
    yield [e.pull_id, formatIST(e.at), e.product, e.trigger, e.user_email, e.host, e.site_id, e.stage || "", e.part, e.provider, e.endpoint, e.units,
      e.real_cost_usd == null ? "unknown" : r6(e.real_cost_usd), sourceText(e), e.exact ? "yes" : "no", e.provider_request_id || ""].map(csvCell).join(",") + "\r\n";
  }
}
export { IST_TZ };
