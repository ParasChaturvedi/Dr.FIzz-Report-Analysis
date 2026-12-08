// src/lib/plugin/claritySite.js
// Microsoft Clarity (heatmaps and behaviour) for one website. The user types the
// Clarity project ID and a Data Export API token (Clarity > Settings > Data Export >
// Generate new API token); the token is stored encrypted on ve_connections like the
// Bing key and is never returned to the client or logged.
//
// The Data Export API is free but allows only 10 requests per project per day and
// returns the last 1 to 3 days. DoctorFizz uses at most 2 per project per UTC day
// (ve_clarity_quota, reserved atomically before each call): one by URL and one by
// URL and Device, each for the last 24 hours (numOfDays=1). The connect test call is
// the day's URL call, so it is not wasted.
//
// Collections
//   ve_clarity_daily  append only, one doc per (pull, url, device):
//     { site_id, project_id, date "YYYY-MM-DD" (UTC day of the call; the data is the 24 hours before fetched_at),
//       url, device ("all" for the URL only call, else Clarity's Device value), sessions, bot_sessions,
//       pages_per_session, scroll_depth (average %), engagement_time {total_s, active_s} | null,
//       rage_clicks, dead_clicks, quick_backs, excessive_scroll, js_errors, error_clicks
//         (each {sessions_pct, count, sessions} | null when the metric was not in the answer),
//       raw_metric_names [..], num_of_days: 1, pull_id, fetched_at }
//   ve_clarity_pulls  one doc per API call: { site_id, project_id, date, dims, status, http, error,
//       rows, metric_names, field_names, truncated, reason, fetched_at }
//   ve_clarity_quota  { _id: "<project_id>:<date>", project_id, date, n }
import { ObjectId } from "mongodb";
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { getCollection } from "@/lib/cache/mongo";
import { CLARITY_API, aggregateClarity, clarityDashboardUrl, parseClarity, validApiToken, validProjectId } from "@/lib/plugin/clarityParse";

export const CLARITY_MAX_CALLS_PER_DAY = 2;
const connCol = () => getCollection("ve_connections");
const today = () => new Date().toISOString().slice(0, 10);
const CALLS = [
  { key: "url", dims: ["URL"], byDevice: false },
  { key: "url_device", dims: ["URL", "Device"], byDevice: true },
];

export async function getClarityConn(siteId) {
  const c = await connCol();
  return c ? c.findOne({ site_id: siteId, provider: "clarity", status: "connected" }, { sort: { updated_at: -1 } }) : null;
}

// Reserve one API call for this project today. False when the daily allowance is used.
async function reserveCall(projectId, day) {
  const q = await getCollection("ve_clarity_quota");
  try {
    await q.updateOne({ _id: `${projectId}:${day}`, n: { $lt: CLARITY_MAX_CALLS_PER_DAY } },
      { $inc: { n: 1 }, $setOnInsert: { project_id: projectId, date: day, created_at: new Date() } }, { upsert: true });
    return true;
  } catch (e) {
    if (e?.code === 11000) return false; // the doc exists with n at the limit
    throw e;
  }
}

export async function callsToday(projectId) {
  const q = await getCollection("ve_clarity_quota");
  const d = q ? await q.findOne({ _id: `${projectId}:${today()}` }) : null;
  return d?.n || 0;
}

async function clarityFetch(token, dims) {
  const q = new URLSearchParams({ numOfDays: "1" });
  dims.forEach((d, i) => q.set(`dimension${i + 1}`, d));
  let r;
  try {
    r = await fetch(`${CLARITY_API}?${q}`, { headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      signal: AbortSignal.timeout(20000) });
  } catch (e) {
    return { http: null, data: null, error: `Clarity did not answer (${e?.name || "network error"}).` };
  }
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (r.ok) return { http: r.status, data, error: Array.isArray(data) ? null : "Clarity answered without the expected data list." };
  const why = r.status === 401 ? "the token is missing, invalid or expired"
    : r.status === 403 ? "the token is not allowed to export this project's data"
    : r.status === 429 ? "the project's daily Data Export limit is used up"
    : r.status === 400 ? "Clarity rejected the request parameters" : `HTTP ${r.status}`;
  return { http: r.status, data: null, error: `Clarity: ${why}.` };
}

// One API call: reserve, fetch, store the rows (append only) and a pull log. Never throws for Clarity errors.
async function runCall(site, projectId, token, call, reason, day, pre = null) {
  const pulls = await getCollection("ve_clarity_pulls");
  const fetchedAt = new Date();
  const log = { site_id: site.site_id, project_id: projectId, date: day, dims: call.dims, call: call.key, status: "error", http: null, error: null,
    rows: 0, metric_names: [], field_names: {}, truncated: false, reason, fetched_at: fetchedAt };
  const res = pre || ((await reserveCall(projectId, day)) ? await clarityFetch(token, call.dims) : null);
  if (!res) {
    log.status = "quota";
    log.error = `DoctorFizz already used its ${CLARITY_MAX_CALLS_PER_DAY} Clarity calls for this project today.`;
  } else {
    log.http = res.http;
    if (res.error) {
      log.status = res.http === 429 ? "quota" : res.http === 401 || res.http === 403 ? "auth" : "error";
      log.error = res.error;
    } else {
      const p = parseClarity(res.data, { byDevice: call.byDevice });
      Object.assign(log, { status: "ok", rows: p.rows.length, metric_names: p.metric_names, field_names: p.field_names, truncated: p.truncated });
      const pullId = new ObjectId();
      log._id = pullId;
      if (p.rows.length) {
        await (await getCollection("ve_clarity_daily")).insertMany(p.rows.map((r) => ({
          site_id: site.site_id, project_id: projectId, date: day, ...r, raw_metric_names: p.metric_names, num_of_days: 1, pull_id: pullId, fetched_at: fetchedAt })));
      }
    }
  }
  await pulls.insertOne(log);
  return { call: call.key, status: log.status, rows: log.rows, error: log.error };
}

export async function connectClarity(site, projectId, apiToken, by) {
  const pid = String(projectId || "").trim().toLowerCase();
  const token = String(apiToken || "").trim();
  if (!validProjectId(pid)) return { error: "That does not look like a Clarity project ID (Clarity > Settings > Overview, the short code in the project URL)." };
  if (!validApiToken(token)) return { error: "That does not look like a Clarity Data Export API token (Clarity > Settings > Data Export > Generate new API token)." };
  const day = today();
  if (!(await reserveCall(pid, day))) return { error: `DoctorFizz already used its ${CLARITY_MAX_CALLS_PER_DAY} Clarity calls for this project today. Try again tomorrow.` };
  // The test call is the day's URL call: when it works its rows are kept.
  const test = await clarityFetch(token, CALLS[0].dims);
  if (test.error) return { error: test.http === 401 || test.http === 403 ? `Clarity did not accept the token: ${test.error}` : test.error };
  const c = await connCol();
  const now = new Date();
  await c.updateMany({ site_id: site.site_id, provider: "clarity", status: "connected" }, { $set: { status: "replaced", updated_at: now, token_enc: null } });
  const ins = await c.insertOne({ site_id: site.site_id, provider: "clarity", status: "connected", token_enc: encryptJson({ api_token: token }),
    clarity_project_id: pid, connected_by: by || null, created_at: now, updated_at: now });
  const first = await runCall(site, pid, token, CALLS[0], "connect", day, test);
  const conn = await c.findOne({ _id: ins.insertedId });
  const rest = await pullClarity(site, conn, "connect");
  return { ok: true, project_id: pid, pull: { ...rest, calls: [first, ...rest.calls.filter((x) => x.call !== CALLS[0].key)] } };
}

export async function disconnectClarity(siteId) {
  const c = await connCol();
  await c.updateMany({ site_id: siteId, provider: "clarity", status: "connected" }, { $set: { status: "disconnected", updated_at: new Date(), token_enc: null } });
  return { ok: true };
}

// Daily pull: each call at most once per site per UTC day, within the project's allowance.
export async function pullClarity(site, conn, reason = "daily") {
  const day = today();
  const pid = conn.clarity_project_id;
  const pulls = await getCollection("ve_clarity_pulls");
  let token;
  try { ({ api_token: token } = decryptJson(conn.token_enc)); } catch { token = null; }
  const calls = [];
  if (!token) {
    calls.push({ call: "all", status: "error", rows: 0, error: "The stored Clarity token could not be read. Connect Clarity again." });
  } else {
    for (const call of CALLS) {
      const done = await pulls.findOne({ site_id: site.site_id, project_id: pid, date: day, call: call.key, status: { $in: ["ok", "auth"] } });
      if (done) { calls.push({ call: call.key, status: "already", rows: done.rows || 0, error: done.error || null }); continue; }
      const r = await runCall(site, pid, token, call, reason, day);
      calls.push(r);
      if (r.status === "auth" || r.status === "quota") break; // the next call would fail the same way
    }
  }
  const status = calls.some((x) => x.status === "ok") ? "ok" : calls.every((x) => x.status === "already") ? "already" : calls.find((x) => x.status !== "already")?.status || "error";
  const error = calls.find((x) => x.error && x.status !== "already")?.error || null;
  const summary = { status, error, rows: calls.reduce((n, x) => n + (x.status === "ok" ? x.rows : 0), 0), date: day };
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { last_pull_at: new Date(), last_pull: summary } });
  return { ...summary, calls };
}

// Dashboard shapes (see buildClarityDashboard in dashboard.js).
export async function clarityDashboard(siteId, crawl) {
  const conn = await getClarityConn(siteId);
  const tag = crawl && crawl.clarity_tag ? { found: !!crawl.clarity_tag.found, project_ids: crawl.clarity_tag.project_ids || [], pages_with_tag: crawl.clarity_tag.pages_with_tag ?? null,
    pages_checked: crawl.clarity_tag.pages_checked ?? null, checked_at: crawl.created_at ? new Date(crawl.created_at).toISOString() : null } : null;
  const clarity = conn ? {
    status: "connected", project_id: conn.clarity_project_id, dashboard_url: clarityDashboardUrl(conn.clarity_project_id),
    last_pull_at: conn.last_pull_at ? new Date(conn.last_pull_at).toISOString() : null, last_pull: conn.last_pull || null,
    calls_today: await callsToday(conn.clarity_project_id), calls_per_day: CLARITY_MAX_CALLS_PER_DAY, tag,
  } : { status: "not_connected", tag };
  if (!conn) return { clarity, clarity_data: null };
  const since = new Date(Date.now() - 28 * 86400000).toISOString().slice(0, 10);
  const daily = await getCollection("ve_clarity_daily");
  const rows = await daily.find({ site_id: siteId, project_id: conn.clarity_project_id, date: { $gte: since } },
    { projection: { _id: 0, url: 1, device: 1, date: 1, sessions: 1, scroll_depth: 1, engagement_time: 1, rage_clicks: 1, dead_clicks: 1, quick_backs: 1, excessive_scroll: 1, js_errors: 1 } })
    .limit(60000).toArray();
  if (!rows.length) return { clarity, clarity_data: null };
  const all = rows.filter((r) => r.device === "all");
  const devices = {};
  for (const r of rows) if (r.device !== "all") devices[r.device] = (devices[r.device] || 0) + (Number(r.sessions) || 0);
  const dates = [...new Set(rows.map((r) => r.date))].sort();
  return { clarity, clarity_data: {
    window: { from: dates[0], to: dates[dates.length - 1], days: dates.length },
    pages: aggregateClarity(all).slice(0, 100),
    devices: Object.entries(devices).map(([device, sessions]) => ({ device, sessions })).sort((a, b) => b.sessions - a.sessions),
  } };
}
