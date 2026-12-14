// src/lib/cost/anthropic.js
// One Claude call into the ledger (D9): provider usage tokens (input, output, cache write, cache read, web search
// requests) x the published price card, labelled "token usage x price". The tokens are stored so the event can be
// priced again later. A model that is not on the card: cost null ("unknown"), never another model's price.
import { recordCostEvent } from "./events.js";
import { ANTHROPIC_PRICE_REF, claudeTokens, claudeUsd } from "./prices.js";

export async function recordClaudeUsage(msg, model, part, { endpoint = "messages", ok = true } = {}) {
  const usage = msg?.usage || null;
  const t = claudeTokens(usage);
  const usd = claudeUsd(model, usage);
  if (usd == null) console.warn(`[cost] no price for Claude model ${model || "unknown"}: recorded as unknown`);
  return recordCostEvent({
    part, provider: "anthropic", endpoint: `${endpoint}:${model || "unknown"}`,
    units: { tokens: { input: t.input, output: t.output, cache_write: t.cache_write, cache_read: t.cache_read },
      web_search_requests: t.web_search_requests, ...(t.web_fetch_requests ? { web_fetch_requests: t.web_fetch_requests } : {}), model: model || null },
    provider_request_id: msg?.id || null,
    real_cost_usd: usd, cost_source: usd == null ? "unmetered" : "token_usage_x_price",
    price_ref: usd == null ? null : ANTHROPIC_PRICE_REF, ok, http_status: 200,
  });
}
