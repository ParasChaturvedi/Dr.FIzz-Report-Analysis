// src/lib/seo/trends.js
// Keyword trends from real DataForSEO Google Trends data (keywords_data/google_trends/explore/live), cached 24 hours
// per (keywords, location, time range) in ve_trends_cache so a repeat costs nothing. No data or an error: null
// (the caller shows an honest empty state, never made up numbers).
import { dfsFetch } from "../cost/dfs.js";
import { getCollection } from "../cache/mongo.js";

export const TRENDS_CACHE = "ve_trends_cache";
export const TRENDS_TTL_MS = 24 * 3600 * 1000;
export const TIME_RANGES = ["past_30_days", "past_90_days", "past_12_months", "past_5_years"];
const URL_EXPLORE = "https://api.dataforseo.com/v3/keywords_data/google_trends/explore/live";

export function normKeywords(list) {
  const out = [];
  for (const k of Array.isArray(list) ? list : String(list || "").split(",")) {
    const s = String(k || "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 100);
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 5); // Google Trends compares at most 5 terms
}
export const cacheKey = (kws, location, range) => `${[...kws].sort().join("|")}::${location || "-"}::${range}`;

// Parse a DataForSEO explore result into { keywords, points: [{ date, values: { kw: 0..100 } }] } or null.
export function parseExplore(json, kws) {
  const items = json?.tasks?.[0]?.result?.[0]?.items || [];
  const graph = items.find((i) => i?.type === "google_trends_graph");
  const data = graph?.data || [];
  const names = (graph?.keywords || kws).map((k) => String(k).toLowerCase());
  const points = data.filter((d) => d && d.date_from && Array.isArray(d.values)).map((d) => ({
    date: d.date_from, values: Object.fromEntries(names.map((k, i) => [k, Number.isFinite(d.values[i]) ? d.values[i] : null])),
  }));
  return points.length ? { keywords: names, points } : null;
}

// { cached, data } | { cached:false, data:null, error }. fetchImpl and colImpl let tests run without paying.
export async function googleTrends({ keywords, location_name = null, time_range = "past_12_months", now = Date.now(), fetchImpl = dfsFetch, colImpl = getCollection } = {}) {
  const kws = normKeywords(keywords);
  if (!kws.length) return { cached: false, data: null, error: "Add a keyword." };
  const range = TIME_RANGES.includes(time_range) ? time_range : "past_12_months";
  const key = cacheKey(kws, location_name, range);
  const c = await colImpl(TRENDS_CACHE);
  const hit = c ? await c.findOne({ key, fetched_at: { $gte: new Date(now - TRENDS_TTL_MS) } }, { sort: { fetched_at: -1 } }) : null;
  if (hit) return { cached: true, data: hit.data, fetched_at: hit.fetched_at };
  return { cached: false, miss: true, key, kws, range, fetch: async () => {
    const login = process.env.DATAFORSEO_LOGIN, pass = process.env.DATAFORSEO_PASSWORD;
    if (!login || !pass) return { data: null, error: "Trend data is not available right now." };
    const body = [{ keywords: kws, time_range: range, type: "web", ...(location_name ? { location_name } : {}) }];
    const res = await fetchImpl(URL_EXPLORE, { method: "POST", headers: { Authorization: `Basic ${Buffer.from(`${login}:${pass}`).toString("base64")}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, { part: "google_trends" });
    if (!res.ok) return { data: null, error: "Trend data is not available right now." };
    const data = parseExplore(await res.json().catch(() => null), kws);
    if (data && c) await c.insertOne({ key, keywords: kws, location_name, time_range: range, data, fetched_at: new Date(now) });
    return { data, error: data ? null : "Google Trends has no data for these keywords yet." };
  } };
}
