// src/lib/plugin/bingSite.js
// Bing Webmaster Tools for one website. The user pastes their own Bing Webmaster
// API key (Bing Webmaster > Settings > API access); it is stored encrypted on
// ve_connections and used for the weekly pull of Bing search data. Also: CSV
// exports from Search Console or Bing, for sites that do not connect an account.
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { getCollection } from "@/lib/cache/mongo";
import { bareHost } from "@/lib/plugin/apiKeys";
import { buildCuts } from "@/lib/plugin/googleSite";
import { getProfile } from "@/lib/plugin/businessProfile";

const API = "https://ssl.bing.com/webmaster/api.svc/json";
const connCol = () => getCollection("ve_connections");

async function bing(method, apiKey, params = {}, body = null, timeoutMs = 0) {
  const q = new URLSearchParams({ ...params, apikey: apiKey });
  const signal = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const r = await fetch(`${API}/${method}?${q}`, body
    ? { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body), signal }
    : { headers: { accept: "application/json" }, signal });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(data?.Message || `Bing Webmaster answered HTTP ${r.status}`);
  return data?.d ?? data;
}

const bingDate = (v) => { const m = /\/Date\((\d+)/.exec(String(v || "")); return m ? new Date(Number(m[1])) : null; };

export async function getBingConn(siteId) {
  const c = await connCol();
  return c ? c.findOne({ site_id: siteId, provider: "bing", status: "connected" }, { sort: { updated_at: -1 } }) : null;
}

export async function connectBing(site, apiKey, by) {
  const key = String(apiKey || "").trim();
  if (!/^[A-Za-z0-9]{16,64}$/.test(key)) return { error: "That does not look like a Bing Webmaster API key (Bing Webmaster > Settings > API access)." };
  let sites;
  try { sites = await bing("GetUserSites", key); } catch (e) { return { error: `Bing did not accept the key: ${e.message}` }; }
  const host = bareHost(site.host || "");
  const match = (sites || []).find((s) => bareHost(new URL(s.Url).hostname) === host);
  if (!match) return { error: `This Bing account does not have ${host}. Add and verify the site in Bing Webmaster Tools first.` };
  const c = await connCol();
  const now = new Date();
  await c.updateMany({ site_id: site.site_id, provider: "bing", status: "connected" }, { $set: { status: "replaced", updated_at: now } });
  await c.insertOne({ site_id: site.site_id, provider: "bing", status: "connected", token_enc: encryptJson({ api_key: key }),
    bing_site_url: match.Url, verified: !!match.IsVerified, connected_by: by || null, created_at: now, updated_at: now });
  return { ok: true, site_url: match.Url, verified: !!match.IsVerified };
}

export async function disconnectBing(siteId) {
  const c = await connCol();
  await c.updateMany({ site_id: siteId, provider: "bing", status: "connected" }, { $set: { status: "disconnected", updated_at: new Date(), token_enc: null } });
  return { ok: true };
}

// Last 28 days of Bing search data: queries and pages (Bing reports by week).
export async function pullBing(site, conn) {
  const { api_key } = decryptJson(conn.token_enc);
  const since = new Date(Date.now() - 28 * 86400000);
  const doc = { site_id: site.site_id, host: site.host, property: conn.bing_site_url, source: "bing_api", created_at: null };
  try {
    const [qs, ps] = await Promise.all([
      bing("GetQueryStats", api_key, { siteUrl: conn.bing_site_url }),
      bing("GetPageStats", api_key, { siteUrl: conn.bing_site_url }),
    ]);
    const agg = (rows) => {
      const m = {};
      for (const r of rows || []) {
        const d = bingDate(r.Date);
        if (d && d < since) continue;
        const x = (m[r.Query] ||= { key: r.Query, clicks: 0, impressions: 0, pw: 0 });
        x.clicks += r.Clicks || 0; x.impressions += r.Impressions || 0; x.pw += (r.AvgImpressionPosition || 0) * (r.Impressions || 0);
      }
      return Object.values(m).map((x) => ({ key: x.key, clicks: x.clicks, impressions: x.impressions, position: x.impressions ? Math.round((x.pw / x.impressions) * 10) / 10 : null }))
        .sort((a, b) => b.impressions - a.impressions);
    };
    const queries = agg(qs).map(({ key, ...r }) => ({ query: key, ...r }));
    const pages = agg(ps).map(({ key, ...r }) => ({ page: key, ...r }));
    Object.assign(doc, { status: "ok", error: null, window: `${since.toISOString().slice(0, 10)} onward`, row_count: queries.length,
      totals: { clicks: queries.reduce((n, q) => n + q.clicks, 0), impressions: queries.reduce((n, q) => n + q.impressions, 0), queries: queries.length },
      top_queries: queries.slice(0, 2000), top_pages: pages.slice(0, 1000) });
  } catch (e) {
    Object.assign(doc, { status: "error", error: `Bing: ${String(e?.message || e).slice(0, 250)}` });
  }
  // Crawl issues are a separate call: a failure here never hides the search data, and the reason is stored.
  try {
    const items = await bing("GetCrawlIssues", api_key, { siteUrl: conn.bing_site_url });
    doc.crawl_issues = (Array.isArray(items) ? items : []).map(crawlIssueRow).filter((x) => x.url).slice(0, 1000);
    doc.crawl_issues_error = null;
  } catch (e) {
    doc.crawl_issues = null;
    doc.crawl_issues_error = `Bing crawl issues: ${String(e?.message || e).slice(0, 250)}`;
  }
  doc.created_at = new Date();
  await (await getCollection("ve_bing_snapshots")).insertOne(doc);
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { last_pull_at: new Date(), last_pull: { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null } } });
  return { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null };
}

// Bing CrawlIssues is a flags enum. The JSON API sends it as a number or as comma separated names.
const CRAWL_FLAGS = [[1, "Code301"], [2, "Code302"], [4, "Code4xx"], [8, "Code5xx"], [16, "BlockedByRobotsTxt"], [32, "ContainsMalware"],
  [64, "ImportantUrlBlockedByRobotsTxt"], [128, "DnsErrors"], [256, "TimeOutErrors"]];
export function decodeCrawlIssues(v) {
  if (v == null || v === "") return [];
  if (typeof v === "number" || /^\d+$/.test(String(v).trim())) {
    let n = Number(v);
    const out = [];
    for (const [bit, name] of CRAWL_FLAGS) if (n & bit) { out.push(name); n &= ~bit; }
    if (n) out.push(`Unknown(${n})`);
    return out;
  }
  return String(v).split(/[,\s]+/).map((x) => x.trim()).filter((x) => x && x !== "None");
}
export function crawlIssueRow(r) {
  const http = Number(r?.HttpCode ?? r?.HttpStatusCode);
  return { url: String(r?.Url || r?.url || "").slice(0, 2048), issues: decodeCrawlIssues(r?.Issues ?? r?.issues),
    http_code: Number.isFinite(http) && http > 0 ? http : null, in_links: Number.isFinite(Number(r?.InLinks)) ? Number(r.InLinks) : null };
}

// Submit changed URLs to Bing (SubmitUrlBatch), never more than the remaining daily
// quota (GetUrlSubmissionQuota is read first). Every attempt is logged in
// ve_bing_submissions. Never throws: the caller's own record must not fail because of Bing.
export async function submitBingUrls(site, urls, meta = {}) {
  const log = { site_id: site.site_id, host: site.host || null, reason: meta.reason || null, change_id: meta.change_id || null,
    requested: [], submitted: [], skipped: [], quota_before: null, ok: false, error: null, created_at: new Date() };
  try {
    const host = bareHost(site.host || "");
    const clean = [...new Set((urls || []).map((u) => String(u || "").trim()).filter(Boolean))].slice(0, 100);
    log.requested = clean;
    const own = clean.filter((u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) && bareHost(x.hostname) === host; } catch { return false; } });
    for (const u of clean) if (!own.includes(u)) log.skipped.push({ url: u, why: "not a URL of this website" });
    const conn = await getBingConn(site.site_id);
    if (!conn) { log.error = "Bing Webmaster is not connected."; return { ok: false, error: log.error, logged: false }; }
    log.property = conn.bing_site_url;
    if (!own.length) { log.error = "No URL of this website to submit."; return await saveSubmission(log); }
    const { api_key } = decryptJson(conn.token_enc);
    const quota = await bing("GetUrlSubmissionQuota", api_key, { siteUrl: conn.bing_site_url }, null, 10000);
    const daily = Number(quota?.DailyQuota);
    log.quota_before = { daily: Number.isFinite(daily) ? daily : null, monthly: Number.isFinite(Number(quota?.MonthlyQuota)) ? Number(quota.MonthlyQuota) : null };
    if (!Number.isFinite(daily)) { log.error = "Bing did not report the remaining URL submission quota, so nothing was submitted."; return await saveSubmission(log); }
    const send = own.slice(0, Math.max(0, daily));
    for (const u of own.slice(send.length)) log.skipped.push({ url: u, why: "daily Bing submission quota used up" });
    if (!send.length) { log.error = "The daily Bing URL submission quota is used up."; return await saveSubmission(log); }
    await bing("SubmitUrlBatch", api_key, {}, { siteUrl: conn.bing_site_url, urlList: send }, 10000);
    log.submitted = send;
    log.ok = true;
  } catch (e) {
    log.error = `Bing: ${String(e?.message || e).slice(0, 250)}`;
  }
  return await saveSubmission(log);
}
async function saveSubmission(log) {
  try { await (await getCollection("ve_bing_submissions")).insertOne(log); } catch { /* logging must not break the caller */ }
  return { ok: log.ok, error: log.error, submitted: log.submitted.length, skipped: log.skipped.length, logged: true };
}

export async function submitBingSitemaps(conn, paths) {
  const { api_key } = decryptJson(conn.token_enc);
  const out = [];
  for (const p of paths.slice(0, 10)) {
    try { await bing("SubmitFeed", api_key, {}, { siteUrl: conn.bing_site_url, feedUrl: p }); out.push({ path: p, ok: true }); }
    catch (e) { out.push({ path: p, ok: false, error: String(e.message).slice(0, 160) }); }
  }
  return out;
}

// ── CSV exports (Search Console "Queries"/"Pages", Bing "Keywords"/"Pages") ──
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

const num = (v) => { const n = Number(String(v || "").replace(/[%,\s]/g, "")); return Number.isFinite(n) ? n : null; };

export async function importCsv(site, { engine, csv }, by) {
  if (engine === "google_ai" || engine === "bing_ai") return importAiCsv(site, { engine, csv }, by);
  if (!["google", "bing"].includes(engine)) return { error: "Choose Google, Bing, Google AI report or Bing AI Performance." };
  const text = String(csv || "").replace(/^\uFEFF/, "");
  if (text.length > 5_000_000) return { error: "The file is too large (5 MB at most)." };
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: "The file has no data rows." };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const iKey = col("top queries", "query", "queries", "keyword", "keywords", "top pages", "page", "pages", "url");
  const iClicks = col("clicks"), iImp = col("impressions"), iPos = col("position", "avg. position", "avg position", "average position", "avg. impression position");
  if (iKey < 0 || iImp < 0) return { error: `This does not look like a Search Console or Bing export (it needs a query or page column and an impressions column). Columns found: ${headerList(rows[0])}.` };
  const isPages = /page|url/.test(head[iKey]);
  const data = rows.slice(1).map((r) => ({ key: (r[iKey] || "").trim(), clicks: iClicks >= 0 ? num(r[iClicks]) || 0 : 0, impressions: num(r[iImp]) || 0, position: iPos >= 0 ? num(r[iPos]) : null }))
    .filter((r) => r.key).sort((a, b) => b.impressions - a.impressions);
  if (!data.length) return { error: "The file has no data rows." };
  if (isPages && !data.some((r) => /^https?:\/\//.test(r.key))) return { error: "The page column has no URLs." };

  // Snapshots are immutable: every import inserts a new one. A queries file and a
  // pages file are separate exports, so the other half is copied (unchanged) from
  // the latest CSV snapshot of the last day and the copy is recorded in carried_from.
  const name = engine === "google" ? "ve_gsc_snapshots" : "ve_bing_snapshots";
  const c = await getCollection(name);
  const dayAgo = new Date(Date.now() - 86400000);
  const prev = await c.findOne({ site_id: site.site_id, source: "csv", created_at: { $gte: dayAgo } }, { sort: { created_at: -1 } });
  const part = isPages
    ? { top_pages: data.slice(0, 1000).map((r) => ({ page: r.key, clicks: r.clicks, impressions: r.impressions, position: r.position })) }
    : { top_queries: data.slice(0, 2000).map((r) => ({ query: r.key, page: null, clicks: r.clicks, impressions: r.impressions, position: r.position })),
        totals: { clicks: data.reduce((n, r) => n + r.clicks, 0), impressions: data.reduce((n, r) => n + r.impressions, 0), queries: data.length } };
  // Search Console queries CSV: the regex cuts are counted over every exported row (no daily rows,
  // and the country is whatever filter the export was made with).
  if (engine === "google" && !isPages) {
    let prof = null;
    try { prof = await getProfile(site.site_id); } catch { prof = null; }
    part.cuts = buildCuts(data.map((r) => ({ query: r.key, clicks: r.clicks, impressions: r.impressions, position: r.position })), site.host, prof, "csv_export");
  }
  let carried = {}, carriedFrom = null;
  if (prev && isPages && prev.top_queries?.length) { carried = { top_queries: prev.top_queries, totals: prev.totals || null, ...(prev.cuts ? { cuts: prev.cuts } : {}) }; carriedFrom = { snapshot_id: String(prev._id), part: "queries", created_at: prev.created_at }; }
  if (prev && !isPages && prev.top_pages?.length) { carried = { top_pages: prev.top_pages }; carriedFrom = { snapshot_id: String(prev._id), part: "pages", created_at: prev.created_at }; }
  await c.insertOne({ site_id: site.site_id, host: site.host, property: `${engine} CSV export`, source: "csv", status: "ok", error: null,
    window: "as exported", ...(engine === "google" ? { country_note: "Countries as filtered in the export." } : {}), row_count: data.length, top_queries: [], top_pages: [], totals: null, ...carried, ...part, carried_from: carriedFrom, uploaded_by: by, created_at: new Date() });
  return { ok: true, engine, kind: isPages ? "pages" : "queries", rows: data.length };
}

const headerList = (h) => (h || []).map((x) => `"${String(x).trim().slice(0, 40)}"`).filter((x) => x !== '""').slice(0, 20).join(", ") || "none";
// First header that matches one of the patterns (tested in order), skipping columns already taken.
function findCol(head, patterns, taken = []) {
  for (const re of patterns) {
    const i = head.findIndex((h, j) => !taken.includes(j) && re.test(h));
    if (i >= 0) return i;
  }
  return -1;
}
// AI Overview vs AI Mode, from the feature / search appearance / type column.
export function aiFeature(v) {
  const t = String(v || "").trim().toLowerCase();
  if (!t) return null;
  if (/ai[\s_-]*mode/.test(t)) return "ai_mode";
  if (/ai[\s_-]*overview|\baio\b/.test(t)) return "ai_overview";
  return t.slice(0, 60);
}

// Parse an AI report CSV into rows and totals. Pure, so it can be tested without a database.
//   google_ai: Search Console generative AI report (AI Overviews and AI Mode), not in the API yet.
//   bing_ai:   Bing Webmaster AI Performance (Copilot citations and grounding queries).
export function parseAiCsv(engine, csv) {
  const text = String(csv || "").replace(/^\uFEFF/, "");
  if (text.length > 5_000_000) return { error: "The file is too large (5 MB at most)." };
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: "The file has no data rows." };
  const head = rows[0].map((h) => h.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/\s+/g, " "));
  const taken = [];
  const pick = (patterns) => { const i = findCol(head, patterns, taken); if (i >= 0) taken.push(i); return i; };
  const iQuery = pick([/^(top )?(grounding )?quer(y|ies)$/, /^(top )?keywords?$/, /grounding quer/, /^(top )?quer/, /^search term/]);
  const iPage = pick([/^(top |cited )?(pages?|urls?)$/, /^(cited |landing )?(page|url)/, /^address$/]);
  const iImp = pick([/^impressions?$/, /impressions/]);
  const iClicks = pick([/^clicks?$/, /^clicks/]);
  const iCit = engine === "bing_ai" ? pick([/^(total )?citations?$/, /citations?( count)?/, /^cited$/, /^times cited/]) : -1;
  const iFeat = engine === "google_ai" ? pick([/^(ai )?feature/, /search appearance/, /^appearance/, /^(result |search )?type$/, /^surface/]) : -1;
  const recognised = engine === "google_ai"
    ? (iQuery >= 0 || iPage >= 0 || iFeat >= 0) && iImp >= 0
    : (iQuery >= 0 || iPage >= 0) && (iCit >= 0 || iImp >= 0);
  if (!recognised) {
    const need = engine === "google_ai"
      ? "a query, page or AI feature column and an impressions column"
      : "a query (or grounding query) or page column and a citations or impressions column";
    return { error: `These columns are not recognised. The file needs ${need}. Columns found: ${headerList(rows[0])}.` };
  }
  const cell = (r, i) => (i >= 0 ? String(r[i] ?? "").trim() : "");
  const val = (r, i) => (i >= 0 ? num(r[i]) : null);
  const data = rows.slice(1).map((r) => {
    const row = {};
    if (iQuery >= 0) row.query = cell(r, iQuery).slice(0, 500) || null;
    if (iPage >= 0) row.page = cell(r, iPage).slice(0, 2048) || null;
    if (iFeat >= 0) row.feature = aiFeature(cell(r, iFeat));
    row.impressions = val(r, iImp);
    row.clicks = val(r, iClicks);
    if (engine === "bing_ai") row.citations = val(r, iCit);
    return row;
  }).filter((r) => r.query || r.page || r.feature);
  if (!data.length) return { error: "The file has no data rows." };
  // A total exists only when its column exists; a missing column stays null, never 0.
  const sum = (k, present) => (present ? data.reduce((n, r) => n + (r[k] || 0), 0) : null);
  const totals = { rows: data.length, impressions: sum("impressions", iImp >= 0), clicks: sum("clicks", iClicks >= 0) };
  if (engine === "bing_ai") totals.citations = sum("citations", iCit >= 0);
  if (iQuery >= 0) totals.queries = new Set(data.map((r) => r.query).filter(Boolean)).size;
  if (iPage >= 0) totals.pages = new Set(data.map((r) => r.page).filter(Boolean)).size;
  let byFeature = null;
  if (iFeat >= 0) {
    byFeature = {};
    for (const r of data) {
      const f = (byFeature[r.feature || "unlabelled"] ||= { rows: 0, impressions: iImp >= 0 ? 0 : null, clicks: iClicks >= 0 ? 0 : null });
      f.rows += 1;
      if (f.impressions != null) f.impressions += r.impressions || 0;
      if (f.clicks != null) f.clicks += r.clicks || 0;
    }
  }
  const kind = iQuery >= 0 ? "queries" : iPage >= 0 ? "pages" : "features";
  const sortKey = engine === "bing_ai" && iCit >= 0 ? "citations" : "impressions";
  data.sort((a, b) => (b[sortKey] || 0) - (a[sortKey] || 0));
  return { ok: true, kind, rows: data, totals, by_feature: byFeature, headers: rows[0].map((h) => String(h).trim().slice(0, 60)).slice(0, 30) };
}

async function importAiCsv(site, { engine, csv }, by) {
  const p = parseAiCsv(engine, csv);
  if (p.error) return { error: p.error };
  const name = engine === "google_ai" ? "ve_gsc_ai_snapshots" : "ve_bing_ai_snapshots";
  // Immutable: every upload is a new snapshot, never merged into an older one.
  await (await getCollection(name)).insertOne({ site_id: site.site_id, host: site.host, kind: p.kind, rows: p.rows.slice(0, 5000), row_count: p.rows.length,
    totals: p.totals, by_feature: p.by_feature, headers: p.headers, source: "csv", created_by: by || null, created_at: new Date() });
  return { ok: true, engine, kind: p.kind, rows: p.rows.length, totals: p.totals, by_feature: p.by_feature };
}
