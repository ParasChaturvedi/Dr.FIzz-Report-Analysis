// src/lib/claude/client.js
// Drop-in replacement for src/lib/perplexity/client.js
// Uses the official Anthropic SDK (@anthropic-ai/sdk)

import Anthropic from "@anthropic-ai/sdk";
import { readFileSync } from "fs";
import { resolve } from "path";
import { logUsage, claudeCostUSD } from "../cache/usage.js";
import { recordClaudeUsage } from "../cost/anthropic.js";
import { claudePart } from "../cost/parts.js";
import { withClaudeBudget } from "../cost/claudeCap.js";

// Turbopack (Next.js 15+/16+) sometimes skips .env.local for server Route Handlers.
// This reads it directly as a fallback, setting only vars not already in process.env.
(function loadEnvLocalFallback() {
  if (process.env.ANTHROPIC_API_KEY) return; // already loaded — skip
  try {
    const raw = readFileSync(resolve(process.cwd(), ".env.local"), "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key && !process.env[key]) process.env[key] = val;
    }
  } catch (_) {
    // Silent fail — if .env.local doesn't exist, rely on actual process.env
  }
})();

function mustEnv(name) {
  const v = String(process.env[name] || "").trim();
  if (!v) throw new Error(`Server configuration error: ${name} is missing. Please restart the server.`);
  return v;
}

/**
 * Separate system messages from the messages array.
 * Perplexity accepts role:"system" inside the messages array.
 * Claude API requires a separate top-level `system` parameter.
 *
 * Returns { systemPrompt: string, userMessages: array }
 */
function separateSystemMessages(messages) {
  const systemParts = [];
  const userMessages = [];

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (msg.role === "system") {
      const text = String(msg.content || "").trim();
      if (text) systemParts.push({ text, cache: msg.cache });
    } else {
      userMessages.push(msg);
    }
  }

  return {
    systemPrompt: systemParts.map((p) => p.text).join("\n\n"),
    systemParts,
    userMessages,
  };
}

/**
 * The top-level `system` blocks with prompt caching only where it can pay off.
 * - A system message may say { role: "system", content, cache: true|false }. When any message says so, each system
 *   message is its own block and cache_control goes on the last block marked cache: true, so a large stable prefix
 *   is cached and a per-request tail after it is not (the tail would make every cache entry single-use).
 * - Otherwise the system messages are one block, cached unless the caller passed cacheSystem: false (a one-shot
 *   prompt that embeds per-request data: a cache write costs 1.25x input and would never be read).
 * Below the model's minimum cacheable length the API ignores cache_control at no cost.
 */
export function systemBlocks(systemParts, cacheSystem = true) {
  if (!systemParts.length) return null;
  const explicit = systemParts.some((p) => p.cache === true || p.cache === false);
  if (!explicit) {
    return [{ type: "text", text: systemParts.map((p) => p.text).join("\n\n"), ...(cacheSystem !== false ? { cache_control: { type: "ephemeral" } } : {}) }];
  }
  let last = -1;
  systemParts.forEach((p, i) => { if (p.cache === true) last = i; });
  return systemParts.map((p, i) => ({ type: "text", text: p.text, ...(i === last && cacheSystem !== false ? { cache_control: { type: "ephemeral" } } : {}) }));
}

/**
 * claudeChat — drop-in replacement for perplexityChat.
 *
 * Accepts the same parameters as perplexityChat:
 *   { messages, response_format, temperature, max_tokens, timeoutMs }
 *
 * NOTE: response_format is accepted for backwards-compatibility but is NOT
 * sent to the Claude API as output_config. Instead, Claude returns JSON based
 * on the system prompt instructions ("Return ONLY valid JSON matching the schema"),
 * and the caller parses with extractJsonObjectLoose. This avoids ALL schema
 * validation 400 errors from Claude's strict output_config requirements.
 *
 * Key differences handled internally:
 * - System messages extracted from messages array into `system` param
 * - temperature is excluded for Opus 4.7 (causes 400)
 * - Prompt caching added on system prompts for cost savings
 * - Returns same shape: { raw, content, model }
 */
export async function claudeChat({
  messages,
  response_format, // kept for API compat — NOT forwarded to Claude API
  temperature = 0.2,
  max_tokens = 1100,
  timeoutMs = 30000,
  model: modelOverride,
  meta = {}, // { domain, api, label } — for per-report cost tracking (optional)
  cacheSystem = true, // false: one-shot system prompt with per-request data, see systemBlocks
} = {}) {
  const apiKey = mustEnv("ANTHROPIC_API_KEY");

  // Default model: claude-sonnet-4-6 for pipeline (cost-efficient)
  // Override via env CLAUDE_MODEL
  const model = modelOverride || process.env.CLAUDE_MODEL || "claude-sonnet-4-6";

  const client = new Anthropic({
    apiKey,
    timeout: timeoutMs,
  });

  // Separate system from user/assistant messages
  const { systemParts, userMessages } = separateSystemMessages(messages);
  const system = systemBlocks(systemParts, cacheSystem);

  // Opus models (4.7, 4.8, …) do NOT support temperature (400 error) and use
  // adaptive thinking instead. Only Sonnet/Haiku take temperature.
  const isOpus = model.includes("opus");

  const requestParams = {
    model,
    max_tokens: Math.max(max_tokens, 1024),
    messages: userMessages,
    // Prompt caching on the stable system prompt (systemBlocks decides where it pays off)
    ...(system ? { system } : {}),
    // Only include temperature for non-Opus models (Opus 4.7/4.8 reject it)
    ...(!isOpus ? { temperature } : {}),
    // Adaptive thinking for any Opus model
    ...(isOpus ? { thinking: { type: "adaptive" } } : {}),
  };

  try {
    // Monthly Claude limit (claudeCap.js): reserve the worst case first; a refused call throws ClaudeCapError
    // ("AI write-up paused: monthly AI budget reached") before anything is sent or paid.
    const response = await withClaudeBudget({ model, params: requestParams, meta }, () => client.messages.create(requestParams));

    // Extract text content from the response
    const content = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");

    // REF-06 ledger: real usage tokens (cache write/read and web search included) x the price card, under the
    // request's cost scope. usage_log below is the legacy estimate view, kept one release (dual write).
    await recordClaudeUsage(response, response?.model || model, claudePart(meta));
    try {
      const u = response?.usage || {};
      await logUsage({ domain: meta.domain, api: meta.api || "claude", kind: "claude", endpoint: meta.label || "", model, inTok: u.input_tokens, outTok: u.output_tokens, costUSD: claudeCostUSD(model, u.input_tokens, u.output_tokens) });
    } catch {}
    return { raw: response, content, model };
  } catch (err) {
    if (err?.code === "CLAUDE_CAP_REACHED") throw err; // honest "paused" message, kept as is for the callers
    // Friendly error messages matching the original perplexity client's style
    const status = err?.status || err?.statusCode;
    const message = err?.message || String(err);

    if (status === 401) {
      throw new Error(
        `Claude API error (401): Invalid or missing API key. Check ANTHROPIC_API_KEY. [${message}]`
      );
    }
    if (status === 403) {
      throw new Error(
        `Claude API error (403): Access forbidden. The key may not have access to this model. [${message}]`
      );
    }
    if (status === 429) {
      throw new Error(
        `Claude API rate limit (429): Too many requests. [${message}]`
      );
    }
    if (status === 400) {
      throw new Error(
        `Claude API bad request (400): ${message}`
      );
    }

    throw new Error(`Claude API error: ${message}`);
  }
}

/**
 * claudeChatStream — streaming variant for long responses (deep analysis, PDF content).
 * Uses Opus 4.7 with adaptive thinking.
 * Returns the final complete message after streaming completes.
 */
export async function claudeChatStream({
  messages,
  max_tokens = 4000,
  timeoutMs = 120000,
  model: modelOverride,
  onText,
  meta = {}, // { domain, api, label } — for per-report cost tracking (optional)
  cacheSystem = true, // false: one-shot system prompt with per-request data, see systemBlocks
} = {}) {
  const apiKey = mustEnv("ANTHROPIC_API_KEY");
  // Default to Sonnet 4.6 — fast + accurate, no forced thinking → no 504s on long
  // report streams. Callers can override (e.g. Opus) explicitly. (Was opus-4-7, which
  // forced adaptive thinking and was the slow path.)
  const model = modelOverride || process.env.CLAUDE_MODEL || "claude-sonnet-4-6";

  const client = new Anthropic({
    apiKey,
    timeout: timeoutMs,
  });

  const { systemParts, userMessages } = separateSystemMessages(messages);
  const system = systemBlocks(systemParts, cacheSystem);

  const isOpus = model.includes("opus");

  const streamParams = {
    model,
    max_tokens: Math.max(max_tokens, 2048),
    ...(isOpus ? { thinking: { type: "adaptive" } } : {}),
    messages: userMessages,
    ...(system ? { system } : {}),
  };

  // Monthly Claude limit (claudeCap.js): reserve the worst case before the stream opens, record the real charge after.
  const finalMessage = await withClaudeBudget({ model, params: streamParams, meta }, async () => {
    const stream = await client.messages.stream(streamParams);
    // Stream text events to caller if callback provided
    if (onText) {
      stream.on("text", onText);
    }
    return stream.finalMessage();
  });

  const content = finalMessage.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  await recordClaudeUsage(finalMessage, finalMessage?.model || model, claudePart(meta));
  try {
    const u = finalMessage?.usage || {};
    await logUsage({ domain: meta.domain, api: meta.api || "claude", kind: "claude", endpoint: meta.label || "", model, inTok: u.input_tokens, outTok: u.output_tokens, costUSD: claudeCostUSD(model, u.input_tokens, u.output_tokens) });
  } catch {}
  return { raw: finalMessage, content, model };
}
