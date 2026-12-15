// src/lib/plugin/refreshPolicy.js
// App wiring for the data refresh allowance (logic and storage rules in refreshCore.js).
import { getCollection } from "@/lib/cache/mongo";
import { getBudget, getGlobalBudget } from "@/lib/plugin/budget";
import { enqueueAnalyze } from "@/lib/plugin/engineJobs";
import * as core from "@/lib/plugin/refreshCore";
import { col as creditCol, core as credits, reserveForSite } from "@/lib/credits/index";

const col = (name) => getCollection(name);
// Set DFVE_REFRESH_REPULL=1 once the engine re-pulls paid data for refresh jobs (payload.refresh, see follow ups).
// DFVE_VPS_ENGINES: the engines the VPS browser runs (same name and format as the engine's setting), used for the
// cost estimate until this month's plan is stored; default google_aio,gemini,chatgpt,perplexity.
const deps = () => ({ getBudget, getGlobalBudget, enqueue: enqueueAnalyze, engineRepull: process.env.DFVE_REFRESH_REPULL === "1",
  vpsEngines: core.vpsEnginesFrom(process.env.DFVE_VPS_ENGINES),
  // client credits: a refresh holds plugin_refresh credits until the engine job ends (admin runs free by default)
  reserveCredits: (site, { isAdmin, by }) => reserveForSite(site, "plugin_refresh", { isAdmin, by }),
  releaseCredits: (holdId, reason) => credits.release(creditCol, holdId, { reason }),
  attachCreditJob: (holdId, jobId) => credits.attachJob(creditCol, holdId, jobId) });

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
  // client credits: the first pull holds plugin_first_pull credits (engine settles or releases with the job).
  const credit = await reserveForSite(full, "plugin_first_pull", { by: opts.by || null });
  if (!credit.ok) return { error: credit.error, credits: credit.code, status: 402 };
  const pull = await core.openPluginPull(col, { site: { ...full, host: site.host || full.host }, trigger: "first_pull", by: opts.by || null });
  let r;
  try { r = await enqueueAnalyze(site, { ...opts, payload: { ...(opts.payload || {}), ...pull.payload, ...(credit.hold_id ? { credit_hold_id: credit.hold_id } : {}) } }); }
  catch (e) { await credits.release(creditCol, credit.hold_id, { reason: "enqueue error" }); throw e; }
  await core.settlePluginPull(col, pull.pull_id, r);
  if (credit.hold_id) {
    if (r?.ok && !r.already) await credits.attachJob(creditCol, credit.hold_id, r.job_id);
    else await credits.release(creditCol, credit.hold_id, { reason: r?.already ? "already running" : "not queued" });
  }
  return r;
}
