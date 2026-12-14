// src/lib/seo/geo/extractors.js
// ─────────────────────────────────────────────────────────────────────────────
// Per-engine answer + citation extraction for the GEO collector.
//
// Two halves:
//   1. extractAnswerDom(doc, spec): runs INSIDE the engine page (page.evaluate) and also under
//      jsdom in the unit tests (scripts/test-geo-extractors.mjs). It must stay self-contained:
//      no reference to anything outside its own body, because Playwright ships it as source text.
//      It returns the raw read: answer text, raw links, completion flags, and the page's interface
//      text (everything outside the answer) for wall detection.
//   2. finalizeExtraction(engine, raw, opts): plain Node. Turns the raw read into the collector
//      result: clean answer, citations [{url,title,domain}] (redirects unwrapped, own links dropped,
//      deduped), an honest parse_confidence, or an error_code when the page did not really show an
//      answer (signup_wall, login_wall, challenge, incomplete_answer, parse_failed).
//
// Selectors were calibrated against real pages captured on the VPS on 2026-12-10.
//
// 3. Private mode (owner rule 2026-12-10): every prompt runs in a temporary chat, incognito, a
//    logged-out page or a stateless search, so no answer is shaped by earlier prompts, history,
//    memory or personalization. readPrivacySignals(doc, spec) reads the page state before the
//    prompt is typed (in page, self-contained) and privateModeVerdict(engine, signals) decides the
//    private_mode, or "not_private" when it cannot be confirmed (the prompt is then not asked).
// ─────────────────────────────────────────────────────────────────────────────

// Interface text that means "no answer was really shown". Matched on the page text OUTSIDE the
// answer root (and on the answer itself when it is short), never on the user's own prompt.
const WALLS = [
  { code: "signup_wall", rx: /sign up and repeat your request|sign up to (?:continue|get (?:an )?answers?|keep (?:chatting|asking))|create (?:a free |an )?account to continue/i },
  { code: "login_wall", rx: /log ?in to continue|sign in to continue|you(?:'|’)ve reached (?:our|the) limit|you have reached (?:our|the) limit|limit (?:reached|exceeded) for (?:free|logged.out)|please (?:log|sign) in to (?:use|continue)/i },
  { code: "challenge", rx: /verify you are human|performing security verification|checking your browser|unusual traffic from your computer|complete the captcha|just a moment\.\.\./i },
];

// Per-engine page specs (data only: they cross into the page as JSON).
export const ENGINE_SPECS = {
  aioverviews: {
    engine: "aioverviews",
    base: "https://www.google.com/",
    // The AI Overview block. Google now renders it with the AI Mode markup (data-subtree="aimc",
    // data-container-id="main-col"); the older attrid / aria-label forms stay as fallbacks.
    rootSels: ['div[jsname][data-rl]:has([data-subtree="aimc"])', 'div[data-attrid="AIOverview"]', '[data-attrid*="AIOverview" i]', 'div[jsname][data-rl]'],
    pick: "first",
    minRootText: 40,
    textSels: ['[data-container-id="main-col"]'],
    // Source chips ("Finifi", "Tally Solutions +2") sit inline in the answer; the highlight markers
    // are screen-reader text; the heading and "AI Mode reply for ..." line are chrome.
    dropSel: '[data-skip-highlighting],[data-ignore-copy],[role="heading"],span[data-animation-atomic],[data-animation-atomic],[aria-label$="related results"],[data-src-id],ul:has([data-src-id])',
    linkScope: "root",
    extraLinkSels: [],
    // Google keeps parts of the rendered block under display:none wrappers (and a dumped page has
    // no layout), so visibility is not a usable filter here: the drop list above does the work.
    ignoreVisibility: true,
    completeClosest: '[data-complete="true"]',
    ownDomains: ["google.com", "google.co.in", "gstatic.com", "googleusercontent.com", "googleapis.com"],
    privacy: {
      loggedInSel: 'a[aria-label^="Google Account"],a[href*="accounts.google.com/SignOutOptions"]',
      loggedOutSel: 'a[href*="accounts.google.com/ServiceLogin"]',
    },
  },
  gemini: {
    engine: "gemini",
    base: "https://gemini.google.com/",
    rootSels: ["model-response"],
    pick: "last",
    minRootText: 1,
    textSels: ["message-content", ".model-response-text"],
    // "?" superscripts on glossary terms, follow-up suggestion chips, footnote numbers.
    dropSel: 'sup[hide-from-message-actions],sources-list,source-footnote,sources-carousel,sources-carousel-inline,source-inline-chip,.source-inline-chip-container,message-actions,model-response-disclaimers,hallucination-disclaimer,thinking-overlay,.cdk-visually-hidden',
    linkScope: "root",
    extraLinkSels: ["context-sidebar a[href]", "sources-sidebar a[href]", "deep-research-source-lists a[href]"],
    completeSel: 'copy-button, button[aria-label="Copy"], message-actions',
    stopSel: 'button[aria-label="Stop response"],button[aria-label="Stop generating"],button[data-test-id="stop-button"]',
    ownDomains: ["google.com", "gstatic.com", "googleusercontent.com", "googleapis.com"],
    // Logged out (the stored Google session is expired): a "Sign in" button and no account avatar.
    // Logged in: a temporary chat is required (its notice says it will not appear in recent chats).
    privacy: {
      priorTurnSel: "user-query",
      loggedOutButtonRx: "^sign in$",
      loggedInSel: 'a[aria-label^="Google Account"]',
      privateTextRx: "temporary chat[\\s\\S]{0,200}(won.t|will not) (appear|be saved)|(won.t|will not) (appear|be saved)[\\s\\S]{0,120}temporary chat",
      privateButtonRx: "^(turn off |exit |close )temporary chat",
      enableButtonRx: "^temporary chat$",
    },
  },
  chatgpt: {
    engine: "chatgpt",
    base: "https://chatgpt.com/",
    rootSels: ['[data-message-role="assistant"]', '[data-message-author-role="assistant"]'],
    pick: "last",
    minRootText: 1,
    textSels: ["[data-assistant-markdown-root]", ".markdown"],
    dropSel: '[data-testid*="carousel" i],[aria-roledescription="carousel"],[role="toolbar"]',
    linkScope: "text",
    // Opened by the "View sources" control (collector clicks it once the answer is complete).
    extraLinkSels: ['[data-testid*="source" i] a[href]', 'section[aria-label*="source" i] a[href]', 'aside a[href]', '[role="dialog"]:has(a[href*="utm_source=chatgpt.com"]) a[href]'],
    completeAttr: "data-message-complete",
    stopSel: 'button[data-testid="stop-button"],button[aria-label="Stop streaming"],button[aria-label*="Stop generating" i]',
    ownDomains: ["chatgpt.com", "openai.com", "oaiusercontent.com", "oaistatic.com"],
    // Logged out: "Log in" / "Sign up for free" buttons (no account, no memory, no history).
    // Logged in: the prompt must run in a Temporary Chat (?temporary-chat=true), whose start screen
    // says it will not appear in history or use/update memory.
    privacy: {
      priorTurnSel: '[data-message-author-role="user"]',
      loggedOutButtonRx: "^(log in|sign up for free|sign up)$",
      loggedInSel: '[data-testid="accounts-profile-button"],[data-testid="profile-button"]',
      privateTextRx: "temporary chat[\\s\\S]{0,300}(won.t|will not) appear in (your )?history|(won.t|will not) appear in (your )?history[\\s\\S]{0,200}memory",
      privateButtonRx: "^turn off temporary chat",
      privateUrlRx: "[?&]temporary-chat=true",
    },
  },
  perplexity: {
    engine: "perplexity",
    base: "https://www.perplexity.ai/",
    rootSels: ['[id^="markdown-content"]', 'div.prose', '.prose'],
    pick: "longest",
    minRootText: 1,
    textSels: [],
    // Inline source chips ("tallysolutions +1") are not answer text; their URL is read from
    // data-pplx-citation-url (the chip often has no <a> at all on the logged-in page).
    dropSel: '[data-testid*="citation" i] .sr-only,[data-pplx-citation-url],[data-testid="trusted-citation-check"]',
    linkScope: "root",
    citeAttr: "data-pplx-citation-url",
    extraLinkSels: ['[data-testid*="source" i] a[href]', 'div:has(> [data-testid="sources-list"]) a[href]'],
    // The answer's action bar renders once the answer is finished.
    completeDocSel: 'button[aria-label="Helpful"],button[aria-label="Not helpful"],button[aria-label="Fork"]',
    stopSel: 'button[aria-label*="Stop" i]',
    // The full source list ("10 sources") is the thread's Links tab; the collector opens it once the
    // answer is complete and reads it with extractSourcesPanel (the answer node is gone on that tab).
    sourcesTabRx: "^links$",
    answerTabRx: "^answer$",
    sourcesPanelSel: '[role="tabpanel"] a[href]',
    ownDomains: ["perplexity.ai", "pplx.ai"],
    // Logged in (bot account): Incognito ("You're incognito", the toggle then reads "Exit incognito").
    // The toggle lives in the page session only: a new page starts non-incognito, so it is switched on
    // for every prompt. Logged out: "Sign in"/"Sign up" buttons (no account at all).
    privacy: {
      priorTurnSel: '[id^="markdown-content"],div.prose',
      loggedOutButtonRx: "^(sign in|sign up|log in|sign in or create an account)$",
      privateButtonRx: "^exit incognito$",
      privateTextRx: "you(?:'|’)re incognito",
      enableButtonRx: "^use incognito",
    },
  },
};

// ── 1. In-page read (self-contained) ─────────────────────────────────────────
export function extractAnswerDom(doc, spec) {
  var q = function (root, sel) { try { return Array.prototype.slice.call(root.querySelectorAll(sel)); } catch (e) { return []; } };
  var tlen = function (e) { return String(e.textContent || "").length; };
  var root = null;
  for (var i = 0; i < spec.rootSels.length && !root; i++) {
    var all = q(doc, spec.rootSels[i]).filter(function (e) { return tlen(e) >= (spec.minRootText || 1); });
    if (!all.length) continue;
    if (spec.pick === "last") root = all[all.length - 1];
    else if (spec.pick === "longest") root = all.reduce(function (a, b) { return tlen(b) > tlen(a) ? b : a; });
    else root = all[0];
  }
  var textRoot = null;
  if (root) {
    for (var j = 0; j < (spec.textSels || []).length && !textRoot; j++) {
      var t = q(root, spec.textSels[j]).filter(function (e) { return tlen(e) > 0; });
      if (t.length) textRoot = t[0];
    }
    if (!textRoot) textRoot = root;
  }
  var DROP = 'script,style,noscript,template,svg,button,input,textarea,select,nav,[role="button"],[aria-hidden="true"],[hidden]' + (spec.dropSel ? "," + spec.dropSel : "");
  var isDropped = function (el) { try { return el.matches(DROP); } catch (e) { return false; } };
  var win = doc.defaultView;
  var invisible = function (el) {
    if (spec.ignoreVisibility) return false;
    if (typeof el.checkVisibility === "function") return !el.checkVisibility({ visibilityProperty: true });
    try { var st = win && win.getComputedStyle ? win.getComputedStyle(el) : null; return !!st && (st.display === "none" || st.visibility === "hidden"); } catch (e) { return false; }
  };
  var BLOCK = { P: 1, DIV: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, PRE: 1, UL: 1, OL: 1, BLOCKQUOTE: 1, TABLE: 1, TR: 1, SECTION: 1, ARTICLE: 1 };
  var walk = function (node, skipEl) {
    if (node.nodeType === 3) return node.textContent || "";
    if (node.nodeType !== 1) return "";
    if (skipEl && node === skipEl) return "\n";
    if (isDropped(node) || invisible(node)) return "";
    var tag = node.tagName;
    if (tag === "BR") return "\n";
    var parts = [];
    for (var c = node.firstChild; c; c = c.nextSibling) parts.push(walk(c, skipEl));
    var text = parts.join("");
    if (tag === "TD" || tag === "TH") return text.trim() + " | ";
    if (tag === "LI" && node.parentElement) {
      var p = node.parentElement;
      if (p.tagName === "OL") {
        var lis = Array.prototype.filter.call(p.children, function (n) { return n.tagName === "LI"; });
        text = (Number(p.getAttribute("start") || 1) + lis.indexOf(node)) + ". " + text.trim();
      } else if (p.tagName === "UL") text = "- " + text.trim();
    }
    return BLOCK[tag] ? "\n" + text + "\n" : text;
  };
  var tidy = function (s) {
    return String(s || "").replace(/[ \t ]+/g, " ").replace(/ *\| *\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  };
  var text = textRoot ? tidy(walk(textRoot, null)) : "";

  var links = [];
  var base = doc.baseURI && /^https?:/.test(doc.baseURI) ? doc.baseURI : spec.base;
  var pushLink = function (a) {
    var href = a.getAttribute("href") || "";
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return;
    var abs; try { abs = new URL(href, base).href; } catch (e) { return; }
    var title = String(a.getAttribute("aria-label") || a.getAttribute("title") || a.textContent || "").replace(/\s+/g, " ").trim();
    links.push({ url: abs, title: title.slice(0, 300) });
  };
  if (root) q(spec.linkScope === "text" ? textRoot : root, "a[href]").forEach(pushLink);
  if (root && spec.citeAttr) {
    q(root, "[" + spec.citeAttr + "]").forEach(function (el) {
      var u = el.getAttribute(spec.citeAttr) || "";
      if (!/^https?:/i.test(u)) return;
      var lab = q(el, "[aria-label]").map(function (n) { return n.getAttribute("aria-label") || ""; }).filter(function (t) { return t && !/^trusted domain$/i.test(t); })[0];
      var title = String(lab || el.textContent || "").replace(/\+\d+\s*$/, "").replace(/\s+/g, " ").trim();
      links.push({ url: u, title: title.slice(0, 300) });
    });
  }
  (spec.extraLinkSels || []).forEach(function (sel) { q(doc, sel).forEach(pushLink); });

  var complete = false;
  if (root && spec.completeAttr) complete = root.hasAttribute(spec.completeAttr) && root.getAttribute(spec.completeAttr) !== "false";
  if (root && !complete && spec.completeClosest) complete = !!root.closest(spec.completeClosest) || q(root, spec.completeClosest).length > 0;
  if (root && !complete && spec.completeSel) complete = q(root, spec.completeSel).length > 0;
  if (root && !complete && spec.completeDocSel) complete = q(doc, spec.completeDocSel).length > 0;
  var generating = false;
  if (spec.stopSel) generating = q(doc, spec.stopSel).some(function (b) { return !invisible(b); });

  // Interface text outside the answer, for wall detection (capped).
  var iface = "";
  if (doc.body) iface = tidy(walk(doc.body, root)).replace(/\s+/g, " ").slice(0, 6000);
  var html = root ? String(root.innerHTML || "").slice(0, 20000) : "";
  return { found: !!root, html: html, text: text.slice(0, 20000), links: links.slice(0, 200), complete: complete, generating: generating, interfaceText: iface, title: String(doc.title || "").slice(0, 200) };
}

// Playwright form: one expression string, so the function travels as source text.
export function inPageExpression(spec) {
  return "(" + extractAnswerDom.toString() + ")(document, " + JSON.stringify(spec) + ")";
}

// The engine's separate source list (Perplexity's Links tab): [{url, title}]. Self-contained like
// extractAnswerDom. A card holds the site name, the URL and the page title; the title is its first
// text line that is neither the URL nor the bare site name.
export function extractSourcesPanel(doc, spec) {
  var out = [];
  if (!spec.sourcesPanelSel) return out;
  var base = doc.baseURI && /^https?:/.test(doc.baseURI) ? doc.baseURI : spec.base;
  var nodes; try { nodes = Array.prototype.slice.call(doc.querySelectorAll(spec.sourcesPanelSel)); } catch (e) { nodes = []; }
  nodes.forEach(function (a) {
    var href = a.getAttribute("href") || "";
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) return;
    var abs; try { abs = new URL(href, base).href; } catch (e) { return; }
    var leaves = [];
    var walk = function (n) {
      if (n.nodeType === 3) { var t = String(n.textContent || "").replace(/\s+/g, " ").trim(); if (t) leaves.push(t); return; }
      if (n.nodeType !== 1 || /^(SCRIPT|STYLE|SVG|svg|IMG)$/.test(n.tagName)) return;
      for (var c = n.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(a);
    var host = ""; try { host = new URL(abs).hostname.replace(/^www\./, ""); } catch (e) {}
    var title = leaves.filter(function (t) { return !/^https?:\/\//i.test(t) && t.length > 3 && host.indexOf(t.toLowerCase()) !== 0 && t.toLowerCase() !== host; })[0] || a.getAttribute("aria-label") || "";
    out.push({ url: abs, title: String(title).slice(0, 300) });
  });
  return out.slice(0, 100);
}

export function sourcesPanelExpression(spec) {
  return "(" + extractSourcesPanel.toString() + ")(document, " + JSON.stringify(spec) + ")";
}

// Page state that decides the private mode, read BEFORE the prompt is typed. Self-contained.
//   loggedOutUi: the page shows log-in / sign-up controls (no account in use)
//   loggedInUi:  the page shows the account control
//   privateUi:   the engine's own temporary / incognito marker is on
//   priorTurns:  earlier prompts or answers visible in this chat (must be 0)
export function readPrivacySignals(doc, spec) {
  var p = spec.privacy || {};
  var q = function (sel) { if (!sel) return []; try { return Array.prototype.slice.call(doc.querySelectorAll(sel)); } catch (e) { return []; } };
  var win = doc.defaultView;
  var shown = function (el) {
    if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true });
    try { var st = win && win.getComputedStyle ? win.getComputedStyle(el) : null; return !st || (st.display !== "none" && st.visibility !== "hidden"); } catch (e) { return true; }
  };
  var label = function (el) { return String(el.getAttribute("aria-label") || el.textContent || "").replace(/\s+/g, " ").trim(); };
  var controls = q('button,a,[role="button"],[role="menuitem"]').filter(shown);
  var anyLabel = function (rx) { if (!rx) return false; var r = new RegExp(rx, "i"); return controls.some(function (el) { return r.test(label(el)); }); };
  var anySel = function (sel) { return q(sel).some(shown); };
  var bodyText = String((doc.body && (doc.body.innerText || doc.body.textContent)) || "").replace(/\s+/g, " ");
  var url = String((doc.location && doc.location.href) || "");
  return {
    loggedOutUi: anyLabel(p.loggedOutButtonRx) || anySel(p.loggedOutSel),
    loggedInUi: anySel(p.loggedInSel),
    privateUi: anyLabel(p.privateButtonRx) || (p.privateTextRx ? new RegExp(p.privateTextRx, "i").test(bodyText) : false),
    canEnable: anyLabel(p.enableButtonRx),
    priorTurns: q(p.priorTurnSel).filter(function (e) { return String(e.textContent || "").trim().length > 0; }).length,
    onPrivateUrl: p.privateUrlRx ? new RegExp(p.privateUrlRx, "i").test(url) : false,
    url: url.slice(0, 300),
  };
}

export function privacyExpression(spec) {
  return "(" + readPrivacySignals.toString() + ")(document, " + JSON.stringify(spec) + ")";
}

// ── 2. Node side ─────────────────────────────────────────────────────────────
function _host(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } }
function _ownDomain(host, own) { return own.some((d) => host === d || host.endsWith("." + d) || (d === "google.com" && /(^|\.)google\.[a-z.]+$/.test(host))); }

// Google /url?q= and /url?url= wrappers carry the destination in the query. /goto?url=<token> does
// not (opaque token): the collector resolves those with one redirect-less request (resolveGoogleGoto).
export function unwrapRedirect(url) {
  let u;
  try { u = new URL(url); } catch { return url; }
  const host = u.hostname.toLowerCase();
  if (/(^|\.)google\.[a-z.]+$/.test(host) && u.pathname === "/url") {
    const dest = u.searchParams.get("q") || u.searchParams.get("url");
    if (dest && /^https?:\/\//i.test(dest)) return dest;
  }
  return url;
}

export function isGoogleGoto(url) {
  try { const u = new URL(url); return /(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === "/goto"; } catch { return false; }
}

// utm tags the engines add to their outbound links (?utm_source=chatgpt.com) are not part of the
// cited page.
function _cleanUrl(url) {
  const u = new URL(url);
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k);
  return u.href;
}

export function normalizeCitations(links, { ownDomains = [], resolved = {} } = {}) {
  const out = [];
  const seen = new Map();
  for (const l of links || []) {
    let url = String(l?.url || "");
    if (resolved[url]) url = resolved[url];
    url = unwrapRedirect(url);
    let u;
    try { u = new URL(url); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) continue;
    const host = u.hostname.toLowerCase();
    if (!host.includes(".") || _ownDomain(host, ownDomains)) continue;
    const href = _cleanUrl(url);
    const title = String(l?.title || "").replace(/\s+/g, " ").trim();
    // Same page cited twice (http/https, www, trailing slash) counts once.
    const key = href.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/(?=$|\?)/, "");
    if (seen.has(key)) {
      // Keep the most descriptive title (a source card's page title beats a chip's site name).
      const prev = seen.get(key);
      if (title.length > prev.title.length) prev.title = title;
      continue;
    }
    const c = { url: href, title, domain: host.replace(/^www\./, "") };
    seen.set(key, c);
    out.push(c);
  }
  return out;
}

export function detectWall(raw, prompt = "") {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const asked = norm(prompt);
  let iface = norm(raw?.interfaceText);
  if (asked) iface = iface.split(asked).join(" ");
  const answer = norm(raw?.text);
  for (const w of WALLS) {
    if (w.rx.test(iface)) return w.code;
    if (answer && answer.length < 400 && w.rx.test(answer)) return w.code;
  }
  if (/^just a moment/i.test(norm(raw?.title))) return "challenge";
  return null;
}

// Short replies that are the engine's own error message, not an answer (Gemini: "I seem to be
// encountering an error. Can I try something else for you?").
const _STUB_RX = /^(something went wrong|an error occurred|network error|please try again|try again later)|\b(i (?:seem to be |am |'m )?encounter(?:ing|ed) an error|something went wrong|an error occurred|could you try again|(?:i'm|i am) having a hard time (?:fulfilling|with) (?:your|this) request|can i (?:help you with|try) something else)\b/i;

// Interface/state text that must never be stored as an answer (seen on 2026-12-10 before the
// calibrated extractors: ChatGPT UI action JSON, Perplexity's tab strip, raw script/JSON blobs).
const _JUNK_RX = /^\s*[\[{]\s*"|ng-action|conversation\.scroll-to-message|AnswerLinksImages|^(?:Answer\s*)?Links\s*Images\s*Share/i;

// raw → { answerText, citation_details, parse_confidence } or { error, error_code }.
// opts.final: the wait is over (answer complete or time ran out); before that a missing answer is
// "keep waiting", not an error.
export function finalizeExtraction(engine, raw, { prompt = "", resolved = {}, final = true } = {}) {
  const spec = ENGINE_SPECS[engine];
  if (!spec) throw new Error(`no extractor spec for ${engine}`);
  const name = { aioverviews: "Google AI Overviews", gemini: "Gemini", chatgpt: "ChatGPT", perplexity: "Perplexity" }[engine] || engine;
  const wall = detectWall(raw, prompt);
  let text = String(raw?.text || "").trim();
  if (engine === "aioverviews") text = text.replace(/^AI Overview\s*/i, "").replace(/^AI Mode reply for [^\n]*\n/i, "").trim();
  const asked = String(prompt || "").replace(/\s+/g, " ").trim();
  const textIsPrompt = asked && text.replace(/\s+/g, " ").trim() === asked;

  if (engine === "aioverviews") {
    // No AI Overview on this query is a real result (empty answer), not a failure.
    if (!raw?.found || text.length < 40) return { answerText: "", citation_details: [], parse_confidence: raw?.found ? 0.3 : 0.2 };
  } else {
    // A wall shown INSIDE the answer node (short text that is the wall itself) is a wall too.
    const answerIsWall = wall && text.length < 600 && WALLS.some((w) => w.code === wall && w.rx.test(text.replace(/\s+/g, " ")));
    if (wall && (!raw?.found || text.length < 80 || textIsPrompt || answerIsWall)) {
      const why = { signup_wall: "the page asked to sign up before answering", login_wall: "the page asked to log in before answering", challenge: "the page showed a security check instead of an answer" }[wall];
      return { error: `${name}: ${why} (${wall}); no answer was collected`, error_code: wall };
    }
    if (!raw?.found || !text || textIsPrompt) {
      return { error: `${name}: no answer element found on the page (parse_failed)`, error_code: "parse_failed" };
    }
    if (_JUNK_RX.test(text)) {
      return { error: `${name}: the answer node held interface text, not an answer (parse_failed)`, error_code: "parse_failed" };
    }
    if (text.length < 400 && _STUB_RX.test(text)) {
      return { error: `${name}: the engine showed an error message instead of an answer (engine_error)`, error_code: "engine_error" };
    }
    if (final && !raw.complete && raw.generating) {
      return { error: `${name}: the answer was still being written when time ran out (incomplete_answer)`, error_code: "incomplete_answer" };
    }
  }
  const citation_details = normalizeCitations(raw.links, { ownDomains: spec.ownDomains, resolved });
  const unresolved = (raw.links || []).some((l) => isGoogleGoto(l.url) && !resolved[l.url]);
  let parse_confidence;
  if (raw.complete) parse_confidence = citation_details.length ? 0.95 : 0.85;
  else parse_confidence = citation_details.length ? 0.8 : 0.7; // answer settled without the engine's own done marker
  if (unresolved) parse_confidence = Math.min(parse_confidence, 0.7);
  if (wall) parse_confidence = Math.min(parse_confidence, 0.6);
  return { answerText: text.slice(0, 8000), citation_details: citation_details.slice(0, 50), parse_confidence };
}

// ── 3. Private-mode verdict (plain Node) ─────────────────────────────────────
export const PRIVATE_MODES = ["temporary", "incognito", "logged_out", "stateless"];

// Logged-in state from the page controls first (what the chat actually runs as), then the engine's
// session endpoint (apiUser) when the page is ambiguous. null = cannot tell.
// opts.apiSession: apiUser came from the engine's own session endpoint (chatgpt, perplexity). Then a
// "Log in"/"Sign up" control on the page never outweighs an account the endpoint reports: an upsell
// button on a logged-in page must not pass as logged out (fail closed: null).
export function resolveLoggedIn({ loggedOutUi = false, loggedInUi = false } = {}, apiUser = null, { apiSession = false } = {}) {
  if (loggedInUi && !loggedOutUi) return true;
  if (loggedOutUi && !loggedInUi) return apiSession && apiUser === true ? null : false;
  return typeof apiUser === "boolean" ? apiUser : null;
}

// signals: readPrivacySignals() output plus loggedIn (resolveLoggedIn). Returns
// { ok:true, private_mode } or { ok:false, error_code:"not_private", reason }.
export function privateModeVerdict(engine, s = {}) {
  const no = (reason) => ({ ok: false, error_code: "not_private", reason });
  if (Number(s.priorTurns) > 0) return no("earlier prompts or answers are visible in this chat");
  const li = s.loggedIn;
  switch (engine) {
    case "aioverviews":
      // Google Search is per query; only a signed-in Google account adds history/personalization.
      if (li === true) return no("a Google account is signed in on the search page");
      return li === false ? { ok: true, private_mode: "stateless" } : no("could not tell whether a Google account is signed in");
    case "claude":
      return { ok: true, private_mode: "stateless" }; // API request: no account memory or history
    case "chatgpt":
      if (li === false) return { ok: true, private_mode: "logged_out" };
      if (li === true) return s.onPrivateUrl && s.privateUi ? { ok: true, private_mode: "temporary" } : no("Temporary Chat could not be confirmed on the logged-in page");
      return no("could not tell whether the page is logged in");
    case "perplexity":
      if (s.privateUi) return { ok: true, private_mode: "incognito" };
      if (li === false) return { ok: true, private_mode: "logged_out" };
      return no("Incognito could not be confirmed on the logged-in page");
    case "gemini":
      if (li === false) return { ok: true, private_mode: "logged_out" };
      if (li === true) return s.privateUi ? { ok: true, private_mode: "temporary" } : no("Temporary chat could not be confirmed on the logged-in page");
      return no("could not tell whether the page is logged in");
    default:
      return no(`no private-mode check for ${engine}`);
  }
}

// ── "+N sources" chips (item #12) ────────────────────────────────────────────
// ChatGPT and Perplexity render a cited source as a chip ("100xFounder +2", "tallysolutions +1"):
// the "+N" means N more sources sit behind the chip and are only listed once it is opened. Every
// chip inside the answer is marked here (data-dfz-chip="<i>") so the collector can click each one
// and read the list it opens with readChipPopover(). Self-contained (runs in the page and in jsdom).
export const SOURCE_CHIP_RX = "^\\+\\s?(\\d{1,3})(\\s+(more\\s+)?sources?)?$";
export const CHIP_POPOVER_SELS = [
  '[data-radix-popper-content-wrapper] a[href]', '[role="dialog"] a[href]', '[role="tooltip"] a[href]',
  '[role="menu"] a[href]', '[role="listbox"] a[href]', '[data-testid*="hovercard" i] a[href]', '[data-testid*="popover" i] a[href]',
];
export function markSourceChips(doc, spec) {
  var rx = /^\+\s?(\d{1,3})(\s+(more\s+)?sources?)?$/i; // = SOURCE_CHIP_RX (self-contained)
  var q = function (root, sel) { try { return Array.prototype.slice.call(root.querySelectorAll(sel)); } catch (e) { return []; } };
  var tlen = function (e) { return String(e.textContent || "").length; };
  var roots = [];
  for (var i = 0; i < spec.rootSels.length; i++) {
    var all = q(doc, spec.rootSels[i]).filter(function (e) { return tlen(e) >= (spec.minRootText || 1); });
    if (all.length) { roots = spec.pick === "last" ? [all[all.length - 1]] : all; break; }
  }
  var out = [], seen = [];
  roots.forEach(function (root) {
    q(root, "span,button,a,div").forEach(function (el) {
      if (el.children.length > 1) return;
      var t = String(el.textContent || "").replace(/\s+/g, " ").trim();
      var m = rx.exec(t);
      if (!m) return;
      // The clickable chip: the nearest button / citation wrapper, else the chip's parent.
      var target = el.closest('button,[role="button"],a,[data-pplx-citation-url]') || el.parentElement || el;
      if (seen.indexOf(target) >= 0) return;
      seen.push(target);
      var idx = out.length;
      try { target.setAttribute("data-dfz-chip", String(idx)); } catch (e) {}
      var label = String(target.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
      out.push({ index: idx, more: Number(m[1]), label: label });
    });
  });
  return out.slice(0, 40);
}
export function sourceChipsExpression(spec) {
  return "(" + markSourceChips.toString() + ")(document, " + JSON.stringify(spec) + ")";
}
// Links in whatever list a chip opened (popover, hover card, dialog): [{url, title}].
export function readChipPopover(doc, sels) {
  var out = [];
  (sels || []).forEach(function (sel) {
    var nodes; try { nodes = Array.prototype.slice.call(doc.querySelectorAll(sel)); } catch (e) { nodes = []; }
    nodes.forEach(function (a) {
      var href = a.getAttribute("href") || "";
      if (!/^https?:\/\//i.test(href)) return;
      if (out.some(function (o) { return o.url === href; })) return;
      out.push({ url: href, title: String(a.textContent || a.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 300) });
    });
  });
  return out.slice(0, 100);
}
export function chipPopoverExpression(sels = CHIP_POPOVER_SELS) {
  return "(" + readChipPopover.toString() + ")(document, " + JSON.stringify(sels) + ")";
}

// ── Target-market geolocation per engine (item #12) ──────────────────────────
// Every browser engine runs with the site's target country: browser locale + Accept-Language +
// timezone for all of them, Google's hl/gl URL parameters where the engine reads them (AI Overviews
// hl+gl, Gemini hl), and the residential proxy pinned to that country when the proxy supports a
// per-country username (GEO_LOCAL_PROXY_COUNTRY_USER, e.g. "{user}__cr.{cc}"). The applied values
// are recorded on each run as geo_target; in_market says honestly whether the network egress was
// really in that country (false when the engine ran direct from a host in another country).
const _TZ = { in: "Asia/Kolkata", us: "America/New_York", gb: "Europe/London", uk: "Europe/London", au: "Australia/Sydney", ca: "America/Toronto", ae: "Asia/Dubai", sg: "Asia/Singapore", de: "Europe/Berlin", fr: "Europe/Paris", nz: "Pacific/Auckland", ie: "Europe/Dublin", za: "Africa/Johannesburg" };
export function normalizeCountry(c) {
  const s = String(c == null ? "" : c).trim().toLowerCase();
  if (!s || s === "global" || s === "intl") return "";
  const cc = s === "uk" ? "gb" : s;
  return /^[a-z]{2}$/.test(cc) ? cc : "";
}
export function geoTargetFor(engine, proxyCountry, { proxyServer = "", proxyEngines = [], countryUserTemplate = "", hostCountry = "in", username = "" } = {}) {
  const cc = normalizeCountry(proxyCountry);
  const host = normalizeCountry(hostCountry) || "in";
  const locale = cc ? `en-${cc.toUpperCase()}` : "en-US";
  const t = {
    country: cc || null, locale, accept_language: cc ? `${locale},en;q=0.9` : "en-US,en;q=0.9",
    timezone: (cc && _TZ[cc]) || null, hl: null, gl: null, url_params: {},
  };
  if (engine === "aioverviews") { t.hl = "en"; t.gl = cc || null; }
  else if (engine === "gemini") { t.hl = locale; }
  if (t.hl) t.url_params.hl = t.hl;
  if (t.gl) t.url_params.gl = t.gl;
  // Proxy: listed engines always; any engine when a per-country username exists and the target
  // country differs from the host's own country (the bare host IP would answer for the wrong market).
  const canPin = Boolean(proxyServer && countryUserTemplate && cc);
  const useProxy = Boolean(proxyServer) && (proxyEngines.includes(engine) || (canPin && cc !== host));
  let proxyUser = username || undefined;
  if (useProxy && canPin) proxyUser = countryUserTemplate.replace("{user}", username || "").replace("{cc}", cc);
  t.egress = useProxy ? "proxy" : "direct_host";
  t.proxy_country = useProxy && canPin ? cc : null;  // null: the proxy's own default, not pinned
  t.host_country = host;
  t.in_market = !cc ? null : useProxy ? (canPin ? true : null) : cc === host;
  return { target: t, proxy: useProxy ? { server: proxyServer, username: proxyUser } : null };
}
// Adds the engine's hl / gl parameters to its entry URL (keeps any existing query).
export function withGeoParams(url, target) {
  const p = target?.url_params || {};
  if (!Object.keys(p).length) return url;
  try { const u = new URL(url); for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v); return u.href; } catch { return url; }
}
