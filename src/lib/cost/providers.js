// src/lib/cost/providers.js
// Ledger events for providers that report no per call cost (D8): Moz rows, ApyHub calls, RapidAPI (flat
// subscription), PageSpeed Insights (free). Units are recorded; cost stays null ("unknown (rate not set)") until the
// owner sets a contract rate in prices.js UNIT_RATES.
import { recordCostEvent } from "./events.js";
import { UNITS_PRICE_REF, unitsUsd } from "./prices.js";

export function recordUnits({ provider, part, endpoint, units, ok = true, http_status = null, error = null }) {
  const usd = unitsUsd(provider, units);
  return recordCostEvent({ part, provider, endpoint, units, real_cost_usd: usd, cost_source: "units_x_contract_rate",
    price_ref: usd == null ? null : UNITS_PRICE_REF, ok, http_status, error });
}

export function recordFree({ provider, part, endpoint, units = {}, ok = true, http_status = null }) {
  return recordCostEvent({ part, provider, endpoint, units, real_cost_usd: 0, cost_source: "free", ok, http_status });
}

export function recordUnmetered({ provider, part, endpoint, units = {}, ok = true, http_status = null, error = null }) {
  return recordCostEvent({ part, provider, endpoint, units, real_cost_usd: null, cost_source: "unmetered", ok, http_status, error });
}
