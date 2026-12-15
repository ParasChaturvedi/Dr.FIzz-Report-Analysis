// src/lib/plugin/googleSite.js
// "Connect Google" for one website (My Website). The refresh token is stored
// encrypted on ve_connections (never in a browser cookie), so data can be pulled
// every week with nobody logged in. Pulls run here, on the server that holds the
// Google client secret; the engine triggers the weekly pull (engine secret).
//
// Scopes: Analytics read only, Search Console with manage access. The only write
// to Google is resubmitting the site's own sitemaps (automatic after WordPress
// pages change, or from the button). Connections made before this keep working
// read only until the user allows the extra access.
// Tag Manager is read only (tagmanager.readonly), asked with incremental auth
// (include_granted_scopes), so a site connected before it keeps working and is
// shown a "reconnect to add Tag Manager" state (see gtmSite.js canReadGtm).
// It is asked only when DFVE_GTM_SCOPE=on (set it after the Tag Manager API is
// enabled and the scope is on the OAuth consent screen), so a deploy can never
// put an unlisted scope in front of a Search Console / GA4 connect.
import { google } from "googleapis";
import { getOAuthClient } from "@/lib/googleOAuth";
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { getCollection } from "@/lib/cache/mongo";
import { getProfile } from "@/lib/plugin/businessProfile";
import { bareHost } from "@/lib/plugin/apiKeys";
import { ghostRows } from "@/lib/plugin/ghostQueriesCore";

export const TAGMANAGER_SCOPE = "https://www.googleapis.com/auth/tagmanager.readonly";
export const gtmScopeEnabled = () => String(process.env.DFVE_GTM_SCOPE || "").trim().toLowerCase() === "on";
export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/webmasters",
  ...(gtmScopeEnabled() ? [TAGMANAGER_SCOPE] : []),
  "openid", "email", "profile",
];
export const WRITE_SCOPE = "https://www.googleapis.com/auth/webmasters";
export const canWrite = (conn) => String(conn?.scope || "").split(/\s+/).includes(WRITE_SCOPE);
const connCol = () => getCollection("ve_connections");
const AI_SOURCES = ["chatgpt.com", "chat.openai.com", "perplexity.ai", "gemini.google.com", "copilot.microsoft.com", "claude.ai"];

export async function getGoogleConn(siteId) {
  const c = await connCol();
  return c ? c.findOne({ site_id: siteId, provider: "google", status: { $in: ["choose_property", "connected"] } }, { sort: { updated_at: -1 } }) : null;
}

export async function saveGoogleTokens(siteId, tokens, email, by) {
  if (!tokens?.refresh_token) return { error: "Google did not return offline access. Remove DoctorFizz in your Google account permissions and connect again." };
  const c = await connCol();
  if (!c) return { error: "DB unavailable" };
  const now = new Date();
  // Same Google account connecting again (for example to allow sitemap resubmit): keep the chosen properties.
  const prev = await c.findOne({ site_id: siteId, provider: "google", status: "connected" }, { sort: { updated_at: -1 } });
  const keep = prev && email && prev.google_email === email ? prev : null;
  await c.updateMany({ site_id: siteId, provider: "google", status: { $in: ["choose_property", "connected"] } }, { $set: { status: "replaced", updated_at: now } });
  await c.insertOne({
    site_id: siteId, provider: "google", status: keep ? "connected" : "choose_property",
    token_enc: encryptJson({ refresh_token: tokens.refresh_token }), scope: tokens.scope || null,
    google_email: email || null, gsc_property: keep?.gsc_property || null, ga4_property: keep?.ga4_property || null, ga4_name: keep?.ga4_name || null,
    last_sitemap_submit: keep?.last_sitemap_submit || null, gtm: keep?.gtm || null,
    connected_by: by || null, created_at: now, updated_at: now,
  });
  return { ok: true };
}

export function authFor(conn) {
  const client = getOAuthClient();
  const { refresh_token } = decryptJson(conn.token_enc);
  client.setCredentials({ refresh_token });
  return client;
}

export async function listGoogleProperties(conn) {
  const auth = authFor(conn);
  const [sc, ga] = await Promise.allSettled([
    google.searchconsole({ version: "v1", auth }).sites.list(),
    google.analyticsadmin({ version: "v1beta", auth }).accountSummaries.list({ pageSize: 200 }),
  ]);
  const gsc = sc.status === "fulfilled"
    ? (sc.value.data.siteEntry || []).filter((s) => s.permissionLevel !== "siteUnverifiedUser").map((s) => ({ id: s.siteUrl, permission: s.permissionLevel }))
    : null;
  const ga4 = ga.status === "fulfilled"
    ? (ga.value.data.accountSummaries || []).flatMap((a) => (a.propertySummaries || []).map((p) => ({ id: p.property.replace("properties/", ""), name: `${p.displayName} (${a.displayName})` })))
    : null;
  return {
    gsc, ga4,
    errors: [sc.status === "rejected" ? `Search Console: ${sc.reason?.message || "failed"}` : null, ga.status === "rejected" ? `GA4: ${ga.reason?.message || "failed"}` : null].filter(Boolean),
  };
}

// Pick the property that matches the website, if there is exactly one obvious match.
export function guessGsc(list, host) {
  const h = bareHost(host || "");
  return (list || []).find((s) => s.id === `sc-domain:${h}`)?.id
    || (list || []).find((s) => bareHost(s.id.replace(/^sc-domain:/, "")) === h)?.id || null;
}

export async function selectGoogleProperties(siteId, { gsc_property, ga4_property, ga4_name }) {
  const c = await connCol();
  const conn = await getGoogleConn(siteId);
  if (!conn) return { error: "Connect Google first." };
  if (!gsc_property && !ga4_property) return { error: "Choose a Search Console property or a GA4 property." };
  await c.updateOne({ _id: conn._id }, { $set: { gsc_property: gsc_property || null, ga4_property: ga4_property || null, ga4_name: ga4_name || null, status: "connected", updated_at: new Date() } });
  return { ok: true };
}

// Search Console window (days) per site: 7, 28 (default) or 90.
export const GSC_WINDOWS = [7, 28, 90];
export const gscWindowDays = (v) => (GSC_WINDOWS.includes(Number(v)) ? Number(v) : 28);
export async function setGscWindow(siteId, days) {
  if (!GSC_WINDOWS.includes(Number(days))) return { error: "Choose 7, 28 or 90 days." };
  const conn = await getGoogleConn(siteId);
  if (!conn) return { error: "Connect Google first." };
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { gsc_window_days: Number(days), updated_at: new Date() } });
  return { ok: true, gsc_window_days: Number(days) };
}

export async function disconnectGoogle(siteId) {
  const c = await connCol();
  await c.updateMany({ site_id: siteId, provider: "google", status: { $in: ["choose_property", "connected"] } }, { $set: { status: "disconnected", token_enc: null, updated_at: new Date() } });
  return { ok: true };
}

// GA4 property for the website: the only one, or the only one whose name has
// the site's name in it. Otherwise null (the user picks it on the Google card).
export function guessGa4(list, host) {
  if (!list?.length) return null;
  if (list.length === 1) return list[0];
  const brand = bareHost(host || "").split(".")[0].toLowerCase();
  const hits = brand.length >= 3 ? list.filter((p) => p.name.toLowerCase().replace(/[^a-z0-9]/g, "").includes(brand.replace(/[^a-z0-9]/g, ""))) : [];
  return hits.length === 1 ? hits[0] : null;
}

// After tokens are saved for a site: pick the matching properties when they are
// obvious, then pull once so the data is there right away. Never guesses
// between two plausible properties (the card then asks the user).
export async function autoConnectSite(site) {
  const conn = await getGoogleConn(site.site_id);
  if (!conn) return { gsc: null, ga4: null };
  let props;
  try { props = await listGoogleProperties(conn); } catch { return { gsc: null, ga4: null }; }
  const gsc = guessGsc(props.gsc, site.host);
  const ga4 = guessGa4(props.ga4, site.host);
  if (!gsc && !ga4) return { gsc: null, ga4: null };
  await selectGoogleProperties(site.site_id, { gsc_property: gsc, ga4_property: ga4?.id || null, ga4_name: ga4?.name || null });
  try { await pullGoogle(site, await getGoogleConn(site.site_id)); } catch {}
  return { gsc, ga4: ga4?.id || null };
}

// "Connect Google" on the main dashboard also connects the user's linked
// websites that have no Google connection yet, so My Website and the weekly
// analysis get the same data without a second sign-in.
export async function connectUserSites(userId, tokens, email) {
  if (!userId || !tokens?.refresh_token) return [];
  const sc = await getCollection("plugin_sites");
  if (!sc) return [];
  const sites = await sc.find({ linked_user_id: String(userId), status: "connected" }).limit(10).toArray();
  const done = [];
  for (const s of sites) {
    if (await getGoogleConn(s.site_id)) continue;
    const saved = await saveGoogleTokens(s.site_id, tokens, email, String(userId));
    if (!saved.ok) continue;
    done.push({ site_id: s.site_id, ...(await autoConnectSite(s)) });
  }
  return done;
}

// ── regex cuts: run inside Search Console's RE2 engine (includingRegex / excludingRegex) ──
function brandTerms(host, prof) {
  const label = bareHost(host || "").split(".")[0] || "";
  const typed = [prof?.brand_name, prof?.legal_name, ...(prof?.old_names || [])].map((s) => String(s || "").trim().toLowerCase()).filter((s) => s.length >= 3);
  // A hyphenated domain label (acenteus-cca) is also matched by its first part (acenteus).
  const parts = label.includes("-") ? [label, label.split("-")[0]] : [label];
  return [...new Set([...typed, ...parts.filter((t) => t.length >= 3)])];
}
// Search Console's country dimension uses ISO 3166-1 alpha-3 codes, lower case ("gbr").
// The business profile stores a country name, so map the common names; a 2 or 3 letter
// code typed in the profile is accepted too. An unknown country means no country filter.
const ISO3 = {
  "india": "ind", "united kingdom": "gbr", "uk": "gbr", "great britain": "gbr", "england": "gbr", "scotland": "gbr", "wales": "gbr", "northern ireland": "gbr",
  "united states": "usa", "united states of america": "usa", "usa": "usa", "us": "usa", "canada": "can", "australia": "aus", "new zealand": "nzl",
  "singapore": "sgp", "ireland": "irl", "germany": "deu", "france": "fra", "spain": "esp", "italy": "ita", "netherlands": "nld", "belgium": "bel",
  "austria": "aut", "switzerland": "che", "portugal": "prt", "sweden": "swe", "norway": "nor", "denmark": "dnk", "finland": "fin", "poland": "pol",
  "greece": "grc", "czech republic": "cze", "czechia": "cze", "hungary": "hun", "romania": "rou", "croatia": "hrv", "cyprus": "cyp", "malta": "mlt",
  "luxembourg": "lux", "estonia": "est", "latvia": "lva", "lithuania": "ltu", "slovakia": "svk", "slovenia": "svn",
  "united arab emirates": "are", "uae": "are", "saudi arabia": "sau", "qatar": "qat", "kuwait": "kwt", "oman": "omn", "bahrain": "bhr", "israel": "isr", "turkey": "tur",
  "south africa": "zaf", "nigeria": "nga", "kenya": "ken", "egypt": "egy", "pakistan": "pak", "bangladesh": "bgd", "sri lanka": "lka", "nepal": "npl",
  "malaysia": "mys", "indonesia": "idn", "philippines": "phl", "thailand": "tha", "vietnam": "vnm", "japan": "jpn", "south korea": "kor", "china": "chn",
  "hong kong": "hkg", "taiwan": "twn", "brazil": "bra", "mexico": "mex", "argentina": "arg", "chile": "chl", "colombia": "col",
};
const ISO2 = { in: "ind", gb: "gbr", us: "usa", ca: "can", au: "aus", nz: "nzl", sg: "sgp", ie: "irl", de: "deu", fr: "fra", es: "esp", it: "ita", nl: "nld", ae: "are", za: "zaf" };
export function gscCountryCode(country) {
  const c = String(country || "").trim().toLowerCase();
  if (!c) return null;
  if (ISO3[c]) return ISO3[c];
  if (ISO2[c]) return ISO2[c];
  if (/^[a-z]{3}$/.test(c) && Object.values(ISO3).includes(c)) return c;
  return null;
}
// The site's target country: the main (first) country in the business profile.
export function targetCountry(prof) {
  const name = prof?.locations?.[0]?.country || null;
  return { name, code: gscCountryCode(name) };
}
const countryFilter = (code) => (code ? [{ dimension: "country", operator: "equals", expression: code }] : []);

// One stem per service: "Payroll outsourcing" -> "outsourc", so outsource / outsourced / outsourcing group together.
const GENERIC = new Set(["service", "services", "company", "agency", "expert", "experts", "professional", "website", "online", "india", "best", "with", "your", "from", "that", "this", "fixed", "prices", "price", "yourself"]);
function serviceStem(service, locWords) {
  const words = String(service || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
    .filter((w) => w.length >= 4 && !GENERIC.has(w) && !locWords.has(w));
  const w = words.sort((a, b) => b.length - a.length)[0];
  if (!w) return null;
  return w.replace(/(ing|ed|es|s|e)$/, "") || w;
}
// Currency symbol for the profile's main country (first location), for the Commercial cut.
// Countries whose currency has no common symbol (UAE, South Africa) use the currency code instead.
const EUROZONE = ["austria", "belgium", "croatia", "cyprus", "estonia", "finland", "france", "germany", "greece", "ireland", "italy", "latvia", "lithuania", "luxembourg", "malta", "netherlands", "portugal", "slovakia", "slovenia", "spain"];
const CURRENCY = [
  [["india"], { symbols: ["₹"], words: ["rs", "inr", "rupees"] }],
  [["united kingdom", "uk", "great britain", "england", "scotland", "wales", "northern ireland"], { symbols: ["£"], words: ["gbp"] }],
  [["united states", "united states of america", "usa", "us", "canada", "australia", "new zealand", "singapore"], { symbols: ["$"], words: [] }],
  [EUROZONE, { symbols: ["€"], words: ["eur"] }],
  [["united arab emirates", "uae"], { symbols: [], words: ["aed", "dirham"] }],
  [["south africa"], { symbols: [], words: ["zar", "rand"] }],
];
export function currencyFor(country) {
  const c = String(country || "").trim().toLowerCase();
  if (!c) return null;
  const hit = CURRENCY.find(([names]) => names.includes(c));
  return hit ? hit[1] : null;
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function commercialRegex(country) {
  // PDF pattern (cost|price|pricing|fee|£|\$|charge), with the currency symbols set per location.
  // A country with no known symbol keeps the PDF's own £ and $.
  const cur = currencyFor(country);
  const syms = cur?.symbols?.length ? cur.symbols : cur?.words?.length ? cur.words : ["£", "$"];
  return `(cost|price|pricing|fee|${syms.map(esc).join("|")}|charge)`;
}

// Search Console runs RE2, which has no lookahead, lookbehind, backreferences or
// atomic groups. Returns the reason a pattern cannot be sent, or null when it is safe.
export function re2Problem(pattern) {
  const p = String(pattern || "");
  if (!p) return "empty pattern";
  if (/\(\?<?[=!]/.test(p)) return "lookahead or lookbehind is not supported by RE2";
  if (/\(\?>/.test(p)) return "atomic groups are not supported by RE2";
  if (/\\[1-9]|\\k</.test(p)) return "backreferences are not supported by RE2";
  if (/[*+?}]\+/.test(p)) return "possessive quantifiers are not supported by RE2";
  try { new RegExp(p); } catch (e) { return `invalid pattern: ${e.message}`; }
  return null;
}

// The cut definitions: PDF patterns (Questions, Comparison, Commercial) plus the
// profile driven Local, Service and Non-branded cuts.
export function cutDefs(host, prof) {
  const brand = brandTerms(host, prof);
  const cities = [...new Set((prof?.locations || []).flatMap((l) => l.cities || []).map((c) => c.toLowerCase()))];
  const country = prof?.locations?.[0]?.country || null;
  const cur = currencyFor(country);
  const defs = [
    { name: "Questions", regex: "^(how|what|why|when|which|can|do|does|is)\\b", mode: "include" },
    { name: "Comparison", regex: "\\b(best|top|vs|versus|compare|alternative)\\b", mode: "include" },
    { name: "Commercial", regex: commercialRegex(country), mode: "include",
      ...(cur ? { from: `currency for ${country} (main country in the business profile)` } : country ? { from: `no currency mapped for ${country}, price words only` } : {}) },
    // PDF pattern \b(near me|in [a-z]+|<city list>)\b, the city list taken from the business profile.
    { name: "Local", regex: `\\b(near me|in [a-z]+${cities.length ? "|" + cities.map(esc).join("|") : ""})\\b`, mode: "include",
      ...(cities.length ? { from: "cities in the business profile" } : {}) },
  ];
  const locWords = new Set((prof?.locations || []).flatMap((l) => [l.country, ...(l.cities || [])]).join(" ").toLowerCase().split(/\s+/));
  const usedStems = new Set();
  for (const svc of (prof?.services || []).slice(0, 10)) {
    const stem = serviceStem(svc, locWords);
    if (!stem || stem.length < 3 || usedStems.has(stem)) continue;
    usedStems.add(stem);
    defs.push({ name: `Service: ${svc}`, regex: `${esc(stem)}(e|ed|ing)?`, mode: "include", from: "services in the business profile" });
  }
  if (brand.length) defs.push({ name: "Non-branded", regex: brand.map(esc).join("|"), mode: "exclude", ...(prof?.brand_name ? { from: "brand names in the business profile" } : {}) });
  return defs;
}

function aggRows(list) {
  const imp = list.reduce((n, r) => n + r.impressions, 0);
  const withPos = list.filter((r) => r.position != null);
  const impPos = withPos.reduce((n, r) => n + r.impressions, 0);
  return {
    queries: new Set(list.map((r) => r.query)).size, impressions: imp, clicks: list.reduce((n, r) => n + r.clicks, 0),
    avg_position: impPos ? Math.round((withPos.reduce((n, r) => n + r.position * r.impressions, 0) / impPos) * 10) / 10 : null,
  };
}
function localCut(d, rows) {
  let re;
  try { re = new RegExp(d.regex, "i"); } catch { return { queries: null, impressions: null, clicks: null, avg_position: null }; }
  return aggRows(rows.filter((r) => (d.mode === "include" ? re.test(r.query) : !re.test(r.query))));
}
// Long queries where the page already sits in the top 5 but gets no clicks (AI-answer style).
// Needs position and clicks per query, so it is always computed from the pulled rows.
function longZeroCut(rows) {
  const longZero = rows.filter((r) => r.query.split(/\s+/).length >= 6 && r.position != null && r.position <= 5 && r.clicks === 0);
  return { name: "Long queries, top 5, no clicks", regex: "6+ words, position 1 to 5, 0 clicks", mode: "computed", method: "local_computed", ...aggRows(longZero) };
}

// In-memory cuts over query rows (the pulled rows, or a Search Console CSV export when
// the site has no API connection). Daily rows are not available this way (daily: null).
export function buildCuts(rows, host, prof, method = "local_fallback") {
  return [...cutDefs(host, prof).map((d) => ({ ...d, method, ...localCut(d, rows), daily: null })), { ...longZeroCut(rows), daily: null }];
}

const CUT_PAGE = 25000;
const CUT_MAX_ROWS = 100000;
// One cut through searchanalytics.query: dimension "query", the regex as a filter, paged.
async function gscCut(sc, siteUrl, range, d, country = null) {
  const filters = [{ dimension: "query", operator: d.mode === "exclude" ? "excludingRegex" : "includingRegex", expression: d.regex }, ...countryFilter(country)];
  const groups = [{ groupType: "and", filters }];
  let queries = 0, impressions = 0, clicks = 0, pw = 0, truncated = false;
  for (let startRow = 0; startRow < CUT_MAX_ROWS; startRow += CUT_PAGE) {
    const r = await sc.searchanalytics.query({ siteUrl, requestBody: { ...range, dimensions: ["query"], dimensionFilterGroups: groups, rowLimit: CUT_PAGE, startRow, dataState: "final" } });
    const batch = r.data.rows || [];
    for (const x of batch) { queries += 1; impressions += x.impressions || 0; clicks += x.clicks || 0; pw += (x.position || 0) * (x.impressions || 0); }
    if (batch.length < CUT_PAGE) break;
    // Last allowed page came back full: there may be more rows than were counted.
    if (startRow + CUT_PAGE >= CUT_MAX_ROWS) truncated = true;
  }
  // The same cut by day, so a cut can be charted over the window. Fails on its own.
  let daily = null, daily_error = null;
  try {
    const r = await sc.searchanalytics.query({ siteUrl, requestBody: { ...range, dimensions: ["date"], dimensionFilterGroups: groups, rowLimit: 500, dataState: "final" } });
    daily = (r.data.rows || []).map((x) => ({ date: x.keys[0], clicks: x.clicks || 0, impressions: x.impressions || 0, position: x.position != null ? Math.round(x.position * 10) / 10 : null }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  } catch (e) {
    daily_error = `Daily rows: ${apiError(e)}`;
  }
  return { queries, impressions, clicks, avg_position: impressions ? Math.round((pw / impressions) * 10) / 10 : null, ...(truncated ? { truncated: true } : {}), daily, ...(daily_error ? { daily_error } : {}) };
}
const apiError = (e) => String(e?.errors?.[0]?.message || e?.response?.data?.error?.message || e?.message || "request failed").slice(0, 200);

// Every cut is sent to Search Console. A rejected or unsafe pattern records its
// error on that cut and falls back to the pulled rows, never failing the pull.
export async function runCuts(sc, siteUrl, range, rows, host, prof, country = null) {
  const defs = cutDefs(host, prof);
  const out = [];
  for (let i = 0; i < defs.length; i += 5) {
    out.push(...(await Promise.all(defs.slice(i, i + 5).map(async (d) => {
      const bad = re2Problem(d.regex);
      if (!bad) {
        try { return { ...d, method: "gsc_api", ...(await gscCut(sc, siteUrl, range, d, country)) }; } catch (e) {
          return { ...d, method: "local_fallback", api_error: `Search Console rejected the cut: ${apiError(e)}`, ...localCut(d, rows), daily: null };
        }
      }
      return { ...d, method: "local_fallback", api_error: `Not sent to Search Console: ${bad}`, ...localCut(d, rows), daily: null };
    }))));
  }
  out.push({ ...longZeroCut(rows), daily: null });
  return out;
}

// Search Console sitemaps.list (works with the read only scope): per sitemap status and counts.
const numOrNull = (v) => (v == null || v === "" ? null : Number(v));
export function mapSitemaps(list) {
  return (list || []).map((s) => ({
    path: s.path || null, type: s.type || null, is_index: !!s.isSitemapsIndex,
    last_submitted: s.lastSubmitted || null, last_downloaded: s.lastDownloaded || null,
    is_pending: !!s.isPending, warnings: numOrNull(s.warnings), errors: numOrNull(s.errors),
    contents: (s.contents || []).map((c) => ({ type: c.type || null, submitted: numOrNull(c.submitted), indexed: numOrNull(c.indexed) })),
  }));
}

const ymd = (d) => d.toISOString().slice(0, 10);

// Same window split by country (top 30 by impressions) and by day. Each pull fails on its own.
// by_country stays across all countries (it is the split itself); by_date follows the target country.
async function splitPulls(sc, siteUrl, range, country = null) {
  const row = (x) => ({ clicks: x.clicks || 0, impressions: x.impressions || 0, ctr: x.ctr != null ? Math.round(x.ctr * 10000) / 10000 : null, position: x.position != null ? Math.round(x.position * 10) / 10 : null });
  const out = {};
  try {
    const r = await sc.searchanalytics.query({ siteUrl, requestBody: { ...range, dimensions: ["country"], rowLimit: 300, dataState: "final" } });
    out.by_country = (r.data.rows || []).map((x) => ({ country: x.keys[0], ...row(x) })).sort((a, b) => b.impressions - a.impressions).slice(0, 30);
    out.by_country_error = null;
  } catch (e) {
    out.by_country = null; out.by_country_error = `Country split: ${apiError(e)}`.slice(0, 300);
  }
  try {
    const r = await sc.searchanalytics.query({ siteUrl, requestBody: { ...range, dimensions: ["date"], rowLimit: 500, dataState: "final", ...(country ? { dimensionFilterGroups: [{ groupType: "and", filters: countryFilter(country) }] } : {}) } });
    out.by_date = (r.data.rows || []).map((x) => ({ date: x.keys[0], ...row(x) })).sort((a, b) => (a.date < b.date ? -1 : 1));
    out.by_date_error = null;
  } catch (e) {
    out.by_date = null; out.by_date_error = `Daily split: ${apiError(e)}`.slice(0, 300);
  }
  return out;
}

// Pull Search Console + GA4 for one site and store weekly snapshots (insert only).
export async function pullGoogle(site, conn, opts = {}) {
  const auth = authFor(conn);
  const days = gscWindowDays(opts.window_days ?? conn.gsc_window_days);
  const end = new Date(Date.now() - 3 * 86400000);
  const start = new Date(end.getTime() - (days - 1) * 86400000);
  const window = `${ymd(start)} to ${ymd(end)}`;
  const out = { gsc: null, ga4: null };

  if (conn.gsc_property) {
    const doc = { site_id: site.site_id, host: site.host, property: conn.gsc_property, window, window_days: days, created_at: null };
    try {
      const sc = google.searchconsole({ version: "v1", auth });
      // Query rows, cuts and the daily split are filtered to the site's target country.
      const prof = await getProfile(site.site_id);
      const tc = targetCountry(prof);
      doc.country = tc.code ? { name: tc.name, code: tc.code } : null;
      doc.country_note = tc.code ? null : tc.name ? `No Search Console country code for ${tc.name}, so all countries are counted.` : "No target country in the business profile, so all countries are counted.";
      const cf = countryFilter(tc.code);
      const range = { startDate: ymd(start), endDate: ymd(end) };
      const rows = [];
      for (let startRow = 0; startRow < 100000; startRow += 25000) {
        const r = await sc.searchanalytics.query({ siteUrl: conn.gsc_property, requestBody: { ...range, dimensions: ["query", "page"], rowLimit: 25000, startRow, dataState: "final", ...(cf.length ? { dimensionFilterGroups: [{ groupType: "and", filters: cf }] } : {}) } });
        const batch = r.data.rows || [];
        for (const x of batch) rows.push({ query: x.keys[0], page: x.keys[1], clicks: x.clicks || 0, impressions: x.impressions || 0, position: x.position || 0 });
        if (batch.length < 25000) break;
      }
      const byQuery = {};
      for (const r of rows) {
        const q = (byQuery[r.query] ||= { query: r.query, clicks: 0, impressions: 0, pw: 0, page: r.page, best: 0, pages: [] });
        q.clicks += r.clicks; q.impressions += r.impressions; q.pw += r.position * r.impressions;
        q.pages.push({ page: r.page, clicks: r.clicks, impressions: r.impressions, position: Math.round(r.position * 10) / 10 });
        if (r.impressions > q.best) { q.best = r.impressions; q.page = r.page; }
      }
      // pages: every URL Google showed for the query (more than one = pages competing).
      const queries = Object.values(byQuery).map((q) => ({ query: q.query, page: q.page, clicks: q.clicks, impressions: q.impressions, position: q.impressions ? Math.round((q.pw / q.impressions) * 10) / 10 : null,
        pages: q.pages.length > 1 ? q.pages.sort((a, b) => b.impressions - a.impressions).slice(0, 5) : undefined }))
        .sort((a, b) => b.impressions - a.impressions);
      const byPage = {};
      for (const r of rows) { const p = (byPage[r.page] ||= { page: r.page, clicks: 0, impressions: 0, pw: 0, queries: 0 }); p.clicks += r.clicks; p.impressions += r.impressions; p.pw += r.position * r.impressions; p.queries += 1; }
      for (const p of Object.values(byPage)) { p.position = p.impressions ? Math.round((p.pw / p.impressions) * 10) / 10 : null; delete p.pw; }
      Object.assign(doc, {
        status: "ok", error: null, row_count: rows.length,
        totals: { clicks: rows.reduce((n, r) => n + r.clicks, 0), impressions: rows.reduce((n, r) => n + r.impressions, 0), queries: queries.length },
        cuts: await runCuts(sc, conn.gsc_property, range, rows, site.host, prof, tc.code), top_queries: queries.slice(0, 2000),
        top_pages: Object.values(byPage).sort((a, b) => b.impressions - a.impressions).slice(0, 1000),
      });
      // Ghost queries: raw query x page rows for queries past page 1 (same rows, no extra API call).
      Object.assign(doc, ghostRows(rows, queries, { window_days: days, country: doc.country }));
      Object.assign(doc, await splitPulls(sc, conn.gsc_property, range, tc.code));
    } catch (e) {
      Object.assign(doc, { status: "error", error: `Search Console: ${e?.message || "request failed"}`.slice(0, 300) });
    }
    if (doc.status === "ok") {
      try {
        Object.assign(doc, await inspectUrls(google.searchconsole({ version: "v1", auth }), conn.gsc_property, site, doc.top_pages || []));
      } catch (e) {
        doc.index_error = `URL Inspection: ${e?.message || "request failed"}`.slice(0, 300);
      }
    }
    // Sitemaps list on every pull, even when the query pull failed (read only scope is enough).
    try {
      const sm = await google.searchconsole({ version: "v1", auth }).sitemaps.list({ siteUrl: conn.gsc_property });
      doc.sitemaps = mapSitemaps(sm.data.sitemap);
      doc.sitemaps_error = null;
    } catch (e) {
      doc.sitemaps = null;
      doc.sitemaps_error = `Sitemaps list: ${apiError(e)}`.slice(0, 300);
    }
    doc.created_at = new Date();
    await (await getCollection("ve_gsc_snapshots")).insertOne(doc);
    out.gsc = { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null, sitemaps: doc.sitemaps ? doc.sitemaps.length : null };
  }

  if (conn.ga4_property) {
    const doc = { site_id: site.site_id, host: site.host, property: conn.ga4_property, window, created_at: null };
    try {
      const ga = google.analyticsdata({ version: "v1beta", auth });
      const property = `properties/${conn.ga4_property}`;
      const dateRanges = [{ startDate: ymd(start), endDate: ymd(end) }];
      const lp = await ga.properties.runReport({ property, requestBody: { dateRanges, dimensions: [{ name: "landingPagePlusQueryString" }], metrics: [{ name: "sessions" }, { name: "engagedSessions" }, { name: "keyEvents" }], limit: 1000, orderBys: [{ metric: { metricName: "sessions" }, desc: true }] } });
      const src = await ga.properties.runReport({ property, requestBody: { dateRanges, dimensions: [{ name: "sessionSource" }], metrics: [{ name: "sessions" }], limit: 500 } });
      const num = (v) => Number(v || 0);
      const pages = (lp.data.rows || []).map((r) => ({ page: r.dimensionValues[0].value, sessions: num(r.metricValues[0].value), engaged: num(r.metricValues[1].value), key_events: num(r.metricValues[2].value) }));
      const sources = (src.data.rows || []).map((r) => ({ source: r.dimensionValues[0].value, sessions: num(r.metricValues[0].value) }));
      const ai = sources.filter((s) => AI_SOURCES.some((a) => s.source.toLowerCase().includes(a)));
      Object.assign(doc, {
        status: "ok", error: null, row_count: pages.length, landing_pages: pages,
        totals: { sessions: sources.reduce((n, s) => n + s.sessions, 0) },
        ai_referrals: ai, ai_note: "AI referrals undercount: many AI clicks arrive with no referrer.",
      });
      // AI referral sessions by landing page (engine measure_targets._ai_referrals reads this).
      // A failure is recorded on its own; the field stays absent so the engine keeps its note.
      Object.assign(doc, await ga4AiLandingPages(ga, property, dateRanges));
      // Web stream measurement IDs (G-...) of the property, for the Tag Manager checks. Free, analytics.readonly.
      Object.assign(doc, await ga4WebStreams(auth, conn.ga4_property));
    } catch (e) {
      Object.assign(doc, { status: "error", error: `GA4: ${e?.message || "request failed"}`.slice(0, 300) });
    }
    doc.created_at = new Date();
    await (await getCollection("ve_ga4_snapshots")).insertOne(doc);
    out.ga4 = { status: doc.status, error: doc.error || null, rows: doc.row_count ?? null };
  }
  // Resubmit sitemaps on their own when WordPress pages changed since the last submit.
  if (conn.gsc_property && canWrite(conn)) {
    try {
      const last = conn.last_sitemap_submit?.at ? new Date(conn.last_sitemap_submit.at) : null;
      const changedAt = site.last_inventory?.completed_at ? new Date(site.last_inventory.completed_at) : null;
      if (!last || (changedAt && changedAt > last)) out.sitemaps = await resubmitSitemaps(site, conn, "auto");
    } catch (e) {
      out.sitemaps = { error: String(e?.message || e).slice(0, 200) };
    }
  }
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { last_pull_at: new Date(), last_pull: out } });
  return out;
}

// GA4 sessions by landing page and source for the AI assistants in AI_SOURCES:
// { ai_landing_pages: [{ page, source, sessions }] } (page = landingPagePlusQueryString,
// as GA4 reports it). No AI sessions in the window is a real empty list. On error:
// { ai_landing_pages_error } and no ai_landing_pages field.
const AI_LP_PAGE = 10000;
const AI_LP_MAX = 50000;
export async function ga4AiLandingPages(ga, property, dateRanges) {
  try {
    const dimensionFilter = { orGroup: { expressions: AI_SOURCES.map((a) => ({ filter: { fieldName: "sessionSource", stringFilter: { matchType: "CONTAINS", value: a, caseSensitive: false } } })) } };
    const rows = [];
    let total = null;
    for (let offset = 0; offset < AI_LP_MAX; offset += AI_LP_PAGE) {
      const r = await ga.properties.runReport({ property, requestBody: { dateRanges, dimensions: [{ name: "landingPagePlusQueryString" }, { name: "sessionSource" }],
        metrics: [{ name: "sessions" }], dimensionFilter, limit: AI_LP_PAGE, offset, orderBys: [{ metric: { metricName: "sessions" }, desc: true }] } });
      const batch = r.data.rows || [];
      total = Number(r.data.rowCount ?? 0);
      rows.push(...batch);
      if (batch.length < AI_LP_PAGE || rows.length >= total) break;
    }
    // Filter again here so only the listed AI sources are kept, whatever the API returned.
    const out = rows.map((r) => ({ page: r.dimensionValues?.[0]?.value ?? null, source: r.dimensionValues?.[1]?.value ?? "", sessions: Number(r.metricValues?.[0]?.value || 0) }))
      .filter((x) => x.page && AI_SOURCES.some((a) => x.source.toLowerCase().includes(a)));
    const res = { ai_landing_pages: out, ai_landing_pages_error: null };
    if (total != null && total > rows.length) res.ai_landing_pages_truncated = { rows_stored: rows.length, rows_total: total };
    return res;
  } catch (e) {
    return { ai_landing_pages_error: `GA4 AI landing pages: ${apiError(e)}`.slice(0, 300) };
  }
}

// GA4 Admin API dataStreams.list: the web streams of the property and their
// measurement IDs. A failure is recorded on its own and never fails the GA4 pull.
export async function ga4WebStreams(auth, propertyId) {
  try {
    const r = await google.analyticsadmin({ version: "v1beta", auth }).properties.dataStreams.list({ parent: `properties/${propertyId}`, pageSize: 200 });
    const streams = (r.data.dataStreams || []).filter((d) => d.type === "WEB_DATA_STREAM" && d.webStreamData?.measurementId)
      .map((d) => ({ measurement_id: d.webStreamData.measurementId, default_uri: d.webStreamData.defaultUri || null, name: d.displayName || null }));
    return { web_streams: streams, measurement_ids: [...new Set(streams.map((x) => x.measurement_id))], web_streams_error: null };
  } catch (e) {
    return { web_streams: null, measurement_ids: null, web_streams_error: `GA4 data streams: ${apiError(e)}`.slice(0, 300) };
  }
}

// Resubmit the site's sitemaps to Search Console: the ones already in Search
// Console, or the ones the crawl found if none are there yet.
export async function resubmitSitemaps(site, conn, reason = "manual") {
  if (!canWrite(conn)) return { error: "Allow DoctorFizz to manage Search Console first (one Google click)." };
  const sc = google.searchconsole({ version: "v1", auth: authFor(conn) });
  const listed = ((await sc.sitemaps.list({ siteUrl: conn.gsc_property })).data.sitemap || []).map((x) => x.path).filter(Boolean);
  let paths = listed;
  if (!paths.length) {
    const crawl = await (await getCollection("ve_crawls")).findOne({ site_id: site.site_id, status: "ok" }, { sort: { created_at: -1 }, projection: { discovery: 1, sitemap_files: 1 } });
    // ve_crawls stores discovery lists as counts; the sitemap URLs are in sitemap_files.
    const found = Array.isArray(crawl?.sitemap_files) ? crawl.sitemap_files : Array.isArray(crawl?.discovery?.sitemaps) ? crawl.discovery.sitemaps : [];
    paths = found.map((x) => (typeof x === "string" ? x : x?.url)).filter(Boolean);
  }
  if (!paths.length) return { error: "No sitemap was found for this site (Search Console has none and the crawl found none)." };
  const results = [];
  for (const path of [...new Set(paths)].slice(0, 10)) {
    try {
      await sc.sitemaps.submit({ siteUrl: conn.gsc_property, feedpath: path });
      results.push({ path, ok: true });
    } catch (e) {
      results.push({ path, ok: false, error: String(e?.message || e).slice(0, 160) });
    }
  }
  try {
    const { getBingConn, submitBingSitemaps } = await import("@/lib/plugin/bingSite");
    const b = await getBingConn(site.site_id);
    if (b) results.push(...(await submitBingSitemaps(b, [...new Set(paths)])).map((x) => ({ ...x, engine: "bing" })));
  } catch { /* Bing is optional */ }
  const rec = { at: new Date(), reason, results };
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { last_sitemap_submit: rec } });
  return rec;
}

// Search Console URL Inspection: Google's own index verdict for each real page.
// Quota is 2,000 inspections a day per property (and 600 a minute). The current
// target URLs (latest ve_targets batch: target_url of every optimise target, i.e.
// the existing page each keyword or prompt is aimed at) go first, then the
// WordPress inventory by modified date, then the Search Console top pages.
// One pull inspects at most max(INSPECT_MAX, number of targets up to
// INSPECT_TARGET_MAX), never more than what is left of the property's daily
// quota after the inspections already recorded on its snapshots of the last
// 24 hours, and stops at the 60 s time limit. Targets not reached are listed
// in index_summary.targets_skipped so the report can say which were skipped.
export const INSPECT_MAX = 100;
export const INSPECT_TARGET_MAX = 300;
export const INSPECT_DAILY_QUOTA = 2000;
const INSPECT_TIME_MS = 60000;
const PUBLIC_TYPES = new Set(["page", "post", "product", "project", "portfolio", "service", "landing"]);
const UTILITY = /(thank-?you|cart|checkout|my-account|privacy|terms|cookie|login|wp-admin|\?)/i;

// Target URLs of the newest ve_targets batch (same reader rule as the engine's
// measure_targets.latest_targets: newest created_at, then every doc of that run).
export async function currentTargetUrls(siteId) {
  const c = await getCollection("ve_targets");
  if (!c) return [];
  const last = await c.findOne({ site_id: siteId }, { sort: { created_at: -1 }, projection: { run_id: 1 } });
  if (!last) return [];
  const docs = await c.find({ site_id: siteId, run_id: last.run_id }, { projection: { target_url: 1, page: 1 } }).toArray();
  const out = [];
  for (const d of docs) {
    const u = d.target_url || d.page?.url || null;
    if (u && /^https?:\/\//i.test(u) && !out.includes(u)) out.push(u);
  }
  return out;
}

// Inspections already spent on this property in the last 24 hours (from its own snapshots).
async function inspectionsUsed(siteUrl) {
  const c = await getCollection("ve_gsc_snapshots");
  if (!c) return 0;
  const since = new Date(Date.now() - 86400000);
  const snaps = await c.find({ property: siteUrl, created_at: { $gte: since }, index_summary: { $exists: true } }, { projection: { index_summary: 1 } }).toArray();
  return snaps.reduce((n, s) => n + (Number(s.index_summary?.inspected) || 0) + (Number(s.index_summary?.failed) || 0), 0);
}

// When each URL was last inspected on this property (newest 20 snapshots that carry
// index_status). Used to rotate targets so a pull that stops at the cap or the time
// limit does not re-inspect the same first targets every time.
async function lastInspectedAt(siteUrl) {
  const c = await getCollection("ve_gsc_snapshots");
  const at = new Map();
  if (!c) return at;
  const snaps = await c.find({ property: siteUrl, index_status: { $exists: true } }, { sort: { created_at: -1 }, limit: 20, projection: { created_at: 1, "index_status.url": 1 } }).toArray();
  for (const s of snaps) for (const r of s.index_status || []) if (r?.url && !at.has(r.url)) at.set(r.url, new Date(s.created_at).getTime() || 0);
  return at;
}

// Targets never inspected first (original order kept), then the least recently inspected.
export function rotateTargets(targets, at) {
  return targets.map((u, i) => ({ u, i, t: at.has(u) ? at.get(u) : -1 }))
    .sort((a, b) => a.t - b.t || a.i - b.i).map((x) => x.u);
}

// Order and cap the URLs to inspect. Pure, so it is tested on its own.
export function planInspection(targets, inventoryUrls, topPages, used = 0) {
  const urls = [];
  const seen = new Set();
  const add = (u, skipUtility) => { if (!u || seen.has(u) || (!skipUtility && UTILITY.test(u))) return; seen.add(u); urls.push(u); };
  targets.forEach((u) => add(u, true));
  const nTargets = urls.length;
  inventoryUrls.forEach((u) => add(u, false));
  topPages.forEach((u) => add(u, false));
  const left = Math.max(0, INSPECT_DAILY_QUOTA - used);
  const cap = Math.min(left, Math.max(INSPECT_MAX, Math.min(nTargets, INSPECT_TARGET_MAX)));
  return { urls, targets: urls.slice(0, nTargets), list: urls.slice(0, cap), quota_left: left };
}

async function inspectUrls(sc, siteUrl, site, topPages) {
  const inv = await getCollection("plugin_inventory");
  const sync = site.last_inventory?.sync_id;
  const items = sync && inv ? (await inv.find({ site_id: site.site_id, sync_id: sync }, { projection: { items: 1 } }).toArray()).flatMap((b) => b.items || []) : [];
  const invUrls = items.filter((i) => i.status === "publish" && (PUBLIC_TYPES.has(i.type) || !String(i.type || "").includes("_")))
    .sort((a, b) => String(b.modified_gmt || "").localeCompare(String(a.modified_gmt || ""))).map((i) => i.url);
  let targets = [], targetsError = null;
  try { targets = await currentTargetUrls(site.site_id); } catch (e) { targetsError = `Targets: ${e?.message || "read failed"}`.slice(0, 200); }
  if (targets.length) targets = rotateTargets(targets, await lastInspectedAt(siteUrl));
  const used = await inspectionsUsed(siteUrl);
  const plan = planInspection(targets, invUrls, topPages.map((p) => p.page), used);
  const { urls, list } = plan;
  const results = [];
  const attempted = new Set();
  const failedUrls = [];
  let failed = 0, lastError = null;
  const started = Date.now();
  for (let i = 0; i < list.length; i += 5) {
    if (Date.now() - started > INSPECT_TIME_MS) break; // keep the pull inside the request time limit
    await Promise.all(list.slice(i, i + 5).map(async (url) => {
      attempted.add(url);
      try {
        const r = await sc.urlInspection.index.inspect({ requestBody: { inspectionUrl: url, siteUrl } });
        const x = r.data.inspectionResult || {};
        const ix = x.indexStatusResult || {};
        results.push({
          url, verdict: ix.verdict || null, coverage: ix.coverageState || null, indexing_state: ix.indexingState || null,
          robots_txt: ix.robotsTxtState || null, page_fetch: ix.pageFetchState || null, last_crawl: ix.lastCrawlTime || null,
          google_canonical: ix.googleCanonical || null, user_canonical: ix.userCanonical || null, crawled_as: ix.crawledAs || null,
          in_sitemap: (ix.sitemap || []).length > 0, mobile: x.mobileUsabilityResult?.verdict || null,
          rich_results: (x.richResultsResult?.detectedItems || []).map((d) => d.richResultType).filter(Boolean),
          target: plan.targets.includes(url),
        });
      } catch (e) {
        failed += 1; lastError = e?.message || "request failed"; failedUrls.push(url);
      }
    }));
  }
  const count = (f) => results.filter(f).length;
  const tSet = new Set(plan.targets);
  return {
    index_status: results,
    index_summary: { inspected: results.length, candidates: urls.length, indexed: count((r) => r.verdict === "PASS"),
      not_indexed: count((r) => r.verdict && r.verdict !== "PASS"), failed, error: failed ? String(lastError).slice(0, 200) : null,
      targets_total: plan.targets.length, targets_inspected: count((r) => tSet.has(r.url)),
      targets_failed: failedUrls.filter((u) => tSet.has(u)),
      targets_skipped: plan.targets.filter((u) => !attempted.has(u)),
      targets_error: targetsError, quota_used_before: used, quota_left_before: plan.quota_left },
  };
}

// Shared secret between the engine (VPS) and this app, kept in Mongo so no
// new env var is needed on either side. The engine creates it on first use.
export async function engineSecretOk(given) {
  if (!given || given.length < 32) return false;
  const c = await getCollection("ve_engine_config");
  const doc = c ? await c.findOne({ _id: "engine_secret" }) : null;
  if (!doc?.value) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(doc.value));
  return a.length === b.length && (await import("crypto")).timingSafeEqual(a, b);
}
