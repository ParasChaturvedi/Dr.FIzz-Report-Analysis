// src/lib/cost/prices.js
// Rate cards for paid calls whose provider does not report a $ figure per call (REF-06, owner decisions D8, D9).
//
// Anthropic (D9): cost = the usage tokens the API returns (input, output, cache write, cache read) plus server tool
// requests (web search), times the published first party list price. Labelled "token usage x price". A model that is
// not on this card is recorded with cost null ("unknown"), never priced at another model's rate.
// The engine's shared table engine/dfve/prices/anthropic.json is the source: the models it lists, the server tool
// rates and its version must match this card exactly (scripts/test-cost-ledger.mjs reads the JSON and fails on
// drift). The engine folder is not uploaded to Vercel (.vercelignore), so the app build cannot import that JSON and
// keeps this copy; the extra models below are app only (models the report routes may call).
// USD per million tokens. cache_write is the 5 minute rate (the app only writes ephemeral cache entries without ttl).
export const ANTHROPIC_PRICE_REF = "anthropic-2026-12-10"; // = engine/dfve/prices/anthropic.json "version"
export const ANTHROPIC_PRICES = {
  "claude-opus-5-5": { input: 4.0, output: 20.0, cache_write: 5.0, cache_read: 0.20 },
  "claude-haiku-5-5": { input: 0.10, output: 0.50, cache_write: 0.125, cache_read: 0.01,
    long: { over_tokens: 100000, input: 0.50, output: 2.50, cache_write: 0.625, cache_read: 0.05 } },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cache_write: 2.5, cache_read: 0.10 },
  "claude-opus-5": { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.50 },
  "claude-opus-4-8": { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.50 },
  "claude-opus-4-7": { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.50 },
  "claude-opus-4-6": { input: 5.0, output: 25.0, cache_write: 6.25, cache_read: 0.50 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cache_write: 3.75, cache_read: 0.30 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cache_write: 1.25, cache_read: 0.10 },
};
// Server tools, USD per request (web search $10 per 1,000; web fetch has no per request fee).
export const ANTHROPIC_SERVER_TOOL_USD = { web_search_requests: 0.01, web_fetch_requests: 0, code_execution_requests: 0 };

// Per unit contract rates (D8) for providers that bill by plan, not per call. EMPTY until the owner supplies the
// contract numbers (engine/dfve/prices/units.json has every usd_per_unit null; the test keeps both in step): until
// then the units are recorded and the cost shows as "unknown (rate not set)", never a guess.
//   moz:    USD per row (url_metrics: 1 row per target; linking_root_domains: rows returned)
//   apyhub: USD per atom / call
//   proxy:  USD per GB (residential proxy bandwidth)
export const UNITS_PRICE_REF = "units-unset";
export const UNIT_RATES = {
  // moz: { usd_per_row: null }, apyhub: { usd_per_call: null }, proxy: { usd_per_gb: null },
};

// Strip a date suffix ("claude-sonnet-4-6-20260101") so a dated id prices like its family.
export function modelKey(model) {
  const m = String(model || "").trim().toLowerCase();
  if (ANTHROPIC_PRICES[m]) return m;
  const base = m.replace(/-\d{8}$/, "").replace(/@.*$/, "");
  return ANTHROPIC_PRICES[base] ? base : null;
}

const n = (x) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : 0);

// Tokens of one call, as the API reports them.
export function claudeTokens(usage) {
  const u = usage || {};
  const stu = u.server_tool_use || {};
  return {
    input: n(u.input_tokens), output: n(u.output_tokens),
    cache_write: n(u.cache_creation_input_tokens), cache_read: n(u.cache_read_input_tokens),
    web_search_requests: n(stu.web_search_requests), web_fetch_requests: n(stu.web_fetch_requests),
  };
}

// USD of one call, or null when the model is not on the card (or usage is missing).
export function claudeUsd(model, usage) {
  if (!usage) return null;
  const key = modelKey(model);
  if (!key) return null;
  const p = ANTHROPIC_PRICES[key];
  const t = claudeTokens(usage);
  const c = p.long && t.input + t.cache_write + t.cache_read > p.long.over_tokens ? p.long : p;
  let usd = (t.input * c.input + t.output * c.output + t.cache_write * c.cache_write + t.cache_read * c.cache_read) / 1e6;
  usd += t.web_search_requests * ANTHROPIC_SERVER_TOOL_USD.web_search_requests + t.web_fetch_requests * ANTHROPIC_SERVER_TOOL_USD.web_fetch_requests;
  return Math.round(usd * 1e6) / 1e6;
}

// USD for units on a contract rate, or null when no rate is set (D8).
export function unitsUsd(provider, units) {
  const r = UNIT_RATES[provider];
  if (!r) return null;
  if (provider === "moz" && r.usd_per_row != null && units?.rows != null) return Math.round(units.rows * r.usd_per_row * 1e6) / 1e6;
  if (provider === "apyhub" && r.usd_per_call != null) return Math.round((units?.calls || 1) * r.usd_per_call * 1e6) / 1e6;
  if (provider === "proxy" && r.usd_per_gb != null && units?.bytes != null) return Math.round((units.bytes / 1e9) * r.usd_per_gb * 1e6) / 1e6;
  return null;
}
