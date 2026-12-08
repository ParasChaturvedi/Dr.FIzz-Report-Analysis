// src/lib/plugin/clarityParse.js
// Pure parser for the Microsoft Clarity Data Export API (project-live-insights).
// No imports, so it can be tested on its own.
//
// The API answers an array of { metricName, information: [ { ...fields, <dimension>: value } ] }.
// Microsoft documents the metric names (Traffic, Scroll Depth, Engagement Time, Dead Click Count,
// Rage Click Count, Quickback Click, Excessive Scroll, Script Error Count, Error Click Count, ...)
// but only shows the Traffic fields. Metric names are matched without spaces or case, and the
// field names of each metric are read from a short list of known names. A metric or field that
// is not in the answer stays null; nothing is filled in. The raw metric names and the field
// names seen are kept so the real format can be checked from stored data.

export const CLARITY_API = "https://www.clarity.ms/export-data/api/v1/project-live-insights";

const num = (v) => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const pick = (obj, names) => {
  for (const n of names) if (obj && Object.prototype.hasOwnProperty.call(obj, n)) { const v = num(obj[n]); if (v != null) return v; }
  return null;
};
export const metricKey = (name) => String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Behaviour metrics that report "sessions with this event": stored as
// { sessions_pct, count, sessions } (each null when the field is not in the answer).
const EVENT_METRICS = {
  deadclickcount: "dead_clicks", deadclicks: "dead_clicks",
  rageclickcount: "rage_clicks", rageclicks: "rage_clicks",
  quickbackclick: "quick_backs", quickbackclicks: "quick_backs", quickback: "quick_backs",
  excessivescroll: "excessive_scroll", excessivescrolling: "excessive_scroll",
  scripterrorcount: "js_errors", scripterrors: "js_errors", javascripterrors: "js_errors",
  errorclickcount: "error_clicks", errorclicks: "error_clicks",
};
const PCT_FIELDS = ["sessionsWithMetricPercentage", "sessionsWithMetricPercent", "percentage"];
const COUNT_FIELDS = ["subTotal", "subtotal", "count", "totalCount"];
const SESSIONS_FIELDS = ["sessionsCount", "totalSessionCount", "sessions"];

const urlOf = (info) => {
  for (const k of ["Url", "URL", "url", "PageUrl", "pageUrl"]) if (info && typeof info[k] === "string" && info[k].trim()) return info[k].trim().slice(0, 2048);
  return null;
};
const deviceOf = (info) => {
  for (const k of ["Device", "device", "DeviceType"]) if (info && typeof info[k] === "string" && info[k].trim()) return info[k].trim().slice(0, 40);
  return null;
};

export function emptyRow(url, device) {
  return { url, device, sessions: null, bot_sessions: null, pages_per_session: null, scroll_depth: null,
    engagement_time: null, rage_clicks: null, dead_clicks: null, quick_backs: null, excessive_scroll: null, js_errors: null, error_clicks: null };
}

// rows: one per (url, device). byDevice false means the call had no Device dimension; device is then "all".
export function parseClarity(data, { byDevice = false } = {}) {
  const blocks = Array.isArray(data) ? data : Array.isArray(data?.value) ? data.value : [];
  const metricNames = [];
  const fieldNames = {};
  const rows = new Map();
  const rowFor = (info) => {
    const url = urlOf(info);
    if (!url) return null;
    const device = byDevice ? (deviceOf(info) || "unknown") : "all";
    const k = `${url}\u0000${device}`;
    if (!rows.has(k)) rows.set(k, emptyRow(url, device));
    return rows.get(k);
  };
  for (const b of blocks) {
    const name = String(b?.metricName || "");
    if (!name) continue;
    metricNames.push(name);
    const key = metricKey(name);
    const infos = Array.isArray(b?.information) ? b.information : [];
    const seen = new Set(fieldNames[name] || []);
    for (const info of infos) for (const f of Object.keys(info || {})) seen.add(f);
    fieldNames[name] = [...seen].slice(0, 40);
    for (const info of infos) {
      const r = rowFor(info);
      if (!r) continue;
      if (key === "traffic") {
        r.sessions = pick(info, ["totalSessionCount", "sessionsCount"]);
        r.bot_sessions = pick(info, ["totalBotSessionCount"]);
        r.pages_per_session = pick(info, ["PagesPerSessionPercentage", "pagesPerSession"]);
      } else if (key === "scrolldepth") {
        r.scroll_depth = pick(info, ["averageScrollDepth", "avgScrollDepth", "scrollDepth"]);
      } else if (key === "engagementtime") {
        const total = pick(info, ["totalTime", "averageTotalTime"]);
        const active = pick(info, ["activeTime", "averageActiveTime"]);
        r.engagement_time = total == null && active == null ? null : { total_s: total, active_s: active };
      } else if (EVENT_METRICS[key]) {
        const pct = pick(info, PCT_FIELDS), count = pick(info, COUNT_FIELDS), sessions = pick(info, SESSIONS_FIELDS);
        r[EVENT_METRICS[key]] = pct == null && count == null && sessions == null ? null : { sessions_pct: pct, count, sessions };
        if (r.sessions == null && sessions != null) r.sessions_from_events = Math.max(r.sessions_from_events || 0, sessions);
      }
    }
  }
  const out = [...rows.values()].map((r) => {
    const { sessions_from_events, ...rest } = r;
    // Traffic is the documented session count; event metrics' sessionsCount is only used when Traffic is absent.
    if (rest.sessions == null && sessions_from_events != null) rest.sessions = sessions_from_events;
    return rest;
  });
  return { rows: out, metric_names: metricNames, field_names: fieldNames, truncated: blocks.some((b) => (b?.information || []).length >= 1000) };
}

// Clarity project IDs are short lowercase codes (for example 3t0wlogvdz in Microsoft's demo).
export const validProjectId = (v) => /^[a-z0-9]{6,20}$/i.test(String(v || "").trim());
// API tokens are JWTs (base64url parts joined by dots); the check is loose on purpose, Clarity itself decides.
export const validApiToken = (v) => /^[A-Za-z0-9._-]{20,8192}$/.test(String(v || "").trim());

// The project dashboard (path pattern from Microsoft's own demo link). The heatmap page of one
// URL has no documented link format, so the dashboard is linked and the page URL is shown beside it.
export const clarityDashboardUrl = (projectId) => `https://clarity.microsoft.com/projects/view/${encodeURIComponent(String(projectId || ""))}/dashboard`;


// Sessions weighted mean of a "sessions with this event" percentage over many daily rows.
const wavg = (rows, get) => {
  let w = 0, s = 0;
  for (const r of rows) { const v = get(r); const n = Number(r.sessions) || 0; if (v != null && n > 0) { w += n; s += v * n; } }
  return w ? Math.round((s / w) * 100) / 100 : null;
};

// Daily rows (one device scope) to one summary per URL: sessions summed, rates weighted by sessions.
// A rate is null when no row of that URL carried it.
export function aggregateClarity(rows) {
  const by = new Map();
  for (const r of rows || []) {
    if (!r?.url) continue;
    if (!by.has(r.url)) by.set(r.url, []);
    by.get(r.url).push(r);
  }
  return [...by.entries()].map(([url, rs]) => ({
    url,
    days: new Set(rs.map((r) => r.date)).size,
    sessions: rs.reduce((n, r) => n + (Number(r.sessions) || 0), 0),
    scroll_depth: wavg(rs, (r) => r.scroll_depth),
    engagement_active_s: wavg(rs, (r) => r.engagement_time?.active_s ?? null),
    rage_clicks_pct: wavg(rs, (r) => r.rage_clicks?.sessions_pct ?? null),
    dead_clicks_pct: wavg(rs, (r) => r.dead_clicks?.sessions_pct ?? null),
    quick_backs_pct: wavg(rs, (r) => r.quick_backs?.sessions_pct ?? null),
    excessive_scroll_pct: wavg(rs, (r) => r.excessive_scroll?.sessions_pct ?? null),
    js_errors_pct: wavg(rs, (r) => r.js_errors?.sessions_pct ?? null),
  })).sort((a, b) => b.sessions - a.sessions);
}
