// src/lib/plugin/bingSite.js
// Bing Webmaster Tools for one website. The user pastes their own Bing Webmaster
// API key (Bing Webmaster > Settings > API access); it is stored encrypted on
// ve_connections and used for the weekly pull of Bing search data. Also: CSV
// exports from Search Console or Bing, for sites that do not connect an account.
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { getCollection } from "@/lib/cache/mongo";
import { bareHost } from "@/lib/plugin/apiKeys";

const API = "https://ssl.bing.com/webmaster/api.svc/json";
const connCol = () => getCollection("ve_connections");

async function bing(method, apiKey, params = {}, body = null) {
  const q = new URLSearchParams({ ...params, apikey: apiKey });
  const r = await fetch(`${API}/${method}?${q}`, body
    ? { method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) }
    : { headers: { accept: "application/json" } });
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
  doc.created_at = new Date();
  await (await getCollection("ve_bing_snapshots")).insertOne(doc);
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { last_pull_at: new Date(), last_pull: { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null } } });
  return { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null };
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
  if (!["google", "bing"].includes(engine)) return { error: "Choose Google or Bing." };
  const text = String(csv || "").replace(/^﻿/, "");
  if (text.length > 5_000_000) return { error: "The file is too large (5 MB at most)." };
  const rows = parseCsv(text);
  if (rows.length < 2) return { error: "The file has no data rows." };
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const iKey = col("top queries", "query", "queries", "keyword", "keywords", "top pages", "page", "pages", "url");
  const iClicks = col("clicks"), iImp = col("impressions"), iPos = col("position", "avg. position", "avg position", "average position", "avg. impression position");
  if (iKey < 0 || iImp < 0) return { error: "This does not look like a Search Console or Bing export (it needs a query or page column and an impressions column)." };
  const isPages = /page|url/.test(head[iKey]);
  const data = rows.slice(1).map((r) => ({ key: (r[iKey] || "").trim(), clicks: iClicks >= 0 ? num(r[iClicks]) || 0 : 0, impressions: num(r[iImp]) || 0, position: iPos >= 0 ? num(r[iPos]) : null }))
    .filter((r) => r.key).sort((a, b) => b.impressions - a.impressions);
  if (!data.length) return { error: "The file has no data rows." };
  if (isPages && !data.some((r) => /^https?:\/\//.test(r.key))) return { error: "The page column has no URLs." };

  // One snapshot per import; a queries file and a pages file merge into the latest CSV snapshot of the same day.
  const name = engine === "google" ? "ve_gsc_snapshots" : "ve_bing_snapshots";
  const c = await getCollection(name);
  const dayAgo = new Date(Date.now() - 86400000);
  const prev = await c.findOne({ site_id: site.site_id, source: "csv", created_at: { $gte: dayAgo } }, { sort: { created_at: -1 } });
  const part = isPages
    ? { top_pages: data.slice(0, 1000).map((r) => ({ page: r.key, clicks: r.clicks, impressions: r.impressions, position: r.position })) }
    : { top_queries: data.slice(0, 2000).map((r) => ({ query: r.key, page: null, clicks: r.clicks, impressions: r.impressions, position: r.position })),
        totals: { clicks: data.reduce((n, r) => n + r.clicks, 0), impressions: data.reduce((n, r) => n + r.impressions, 0), queries: data.length } };
  if (prev) {
    await c.updateOne({ _id: prev._id }, { $set: { ...part, updated_at: new Date() } });
  } else {
    await c.insertOne({ site_id: site.site_id, host: site.host, property: `${engine} CSV export`, source: "csv", status: "ok", error: null,
      window: "as exported", row_count: data.length, top_queries: [], top_pages: [], totals: null, ...part, uploaded_by: by, created_at: new Date() });
  }
  return { ok: true, engine, kind: isPages ? "pages" : "queries", rows: data.length };
}
