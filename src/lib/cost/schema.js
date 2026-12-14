// src/lib/cost/schema.js
// Shared shape of the cost ledger (REF-06), the same as the engine's (engine/dfve/cost_events.py):
//   ve_cost_events  one document per paid provider call
//   ve_cost_pulls   one document per pull (first pull, refresh, scheduled cycle, rerun, admin run, system)
// Pure module: no database imports, so refreshCore.js and the tests can use it.
import { randomUUID } from "node:crypto";
import { normStage } from "./stages.js";

export const EVENTS = "ve_cost_events";
export const PULLS = "ve_cost_pulls";
export const PRODUCTS = ["plugin", "report"];
export const TRIGGERS = ["first_pull", "refresh", "scheduled", "rerun", "admin_manual", "system"];
export const PROVIDERS = ["dataforseo", "anthropic", "moz", "google_psi", "apyhub", "rapidapi", "proxy"];
export const COST_SOURCES = ["provider_reported", "token_usage_x_price", "units_x_contract_rate", "bytes_x_rate", "free", "unmetered"];
export const EXACT_SOURCES = new Set(["provider_reported", "token_usage_x_price", "free"]);
export const OPEN_PULL_MS = 3 * 3600 * 1000; // a report pull takes new calls for 3 hours

export const COST_SOURCE_LABELS = {
  provider_reported: "provider reported",
  token_usage_x_price: "token usage x price",
  units_x_contract_rate: "units x contract rate",
  bytes_x_rate: "bytes x rate",
  free: "free",
  unmetered: "unmetered",
};

export const bareHost = (h) => String(h || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split("?")[0].replace(/:\d+$/, "").replace(/^www\./, "") || null;
export const newPullId = () => randomUUID();
// Same id as the engine's system_scope: sys:<host or ->:<YYYY-MM-DD in IST>.
export const systemPullId = (host, now = new Date()) => `sys:${bareHost(host) || "-"}:${new Date(new Date(now).getTime() + 330 * 60000).toISOString().slice(0, 10)}`;
// Field names in by_part / by_provider must not hold dots or start with "$".
export const keySafe = (s) => String(s || "unknown").replace(/[.$]/g, "_").slice(0, 80);

// New pull document. user: { id, email } | null.
export function pullDoc({ pull_id, product, trigger, user = null, site_id = null, host = null, report_id = null, refresh_id = null, job_ids = [], refresh = false, extra = {}, now = new Date() }) {
  return {
    _id: pull_id || newPullId(),
    product: PRODUCTS.includes(product) ? product : "report",
    trigger: TRIGGERS.includes(trigger) ? trigger : "system",
    user_id: user?.id ? String(user.id) : null,
    user_email: user?.email ? String(user.email).toLowerCase() : null,
    site_id: site_id || null, host: bareHost(host),
    report_id: report_id || null, refresh_id: refresh_id || null, job_ids: (job_ids || []).filter(Boolean).map(String),
    refresh: !!refresh,
    started_at: now, last_event_at: null, closed_at: null, status: "open",
    total_usd: 0, unknown_cost_events: 0, inexact_usd: 0, events: 0,
    by_provider: {}, by_part: {}, cached_parts: [],
    ...extra,
  };
}

// One ledger row. scope: the cost scope (context.js); e: what the call reported.
export function eventDoc(scope, e, now = new Date()) {
  const cost = e.real_cost_usd == null || !Number.isFinite(Number(e.real_cost_usd)) ? null : Math.round(Number(e.real_cost_usd) * 1e6) / 1e6;
  const source = COST_SOURCES.includes(e.cost_source) ? e.cost_source : cost == null ? "unmetered" : "provider_reported";
  const doc = {
    pull_id: scope.pull_id, product: scope.product || "report", trigger: scope.trigger || "system",
    user_id: scope.user_id || null, user_email: scope.user_email || null,
    site_id: scope.site_id || null, host: bareHost(e.host || scope.host),
    report_id: scope.report_id || null, refresh_id: scope.refresh_id || null, job_id: e.job_id || scope.job_id || null,
    // REF-06c: the report stage (onboarding step 1..6 or a report stage); null outside a report run.
    stage: normStage(e.stage) || normStage(scope.stage) || null,
    part: keySafe(e.part || "unknown"), provider: PROVIDERS.includes(e.provider) ? e.provider : "unknown",
    endpoint: String(e.endpoint || "").slice(0, 200),
    units: e.units && typeof e.units === "object" ? e.units : {},
    real_cost_usd: cost, cost_source: source,
    exact: cost != null && EXACT_SOURCES.has(source),
    price_ref: e.price_ref || null,
    ok: e.ok !== false, http_status: e.http_status ?? null, error: e.error ? String(e.error).slice(0, 80) : null,
    at: now, backfilled: false, origin: "app",
  };
  if (e.provider_request_id) doc.provider_request_id = String(e.provider_request_id);
  return doc;
}

// $inc / $set for the pull a new event belongs to.
export function pullIncFor(ev) {
  const p = keySafe(ev.provider), part = keySafe(ev.part);
  const usd = ev.real_cost_usd ?? 0;
  const inc = {
    total_usd: usd, events: 1,
    unknown_cost_events: ev.real_cost_usd == null ? 1 : 0,
    inexact_usd: ev.real_cost_usd != null && !ev.exact ? usd : 0,
    [`by_provider.${p}.usd`]: usd, [`by_provider.${p}.calls`]: 1,
    [`by_part.${part}.usd`]: usd, [`by_part.${part}.calls`]: 1,
    [`by_part.${part}.unknown_calls`]: ev.real_cost_usd == null ? 1 : 0, // same field as engine/dfve/cost_events.py
  };
  if (ev.stage) {
    const st = keySafe(ev.stage);
    inc[`by_stage.${st}.usd`] = usd;
    inc[`by_stage.${st}.calls`] = 1;
    inc[`by_stage.${st}.unknown_calls`] = ev.real_cost_usd == null ? 1 : 0;
  }
  return inc;
}
