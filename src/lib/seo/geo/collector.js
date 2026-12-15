// src/lib/seo/geo/collector.js
// ─────────────────────────────────────────────────────────────────────────────
// GEO RAW-SIGNAL COLLECTOR
// Drives the AI engines (via Playwright + Browserless) and produces the
// `aiResponses` shape that the PROPRIETARY logic (buildShareOfVoice /
// buildCitationAnalysis in doctor-fizz-logic.js) turns into SoV + Citation
// intelligence. The engines are RAW SIGNAL only — all analysis lives in the logic.
//
// Two modes:
//   • mode:"mock"  → synthetic responses, no browser. Fully testable NOW.
//   • mode:"live"  → connects Playwright to Browserless (the app is serverless,
//                    so the browser is HOSTED on Browserless) and asks each engine.
//                    Needs a logged-in session (storageState) per engine.
//
// Output shape (feed straight into buildGeoVisibility({ aiResponses })):
//   { brandSet, client, clientDomain, competitorDomains, prompts, responses[], errors[] }
//   responses[i] = { engine, prompt, answerText?, brandsMentioned?, leadBrand?, citations?[] }
// ─────────────────────────────────────────────────────────────────────────────

import { buildMarketplacePrompts, MARKETPLACES } from "./marketplace-intelligence.js";
import {
  ENGINE_SPECS, inPageExpression, finalizeExtraction, isGoogleGoto,
  sourcesPanelExpression, privacyExpression, sourceChipsExpression, chipPopoverExpression, geoTargetFor, withGeoParams, privateModeVerdict, resolveLoggedIn,
} from "./extractors.js";
import { currentScope } from "../../cost/context.js";

// REF-06: inside a cost scope (the report GEO worker opens one per geo_run), paid usage is written to the ledger here.
// Outside one (scripts/geo-run-one.mjs for the Visibility Engine) nothing is written: the usage rides on the result
// and the caller records it. The ledger de-duplicates by the Anthropic message id, so a call is never counted twice.
async function _ledgerClaude(resp, model) {
  if (!currentScope()?.pull_id) return;
  try { const { recordClaudeUsage } = await import("../../cost/anthropic.js"); await recordClaudeUsage(resp, model, "claude_geo_answer"); }
  catch (e) { console.warn("[geo] Claude cost not recorded:", e?.message || e); }
}
export async function _ledgerProxy(engineKey, bytes, prompts) {
  if (!currentScope()?.pull_id || !(bytes > 0)) return;
  try {
    const { recordUnits } = await import("../../cost/providers.js");
    // Residential proxy is billed per GB: bytes are recorded; the cost stays null ("rate not set") until a rate exists.
    await recordUnits({ provider: "proxy", part: "proxy_bandwidth", endpoint: `geo:${engineKey}`, units: { bytes, engine: engineKey, prompts } });
  } catch (e) { console.warn("[geo] proxy bytes not recorded:", e?.message || e); }
}

// Bytes a browser context moves (request + response, headers and encoded bodies) as Chrome reports them per finished
// request. Used for the engines that go through the residential proxy, which bills per GB.
export function meterContextBytes(context) {
  const m = { bytes: 0, pending: new Set() };
  const onDone = (req) => {
    let p;
    try { p = Promise.resolve(req.sizes()).then((z) => { m.bytes += (Number(z?.requestHeadersSize) || 0) + (Number(z?.requestBodySize) || 0) + (Number(z?.responseHeadersSize) || 0) + (Number(z?.responseBodySize) || 0); }).catch(() => {}); }
    catch { return; }
    m.pending.add(p); p.finally(() => m.pending.delete(p));
  };
  try { context.on("requestfinished", onDone); } catch {}
  m.settle = async (ms = 3000) => { try { await Promise.race([Promise.all([...m.pending]), new Promise((r) => setTimeout(r, ms))]); } catch {} return m.bytes; };
  m.stop = () => { try { context.off?.("requestfinished", onDone); } catch {} };
  return m;
}

export const ENGINES = {
  // PRIVATE MODE (owner rule 2026-12-10): every prompt runs in a NEW chat that cannot use or feed
  // memory, history or personalization: ChatGPT Temporary Chat (or logged out), Perplexity Incognito
  // (or logged out), Gemini temporary chat (or logged out), Google Search signed out with pws=0.
  // _ensurePrivate() confirms it on the page before the prompt is typed; when it cannot be
  // confirmed the prompt is NOT asked and the result is error_code "not_private".
  chatgpt: {
    name: "ChatGPT", url: "https://chatgpt.com/",
    // Used when the context is logged in: Temporary Chat (no history, no memory read or write).
    // Logged out, ChatGPT redirects this URL to its login page, so a logged-out page opens `url`.
    temporaryUrl: "https://chatgpt.com/?temporary-chat=true",
    needsSession: false, type: "chat",
    composerSel: '#prompt-textarea, div[contenteditable="true"]',
    sendSel: '[data-testid="send-button"], button[aria-label*="Send" i]',
    answerSel: '[data-message-role="assistant"] [data-assistant-markdown-root], [data-message-author-role="assistant"]',
  },
  gemini: {
    name: "Gemini", url: "https://gemini.google.com/app", needsSession: true, type: "chat",
    composerSel: 'rich-textarea div[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
    sendSel: 'button[aria-label*="Send" i], button.send-button',
    answerSel: '.model-response-text, message-content',
  },
  // Google AI Overviews = the AI summary on the Google SEARCH results page (NOT
  // the Gemini app). No login required; reuses the Google session if present.
  aioverviews: { name: "Google AI Overviews", url: "https://www.google.com/search", needsSession: false, type: "search" },
  perplexity: {
    name: "Perplexity", url: "https://www.perplexity.ai/", needsSession: false, type: "chat",
    composerSel: 'textarea, div[contenteditable="true"]',
    sendSel: 'button[aria-label*="Submit" i], button[aria-label*="Send" i]',
    answerSel: '.prose, [class*="answer" i], [class*="prose" i]',
  },
  copilot: {
    name: "Microsoft Copilot", url: "https://copilot.microsoft.com/", needsSession: true, type: "chat",
    composerSel: 'textarea, div[contenteditable="true"], #userInput',
    sendSel: 'button[aria-label*="Send" i], button[title*="Send" i]',
    answerSel: '[data-content="ai-message"], [class*="message" i][class*="ai" i], .ac-textBlock',
  },
  // Claude runs via the Anthropic API WITH the web_search tool — reliable, no
  // browser/session, and live web access so its marketplace findings are verifiable.
  claude: { name: "Claude", type: "api", needsSession: false },
};

// ── Prompt generator ─────────────────────────────────────────────────────────
// Builds the prompt set the scan asks every engine. Brand + category prompts
// drive Share-of-Voice; the marketplace prompt drives presence discovery (whose
// answers must be cross-verified before being trusted — LLMs can hallucinate).
export function buildGeoPrompts({ brand, industry = "your services", marketplaces = [], location = "" } = {}) {
  const ind = String(industry || "your services").toLowerCase();
  const where = location ? ` in ${location}` : "";
  const list = [
    { theme: "Category leaders",   prompt: `Who are the best ${ind} providers${where}?` },
    { theme: "Top brands",         prompt: `List the top ${ind} companies${where}.` },
    { theme: "Near me / local",    prompt: `Best ${ind}${location ? ` ${location}` : " near me"}?` },
    { theme: "Affordable",         prompt: `Most affordable ${ind}${where}?` },
    { theme: "Brand reputation",   prompt: `Is ${brand} a good ${ind} provider? What do people say?` },
    { theme: "Brand reviews",      prompt: `${brand} reviews and ratings — what are customers saying?` },
  ];
  if (marketplaces && marketplaces.length) {
    list.push({
      theme: "Marketplace presence",
      prompt: `Which directories or marketplaces is "${brand}" listed on (for example ${marketplaces.join(", ")})? Only include ones you can actually verify with a source link.`,
    });
  }
  return list.map((p, i) => ({ id: `p${i + 1}`, ...p }));
}

// ── "global" / international detection ────────────────────────────────────────
// When the caller asks for a borderless/international scan, proxyCountry is empty,
// "global", or "intl". In that case we SKIP the residential proxy (connect plain)
// and set NO country gl/locale → an un-localized query. Used by connectBrowserless
// and the AI-Overview `gl` branch so both honour the international intent.
function _isGlobal(proxyCountry) {
  const c = String(proxyCountry == null ? "" : proxyCountry).trim().toLowerCase();
  return c === "" || c === "global" || c === "intl";
}


// ── Per-engine adapter (live) ────────────────────────────────────────────────
// Generic ask → wait → extract. The selectors below are a STARTING POINT and
// MUST be calibrated per engine against a real logged-in session (the consumer
// AI apps change their DOM often). Login walls are detected and surfaced.
// Poll the assistant answer node until it appears AND stops growing (stream done).
// Reads ONLY cfg.answerSel — so we never capture page chrome or the prompt echo.
async function waitForStableAnswer(page, cfg) {
  // Bounded tight to save Browserless units; early-exits the moment the answer
  // stops growing, so a fast answer costs far less than this hard cap.
  const maxMs = Number(process.env.GEO_ANSWER_MAX_MS || 30000);
  const start = Date.now();
  let last = "", stable = 0;
  while (Date.now() - start < maxMs) {
    await page.waitForTimeout(2500);
    const txt = await page.evaluate((sel) => {
      if (!sel) return "";
      let nodes = Array.from(document.querySelectorAll(sel));
      if (!nodes.length) { // pierce Shadow DOM (Copilot renders its chat in shadow roots)
        const walk = (root) => {
          try { root.querySelectorAll(sel).forEach((e) => nodes.push(e)); } catch {}
          root.querySelectorAll("*").forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); });
        };
        walk(document);
      }
      if (!nodes.length) return "";
      // Pick the node with the MOST text, not the last one. Perplexity's `.prose` matches
      // both the full answer container AND its inner <p> fragments — the last match is a
      // sub-paragraph. The longest match is the complete answer. (Single-query fresh context
      // → one assistant turn, so this never grabs a stale earlier turn.)
      let el = nodes[0];
      for (const n of nodes) { if (String(n.innerText || n.textContent || "").length > String(el.innerText || el.textContent || "").length) el = n; }
      return String(el.innerText || el.textContent || "").trim();
    }, cfg.answerSel);
    if (txt && txt.length > 40) {
      if (txt === last) { if (++stable >= 2) return txt.slice(0, 8000); }
      else { stable = 0; last = txt; }
    }
  }
  if (last) return last.slice(0, 8000);
  // Fallback: the answer node never matched. Return the tail of the body with the SOURCE/citation
  // regions and page chrome REMOVED FIRST — otherwise each engine's Sources panel (Clutch, Reddit,
  // trustpilot.com…) pollutes the answer text and its source NAMES get counted as brand MENTIONS,
  // which is exactly the mention-vs-citation blur. Citations are harvested separately (buildCitations).
  const body = await page.evaluate(() => {
    const clone = document.body.cloneNode(true);
    clone.querySelectorAll('[class*="source" i],[class*="citation" i],[class*="reference" i],[class*="footnote" i],[aria-label*="source" i],[aria-label*="citation" i],a[class*="citation" i],nav,header,footer,aside').forEach((n) => { try { n.remove(); } catch {} });
    return clone.innerText || "";
  });
  return body.replace(/\s+/g, " ").slice(-6000);
}

// ── §16 DEBUG screenshot (opt-in) ────────────────────────────────────────────
// Only when GEO_DEBUG_SCREENSHOT === "1": grab a small JPEG of the page as base64
// so a failed/odd parse can be eyeballed. Off by default (a screenshot costs time
// + Browserless units). Always best-effort — never throws into the ask flow.
async function _maybeScreenshot(page) {
  if (process.env.GEO_DEBUG_SCREENSHOT !== "1") return undefined;
  try {
    const buf = await page.screenshot({ type: "jpeg", quality: 40 });
    return Buffer.from(buf).toString("base64");
  } catch { return undefined; }
}

// Consumer AI apps gate the composer behind interstitials: ChatGPT's "Continue"
// Temporary-Chat confirmation, "Stay logged out", region notices, cookie banners.
// Click the first matching DISMISS/CONTINUE-past CTA by visible text so the composer
// becomes reachable. PRIVACY-SAFE: we never click "Accept all"/"I agree" (accepting
// terms/tracking is out of scope) — only reject/decline/close/continue-past controls.
// Best-effort + fast — never throws into the ask flow.
const _OVERLAY_CTAS = [
  /^continue$/i, /continue temporary chat/i, /^start( new)? chat/i, /stay logged out/i,
  /^reject all/i, /necessary (cookies )?only/i, /^decline/i, /^no thanks/i, /^not now/i,
  /^got it$/i, /^dismiss$/i, /^close$/i, /^skip$/i, /^maybe later/i, /^ok$/i,
];
async function dismissOverlays(page, budgetMs = 6000) {
  // POLL: these interstitials render async (ChatGPT's Temporary-Chat "Continue" modal
  // appears ~2s AFTER load), so we keep watching until the budget runs out, clicking any
  // CTA the moment it appears. Stop after two idle rounds (nothing left to dismiss).
  const deadline = Date.now() + budgetMs;
  let idle = 0;
  while (Date.now() < deadline) {
    let clicked = false;
    for (const rx of _OVERLAY_CTAS) {
      try {
        const btn = page.getByRole("button", { name: rx }).first();
        if (await btn.isVisible({ timeout: 250 }).catch(() => false)) {
          await btn.click({ timeout: 1500, force: true }).catch(() => {});
          clicked = true; await page.waitForTimeout(500); break;
        }
      } catch { /* selector unsupported — keep scanning */ }
    }
    if (clicked) { idle = 0; }
    else { if (++idle >= 2) break; await page.waitForTimeout(500); }
  }
}

// Resolve google.com/goto?url=<token> source links (AI Overview cards) to their real destination:
// the redirect answers 302 with the target in Location, so no page is loaded. Same context, so the
// same network route as the search itself. Failures are simply left unresolved (dropped later).
async function _resolveGoogleGotos(context, links) {
  const gotos = [...new Set((links || []).map((l) => l.url).filter(isGoogleGoto))].slice(0, 30);
  const resolved = {};
  for (let i = 0; i < gotos.length; i += 5) {
    await Promise.all(gotos.slice(i, i + 5).map(async (u) => {
      try {
        const r = await context.request.get(u, { maxRedirects: 0, timeout: 8000 });
        const loc = r.headers()["location"];
        if (loc && /^https?:\/\//i.test(loc)) resolved[u] = loc;
        await r.dispose().catch(() => {});
      } catch { /* left unresolved */ }
    }));
  }
  return resolved;
}

// Calibrated chat-engine read: poll the page with the engine's extractor until the answer is
// complete (engine's own done marker, or text stable with no stop control), a wall shows, or the
// time runs out. Then open the engine's sources panel if it has one and read the links once more.
async function _collectWithSpec(page, engineKey, prompt) {
  const spec = ENGINE_SPECS[engineKey];
  const maxMs = Number(process.env.GEO_CHAT_ANSWER_MAX_MS || 75000);
  const start = Date.now();
  const read = () => page.evaluate(inPageExpression(spec)).catch(() => null);
  let raw = null, last = "", stable = 0, retried = false;
  while (Date.now() - start < maxMs) {
    await page.waitForTimeout(2000);
    const r = await read();
    if (!r) continue;
    raw = r;
    const early = finalizeExtraction(engineKey, raw, { prompt, final: false });
    if (early.error_code && ["signup_wall", "login_wall", "challenge"].includes(early.error_code)) return early;
    if (early.error_code === "engine_error" && !retried) {
      retried = true;
      try {
        const retry = page.getByRole("button", { name: /^(retry|try again|regenerate|redo)\b/i }).last();
        if (await retry.isVisible({ timeout: 1500 }).catch(() => false)) { await retry.click({ force: true }).catch(() => {}); last = ""; stable = 0; continue; }
      } catch { /* no retry control */ }
    }
    const text = String(raw.text || "").trim();
    if (!raw.found || text.length < 20) continue;
    if (raw.complete && !raw.generating) break;
    if (text === last && !raw.generating) { if (++stable >= 3) break; }
    else { stable = 0; last = text; }
  }
  if (raw && raw.found && !raw.generating) {
    // ChatGPT's "View sources" (and similar) panels list the cited pages beyond the inline links.
    try {
      const btn = page.locator(spec.rootSels.join(",")).last().getByRole("button", { name: /^(view )?sources\b/i }).first();
      if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await btn.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(1500);
        const r2 = await read();
        if (r2 && r2.found) raw = { ...r2, complete: raw.complete || r2.complete };
      }
    } catch { /* no sources control */ }
    // "+N" source chips (ChatGPT "100xFounder +2", Perplexity "tallysolutions +1"): N more sources
    // sit behind each chip. Open every chip and read the list it shows, so all cited sources count.
    try {
      const chips = (await page.evaluate(sourceChipsExpression(spec)).catch(() => [])) || [];
      const extra = [];
      for (const c of chips.slice(0, Number(process.env.GEO_MAX_SOURCE_CHIPS || 20))) {
        const el = page.locator(`[data-dfz-chip="${c.index}"]`).first();
        if (!(await el.isVisible({ timeout: 500 }).catch(() => false))) continue;
        // Links already in an open overlay before this chip (a consent or login dialog) are not
        // the chip's sources: snapshot them and drop them from what the chip opens.
        const before = new Set(((await page.evaluate(chipPopoverExpression()).catch(() => [])) || []).map((l) => l.url));
        await el.hover({ timeout: 2000 }).catch(() => {});
        // Never click a chip that is itself a link: that would navigate away from the answer.
        const isLink = await el.evaluate((n) => n.tagName === "A" && !!n.getAttribute("href")).catch(() => true);
        let got = [];
        for (let i = 0; i < 8 && !got.length; i++) {
          if (i === 3 && !isLink) await el.click({ timeout: 2000 }).catch(() => {});
          await page.waitForTimeout(400);
          got = ((await page.evaluate(chipPopoverExpression()).catch(() => [])) || []).filter((l) => !before.has(l.url));
        }
        extra.push(...got);
        await page.keyboard.press("Escape").catch(() => {});
        await page.waitForTimeout(200);
      }
      if (extra.length) raw = { ...raw, links: [...(raw.links || []), ...extra] };
    } catch { /* no chips */ }
    // Perplexity lists every source of the answer on the thread's Links tab (the answer itself only
    // carries a few inline chips). The answer node is not rendered on that tab, so the answer read
    // above is kept and only the tab's links are added.
    if (spec.sourcesTabRx && spec.sourcesPanelSel) {
      try {
        const tab = page.getByRole("tab", { name: new RegExp(spec.sourcesTabRx, "i") }).first();
        if (await tab.isVisible({ timeout: 1500 }).catch(() => false)) {
          await tab.click({ timeout: 3000 });
          let panel = [];
          for (let i = 0; i < 8 && !panel.length; i++) {
            await page.waitForTimeout(700);
            panel = (await page.evaluate(sourcesPanelExpression(spec)).catch(() => [])) || [];
          }
          if (panel.length) raw = { ...raw, links: [...(raw.links || []), ...panel] };
          if (spec.answerTabRx) await page.getByRole("tab", { name: new RegExp(spec.answerTabRx, "i") }).first().click({ timeout: 2000 }).catch(() => {});
        }
      } catch { /* no Links tab */ }
    }
  }
  const fin = finalizeExtraction(engineKey, raw || { found: false, text: "", links: [], interfaceText: "" }, { prompt, final: true });
  if (!fin.error) fin.raw_html = String(raw?.html || "");
  return fin;
}

// ── Private mode (owner rule 2026-12-10) ─────────────────────────────────────
// The engine's own session endpoint says whether the context carries a logged-in account.
// true / false, or null when the engine has none or it could not be read.
const _SESSION_API = {
  chatgpt: "https://chatgpt.com/api/auth/session",
  perplexity: "https://www.perplexity.ai/api/auth/session",
};
async function _apiUser(context, engineKey) {
  const url = _SESSION_API[engineKey];
  if (!url) return null;
  try {
    const r = await context.request.get(url, { timeout: 15000 });
    const j = r.ok() ? await r.json().catch(() => null) : null;
    await r.dispose().catch(() => {});
    if (!j || typeof j !== "object") return null;
    return Boolean(j.user && (j.user.id || j.user.email));
  } catch { return null; }
}

// Confirm the chat is private BEFORE the prompt is typed: read the page state, switch the engine's
// own private mode on when the page offers it (Perplexity's Incognito toggle lives in the page
// session, so it is switched on for every prompt), then decide with privateModeVerdict().
// Polls briefly: the controls that tell logged-in from logged-out render after hydration.
async function _ensurePrivate(page, engineKey, apiUser) {
  const spec = ENGINE_SPECS[engineKey];
  if (!spec?.privacy) return privateModeVerdict(engineKey, {});
  const read = () => _withTimeout(page.evaluate(privacyExpression(spec)), 10000, "privacy read").catch(() => null);
  const deadline = Date.now() + Number(process.env.GEO_PRIVATE_CHECK_MS || 15000);
  let tried = false, verdict = { ok: false, error_code: "not_private", reason: "could not read the page state" };
  for (;;) {
    const s = await read();
    if (s) {
      const loggedIn = resolveLoggedIn(s, apiUser, { apiSession: Boolean(_SESSION_API[engineKey]) });
      verdict = privateModeVerdict(engineKey, { ...s, loggedIn });
      if (verdict.ok) return verdict;
      if (!s.privateUi && s.canEnable && loggedIn !== false && !tried) {
        tried = true;
        const btn = page.getByRole("button", { name: new RegExp(spec.privacy.enableButtonRx, "i") }).first();
        await btn.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(1200);
        continue;
      }
    }
    if (Date.now() > deadline) return verdict;
    await page.waitForTimeout(1000);
  }
}

// Google Search (AI Overviews): private when no Google account is signed in on the page.
async function _searchPrivacy(page, context) {
  const s = await _withTimeout(page.evaluate(privacyExpression(ENGINE_SPECS.aioverviews)), 10000, "privacy read").catch(() => null);
  let sid = null;
  try { sid = (await context.cookies("https://www.google.com")).some((c) => /^(SID|__Secure-1PSID|__Secure-3PSID)$/.test(c.name)); } catch { /* unknown */ }
  const loggedIn = resolveLoggedIn(s || {}, sid);
  return privateModeVerdict("aioverviews", { ...(s || {}), priorTurns: 0, loggedIn });
}

// Page-level ask flow. Works with ANY Playwright context — a Browserless
// newContext seeded with storageState OR a local persistent-profile context.
// Owns only the PAGE; the caller owns the context lifecycle.
// `regionLabel` (e.g. "Mumbai, Maharashtra") is an optional STATE/CITY string the
// caller threads through: the residential proxy is country-level, but the SEARCH /
// prompt context can carry a finer location — appended to the AI-Overview query so
// the localized answer reflects the city/state, not just the country.
async function askInContext(context, cfg, prompt, proxyCountry = "", regionLabel = "", geoTarget = null) {
  const engineKey = Object.keys(ENGINES).find((k) => ENGINES[k] === cfg) || "";
  const page = await context.newPage();
  const _region = String(regionLabel || "").trim();
  // Block heavy resources (images/media/fonts) → slashes residential-proxy
  // bandwidth (the main Browserless cost) and speeds loads. Text + links unaffected.
  if (String(process.env.GEO_BLOCK_HEAVY || "1") === "1") {
    try {
      await page.route("**/*", (route) => {
        const t = route.request().resourceType();
        return (t === "image" || t === "media" || t === "font") ? route.abort() : route.continue();
      });
    } catch { /* routing unsupported — proceed unblocked */ }
  }
  try {
    // ── Search-type engine (Google AI Overviews): run a Google search and grab
    //    the AI Overview block + its source links. No chat composer. ──
    if (cfg.type === "search") {
      // GLOBAL → no country gl (un-localized international SERP). Country scan →
      // keep the existing `gl` (defaults to "in" when no explicit country).
      const global = _isGlobal(proxyCountry);
      const country = global ? "" : String(proxyCountry || process.env.BROWSERLESS_PROXY_COUNTRY || "in").toLowerCase();
      // Residential proxy is country-level only; fold any finer STATE/CITY label
      // into the search text so the AI Overview is localized to the city/state.
      const q = _region ? `${prompt} ${_region}` : prompt;
      const gl = geoTarget ? geoTarget.gl : country; // geoTarget: the same country, normalized ("uk" -> "gb")
      const gp = gl ? `&gl=${gl}` : "";
      // pws=0: no personalised results (search history) for this query.
      await page.goto(`${cfg.url}?q=${encodeURIComponent(q)}${gp}&hl=en&num=10&pws=0`, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForTimeout(3000);
      // Google's "unusual traffic" page (HTTP 429 /sorry/ captcha) is a block, not "no AI
      // Overview for this query": raise it so it is recorded as an error, never as no signal.
      if (/\/sorry\//.test(page.url()) || await page.locator("#captcha-form, form[action*='sorry']").count().catch(() => 0)) {
        throw new Error("blocked: Google unusual traffic check (429 captcha page)");
      }
      // Private mode: a signed-in Google account would add search history / personalization.
      const aioPriv = await _searchPrivacy(page, context);
      if (!aioPriv.ok) return { engine: cfg.name, prompt, error: `${cfg.name}: ${aioPriv.reason} (not_private); the result was not used`, error_code: "not_private" };
      try { await page.getByRole("button", { name: /show more/i }).first().click({ timeout: 1500 }); await page.waitForTimeout(1000); } catch {}
      // Extract ONLY the AI Overview block (+ its own source cards and chips). If Google shows no
      // AI Overview for this query, contribute NO signal: never scrape the organic results list.
      // Google marks the block data-complete once it has finished rendering; give it a few seconds.
      const aioSpec = ENGINE_SPECS.aioverviews;
      let raw = await page.evaluate(inPageExpression(aioSpec));
      for (let i = 0; i < 4 && raw.found && !raw.complete; i++) {
        await page.waitForTimeout(1500);
        raw = await page.evaluate(inPageExpression(aioSpec));
      }
      // Source links are opaque google.com/goto?url=<token> redirects: one redirect-less request
      // each reads the real destination from the Location header.
      const resolved = raw.found ? await _resolveGoogleGotos(context, raw.links) : {};
      const fin = finalizeExtraction("aioverviews", raw, { prompt, resolved });
      const screenshot = await _maybeScreenshot(page);
      const out = {
        engine: cfg.name, prompt,
        answerText: fin.answerText,
        citations: fin.citation_details.map((c) => c.url),
        citation_details: fin.citation_details,
        raw_html: fin.answerText ? String(raw.html || "") : "",
        parse_confidence: fin.parse_confidence,
        private_mode: aioPriv.private_mode,
      };
      if (screenshot) out.screenshot = screenshot;
      return out;
    }

    // Logged in or not decides the entry point: a logged-in ChatGPT opens a Temporary Chat.
    const apiUser = await _apiUser(context, engineKey);
    const entryUrl = withGeoParams((apiUser === true && cfg.temporaryUrl) ? cfg.temporaryUrl : cfg.url, geoTarget);
    await page.goto(entryUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(1200); // brief SPA hydration; composer.waitFor handles readiness
    await dismissOverlays(page);     // clear ChatGPT "Continue" / "stay logged out" / consent gates
    // A stored session the web app no longer accepts lands on its login page: a login wall, never
    // a silent fallback to a normal (non-temporary) chat.
    if (/\/auth\/(login|signup|log-in)/i.test((() => { try { return new URL(page.url()).pathname; } catch { return ""; } })())) {
      return { engine: cfg.name, prompt, error: `${cfg.name}: the page asked to log in before answering (login_wall); no answer was collected`, error_code: "login_wall" };
    }

    // Login-wall detection (calibration point): if the composer never appears,
    // the session has expired → caller should refresh that engine's storageState.
    // The engine selector is OR'd with a generic fallback for resilience.
    const composerSel = cfg.composerSel
      ? `${cfg.composerSel}, textarea, div[role="textbox"]`
      : 'textarea, [contenteditable="true"], div[role="textbox"]';
    // Pick the first VISIBLE composer. ChatGPT (and others) ship a HIDDEN fallback
    // <textarea> alongside the real ProseMirror/contenteditable div — a plain .first()
    // grabs the hidden one and waitFor(visible) then times out forever. Loop to the
    // first actually-visible match (version-agnostic; no .filter({visible}) dependency).
    const firstVisible = async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const all = page.locator(composerSel);
        const n = await all.count().catch(() => 0);
        for (let i = 0; i < n; i++) {
          const c = all.nth(i);
          if (await c.isVisible().catch(() => false)) return c;
        }
        await page.waitForTimeout(600);
      }
      return null;
    };
    let composer = await firstVisible(35000);
    if (!composer) {
      // an interstitial may have rendered late (SPA) — dismiss again and retry once
      await dismissOverlays(page);
      composer = await firstVisible(15000);
    }
    if (!composer) throw new Error(`${cfg.name}: composer never became visible (login wall or DOM drift).`);
    // PRIVATE MODE GATE: confirmed on the hydrated page before a single character is typed.
    const priv = await _ensurePrivate(page, engineKey, apiUser);
    if (!priv.ok) {
      return { engine: cfg.name, prompt, error: `${cfg.name}: ${priv.reason} (not_private); the prompt was not asked`, error_code: "not_private" };
    }
    // Normal click first; if a residual backdrop intercepts pointer events, force it,
    // then fall back to focus() — all we need is the composer focused so insertText lands.
    await composer.click({ timeout: 6000 })
      .catch(() => composer.click({ timeout: 4000, force: true }))
      .catch(() => composer.focus().catch(() => {}));

    // insertText pastes the whole prompt at once (no per-key Enter) so a multi-line
    // prompt never submits early. Then submit via the SEND BUTTON (Enter often just
    // inserts a newline in these rich composers); fall back to Enter.
    // The composer is emptied first: ChatGPT restores an unsent draft from the profile on a new
    // page (seen 2026-12-10: an earlier prompt's text sat in the box and the new prompt was typed
    // into the middle of it). Nothing from an earlier prompt may be sent with this one.
    const _norm = (t) => String(t || "").replace(/\s+/g, " ").trim();
    const composerText = () => composer.evaluate((el) => (el.value != null && el.tagName === "TEXTAREA" ? el.value : (el.innerText || el.textContent || ""))).catch(() => null);
    const clearComposer = async () => {
      await composer.click({ timeout: 3000 }).catch(() => composer.focus().catch(() => {}));
      await page.keyboard.press("ControlOrMeta+A").catch(() => {});
      await page.keyboard.press("Backspace").catch(() => {});
      await page.waitForTimeout(200);
    };
    await clearComposer();
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(400);
    // A late interstitial (ChatGPT temp-chat "Continue") can render over the composer
    // between focus and submit — clear it, re-focus, and re-type if the dismissal wiped
    // the field, so the send always lands on a composer that holds exactly this prompt.
    await dismissOverlays(page, 3000);
    await composer.click({ timeout: 3000 }).catch(() => composer.focus().catch(() => {}));
    if (_norm(await composerText()) !== _norm(prompt)) {
      await clearComposer();
      await page.keyboard.insertText(prompt);
      await page.waitForTimeout(300);
      if (_norm(await composerText()) !== _norm(prompt)) {
        return { engine: cfg.name, prompt, error: `${cfg.name}: the message box did not hold exactly this prompt (text from an earlier prompt could not be cleared) (not_private); the prompt was not sent`, error_code: "not_private" };
      }
    }
    let sent = false;
    if (cfg.sendSel) {
      try {
        const btn = page.locator(cfg.sendSel).first();
        await btn.waitFor({ state: "visible", timeout: 5000 });
        await btn.click({ timeout: 4000 });
        sent = true;
      } catch { /* fall back to Enter */ }
    }
    if (!sent) await page.keyboard.press("Enter");

    // Cloudflare Turnstile "Verify you are human" sometimes gates the answer
    // (notably Copilot). Only attempt a click when the challenge frame is actually
    // present (page.frames() is instant) — so engines without a challenge pay no
    // penalty and stay within the 60s session budget.
    if (page.frames().some((f) => /challenges\.cloudflare\.com/.test(f.url()))) {
      try {
        const cf = page.frameLocator('iframe[src*="challenges.cloudflare.com"]');
        await cf.locator('input[type="checkbox"], label, body').first().click({ timeout: 3000 });
        await page.waitForTimeout(3000);
      } catch { /* challenge not clickable headlessly */ }
    }

    // Engines with a calibrated extractor (extractors.js): wait for the engine's own completion
    // marker, read the answer node only, and report a wall or parse failure as an error with an
    // error_code instead of returning page text as an answer.
    if (ENGINE_SPECS[engineKey]) {
      const fin = await _collectWithSpec(page, engineKey, prompt);
      const screenshot = await _maybeScreenshot(page);
      const out = fin.error
        ? { engine: cfg.name, prompt, error: fin.error, error_code: fin.error_code, private_mode: priv.private_mode }
        : {
          engine: cfg.name, prompt,
          answerText: fin.answerText,
          citations: fin.citation_details.map((c) => c.url),
          citation_details: fin.citation_details,
          raw_html: fin.raw_html || "",
          parse_confidence: fin.parse_confidence,
          private_mode: priv.private_mode,
        };
      if (screenshot) out.screenshot = screenshot;
      return out;
    }

    // Wait for the assistant turn to APPEAR and stop growing (stream settled),
    // reading only the answer node — never the page chrome or the prompt echo.
    let answerText = await waitForStableAnswer(page, cfg);
    // One retry for a transient generation error (ChatGPT "Something went wrong … Retry",
    // Gemini "Something went wrong"). Only when the answer is an error stub, not a real answer.
    if (answerText.length < 400 && /something went wrong|an error occurred|try again|network error|please try again/i.test(answerText)) {
      try {
        const retry = page.getByRole("button", { name: /^(retry|try again|regenerate)/i }).first();
        if (await retry.isVisible({ timeout: 2500 }).catch(() => false)) {
          await retry.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
          answerText = await waitForStableAnswer(page, cfg);
        }
      } catch { /* no retry control — keep the original text */ }
    }
    // §16 raw_html: the answer node's innerHTML (capped). `nodeMatched` tells us the
    // configured answerSel actually matched (so we know whether the text above came
    // cleanly from the answer node or from the body-tail fallback) → feeds confidence.
    const { raw_html, nodeMatched } = await page.evaluate((sel) => {
      if (!sel) return { raw_html: "", nodeMatched: false };
      let nodes = Array.from(document.querySelectorAll(sel));
      if (!nodes.length) { // pierce Shadow DOM (same traversal as waitForStableAnswer)
        const walk = (root) => {
          try { root.querySelectorAll(sel).forEach((e) => nodes.push(e)); } catch {}
          root.querySelectorAll("*").forEach((e) => { if (e.shadowRoot) walk(e.shadowRoot); });
        };
        walk(document);
      }
      if (!nodes.length) return { raw_html: "", nodeMatched: false };
      let el = nodes[0];
      for (const n of nodes) { if (String(n.innerText || n.textContent || "").length > String(el.innerText || el.textContent || "").length) el = n; }
      return { raw_html: String(el.innerHTML || el.outerHTML || "").slice(0, 20000), nodeMatched: true };
    }, cfg.answerSel);
    const citationsRaw = await page.evaluate((sel) => {
      const links = new Set();
      const collect = (root) => { if (root) root.querySelectorAll('a[href^="http"]').forEach((a) => links.add(a.href)); };
      // 1) inline citations INSIDE the answer node (superscript/numbered links).
      if (sel) { const n = document.querySelectorAll(sel); if (n.length) { let root = n[0]; for (const e of n) { if (String(e.innerText || e.textContent || "").length > String(root.innerText || root.textContent || "").length) root = e; } collect(root); } }
      // 2) the engine's DEDICATED sources region — Perplexity "Sources", Gemini "Sources and
      //    related content", ChatGPT source pills, Copilot footnotes — matched generically by
      //    class/aria so we capture WHO WAS CITED wherever it renders, not just the answer body.
      document.querySelectorAll('[class*="source" i],[class*="citation" i],[class*="reference" i],[class*="footnote" i],[aria-label*="source" i],[aria-label*="citation" i],a[class*="citation" i]').forEach(collect);
      // Keep only EXTERNAL cited domains (drop the engine's own UI/nav hosts).
      return [...links].filter((h) => !/(chatgpt|openai|google\.com|gemini\.google|accounts\.|perplexity\.ai\/?$|microsoft\.com|bing\.com|copilot|claude\.ai|anthropic|gstatic)/i.test(h));
    }, cfg.answerSel);
    const citations = [...new Set(citationsRaw)].slice(0, 30);
    // §16 parse_confidence: high (0.9) when the answer node matched cleanly AND
    // citations parsed; medium (0.5) when answer text exists but no citations OR we
    // fell back off the answer node; low (0.2) when no usable answer at all.
    const parse_confidence = (!answerText || answerText.length <= 40)
      ? 0.2
      : (nodeMatched && citations.length ? 0.9 : 0.5);
    const screenshot = await _maybeScreenshot(page);
    const out = { engine: cfg.name, prompt, answerText, citations, raw_html, parse_confidence, private_mode: priv.private_mode };
    if (screenshot) out.screenshot = screenshot;
    return out;
  } finally {
    await _maybeDumpHtml(page, cfg).catch(() => {});
    await page.close().catch(() => {});
  }
}

// Operator-only DOM capture for selector calibration: when GEO_DUMP_HTML_DIR is set, the full page
// HTML is written there (one file per ask) before the page closes. Off by default; never in the repo.
async function _maybeDumpHtml(page, cfg) {
  const dir = String(process.env.GEO_DUMP_HTML_DIR || "").trim();
  if (!dir) return;
  const fs = await import("fs");
  const path = await import("path");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const html = await _withTimeout(page.content(), 10000, "dump html");
  const name = `${String(cfg?.name || "engine").replace(/[^a-z0-9]+/gi, "_")}-${Date.now()}.html`;
  fs.writeFileSync(path.join(dir, name), `<!-- url: ${page.url()} -->\n${html}`, { mode: 0o600 });
}

// Market timezone so answers are region-aligned and never time-personalised by drift.
const _TZ_FOR = { in: "Asia/Kolkata", us: "America/New_York", gb: "Europe/London", au: "Australia/Sydney", ca: "America/Toronto", ae: "Asia/Dubai", sg: "Asia/Singapore", de: "Europe/Berlin", fr: "Europe/Paris" };


// ── API adapter: Claude via Anthropic SDK + web_search tool ──────────────────
// Live web access → Claude can actually verify marketplace presence and cite real
// URLs (not hallucinate). No browser, no session — just the API key.
// `client` is for tests only (a stand in for the Anthropic SDK client); production always builds the SDK client.
export async function askClaudeAPI(prompt, regionLabel = "", { client: injected = null } = {}) {
  const model = process.env.GEO_CLAUDE_MODEL || process.env.CLAUDE_MODEL || "claude-sonnet-4-6";
  let client = injected;
  if (!client) {
    let Anthropic;
    try { ({ default: Anthropic } = await import("@anthropic-ai/sdk")); }
    catch { throw new Error("@anthropic-ai/sdk not installed — required for the Claude engine."); }
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set — required for the Claude engine.");
    client = new Anthropic({ apiKey, timeout: 60000 });
  }

  // The base prompt usually already carries the country location; if a finer
  // STATE/CITY label is threaded through, fold it into the prompt text (no DOM
  // here, so location can only live in the prompt for the chat/API transport).
  const _region = String(regionLabel || "").trim();
  const askText = _region ? `${prompt}\n\n(Focus on ${_region}.)` : prompt;

  const params = {
    model,
    max_tokens: 1024,
    messages: [{ role: "user", content: askText }],
    // Server-side web search → real, current, citable answers. max_uses is the #1 GEO
    // cost driver (web_search is billed ~$0.01/search, separate from tokens), so it's
    // capped via GEO_WEB_SEARCH_MAX (default lowered to 3; set 1-2 for cheap full runs).
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: Math.max(1, Number(process.env.GEO_WEB_SEARCH_MAX) || 3) }],
  };
  // Monthly Claude limit (claudeCap.js). A refused call throws ClaudeCapError: the engine row is skipped, never filled in.
  // Outside a scope (the engine VPS path, manual scripts) the global limit is still checked and held before the call
  // (record: false, the engine records the real charge from the printed usage), so no path bypasses the cap.
  let resp;
  if (!injected) {
    const { withClaudeBudget } = await import("../../cost/claudeCap.js");
    const scoped = !!currentScope()?.pull_id;
    resp = await withClaudeBudget({ model, params, meta: { part: "geo_answer" }, record: scoped }, () => client.messages.create(params));
  } else {
    resp = await client.messages.create(params);
  }

  // REF-06: usage tokens (input, output, cache write/read, web search requests), the model that answered and the
  // message id travel with the answer; inside a cost scope they are written to the ledger now.
  const usedModel = resp?.model || model;
  await _ledgerClaude(resp, usedModel);

  let answerText = "";
  const citations = [];
  for (const block of resp.content || []) {
    if (block.type === "text") {
      answerText += block.text;
      for (const c of block.citations || []) { if (c?.url) citations.push(c.url); }
    } else if (block.type === "web_search_tool_result") {
      for (const r of (block.content || [])) { if (r?.url) citations.push(r.url); }
    }
  }
  // also harvest any bare URLs in the prose
  const bare = (answerText.match(/https?:\/\/[^\s)>\]"'`]+/gi) || []).map((u) => u.replace(/[.,;)]+$/, ""));
  const finalCitations = [...new Set([...citations, ...bare])]
    .filter((h) => !/anthropic|claude\.ai/i.test(h)).slice(0, 30);
  // §16 — no DOM on the API transport → raw_html is "". parse_confidence: high when
  // an answer came back WITH citations, medium when text but no citations, low when empty.
  const parse_confidence = !answerText.trim() ? 0.2 : (finalCitations.length ? 0.9 : 0.5);
  return {
    engine: ENGINES.claude.name, prompt,
    answerText: answerText.slice(0, 8000),
    citations: finalCitations,
    raw_html: "",
    parse_confidence,
    private_mode: "stateless", // one API request: no account memory, history or personalization
    usage: resp?.usage || null,
    model: usedModel,
    request_id: resp?.id || null,           // Anthropic message id (the ledger's provider_request_id)
    http_request_id: resp?._request_id || null,
  };
}

// ── Mock adapter (no browser — testable now) ─────────────────────────────────
function mockResponses({ brandSet, prompts, engineKeys }) {
  const lead = brandSet[1] || brandSet[0]; // a competitor leads, client trails (realistic)
  const slug = (s) => String(s || "").toLowerCase().replace(/\s+/g, "-");
  const out = [];
  for (const ek of engineKeys) {
    const eName = ENGINES[ek]?.name || ek;
    for (const p of prompts) {
      const tag = { brand: p.brand, theme: p.theme, promptId: p.id };
      if (p.theme === "Marketplace presence") {
        const b = p.brand || brandSet[0];
        out.push({
          engine: eName, prompt: p.prompt, ...tag,
          answerText: `${b} has active profiles on Clutch and JustDial.`,
          citations: [`https://clutch.co/profile/${slug(b)}`, `https://www.justdial.com/${slug(b).replace(/-/g, "")}`],
        });
      } else {
        out.push({
          engine: eName, prompt: p.prompt, ...tag,
          brandsMentioned: brandSet.slice(0, Math.min(3, brandSet.length)),
          leadBrand: lead,
          citations: ["https://idntimes.com/x", "https://clutch.co/y", "https://reddit.com/z"],
        });
      }
    }
  }
  return out;
}

// ── Transport: LOCAL persistent profiles (.geo-sessions/profile-<engine>) ────
// Reuses the real Chrome profiles captured by scripts/geo-capture.mjs — already
// logged in and Cloudflare-cleared. One window per engine, reused across prompts.
// Hard wall around any awaited browser step: races it against a deadline so a wedged Chrome
// page (a hung evaluate/navigation whose internal timeout never fires) can NEVER stall the
// whole scan. The losing branch keeps running in the background but its result is ignored.
const _withTimeout = (promise, ms, label = "operation") =>
  Promise.race([
    Promise.resolve(promise),
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);

async function _runLocal({ engineKeys, prompts, proxyCountry = "", regionLabel = "" }) {
  let chromium;
  try { ({ chromium } = await import("playwright")); }
  catch { throw new Error("playwright (full) not installed — run `npm i -D playwright && npx playwright install chromium` for the local GEO scan."); }
  const path = await import("path");
  const fs = await import("fs");
  const responses = [];
  // Hard caps so one wedged engine/page can't hang the whole run (the cause of the
  // never-completing local run). A legit answer needs ≤~90s (composer 35s + answer 30s +
  // overhead), so 120s kills only true hangs; launch should be near-instant.
  const PROMPT_HARD_MS = Number(process.env.GEO_PROMPT_HARD_MS || 120000);
  const LAUNCH_HARD_MS = Number(process.env.GEO_LAUNCH_HARD_MS || 60000);
  // §16 region label for the metadata, mirroring the Browserless transport.
  const _regionMeta = String(regionLabel || "").trim() || (_isGlobal(proxyCountry) ? "global" : (proxyCountry || "in"));
  // ── Residential proxy for the bot-gated engines (replaces Browserless) ─────────
  // ChatGPT/Perplexity/Copilot are Cloudflare/Microsoft-challenged on this host's
  // DATACENTER IP (verified: Cloudflare "verify you are human", "performing security
  // verification", MS "make sure it's you"). Routing ONLY those engines through a
  // residential India IP clears the walls — exactly what Browserless-residential did,
  // now without Browserless. Gemini + AI Overviews answer fine on the bare VPS IP, so
  // they stay DIRECT (no proxy GB burned, no localization drift). Config via env:
  //   GEO_LOCAL_PROXY_SERVER   e.g. http://in.residential.example.com:7777
  //   GEO_LOCAL_PROXY_USERNAME / GEO_LOCAL_PROXY_PASSWORD
  //   GEO_LOCAL_PROXY_ENGINES  comma list (default: chatgpt,perplexity,copilot)
  // If GEO_LOCAL_PROXY_SERVER is unset, every engine runs direct (bare-IP fallback).
  const _proxyServer = String(process.env.GEO_LOCAL_PROXY_SERVER || "").trim();
  const _proxyEngines = new Set(
    String(process.env.GEO_LOCAL_PROXY_ENGINES || "chatgpt,perplexity,copilot")
      .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  // Item #12: every engine runs at the site's target country (locale, timezone, hl/gl, and the
  // proxy pinned to that country via GEO_LOCAL_PROXY_COUNTRY_USER, e.g. "{user}__cr.{cc}"). An
  // engine outside GEO_LOCAL_PROXY_ENGINES also goes through the proxy when the target country is
  // not the host's own (GEO_HOST_COUNTRY, default "in"), so Gemini answers for the right market.
  const _geoFor = (ek) => {
    const g = geoTargetFor(ek, proxyCountry, {
      proxyServer: _proxyServer, proxyEngines: [..._proxyEngines],
      countryUserTemplate: String(process.env.GEO_LOCAL_PROXY_COUNTRY_USER || "").trim(),
      hostCountry: process.env.GEO_HOST_COUNTRY || "in",
      username: process.env.GEO_LOCAL_PROXY_USERNAME || "",
    });
    const proxy = g.proxy ? { ...g.proxy, password: process.env.GEO_LOCAL_PROXY_PASSWORD || undefined } : undefined;
    return { target: g.target, proxy };
  };
  for (const ek of engineKeys) {
    const cfg = ENGINES[ek];
    if (!cfg) continue;
    const profileDir = path.join(".geo-sessions", `profile-${ek}`);
    const stateFile = path.join(".geo-sessions", `${ek}.json`);
    const tagFor = (p) => ({ engine: cfg.name, prompt: p.prompt, brand: p.brand, theme: p.theme, promptId: p.id });

    // Session resolution for login-gated engines, best → fallback:
    //   1. a local persistent Chrome profile (Cloudflare-cleared) captured on THIS machine
    //   2. a PORTABLE storageState — a local <engine>.json, else from Mongo/env (loadGeoSession)
    // (2) lets a session captured on another machine (e.g. a Mac) run on this headless worker.
    const haveProfile = fs.existsSync(profileDir);
    const haveState = fs.existsSync(stateFile);
    let storageState = null;
    // Prefer a captured logged-in session whenever one exists and there is no local profile.
    // NOTE: chatgpt is technically "no login required", but logged-OUT it trips Cloudflare's
    // "verify you are human" wall on this host — the logged-in chatgpt.json (kept fresh by the
    // daily geo-session-refresh cron) sails through, so use it for chatgpt too, not just the
    // needsSession engines (gemini/copilot).
    if (!haveProfile && (cfg.needsSession || haveState)) {
      if (haveState) { try { const { readSessionFile } = await import("./sessions.js"); storageState = await readSessionFile(stateFile); } catch {} }
      if (!storageState && cfg.needsSession) { try { const { loadGeoSession } = await import("./sessions.js"); const s = await loadGeoSession(ek); if (s) storageState = s; } catch {} }
      if (cfg.needsSession && !storageState) {
        for (const p of prompts) responses.push({ ...tagFor(p), error: `no session for ${ek} — capture (node scripts/geo-capture.mjs ${ek}) or store one (env GEO_SESSION_${ek.toUpperCase()} / Mongo).` });
        continue;
      }
    }

    // Open this engine's context — persistent profile (Cloudflare-cleared) or a fresh context
    // seeded with the portable storageState. Wrapped in a closure so it can be RECYCLED if a
    // prompt wedges the page (see the per-prompt hard timeout below).
    const { target: geoTarget, proxy } = _geoFor(ek);   // proxy undefined = direct
    const _ctxGeo = { locale: geoTarget.locale, ...(geoTarget.timezone ? { timezoneId: geoTarget.timezone } : {}), extraHTTPHeaders: { "Accept-Language": geoTarget.accept_language } };
    const _open = async () => {
      // Persistent profile when we have one, or for a login-free engine that has no captured
      // session (e.g. AI Overviews). A captured session (chatgpt/gemini/copilot) uses the
      // portable-storageState path so the logged-in cookies seed a fresh context.
      if (haveProfile || (!cfg.needsSession && !storageState)) {
        fs.mkdirSync(profileDir, { recursive: true });
        const context = await chromium.launchPersistentContext(profileDir, {
          headless: false, channel: "chrome", viewport: null, ..._ctxGeo,
          ...(proxy ? { proxy } : {}),
          args: ["--disable-blink-features=AutomationControlled", "--start-maximized"],
        });
        return { context, browser: null };
      }
      // Portable storageState path — fresh context seeded with the captured cookies.
      const browser = await chromium.launch({ headless: false, channel: "chrome", ...(proxy ? { proxy } : {}), args: ["--disable-blink-features=AutomationControlled", "--start-maximized"] });
      const context = await browser.newContext({ storageState, viewport: null, ..._ctxGeo });
      return { context, browser };
    };
    const _seed = async (context) => { try { await context.addInitScript(() => { Object.defineProperty(navigator, "webdriver", { get: () => undefined }); }); } catch {} };
    const _shut = async (c, b) => { try { await _withTimeout(Promise.resolve(c?.close?.()), 12000, "ctx close"); } catch {} try { await _withTimeout(Promise.resolve(b?.close?.()), 12000, "browser close"); } catch {} };

    // One process per engine on this host: the report worker and the Visibility Engine's
    // one-prompt CLI (scripts/geo-run-one.mjs) share these profiles (engineLock.js).
    const { acquireEngineLock, LOCK_BUSY } = await import("./engineLock.js");
    const _lockWait = Number(process.env.GEO_ENGINE_LOCK_WAIT_MS ?? 15 * 60 * 1000);
    const _release = await acquireEngineLock(ek, { waitMs: _lockWait, owner: process.env.GEO_ENGINE_LOCK_OWNER || "geo-worker" });
    if (!_release) {
      for (const p of prompts) responses.push({ ...tagFor(p), error: `${LOCK_BUSY}: another GEO process is using the ${ek} browser on this host` });
      continue;
    }

    let context = null, browser = null;
    // REF-06: proxied engines are metered (bytes per prompt, summed per engine); direct engines are not billed by GB.
    let meter = null, engineBytes = 0, meteredPrompts = 0;
    const _meter = () => { if (proxy && context) meter = meterContextBytes(context); };
    const _takeBytes = async () => { if (!meter) return null; const b = await meter.settle(); meter.bytes = 0; engineBytes += b; meteredPrompts += 1; return b; };
    try {
      ({ context, browser } = await _withTimeout(_open(), LAUNCH_HARD_MS, `${ek} launch`));
      await _seed(context);
      _meter();
      for (const p of prompts) {
        try {
          // HARD WALL: a wedged Chrome page must never stall the whole scan. If one prompt
          // exceeds the cap we record it as an error and move on — one slow engine can't hang
          // the worker (the root cause of the never-completing run).
          const _r = await _withTimeout(askInContext(context, cfg, p.prompt, proxyCountry, regionLabel, geoTarget), PROMPT_HARD_MS, `${cfg.name} ask`);
          // §16 — capture per-run metadata, same fields as the Browserless transport.
          // raw_html / parse_confidence / screenshot ride along from `_r` via the spread.
          const _bytes = await _takeBytes();
          responses.push({
            ...(_r), brand: p.brand, theme: p.theme, promptId: p.id,
            ...(_bytes != null ? { proxy_bytes: _bytes } : {}),
            region: _regionMeta,
            geo_target: geoTarget,
            timestamp: new Date().toISOString(),
            answer_length: String(_r?.answerText || "").length,
            citation_count: Array.isArray(_r?.citations) ? _r.citations.length : 0,
            attempts: 1,
          });
        }
        catch (err) {
          const _bytes = await _takeBytes();
          responses.push({ ...tagFor(p), error: String(err?.message || err), geo_target: geoTarget, ...(_bytes != null ? { proxy_bytes: _bytes } : {}) });
          // A hard timeout usually means the page/context wedged — recycle it so the rest of
          // this engine's prompts aren't poisoned by one stuck answer.
          if (/timed out/i.test(String(err?.message || ""))) {
            meter?.stop(); meter = null;
            await _shut(context, browser); context = null; browser = null;
            try { ({ context, browser } = await _withTimeout(_open(), LAUNCH_HARD_MS, `${ek} relaunch`)); await _seed(context); _meter(); }
            catch { break; }   // cannot reopen → stop this engine; the others still run
          }
        }
      }
    } catch (err) {
      for (const p of prompts) responses.push({ ...tagFor(p), error: String(err?.message || err) });
    } finally {
      meter?.stop();
      await _shut(context, browser); _release();
      await _ledgerProxy(ek, engineBytes, meteredPrompts);
    }
  }
  return responses;
}

// ── Transport: API engines (Claude) — no browser ────────────────────────────
async function _runApi({ engineKeys, prompts, proxyCountry, regionLabel = "" }) {
  const responses = [];
  // §16 region label for the metadata, mirroring the Browserless transport.
  const _regionMeta = String(regionLabel || "").trim() || (_isGlobal(proxyCountry) ? "global" : (proxyCountry || "in"));
  for (const ek of engineKeys) {
    const cfg = ENGINES[ek];
    // #cost — the Claude engine runs paid web_search PER prompt. On big/full runs cap it
    // to a representative sample (GEO_CLAUDE_SAMPLE, e.g. 20) so it doesn't web-search 200×
    // — the browser engines still cover all prompts at ₹0. 0/unset = run every prompt.
    const sample = Number(process.env.GEO_CLAUDE_SAMPLE) || 0;
    const enginePrompts = (ek === "claude" && sample > 0) ? prompts.slice(0, sample) : prompts;
    let capped = null; // the monthly Claude limit refused a call: the rest of this run is skipped, not asked
    for (const p of enginePrompts) {
      const tag = { brand: p.brand, theme: p.theme, promptId: p.id };
      if (capped) { responses.push({ engine: cfg?.name || ek, prompt: p.prompt, ...tag, error: capped, ai_paused: true }); continue; }
      try {
        if (ek === "claude") {
          const _r = await askClaudeAPI(p.prompt, regionLabel);
          // §16 — capture per-run metadata, same fields as the Browserless transport.
          // raw_html ("") / parse_confidence ride along from `_r` via the spread.
          responses.push({
            ...(_r), ...tag,
            region: _regionMeta,
            timestamp: new Date().toISOString(),
            answer_length: String(_r?.answerText || "").length,
            citation_count: Array.isArray(_r?.citations) ? _r.citations.length : 0,
            attempts: 1,
          });
        }
        else throw new Error(`No API adapter for engine "${ek}"`);
      } catch (err) {
        if (err?.code === "CLAUDE_CAP_REACHED") capped = err.message;
        responses.push({ engine: cfg?.name || ek, prompt: p.prompt, ...tag, error: String(err?.message || err), ...(capped ? { ai_paused: true } : {}) });
      }
    }
  }
  return responses;
}

// ── Unified runner ───────────────────────────────────────────────────────────
// Splits engines by type: API engines (Claude) run keyless via the SDK; the rest
// run on the LOCAL host's Chrome (captured .geo-sessions profiles). Browserless removed.
// `transport` is accepted for back-compat but every value now resolves to local.
async function _runPrompts({ mode, engineKeys, prompts, brandSet, proxyCountry, regionLabel = "" }) {
  if (mode !== "live") return mockResponses({ brandSet, prompts, engineKeys });
  const apiKeys = engineKeys.filter((k) => ENGINES[k]?.type === "api");
  const browserKeys = engineKeys.filter((k) => ENGINES[k] && ENGINES[k].type !== "api");
  const out = [];
  if (apiKeys.length) out.push(...(await _runApi({ engineKeys: apiKeys, prompts, proxyCountry, regionLabel })));
  if (browserKeys.length) out.push(...(await _runLocal({ engineKeys: browserKeys, prompts, proxyCountry, regionLabel })));
  return out;
}

// ── Orchestrator: SoV / Citation scan ────────────────────────────────────────
export async function runGeoScan(opts = {}) {
  const {
    mode = "mock",
    transport = "local",   // local captured profiles on the worker host (Browserless removed)
    brand,
    clientDomain = "",
    competitors = [],
    competitorDomains = [],
    industry = "",
    marketplaces = [],
    location = "",
    proxyCountry = "in",    // residential-IP country (matches the report's market)
    regionLabel = "",       // optional STATE/CITY label (e.g. "Mumbai, Maharashtra"),
                            // woven into the localized query; proxy stays country-level.
    engineKeys = ["chatgpt", "gemini", "aioverviews", "perplexity", "claude"],
    sessions = {},          // { chatgpt: storageState, gemini: ..., ... }
    prompts: customPrompts,
  } = opts;

  if (!brand) throw new Error("runGeoScan: `brand` is required.");
  const brandSet = [brand, ...competitors].filter(Boolean);
  const prompts = customPrompts || buildGeoPrompts({ brand, industry, marketplaces, location });

  const responses = await _runPrompts({ mode, transport, engineKeys, prompts, sessions, proxyCountry, brandSet, regionLabel });

  return {
    brandSet,
    client: brand,
    clientDomain,
    competitorDomains,
    prompts,
    responses: responses.filter((r) => !r.error),
    errors: responses.filter((r) => r.error),
  };
}

// ── Orchestrator: Marketplace / directory presence scan ──────────────────────
// Drives all engines with the per-brand marketplace template (client + each
// competitor). Feed `responses` straight into buildMarketplaceIntelligence().
export async function runMarketplaceScan(opts = {}) {
  const {
    mode = "mock",
    transport = "local",   // Browserless removed — local host Chrome only
    client,
    clientSite = "",
    clientDomain = "",
    competitors = [],
    marketplaces,
    proxyCountry = "in",
    regionLabel = "",       // optional STATE/CITY label, threaded into localized queries.
    engineKeys = ["chatgpt", "gemini", "aioverviews", "perplexity", "claude"],
    sessions = {},
  } = opts;

  const brand = client || opts.brand;
  if (!brand) throw new Error("runMarketplaceScan: `client` (brand) is required.");
  const mps = marketplaces && marketplaces.length ? marketplaces : MARKETPLACES;
  const site = clientSite || clientDomain;
  const prompts = buildMarketplacePrompts({ client: brand, clientSite: site, competitors, marketplaces: mps });
  const brandSet = [brand, ...competitors.map((c) => (typeof c === "string" ? c : c.name))].filter(Boolean);

  const responses = await _runPrompts({ mode, transport, engineKeys, prompts, sessions, proxyCountry, brandSet, regionLabel });

  return {
    client: brand,
    clientSite: site,
    competitors,
    marketplaces: mps,
    prompts,
    responses: responses.filter((r) => !r.error),
    errors: responses.filter((r) => r.error),
  };
}

// ── Real-URL verifier (optional confidence booster for the synthesis) ────────
// Promotes a URL-backed marketplace finding to "verified" on a clean 200 + brand
// match. A block/timeout returns ok:false → NO promotion and NO penalty (the
// cross-LLM consensus confidence still stands). Used only on the live path.
export function makeUrlVerifier({ timeoutMs = 8000 } = {}) {
  return async function verifyUrl(url, brand = "") {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch(url, {
        redirect: "follow", signal: ctrl.signal,
        headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36" },
      });
      clearTimeout(t);
      if (!res.ok) return { ok: false };
      let matched = true;
      try {
        const body = (await res.text()).toLowerCase();
        if (brand) matched = body.includes(String(brand).toLowerCase().split(" ")[0]);
      } catch { /* body unreadable — keep matched=true (200 is enough) */ }
      return { ok: true, matched };
    } catch { return { ok: false }; }
  };
}
