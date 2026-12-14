// src/lib/cost/clientSafe.js
// What a client may see (REF-05, REF-06): never a cost, a cost limit, an estimate or the refresh cadence.
// Applied to every client payload of the plugin dashboard, the job status and the refresh routes.

// Keys removed wherever they appear in a client payload.
const COST_KEYS = new Set([
  "cost", "costs", "cost_usd", "usd", "estimate", "estimate_usd", "estimates", "limits", "budget", "budgets",
  "spent_usd", "cap_usd", "cost_cap_usd", "total_usd", "internal", "allowance", "allowances", "allowance_updated_by",
  "allowance_updated_at", "allowance_source", "cadence", "refresh_permission", "last_refresh_role", "engine_repull",
  "history", "prices", "by_allowance", "claude_cycle_usd", "inr",
]);
const MONEY = /(\$\s?\d|USD\s?\d|\bUSD\b|\d\s?USD|cost limit|monthly limit|spend\b)/i;

// Text that mentions money or a spend limit is replaced by a neutral line.
export function safeText(s, fallback = "Paid data is paused for now. DoctorFizz has been told.") {
  if (typeof s !== "string") return s;
  return MONEY.test(s) ? fallback : s;
}

// Deep copy without cost keys; strings that mention money are replaced.
export function stripCosts(x, depth = 0) {
  if (depth > 12 || x == null) return x;
  if (Array.isArray(x)) return x.map((v) => stripCosts(v, depth + 1)).filter((v) => !(typeof v === "string" && v === "\u0000"));
  if (x instanceof Date) return x;
  if (typeof x === "object") {
    if (typeof x.toHexString === "function") return x;
    const out = {};
    for (const [k, v] of Object.entries(x)) {
      if (COST_KEYS.has(k)) continue;
      out[k] = typeof v === "string" ? safeText(v) : stripCosts(v, depth + 1);
    }
    return out;
  }
  return typeof x === "string" ? safeText(x) : x;
}

// A job result (engine analyze/geo) as a client may see it: no refresh estimate, no DataForSEO cost, no internal
// block, notes with money taken out.
export function clientJobResult(result) {
  if (!result || typeof result !== "object") return result ?? null;
  const r = stripCosts(result);
  if (Array.isArray(result.notes)) r.notes = result.notes.filter((n) => typeof n !== "string" || !MONEY.test(n));
  return r;
}

export function clientJob(job) {
  if (!job || typeof job !== "object") return job ?? null;
  return { ...job, result: clientJobResult(job.result), error: safeText(job.error) };
}

// refreshState for a client: only these fields.
export function clientRefresh(r) {
  if (!r || typeof r !== "object") return r ?? null;
  return { data_from: r.data_from ?? null, label: r.label ?? null, can_refresh: !!r.can_refresh, next_allowed_at: r.next_allowed_at ?? null,
    next_auto_at: r.next_auto_at ?? null, blocked_reason: safeText(r.blocked_reason ?? null), running: !!r.running };
}

// System notes and errors anywhere in a dashboard (keys note, notes, *_note, error, *_errors). The engine stores
// some of them on its own documents (keyword set notes, LLM mention notes, capped snapshot errors written before
// REF-06), so a note that names money or a spend limit is replaced. Site content (items, prompts, recommendations)
// is not touched: only these system text fields.
const NOTE_KEY = /^(note|notes|error|errors)$|_note$|_notes$|_errors?$/;
const MONEY_NOTE = "This step was skipped for now. The current data stays.";
function scrubNotes(x, depth = 0) {
  if (depth > 14 || x == null || typeof x !== "object" || x instanceof Date || typeof x.toHexString === "function") return x;
  if (Array.isArray(x)) return x.map((v) => scrubNotes(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(x)) {
    if (NOTE_KEY.test(k)) {
      if (typeof v === "string") { out[k] = safeText(v, MONEY_NOTE); continue; }
      if (Array.isArray(v)) { out[k] = v.filter((n) => typeof n !== "string" || !MONEY.test(n)).map((n) => scrubNotes(n, depth + 1)); continue; }
    }
    out[k] = scrubNotes(v, depth + 1);
  }
  return out;
}

// The plugin dashboard for a client (WordPress or app).
export function clientDashboard(data) {
  if (!data || typeof data !== "object") return data;
  const { limits, ...rest } = data;
  void limits;
  const out = scrubNotes(rest);
  if (out.engine?.job) out.engine = { ...out.engine, job: clientJob(out.engine.job) };
  if (out.sources && typeof out.sources === "object") {
    out.sources = Object.fromEntries(Object.entries(out.sources).map(([k, v]) => [k, v && typeof v === "object" ? { ...v, note: safeText(v.note) } : v]));
  }
  if (out.refresh) out.refresh = clientRefresh(out.refresh);
  if (out.paid_data && typeof out.paid_data === "object") {
    // The fixed "once a month" wording is wrong for users with a faster cadence; the data date says it instead.
    out.paid_data = { ...out.paid_data, policy: "Paid data (keyword data, AI answer checks, LLM mentions, written summaries and suggested text) is stored and reused until the next refresh. The crawl, rule checks, Search Console, GA4, Bing and rank checks run every week." };
  }
  return out;
}

// Skipped parts for a client: names only.
export const clientSkipped = (skipped) => (Array.isArray(skipped) ? skipped.map((s) => ({ key: s.key, label: s.label })) : []);

// A stored report as a client may see it (REF-06): reports generated before the ledger carry metrics.cost; it is
// removed at read time (the stored document is not changed).
export function stripReportCost(data) {
  if (!data || typeof data !== "object" || !data.metrics || typeof data.metrics !== "object" || !("cost" in data.metrics)) return data;
  const { cost, ...metrics } = data.metrics;
  void cost;
  return { ...data, metrics };
}
