// src/lib/plugin/refreshPolicy.js
// App wiring for the data refresh allowance (logic and storage rules in refreshCore.js).
import { getCollection } from "@/lib/cache/mongo";
import { getBudget, getGlobalBudget } from "@/lib/plugin/budget";
import { enqueueAnalyze } from "@/lib/plugin/engineJobs";
import * as core from "@/lib/plugin/refreshCore";

const col = (name) => getCollection(name);
// Set DFVE_REFRESH_REPULL=1 once the engine re-pulls paid data for refresh jobs (payload.refresh, see follow ups).
const deps = () => ({ getBudget, getGlobalBudget, enqueue: enqueueAnalyze, engineRepull: process.env.DFVE_REFRESH_REPULL === "1" });

export const ALLOWANCES = core.ALLOWANCES;
export const refreshState = (site, isAdmin) => core.refreshState(col, deps(), { site, isAdmin });
export const setRefreshAllowance = (site, allowance, by) => core.setAllowance(col, { site, allowance, by });
export const requestRefresh = (site, { isAdmin, by, location_name = null }) => core.requestRefresh(col, deps(), { site, isAdmin, by, location_name });
export async function dataStamp(siteId) {
  const at = await core.lastPaidAt(col, siteId, { orJob: true });
  const next = core.nextAutoAt(await core.lastAnalyzeAt(col, siteId));
  return { data_from: at ? new Date(at).toISOString() : null, next_refresh_at: next.toISOString(), label: core.dataStampLabel(at, new Date(), next) };
}
