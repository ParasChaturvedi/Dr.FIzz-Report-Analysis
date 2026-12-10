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
