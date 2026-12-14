// node --test scripts/test-geo-extractors.mjs
// GEO engine extractors (src/lib/seo/geo/extractors.js) against sanitized pages captured on the VPS
// on 2026-12-10 (scripts/fixtures/geo-extractors: answer subtrees only, tracking attributes, ids,
// images, comments and Google redirect tokens stripped or replaced). No network, no browser.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM, VirtualConsole } from "jsdom";
import {
  ENGINE_SPECS, extractAnswerDom, inPageExpression, finalizeExtraction,
  normalizeCitations, unwrapRedirect, isGoogleGoto, detectWall,
  extractSourcesPanel, sourcesPanelExpression, readPrivacySignals, privacyExpression,
  privateModeVerdict, resolveLoggedIn, PRIVATE_MODES,
} from "../src/lib/seo/geo/extractors.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "geo-extractors");
const load = (name, url) => new JSDOM(readFileSync(path.join(FIX, name), "utf8"), { url, virtualConsole: new VirtualConsole() }).window.document;
const read = (engine, name) => extractAnswerDom(load(name, ENGINE_SPECS[engine].base), ENGINE_SPECS[engine]);
const NO_JUNK = /Highlight start|Highlight end|AI Mode reply|related results|ng-action|conversation\.scroll|Sign up and repeat|\(!Zd\)|createPolicy/;

test("in-page expression is self-contained source that evaluates to the same read", () => {
  const doc = load("chatgpt-bookkeeping.html", "https://chatgpt.com/");
  const viaExpr = new doc.defaultView.Function("document", `return ${inPageExpression(ENGINE_SPECS.chatgpt)}`)(doc);
  assert.deepEqual(viaExpr.links, extractAnswerDom(doc, ENGINE_SPECS.chatgpt).links);
  assert.ok(viaExpr.text.length > 1000);
});

test("Google AI Overview: clean answer text, source cards resolved through /goto", () => {
  const raw = read("aioverviews", "aio-bookkeeping.html");
  assert.equal(raw.found, true);
  assert.equal(raw.complete, true);
  assert.ok(raw.links.length >= 10, `links ${raw.links.length}`);
  assert.ok(raw.links.every((l) => isGoogleGoto(l.url)));
  // The collector resolves each /goto with one redirect-less request; mock that here.
  const resolved = {};
  for (const l of raw.links) if (!resolved[l.url]) resolved[l.url] = `https://site-${Object.keys(resolved).length + 1}.example.in/page?utm_source=x#frag`;
  const fin = finalizeExtraction("aioverviews", raw, { prompt: "best bookkeeping software for startups in India", resolved });
  assert.match(fin.answerText, /^For most Indian startups, Zoho Books is the best all-around bookkeeping software/);
  assert.doesNotMatch(fin.answerText, NO_JUNK);
  assert.doesNotMatch(fin.answerText, /^AI Overview/);
  assert.doesNotMatch(fin.answerText, /\bFinifi\b|\bhisabkitab\b|\+2\b/); // inline source chips are not answer text
  const unique = new Set(raw.links.map((l) => l.url)).size;
  assert.equal(fin.citation_details.length, unique);
  for (const c of fin.citation_details) {
    assert.match(c.url, /^https:\/\/site-\d+\.example\.in\/page$/); // utm + hash stripped
    assert.match(c.domain, /^site-\d+\.example\.in$/);
    assert.ok(c.title.length > 0);
  }
  // A source card's page title wins over a chip's site name for the same URL.
  assert.ok(fin.citation_details.some((c) => c.title.length > 25));
  assert.equal(fin.parse_confidence, 0.95);
});

test("Google AI Overview: unresolved /goto links are dropped and confidence is capped", () => {
  const raw = read("aioverviews", "aio-crm.html");
  const fin = finalizeExtraction("aioverviews", raw, { prompt: "how to choose a CRM for a small business", resolved: {} });
  assert.match(fin.answerText, /^To choose a CRM for a small business/);
  assert.doesNotMatch(fin.answerText, NO_JUNK);
  assert.deepEqual(fin.citation_details, []);
  assert.ok(fin.parse_confidence <= 0.7);
});

test("Google AI Overview: no overview on the page is an empty answer, not an error", () => {
  const doc = new JSDOM("<!doctype html><html><body><div id=search>organic results</div></body></html>").window.document;
  const fin = finalizeExtraction("aioverviews", extractAnswerDom(doc, ENGINE_SPECS.aioverviews), {});
  assert.equal(fin.error, undefined);
  assert.equal(fin.answerText, "");
  assert.deepEqual(fin.citation_details, []);
});

test("Gemini: completed answer, no glossary '?' markers, honest no-source result", () => {
  const raw = read("gemini", "gemini-crm.html");
  assert.equal(raw.found, true);
  assert.equal(raw.complete, true);
  const fin = finalizeExtraction("gemini", raw, { prompt: "how to choose a CRM for a small business" });
  assert.match(fin.answerText, /^Choosing the right CRM for a small business/);
  assert.doesNotMatch(fin.answerText, NO_JUNK);
  assert.doesNotMatch(fin.answerText, /You said|Gemini said|how to choose a CRM for a small businesshow/);
  assert.match(fin.answerText, /\n- /); // list structure kept
  assert.deepEqual(fin.citation_details, []); // logged-out Gemini showed no source links on this answer
  assert.equal(fin.parse_confidence, 0.85);
});

test("Gemini: an answer still being written is incomplete_answer, never page text", () => {
  const raw = read("gemini", "gemini-generating.html");
  assert.equal(raw.complete, false);
  assert.equal(raw.generating, true);
  const fin = finalizeExtraction("gemini", raw, { prompt: "how to choose a CRM for a small business" });
  assert.equal(fin.answerText, undefined);
  assert.ok(["incomplete_answer", "parse_failed"].includes(fin.error_code), fin.error_code);
});

test("ChatGPT: logged-out answer with inline source links (utm stripped), login dialog is not a wall", () => {
  const raw = read("chatgpt", "chatgpt-bookkeeping.html");
  assert.equal(raw.found, true);
  assert.equal(raw.complete, true);
  const fin = finalizeExtraction("chatgpt", raw, { prompt: "best bookkeeping software for startups in India" });
  assert.equal(fin.error, undefined);
  assert.match(fin.answerText, /Zoho Books/);
  assert.doesNotMatch(fin.answerText, NO_JUNK);
  assert.doesNotMatch(fin.answerText, /Continue with Google|Log in or sign up|View sources|Copy response/);
  assert.deepEqual(fin.citation_details.map((c) => c.domain), ["zoho.com", "tallysolutions.com", "busy.in", "vyaparapp.in", "mybillbook.in"]);
  assert.equal(fin.citation_details[0].url, "https://www.zoho.com/in/books/");
  assert.ok(fin.citation_details.every((c) => !/utm_/.test(c.url)));
  assert.equal(fin.parse_confidence, 0.95);
});

test("Perplexity: logged-out 'Sign up and repeat your request' is signup_wall", () => {
  const raw = read("perplexity", "perplexity-signup.html");
  const fin = finalizeExtraction("perplexity", raw, { prompt: "best bookkeeping software for startups in India" });
  assert.equal(fin.error_code, "signup_wall");
  assert.equal(fin.answerText, undefined);
  assert.match(fin.error, /sign up/);
});

test("wall detection ignores wall words inside the user's own prompt", () => {
  const prompt = "how do I verify you are human checks on my site";
  assert.equal(detectWall({ interfaceText: `New chat ${prompt} Share`, text: "A long real answer ".repeat(30) }, prompt), null);
  assert.equal(detectWall({ interfaceText: "Performing security verification", text: "" }, prompt), "challenge");
  assert.equal(detectWall({ interfaceText: "", text: "", title: "Just a moment..." }), "challenge");
});

test("a page with no answer node is parse_failed, a short error stub is engine_error", () => {
  const empty = { found: false, text: "", links: [], interfaceText: "Home Settings" };
  assert.equal(finalizeExtraction("chatgpt", empty, {}).error_code, "parse_failed");
  const stub = { found: true, complete: true, text: "Something went wrong. Please try again.", links: [], interfaceText: "" };
  assert.equal(finalizeExtraction("gemini", stub, {}).error_code, "engine_error");
  for (const t of ["I seem to be encountering an error. Can I try something else for you?", "I encountered an error doing what you asked. Could you try again?", "I'm having a hard time fulfilling your request. Can I help you with something else instead?"]) {
    assert.equal(finalizeExtraction("gemini", { ...stub, text: t }, {}).error_code, "engine_error", t);
  }
  // A real answer that merely mentions errors is not a stub.
  assert.equal(finalizeExtraction("gemini", { ...stub, text: "Error handling in CRMs: ".repeat(30) }, {}).error, undefined);
});

test("citation normalisation: Google /url redirects unwrapped, own links dropped, deduped", () => {
  assert.equal(unwrapRedirect("https://www.google.com/url?q=https://example.com/a%3Fb%3D1&sa=U"), "https://example.com/a?b=1");
  assert.equal(unwrapRedirect("https://example.com/x"), "https://example.com/x");
  const out = normalizeCitations([
    { url: "https://www.google.com/url?q=https://www.example.com/a", title: "A" },
    { url: "https://www.example.com/a#x", title: "A longer title" },
    { url: "https://support.google.com/gemini", title: "Help" },
    { url: "https://policies.google.co.in/privacy", title: "Privacy" },
    { url: "https://user:pw@evil.example/", title: "x" },
    { url: "javascript:void(0)", title: "x" },
    { url: "https://blog.other.org/p?utm_source=chatgpt.com&id=2", title: "" },
  ], { ownDomains: ENGINE_SPECS.gemini.ownDomains });
  assert.deepEqual(out, [
    { url: "https://www.example.com/a", title: "A longer title", domain: "example.com" },
    { url: "https://blog.other.org/p?id=2", title: "", domain: "blog.other.org" },
  ]);
});

test("UI junk or a wall inside the answer node is never an answer", () => {
  const base = { found: true, complete: true, generating: false, links: [], interfaceText: "" };
  const junk = finalizeExtraction("chatgpt", { ...base, text: '{"type":"ng-action","action":"conversation.scroll-to-message"} '.repeat(5) });
  assert.equal(junk.error_code, "parse_failed");
  const tabs = finalizeExtraction("perplexity", { ...base, text: "AnswerLinksImagesShare Download Comet " + "x".repeat(120) });
  assert.equal(tabs.error_code, "parse_failed");
  const wall = finalizeExtraction("perplexity", { ...base, text: "You have used your free searches for today. Sign up and repeat your request to get a full answer with sources from the web.", interfaceText: "Sign up and repeat your request" });
  assert.equal(wall.error_code, "signup_wall");
});

test("dedupe treats http/https, www and a trailing slash as one page", () => {
  const out = normalizeCitations([
    { url: "https://www.zoho.com/books/", title: "Zoho" },
    { url: "http://zoho.com/books", title: "Zoho Books for startups" },
    { url: "https://zoho.com/books/?utm_source=chatgpt.com", title: "" },
  ], { ownDomains: [] });
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Zoho Books for startups");
});

// ── Perplexity logged in (bot account, 2026-12-10) ──────────────────────────────────────────────
test("Perplexity logged in: answer without chip text, chip URLs read from data-pplx-citation-url, complete", () => {
  const raw = read("perplexity", "perplexity-loggedin-answer.html");
  assert.equal(raw.found, true);
  assert.equal(raw.complete, true); // the Helpful / Fork action bar is rendered
  assert.equal(raw.generating, false);
  const fin = finalizeExtraction("perplexity", raw, { prompt: "best accounting software for small businesses in India" });
  assert.equal(fin.error, undefined);
  assert.match(fin.answerText, /^There isn't one best option/);
  assert.doesNotMatch(fin.answerText, /tallysolutions|flowpeakconsulting|\+1\b|Trusted domain/); // chips are not answer text
  assert.doesNotMatch(fin.answerText, /Helpful|Fork|Ask a follow-up|sources/);
  assert.ok(fin.citation_details.length >= 4, `inline citations ${fin.citation_details.length}`);
  assert.ok(fin.citation_details.some((c) => c.domain === "tallysolutions.com"));
  assert.equal(fin.parse_confidence, 0.95);
});

test("Perplexity Links tab: every source with its page title, merged and deduped with the inline chips", () => {
  const doc = load("perplexity-loggedin-links.html", ENGINE_SPECS.perplexity.base);
  const panel = extractSourcesPanel(doc, ENGINE_SPECS.perplexity);
  assert.equal(panel.length, 10);
  assert.equal(panel[0].url, "https://www.flowpeakconsulting.com/blog/best-accounting-software-small-business-india");
  assert.equal(panel[0].title, "Best Accounting Software for Small Businesses in India (2026)");
  assert.ok(panel.every((l) => l.title && !/^https?:/.test(l.title)));
  const viaExpr = new doc.defaultView.Function("document", `return ${sourcesPanelExpression(ENGINE_SPECS.perplexity)}`)(doc);
  assert.deepEqual(viaExpr, panel);
  // The collector appends the panel to the answer read; overlapping URLs count once.
  const raw = read("perplexity", "perplexity-loggedin-answer.html");
  const fin = finalizeExtraction("perplexity", { ...raw, links: [...raw.links, ...panel] }, { prompt: "best accounting software for small businesses in India" });
  const domains = fin.citation_details.map((c) => c.domain);
  assert.equal(new Set(fin.citation_details.map((c) => c.url)).size, fin.citation_details.length);
  assert.ok(fin.citation_details.length >= 10 && fin.citation_details.length <= 14, `citations ${fin.citation_details.length}`);
  for (const d of ["flowpeakconsulting.com", "tallysolutions.com", "hellobooks.ai", "refrens.com"]) assert.ok(domains.includes(d), d);
  assert.ok(fin.citation_details.every((c) => !/perplexity\.ai/.test(c.url)));
});

// ── Private mode gate (owner rule 2026-12-10) ──────────────────────────────────────────────────
// Small pages built from the controls seen on the live engines on 2026-12-10.
const page = (body, url) => new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url, virtualConsole: new VirtualConsole() }).window.document;
const signals = (engine, body, url) => readPrivacySignals(page(body, url || ENGINE_SPECS[engine].base), ENGINE_SPECS[engine]);

test("private mode: ChatGPT logged out is logged_out; logged in needs a confirmed Temporary Chat", () => {
  const out = signals("chatgpt", '<button>Log in</button><button>Sign up for free</button><a href="/">New chat</a><div id="prompt-textarea" contenteditable="true"></div>');
  assert.equal(out.loggedOutUi, true);
  assert.deepEqual(privateModeVerdict("chatgpt", { ...out, loggedIn: resolveLoggedIn(out, false) }), { ok: true, private_mode: "logged_out" });
  const tmpBody = '<button data-testid="accounts-profile-button">Account</button><h1>Temporary Chat</h1><p>This chat won\'t appear in history, use or update ChatGPT\'s memory, or be used to train our models.</p>';
  const tmp = signals("chatgpt", tmpBody, "https://chatgpt.com/?temporary-chat=true");
  assert.equal(tmp.loggedInUi, true);
  assert.equal(tmp.privateUi, true);
  assert.equal(tmp.onPrivateUrl, true);
  assert.deepEqual(privateModeVerdict("chatgpt", { ...tmp, loggedIn: resolveLoggedIn(tmp, true) }), { ok: true, private_mode: "temporary" });
  // Same logged-in page without the temporary URL, or the URL without the notice: not private.
  const plain = signals("chatgpt", tmpBody, "https://chatgpt.com/");
  assert.equal(privateModeVerdict("chatgpt", { ...plain, loggedIn: true }).error_code, "not_private");
  const noNotice = signals("chatgpt", '<button data-testid="accounts-profile-button">Account</button><p>What can I help with?</p>', "https://chatgpt.com/?temporary-chat=true");
  assert.equal(privateModeVerdict("chatgpt", { ...noNotice, loggedIn: true }).error_code, "not_private");
  // Unknown login state is never assumed private.
  assert.equal(privateModeVerdict("chatgpt", { loggedIn: null }).error_code, "not_private");
});

test("private mode: Perplexity logged in must show Incognito; the toggle is offered when off", () => {
  const off = signals("perplexity", '<button aria-label="Use incognito: create anonymous sessions that aren\'t saved to your history and expire after 24 hours"></button><div contenteditable="true"></div>');
  assert.equal(off.privateUi, false);
  assert.equal(off.canEnable, true);
  const v = privateModeVerdict("perplexity", { ...off, loggedIn: resolveLoggedIn(off, true) });
  assert.equal(v.ok, false);
  assert.equal(v.error_code, "not_private");
  const on = signals("perplexity", '<button aria-label="Exit incognito"></button><p>You’re incognito</p><div contenteditable="true"></div>');
  assert.equal(on.privateUi, true);
  assert.deepEqual(privateModeVerdict("perplexity", { ...on, loggedIn: true }), { ok: true, private_mode: "incognito" });
  // A thread that already holds an answer is never reused for a new prompt.
  const used = signals("perplexity", '<button aria-label="Exit incognito"></button><div class="prose"><p>An earlier answer</p></div>');
  assert.equal(used.priorTurns, 1);
  assert.equal(privateModeVerdict("perplexity", { ...used, loggedIn: true }).error_code, "not_private");
  // Logged out (no account at all) is private too.
  const lo = signals("perplexity", "<button>Sign in</button><button>Sign up</button>");
  assert.deepEqual(privateModeVerdict("perplexity", { ...lo, loggedIn: resolveLoggedIn(lo, false, { apiSession: true }) }), { ok: true, private_mode: "logged_out" });
  // A "Sign up" upsell on a page whose session endpoint reports an account is NOT logged out: without
  // a confirmed Incognito the prompt is refused.
  const upsell = signals("perplexity", "<button>Sign up</button><div contenteditable=\"true\"></div>");
  assert.equal(resolveLoggedIn(upsell, true, { apiSession: true }), null);
  assert.equal(privateModeVerdict("perplexity", { ...upsell, loggedIn: resolveLoggedIn(upsell, true, { apiSession: true }) }).error_code, "not_private");
  const cgUpsell = signals("chatgpt", "<button>Log in</button><div contenteditable=\"true\"></div>", "https://chatgpt.com/");
  assert.equal(privateModeVerdict("chatgpt", { ...cgUpsell, loggedIn: resolveLoggedIn(cgUpsell, true, { apiSession: true }) }).error_code, "not_private");
});

test("private mode: Gemini logged out with no earlier turns; Google search signed out is stateless", () => {
  const g = signals("gemini", '<button>Sign in</button><button aria-label="Main menu"></button><rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>', "https://gemini.google.com/app");
  assert.deepEqual(privateModeVerdict("gemini", { ...g, loggedIn: resolveLoggedIn(g, null) }), { ok: true, private_mode: "logged_out" });
  const turns = signals("gemini", "<button>Sign in</button><user-query>earlier prompt</user-query>", "https://gemini.google.com/app");
  assert.equal(privateModeVerdict("gemini", { ...turns, loggedIn: false }).error_code, "not_private");
  const gIn = signals("gemini", '<a aria-label="Google Account: Someone"></a><div contenteditable="true"></div>', "https://gemini.google.com/app");
  assert.equal(privateModeVerdict("gemini", { ...gIn, loggedIn: resolveLoggedIn(gIn, null) }).error_code, "not_private");
  const s = signals("aioverviews", '<a href="https://accounts.google.com/ServiceLogin?hl=en">Sign in</a>', "https://www.google.com/search?q=x&pws=0");
  assert.deepEqual(privateModeVerdict("aioverviews", { ...s, loggedIn: resolveLoggedIn(s, false) }), { ok: true, private_mode: "stateless" });
  const sIn = signals("aioverviews", '<a aria-label="Google Account: Someone (someone@example.com)" href="https://accounts.google.com/SignOutOptions"></a>', "https://www.google.com/search?q=x");
  assert.equal(privateModeVerdict("aioverviews", { ...sIn, loggedIn: resolveLoggedIn(sIn, true) }).error_code, "not_private");
  // A stale SID cookie with a visible "Sign in" link is signed out.
  assert.equal(resolveLoggedIn(s, true), false);
  // Signed-in state unknown (no page signal, cookies unreadable): refused, never assumed stateless.
  assert.equal(privateModeVerdict("aioverviews", { priorTurns: 0, loggedIn: resolveLoggedIn({}, null) }).error_code, "not_private");
});

test("private mode: unknown engines are refused, every mode is one of the four", () => {
  assert.equal(privateModeVerdict("copilot", {}).error_code, "not_private");
  assert.deepEqual(privateModeVerdict("claude", {}), { ok: true, private_mode: "stateless" });
  assert.deepEqual(PRIVATE_MODES, ["temporary", "incognito", "logged_out", "stateless"]);
  const doc = page("<button>Log in</button>", "https://chatgpt.com/");
  const viaExpr = new doc.defaultView.Function("document", `return ${privacyExpression(ENGINE_SPECS.chatgpt)}`)(doc);
  assert.deepEqual(viaExpr, readPrivacySignals(doc, ENGINE_SPECS.chatgpt));
});

// ── Item #12: "+N sources" chips and target-market geolocation ───────────────
import {
  markSourceChips, sourceChipsExpression, readChipPopover, chipPopoverExpression, CHIP_POPOVER_SELS,
  geoTargetFor, withGeoParams, normalizeCountry,
} from "../src/lib/seo/geo/extractors.js";

test("+N chips: ChatGPT answer chip is found and marked for the collector to open", () => {
  const doc = load("chatgpt-bookkeeping.html", "https://chatgpt.com/");
  const chips = markSourceChips(doc, ENGINE_SPECS.chatgpt);
  assert.ok(chips.length >= 1, `chips ${chips.length}`);
  assert.ok(chips.some((c) => c.more === 2 && /100xFounder/.test(c.label)));
  assert.equal(doc.querySelectorAll("[data-dfz-chip]").length, chips.length);
  // The phone-number "+91" outside the answer is never a chip.
  assert.ok(!chips.some((c) => c.more === 91));
});

test("+N chips: Perplexity inline citation chips are found inside the answer", () => {
  const doc = load("perplexity-loggedin-answer.html", "https://www.perplexity.ai/");
  const chips = markSourceChips(doc, ENGINE_SPECS.perplexity);
  assert.ok(chips.length >= 3, `chips ${chips.length}`);
  assert.ok(chips.every((c) => c.more >= 1));
  assert.ok(doc.querySelector('[data-dfz-chip][data-pplx-citation-url]'));
});

test("+N chips: no chips on an answer without them (Gemini)", () => {
  const doc = load("gemini-crm.html", ENGINE_SPECS.gemini.base);
  assert.deepEqual(markSourceChips(doc, ENGINE_SPECS.gemini), []);
});

test("+N chips: the opened list adds every source, which finalize keeps as citations", () => {
  const doc = load("chatgpt-chip-popover.html", "https://chatgpt.com/");
  const chips = markSourceChips(doc, ENGINE_SPECS.chatgpt);
  assert.equal(chips.length, 1);
  assert.equal(chips[0].more, 2);
  const pop = readChipPopover(doc, CHIP_POPOVER_SELS);
  assert.equal(pop.length, 3); // relative /settings is not a source
  const viaExpr = new doc.defaultView.Function("document", `return ${chipPopoverExpression()}`)(doc);
  assert.deepEqual(viaExpr, pop);
  const viaChips = new doc.defaultView.Function("document", `return ${sourceChipsExpression(ENGINE_SPECS.chatgpt)}`)(doc);
  assert.equal(viaChips.length, 1);
  const raw = extractAnswerDom(doc, ENGINE_SPECS.chatgpt);
  const before = finalizeExtraction("chatgpt", { ...raw, complete: true }, { prompt: "x" });
  const after = finalizeExtraction("chatgpt", { ...raw, complete: true, links: [...raw.links, ...pop] }, { prompt: "x" });
  const doms = (f) => new Set((f.citation_details || []).map((c) => c.domain));
  assert.ok(doms(after).size > doms(before).size, `${[...doms(before)]} -> ${[...doms(after)]}`);
  for (const d of ["site-a.example.in", "site-b.example.in", "site-c.example.in"]) assert.ok(doms(after).has(d), d);
});

test("geo target: Gemini runs with the site's country (hl, locale, timezone) and records it", () => {
  const { target, proxy } = geoTargetFor("gemini", "GB", { hostCountry: "in" });
  assert.equal(target.country, "gb");
  assert.equal(target.locale, "en-GB");
  assert.equal(target.hl, "en-GB");
  assert.equal(target.timezone, "Europe/London");
  assert.equal(target.accept_language, "en-GB,en;q=0.9");
  assert.equal(withGeoParams("https://gemini.google.com/app", target), "https://gemini.google.com/app?hl=en-GB");
  // No proxy configured: direct from an Indian host, honestly not in market.
  assert.equal(proxy, null);
  assert.equal(target.egress, "direct_host");
  assert.equal(target.in_market, false);
});

test("geo target: per-country proxy pins every engine to the target market", () => {
  const opts = { proxyServer: "http://proxy.example:823", proxyEngines: ["chatgpt", "perplexity"], countryUserTemplate: "{user}__cr.{cc}", hostCountry: "in", username: "u1" };
  const g = geoTargetFor("gemini", "us", opts);
  assert.equal(g.proxy.username, "u1__cr.us");
  assert.equal(g.target.proxy_country, "us");
  assert.equal(g.target.in_market, true);
  const c = geoTargetFor("chatgpt", "uk", opts);
  assert.equal(c.proxy.username, "u1__cr.gb");
  assert.deepEqual(c.target.url_params, {});
  // Target = host country: Gemini stays direct (the host IP is already in market).
  const home = geoTargetFor("gemini", "in", opts);
  assert.equal(home.proxy, null);
  assert.equal(home.target.in_market, true);
  // Proxy without a country template: used for the listed engines, but the country is not claimed.
  const unpinned = geoTargetFor("perplexity", "us", { ...opts, countryUserTemplate: "" });
  assert.equal(unpinned.proxy.username, "u1");
  assert.equal(unpinned.target.proxy_country, null);
  assert.equal(unpinned.target.in_market, null);
});

test("geo target: AI Overviews gets hl+gl; global scans set no country", () => {
  const a = geoTargetFor("aioverviews", "au");
  assert.deepEqual(a.target.url_params, { hl: "en", gl: "au" });
  assert.equal(withGeoParams("https://www.google.com/search?q=x", a.target), "https://www.google.com/search?q=x&hl=en&gl=au");
  const g = geoTargetFor("gemini", "global");
  assert.equal(g.target.country, null);
  assert.equal(g.target.in_market, null);
  assert.equal(normalizeCountry("intl"), "");
  assert.equal(normalizeCountry("xyz"), "");
});
