// node --test scripts/test-live-check.mjs
// After-apply live check (src/lib/plugin/liveCheck.js) with a mocked fetch: no network.
import test from "node:test";
import assert from "node:assert/strict";
import { readHead, classify, checkChangeLive, sameSite, bustUrl, inspectLink, normText, duplicateTags } from "../src/lib/plugin/liveCheck.js";

const page = (title, desc) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<meta content="${desc}" name="description"><meta property="og:description" content="og text"></head><body><svg><title>icon</title></svg></body></html>`;
const fetchOf = (html, { status = 200, url = "https://www.example.com/a/" } = {}) => {
  const calls = [];
  const f = async (u, opts) => { calls.push({ u, opts }); return { ok: status < 400, status, url, text: async () => html }; };
  f.calls = calls;
  return f;
};

test("readHead decodes entities and finds the description in any attribute order", () => {
  const h = readHead(page("Widgets &amp; Tools &#8211; Acme", "Hand made   widgets &quot;built&quot; to last"));
  assert.equal(h.title, "Widgets & Tools - Acme");
  assert.equal(h.description, 'Hand made widgets "built" to last');
  assert.deepEqual(readHead("<html><head></head></html>"), { title: null, description: null, counts: { title: 0, description: 0, canonical: 0, robots: 0 } });
});

test("duplicate head tags are counted and fail the check (plan M18)", () => {
  const html = '<html><head><title>A title</title><meta name="description" content="One"><link rel="canonical" href="https://a.test/x/"><meta name="robots" content="index"><!-- <title>commented</title> --><svg><title>icon</title></svg>' +
    '<meta content="Two" name="description"><link href="https://a.test/x/" rel="canonical"></head></html>';
  const head = readHead(html);
  assert.deepEqual(head.counts, { title: 1, description: 2, canonical: 2, robots: 1 });
  assert.equal(head.description, "One");
  assert.deepEqual(duplicateTags(head), [{ tag: "description", count: 2 }, { tag: "canonical", count: 2 }]);
  const d = classify({ field: "seo_description", expected: "One", previous: "Old", head });
  assert.equal(d.status, "live");
  assert.equal(d.tag_count, 2);
  assert.equal(d.passes_rules, false);
  assert.ok(d.rule_issues.some((x) => x.rule === "head.duplicate_tag"));
  assert.ok(!d.rule_issues.some((x) => /[\u2013\u2014]/.test(x.note)));
  const t = classify({ field: "seo_title", expected: "A title", previous: "Old", head });
  assert.equal(t.tag_count, 1);
  assert.ok(!t.rule_issues.some((x) => x.rule === "head.duplicate_tag"));
  // Heads built by hand (no counts) keep the old behaviour.
  assert.equal(classify({ field: "seo_title", expected: "x", previous: "y", head: { title: "x" } }).tag_count, null);
});

test("normText matches the changes route normalisation", () => {
  assert.equal(normText("  a <b>bold</b>\n &lt;tag&gt; &#039;x&#039; "), "a bold <tag> 'x'");
});

test("classify: live, old still served, different", () => {
  const head = { title: "New SEO title here | Acme", description: "New description" };
  assert.equal(classify({ field: "seo_title", expected: "New SEO title here", previous: "Old title", head }).status, "live");
  assert.equal(classify({ field: "seo_description", expected: "New description", previous: "Old", head }).status, "live");
  assert.equal(classify({ field: "seo_description", expected: "Newer", previous: "New description", head }).status, "old_still_served");
  const d = classify({ field: "seo_description", expected: "Newer", previous: "Older", head });
  assert.equal(d.status, "different");
  assert.equal(d.seen_value, "New description");
  // An empty description restored by a rollback is live when the page has none.
  assert.equal(classify({ field: "seo_description", expected: "", previous: "x", head: { title: "t", description: null } }).status, "live");
});

test("checkChangeLive fetches with a cache buster, manual redirects and a browser UA", async () => {
  const f = fetchOf(page("Fresh title for the page", "d"));
  const r = await checkChangeLive({ url: "https://example.com/a/", field: "seo_title", after: "Fresh title for the page", before: "Old" }, "example.com", { fetchImpl: f, now: 42 });
  assert.equal(r.status, "live");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].u, "https://example.com/a/?dfve_live_check=42");
  assert.equal(f.calls[0].opts.redirect, "manual");
  assert.match(f.calls[0].opts.headers["user-agent"], /Mozilla\/5\.0/);
  assert.ok(f.calls[0].opts.signal);
});

test("checkChangeLive: page cache serving the old text", async () => {
  const r = await checkChangeLive({ url: "https://example.com/a/", field: "seo_description", after: "New", before: "Old desc" }, "example.com", { fetchImpl: fetchOf(page("t", "Old desc")) });
  assert.equal(r.status, "old_still_served");
  assert.equal(r.seen_value, "Old desc");
});

test("checkChangeLive: HTTP error, network error, other host", async () => {
  const c = { url: "https://example.com/a/", field: "seo_title", after: "x", before: "y" };
  assert.equal((await checkChangeLive(c, "example.com", { fetchImpl: fetchOf("", { status: 503 }) })).error, "HTTP 503");
  const boom = async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); };
  const t = await checkChangeLive(c, "example.com", { fetchImpl: boom });
  assert.equal(t.status, "fetch_failed");
  assert.match(t.error, /timed out/);
  let called = false;
  const r = await checkChangeLive({ ...c, url: "https://evil.test/a/" }, "example.com", { fetchImpl: async () => { called = true; } });
  assert.equal(r.status, "fetch_failed");
  assert.equal(called, false);
});

test("checkChangeLive: redirects stay on the website, private hosts refused, body capped", async () => {
  const c = { url: "https://example.com/a/", field: "seo_title", after: "Fresh title for the page", before: "Old" };
  const redir = (to) => ({ ok: false, status: 301, headers: { get: (h) => (h === "location" ? to : null) }, text: async () => "" });
  const seq = (...rs) => { const calls = []; const f = async (u) => { calls.push(u); return rs.shift(); }; f.calls = calls; return f; };
  // same site (www) redirect is followed
  const ok = seq(redir("https://www.example.com/a/"), { ok: true, status: 200, text: async () => page("Fresh title for the page", "d") });
  const r1 = await checkChangeLive(c, "example.com", { fetchImpl: ok });
  assert.equal(r1.status, "live");
  assert.equal(r1.final_url, "https://www.example.com/a/");
  // redirect to another host (e.g. an internal address) is refused, never fetched
  const bad = seq(redir("http://169.254.169.254/latest/meta-data/"), { ok: true, status: 200, text: async () => page("secret", "s") });
  const r2 = await checkChangeLive(c, "example.com", { fetchImpl: bad });
  assert.equal(r2.status, "fetch_failed");
  assert.equal(bad.calls.length, 1);
  // assertHost refuses a host that resolves privately
  let fetched = false;
  const r3 = await checkChangeLive(c, "example.com", { fetchImpl: async () => { fetched = true; }, assertHost: async () => { throw new Error("site host does not resolve to a public address"); } });
  assert.equal(r3.status, "fetch_failed");
  assert.equal(fetched, false);
  // a huge streamed body is cut at 3 MB
  let reads = 0;
  const big = { ok: true, status: 200, body: { getReader: () => ({ read: async () => (reads++ > 100 ? { done: true } : { done: false, value: new Uint8Array(1_000_000) }), cancel: async () => {} }) } };
  const r4 = await checkChangeLive(c, "example.com", { fetchImpl: async () => big });
  assert.equal(r4.status, "different");
  assert.ok(reads <= 4);
});

test("helpers", () => {
  assert.equal(sameSite("https://www.example.com/x", "example.com"), true);
  assert.equal(sameSite("ftp://example.com/x", "example.com"), false);
  assert.equal(bustUrl("https://example.com/a/?p=1", 5), "https://example.com/a/?p=1&dfve_live_check=5");
  assert.equal(inspectLink("sc-domain:example.com", "https://example.com/a/"), "https://search.google.com/search-console/inspect?resource_id=sc-domain%3Aexample.com&id=https%3A%2F%2Fexample.com%2Fa%2F");
});

// QA G06: the served text is also run through the crawl's length and keyword first rules.
test("classify reports the crawl rules the served text fails", async () => {
  const { ruleIssues, META_RULES } = await import("../src/lib/plugin/liveCheck.js");
  const ok = "Payroll services for small firms and startups | Acme";
  assert.ok(ok.length >= META_RULES.title_min && ok.length <= META_RULES.title_max);
  const live = classify({ field: "seo_title", expected: ok, previous: "Old", head: { title: ok }, keyword: "payroll services" });
  assert.equal(live.status, "live");
  assert.deepEqual(live.rule_issues, []);
  assert.equal(live.passes_rules, true);
  // A title template adds the site name: the applied text is live, but the page title is now too long.
  const wrapped = classify({ field: "seo_title", expected: ok, previous: "Old", head: { title: `${ok} | Acme Widgets Ltd` } });
  assert.equal(wrapped.status, "live");
  assert.equal(wrapped.passes_rules, false);
  assert.deepEqual(wrapped.rule_issues.map((x) => x.rule), ["title.too_long"]);
  // Keyword first: same 3 character offset as the engine rule.
  assert.deepEqual(ruleIssues({ field: "seo_title", text: `An ${ok}`, keyword: "payroll services" }), []);
  assert.equal(ruleIssues({ field: "seo_title", text: `The ${ok}`, keyword: "payroll services" }).length, 1, "4 characters is past the offset");
  assert.deepEqual(ruleIssues({ field: "seo_title", text: "Acme Ltd: payroll services for small firms and startups", keyword: "payroll services" }).map((x) => x.rule), ["meta_rules.keyword_first"]);
  assert.deepEqual(ruleIssues({ field: "seo_description", text: "Too short" }).map((x) => x.rule), ["meta.too_short"]);
  const none = classify({ field: "seo_description", expected: "x", previous: "y", head: { title: "t", description: null } });
  assert.equal(none.passes_rules, null);
  assert.ok(![...live.rule_issues, ...wrapped.rule_issues].some((x) => /[–—]/.test(x.note)));
});
