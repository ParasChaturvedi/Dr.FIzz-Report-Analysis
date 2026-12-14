// src/lib/cost/dfs.js
// DataForSEO with its real cost (REF-06). dfsFetch is a drop-in for fetch() on api.dataforseo.com: it returns the
// same Response, and records one ledger event per task with the cost DataForSEO reports (tasks[i].cost, else the
// top level json.cost for a single task) and the task id. No JSON or an HTTP failure: an event with cost null,
// "unmetered", never a guessed number.
import { recordCostEvent } from "./events.js";
import { dfsPartFor } from "./parts.js";

export const endpointOf = (url) => String(url || "").replace(/^https?:\/\/api\.dataforseo\.com\/v3\//, "").split("?")[0];

function unitsFromTask(data = {}) {
  const u = {};
  if (Array.isArray(data.keywords)) u.keywords = data.keywords.length;
  if (data.keyword) u.keywords = u.keywords || 1;
  if (Array.isArray(data.targets)) u.targets = data.targets.length;
  if (data.target) u.targets = u.targets || 1;
  if (data.limit != null) u.limit = Number(data.limit) || null;
  if (data.depth != null) u.depth = Number(data.depth) || null;
  return u;
}

function requestTasks(body) {
  try {
    const b = typeof body === "string" ? JSON.parse(body) : body;
    return Array.isArray(b) ? b : b && typeof b === "object" ? [b] : [];
  } catch { return []; }
}

const finite = (x) => (x != null && Number.isFinite(Number(x)) ? Number(x) : null);

// Record a parsed DataForSEO response. json may be null (no body / not JSON).
export async function recordDfsResponse({ endpoint, part, json, httpStatus = null, ok = true, body = null, units = null }) {
  const p = part || dfsPartFor(endpoint);
  const req = requestTasks(body);
  const tasks = Array.isArray(json?.tasks) ? json.tasks : [];
  if (!tasks.length) {
    const cost = finite(json?.cost);
    return [await recordCostEvent({ part: p, provider: "dataforseo", endpoint, units: { ...(units || {}), ...(req[0] ? unitsFromTask(req[0]) : {}) },
      real_cost_usd: cost, cost_source: cost == null ? "unmetered" : "provider_reported",
      ok: ok && !!json, http_status: httpStatus, error: !json ? "no_json" : json?.status_code && json.status_code !== 20000 ? `dfs_${json.status_code}` : null })];
  }
  const top = finite(json?.cost);
  const out = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i] || {};
    let cost = finite(t.cost);
    if (cost == null && tasks.length === 1) cost = top;
    const r0 = Array.isArray(t.result) ? t.result[0] : null;
    const u = { ...(units || {}), ...unitsFromTask(t.data || req[i] || {}) };
    if (r0 && r0.items_count != null) u.items_returned = Number(r0.items_count) || 0;
    out.push(await recordCostEvent({
      part: p, provider: "dataforseo", endpoint, units: u, provider_request_id: t.id || null,
      real_cost_usd: cost, cost_source: cost == null ? "unmetered" : "provider_reported",
      ok: ok && (t.status_code == null || t.status_code === 20000), http_status: httpStatus,
      error: t.status_code && t.status_code !== 20000 ? `dfs_${t.status_code}` : null,
    }));
  }
  return out;
}

// fetch() for DataForSEO with the cost recorded. opts: { part, units }.
export async function dfsFetch(url, init = {}, opts = {}) {
  const endpoint = endpointOf(url);
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    await recordDfsResponse({ endpoint, part: opts.part, json: null, httpStatus: 0, ok: false, body: init?.body, units: opts.units });
    throw e;
  }
  let json = null;
  try { json = await res.clone().json(); } catch { json = null; }
  await recordDfsResponse({ endpoint, part: opts.part, json, httpStatus: res.status, ok: res.ok, body: init?.body, units: opts.units });
  return res;
}
