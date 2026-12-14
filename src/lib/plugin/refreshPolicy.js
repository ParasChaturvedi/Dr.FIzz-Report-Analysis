// src/lib/plugin/refreshPolicy.js
// App wiring for the data refresh allowance (logic and storage rules in refreshCore.js).
import { getCollection } from "@/lib/cache/mongo";
import { getBudget, getGlobalBudget } from "@/lib/plugin/budget";
import { enqueueAnalyze } from "@/lib/plugin/engineJobs";
import * as core from "@/lib/plugin/refreshCore";

const col = (name) => getCollection(name);
// Set DFVE_REFRESH_REPULL=1 once the engine re-pulls paid data for refresh jobs (payload.refresh, see follow ups).
// DFVE_VPS_ENGINES: the engines the VPS browser runs (same name and format as the engine's setting), used for the
// cost estimate until this month's plan is stored; default google_aio,gemini,chatgpt,perplexity.
const deps = () => ({ getBudget, getGlobalBudget, enqueue: enqueueAnalyze, engineRepull: process.env.DFVE_REFRESH_REPULL === "1",
  vpsEngines: core.vpsEnginesFrom(process.env.DFVE_VPS_ENGINES) });

export const ALLOWANCES = core.ALLOWANCES;
export const refreshState = (site, isAdmin) => core.refreshState(col, deps(), { site, isAdmin });
export const setRefreshAllowance = (site, allowance, by) => core.setAllowance(col, { site, allowance, by });
export const requestRefresh = (site, { isAdmin, by, location_name = null }) => core.requestRefresh(col, deps(), { site, isAdmin, by, location_name });
export async function dataStamp(siteId) {
  const at = await core.lastPaidAt(col, siteId, { orJob: true });
  const next = core.nextAutoAt(await core.lastAnalyzeAt(col, siteId));
  return { data_from: at ? new Date(at).toISOString() : null, next_refresh_at: next.toISOString(), label: core.dataStampLabel(at, new Date(), next) };
}
// Admin "Run analysis now": admin_manual cost pull + audit record (REF-06).
export const adminAnalyze = (site, { by, location_name = null }) => core.adminAnalyze(col, deps(), { site, by, location_name });
// First pull of a new website (plugin connect, URL verification): a first_pull cost pull whose id goes in the job payload.
export async function enqueueFirstPull(site, opts = {}) {
  let full = site;
  if (!site.key_id && !site.linked_user_id) {
    const sc = await col("plugin_sites");
    full = (sc && (await sc.findOne({ site_id: site.site_id }, { projection: { site_id: 1, host: 1, key_id: 1, linked_user_id: 1 } }))) || site;
  }
  const pull = await core.openPluginPull(col, { site: { ...full, host: site.host || full.host }, trigger: "first_pull", by: opts.by || null });
  const r = await enqueueAnalyze(site, { ...opts, payload: { ...(opts.payload || {}), ...pull.payload } });
  await core.settlePluginPull(col, pull.pull_id, r);
  return r;
}
