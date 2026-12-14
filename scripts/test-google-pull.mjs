// node --test scripts/test-google-pull.mjs
// App side Google and Bing pulls (src/lib/plugin/googleSite.js, bingSite.js) with mocked googleapis
// responses and an in-memory Mongo stand-in (no network, no database):
//   PDF-13  URL Inspection puts the current target URLs (latest ve_targets batch) first, records
//           targets_inspected / targets_total / targets_skipped, and stays inside the daily quota.
//   PDF-03  GA4 ai_landing_pages = [{ page, source, sessions }] on the ve_ga4_snapshots doc, filtered
//           on the AI sources; on error ai_landing_pages_error and no ai_landing_pages field.
//   B9-02   CSV import inserts a new snapshot every time and never changes an earlier one.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---------------- module mocks ---------------- */
const MOCKS = {
  googleapis: "export const google = new Proxy({}, { get: (_, k) => globalThis.__gp.google[k] });",
  "@/lib/cache/mongo": "export const getCollection = async (n) => globalThis.__gp.db.col(n); export const cacheConfigured = () => true;",
  "@/lib/googleOAuth": "export const getOAuthClient = () => ({ setCredentials() {} });",
  "@/lib/tokenStore": "export const encryptJson = (o) => JSON.stringify(o); export const decryptJson = (s) => JSON.parse(s || '{}');",
  "@/lib/plugin/businessProfile": "export const getProfile = async () => globalThis.__gp.profile ?? null;",
  "@/lib/auth/session": "export const getSessionUser = async () => null; export const readSessionCookie = () => null;",
};
registerHooks({
  resolve(spec, ctx, next) {
    if (MOCKS[spec] != null) return { url: `mock:${spec}`, shortCircuit: true };
    if (spec.startsWith("@/")) return next(pathToFileURL(join(ROOT, "src", spec.slice(2) + (spec.endsWith(".js") ? "" : ".js"))).href, ctx);
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith("mock:")) return { format: "module", source: MOCKS[url.slice(5)], shortCircuit: true };
    return next(url, ctx);
  },
});

/* ---------------- in-memory collections ---------------- */
const get = (d, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), d);
const cmp = (a, b) => (a instanceof Date ? a.getTime() : a) - (b instanceof Date ? b.getTime() : b);
function match(doc, q) {
  return Object.entries(q).every(([k, v]) => {
    const x = get(doc, k);
    if (v && typeof v === "object" && !(v instanceof Date) && Object.keys(v).some((o) => o.startsWith("$"))) {
      return Object.entries(v).every(([op, w]) => (op === "$gte" ? x != null && cmp(x, w) >= 0 : op === "$exists" ? (x !== undefined) === w
        : op === "$in" ? w.includes(x) : op === "$ne" ? x !== w : (() => { throw new Error(`op ${op}`); })()));
    }
    return String(x) === String(v);
  });
}
function makeDb() {
  const store = {};
  let id = 0;
  const col = (name) => {
    const docs = (store[name] ||= []);
    const pick = (q, sort) => {
      const r = docs.filter((d) => match(d, q));
      if (sort) { const [[k, dir]] = Object.entries(sort); r.sort((a, b) => dir * cmp(get(a, k), get(b, k))); }
      return r;
    };
    return {
      async insertOne(d) { const doc = { _id: `id${++id}`, ...structuredClone(d) }; docs.push(doc); return { insertedId: doc._id }; },
      async findOne(q, o = {}) { const r = pick(q, o.sort)[0]; return r ? structuredClone(r) : null; },
      find(q, o = {}) { return { toArray: async () => pick(q, o.sort).map((d) => structuredClone(d)) }; },
      async updateOne(q, u) { const d = docs.find((x) => match(x, q)); if (d) Object.assign(d, u.$set || {}); return { matchedCount: d ? 1 : 0 }; },
      async updateMany() { return {}; },
    };
  };
  return { store, col };
}

/* ---------------- googleapis mock ---------------- */
function makeGoogle({ inspectFail = new Set(), aiError = null, aiRows = [], calls }) {
  return {
    searchconsole: () => ({
      searchanalytics: { query: async ({ requestBody: rb }) => {
        (calls.sa ||= []).push(rb);
        if (rb.dimensions.join() === "date" && rb.dimensionFilterGroups?.[0]?.filters.some((f) => f.dimension === "query"))
          return { data: { rows: [{ keys: ["2026-12-02"], clicks: 1, impressions: 9, position: 3.04 }, { keys: ["2026-12-01"], clicks: 0, impressions: 4, position: 5 }] } };
        if (rb.dimensions.join() === "query,page") return { data: { rows: [{ keys: ["best dentist", "https://ex.com/old-top"], clicks: 3, impressions: 40, position: 4 }] } };
        return { data: { rows: [] } };
      } },
      sitemaps: { list: async () => ({ data: { sitemap: [] } }) },
      urlInspection: { index: { inspect: async ({ requestBody }) => {
        calls.inspect.push(requestBody.inspectionUrl);
        if (inspectFail.has(requestBody.inspectionUrl)) throw new Error("quota");
        return { data: { inspectionResult: { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } } } };
      } } },
    }),
    analyticsdata: () => ({ properties: { runReport: async ({ requestBody: rb }) => {
      calls.ga4.push(rb);
      const dims = rb.dimensions.map((d) => d.name).join();
      if (dims === "landingPagePlusQueryString") return { data: { rows: [{ dimensionValues: [{ value: "/a" }], metricValues: [{ value: "9" }, { value: "5" }, { value: "1" }] }] } };
      if (dims === "sessionSource") return { data: { rows: [{ dimensionValues: [{ value: "google" }], metricValues: [{ value: "8" }] }, { dimensionValues: [{ value: "chatgpt.com" }], metricValues: [{ value: "2" }] }] } };
      if (dims === "landingPagePlusQueryString,sessionSource") {
        if (aiError) throw aiError;
        return { data: { rowCount: aiRows.length, rows: aiRows.map(([p, s, n]) => ({ dimensionValues: [{ value: p }, { value: s }], metricValues: [{ value: String(n) }] })) } };
      }
      throw new Error(`unexpected report ${dims}`);
    } } }),
    analyticsadmin: () => ({ properties: { dataStreams: { list: async () => ({ data: { dataStreams: [] } }) } } }),
  };
}

const SITE = { site_id: "gp-site", host: "ex.com", last_inventory: { sync_id: "s1" } };
const CONN = { _id: "c1", site_id: "gp-site", token_enc: JSON.stringify({ refresh_token: "x" }), gsc_property: "sc-domain:ex.com", ga4_property: "123" };

function setup(opts = {}) {
  const db = makeDb();
  const calls = { inspect: [], ga4: [], sa: [] };
  globalThis.__gp = { db, google: makeGoogle({ ...opts, calls }), profile: opts.profile ?? null };
  return { db, calls };
}
async function seedInventory(db, urls) {
  await db.col("plugin_inventory").insertOne({ site_id: SITE.site_id, sync_id: "s1",
    items: urls.map((u, i) => ({ url: u, status: "publish", type: "page", modified_gmt: `2026-12-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i % 60).padStart(2, "0")}` })) });
}
async function seedTargets(db, runId, createdAt, urls) {
  for (const u of urls) await db.col("ve_targets").insertOne({ site_id: SITE.site_id, run_id: runId, created_at: createdAt, action: u ? "optimise" : "create", target_url: u });
}

const G = await import("../src/lib/plugin/googleSite.js");
const B = await import("../src/lib/plugin/bingSite.js");

/* ---------------- PDF-13 ---------------- */
test("rotateTargets: never inspected targets first, then the least recently inspected", () => {
  const at = new Map([["https://ex.com/a", 300], ["https://ex.com/b", 100]]);
  assert.deepEqual(G.rotateTargets(["https://ex.com/a", "https://ex.com/b", "https://ex.com/c", "https://ex.com/d"], at),
    ["https://ex.com/c", "https://ex.com/d", "https://ex.com/b", "https://ex.com/a"]);
  assert.deepEqual(G.rotateTargets(["https://ex.com/x", "https://ex.com/y"], new Map()), ["https://ex.com/x", "https://ex.com/y"]);
});

test("planInspection: targets first (no utility filter), then inventory and top pages, capped by quota", () => {
  const p = G.planInspection(["https://ex.com/t1", "https://ex.com/privacy-policy"], ["https://ex.com/a", "https://ex.com/t1", "https://ex.com/cart"], ["https://ex.com/b"], 0);
  assert.deepEqual(p.list, ["https://ex.com/t1", "https://ex.com/privacy-policy", "https://ex.com/a", "https://ex.com/b"]);
  assert.deepEqual(p.targets, ["https://ex.com/t1", "https://ex.com/privacy-policy"]);
  const many = Array.from({ length: 250 }, (_, i) => `https://ex.com/t${i}`);
  assert.equal(G.planInspection(many, [], [], 0).list.length, 250); // targets may exceed INSPECT_MAX
  assert.equal(G.planInspection(Array.from({ length: 900 }, (_, i) => `https://ex.com/t${i}`), [], [], 0).list.length, G.INSPECT_TARGET_MAX);
  assert.equal(G.planInspection(many, [], [], G.INSPECT_DAILY_QUOTA - 30).list.length, 30); // only what is left today
  assert.equal(G.planInspection(many, [], [], G.INSPECT_DAILY_QUOTA + 5).list.length, 0);
  const few = G.planInspection([], Array.from({ length: 150 }, (_, i) => `https://ex.com/p${i}`), [], 0);
  assert.equal(few.list.length, G.INSPECT_MAX); // no targets: same cap as before
});

test("pullGoogle: target URLs of the newest ve_targets run are inspected first, skipped ones are listed", async () => {
  const { db, calls } = setup({ inspectFail: new Set(["https://ex.com/t-fail"]) });
  const inv = Array.from({ length: 120 }, (_, i) => `https://ex.com/page-${i}`);
  await seedInventory(db, inv);
  await seedTargets(db, "old-run", new Date(Date.now() - 7 * 86400000), ["https://ex.com/stale-target"]);
  const targets = ["https://ex.com/page-119", "https://ex.com/t-new", "https://ex.com/t-fail", null];
  await seedTargets(db, "new-run", new Date(), targets);
  await G.pullGoogle(SITE, CONN);
  const snap = db.store.ve_gsc_snapshots.at(-1);
  // Newest run only, targets first in batch order, then the inventory by modified date.
  assert.deepEqual(calls.inspect.slice(0, 3).sort(), ["https://ex.com/page-119", "https://ex.com/t-fail", "https://ex.com/t-new"]);
  assert.ok(!calls.inspect.includes("https://ex.com/stale-target"));
  assert.equal(calls.inspect.length, G.INSPECT_MAX);
  const s = snap.index_summary;
  assert.equal(s.targets_total, 3);
  assert.equal(s.targets_inspected, 2);
  assert.deepEqual(s.targets_failed, ["https://ex.com/t-fail"]);
  assert.deepEqual(s.targets_skipped, []);
  assert.equal(s.quota_used_before, 0);
  assert.equal(snap.index_status.filter((r) => r.target).length, 2);
});

test("pullGoogle: the daily quota already used on the property limits the pull and the rest is reported skipped", async () => {
  const { db, calls } = setup();
  await seedInventory(db, ["https://ex.com/x"]);
  await seedTargets(db, "r", new Date(), ["https://ex.com/t1", "https://ex.com/t2", "https://ex.com/t3"]);
  await db.col("ve_gsc_snapshots").insertOne({ site_id: SITE.site_id, property: CONN.gsc_property, created_at: new Date(Date.now() - 3600000),
    index_summary: { inspected: G.INSPECT_DAILY_QUOTA - 3, failed: 1 } });
  await db.col("ve_gsc_snapshots").insertOne({ site_id: "other", property: "sc-domain:other.com", created_at: new Date(), index_summary: { inspected: 5000, failed: 0 } });
  await G.pullGoogle(SITE, CONN);
  const s = db.store.ve_gsc_snapshots.at(-1).index_summary;
  assert.deepEqual(calls.inspect, ["https://ex.com/t1", "https://ex.com/t2"]);
  assert.equal(s.quota_used_before, G.INSPECT_DAILY_QUOTA - 2);
  assert.equal(s.targets_inspected, 2);
  assert.deepEqual(s.targets_skipped, ["https://ex.com/t3"]);
});

test("pullGoogle: no targets yet keeps the old behaviour and records zero targets", async () => {
  const { db, calls } = setup();
  await seedInventory(db, ["https://ex.com/a", "https://ex.com/thank-you"]);
  await G.pullGoogle(SITE, CONN);
  const s = db.store.ve_gsc_snapshots.at(-1).index_summary;
  assert.deepEqual(calls.inspect, ["https://ex.com/a", "https://ex.com/old-top"]);
  assert.equal(s.targets_total, 0);
  assert.equal(s.targets_inspected, 0);
  assert.deepEqual(s.targets_skipped, []);
});

/* ---------------- PDF-03 ---------------- */
test("pullGoogle: ai_landing_pages stores page, source and sessions for AI sources only", async () => {
  const { db, calls } = setup({ aiRows: [["/services/implants?utm=x", "chatgpt.com", 4], ["/", "perplexity.ai", 2], ["/blog", "google", 9], ["/faq", "Gemini.Google.com", 1]] });
  await G.pullGoogle(SITE, CONN);
  const doc = db.store.ve_ga4_snapshots.at(-1);
  assert.equal(doc.status, "ok");
  assert.deepEqual(doc.ai_landing_pages, [
    { page: "/services/implants?utm=x", source: "chatgpt.com", sessions: 4 },
    { page: "/", source: "perplexity.ai", sessions: 2 },
    { page: "/faq", source: "Gemini.Google.com", sessions: 1 },
  ]);
  assert.equal(doc.ai_landing_pages_error, null);
  const rb = calls.ga4.find((r) => r.dimensions.length === 2);
  assert.deepEqual(rb.dimensions.map((d) => d.name), ["landingPagePlusQueryString", "sessionSource"]);
  assert.deepEqual(rb.metrics.map((m) => m.name), ["sessions"]);
  const vals = rb.dimensionFilter.orGroup.expressions.map((e) => e.filter.stringFilter.value);
  assert.ok(vals.includes("chatgpt.com") && vals.includes("perplexity.ai") && vals.includes("claude.ai"));
  assert.ok(rb.dimensionFilter.orGroup.expressions.every((e) => e.filter.fieldName === "sessionSource" && e.filter.stringFilter.caseSensitive === false));
});

test("pullGoogle: no AI sessions is a real empty list", async () => {
  const { db } = setup({ aiRows: [] });
  await G.pullGoogle(SITE, CONN);
  assert.deepEqual(db.store.ve_ga4_snapshots.at(-1).ai_landing_pages, []);
});

test("pullGoogle: AI landing page report error leaves the field absent and records the error, GA4 still ok", async () => {
  const { db } = setup({ aiError: Object.assign(new Error("boom"), { errors: [{ message: "Field landingPagePlusQueryString is not valid" }] }) });
  await G.pullGoogle(SITE, CONN);
  const doc = db.store.ve_ga4_snapshots.at(-1);
  assert.equal(doc.status, "ok");
  assert.ok(!("ai_landing_pages" in doc));
  assert.match(doc.ai_landing_pages_error, /^GA4 AI landing pages: Field landingPagePlusQueryString is not valid/);
  assert.deepEqual(doc.ai_referrals, [{ source: "chatgpt.com", sessions: 2 }]); // existing fields unchanged
});

/* ---------------- B9-02 ---------------- */
test("importCsv: two imports create two snapshots and the first is unchanged", async () => {
  const { db } = setup();
  const q = "Top queries,Clicks,Impressions,CTR,Position\nbest dentist,5,100,5%,3.2\ndental implants,2,50,4%,7.9\n";
  const p = "Top pages,Clicks,Impressions,CTR,Position\nhttps://ex.com/a,4,80,5%,2.1\n";
  assert.deepEqual(await B.importCsv(SITE, { engine: "google", csv: q }, "u1"), { ok: true, engine: "google", kind: "queries", rows: 2 });
  const first = structuredClone(db.store.ve_gsc_snapshots[0]);
  assert.deepEqual(await B.importCsv(SITE, { engine: "google", csv: p }, "u1"), { ok: true, engine: "google", kind: "pages", rows: 1 });
  assert.equal(db.store.ve_gsc_snapshots.length, 2);
  assert.deepEqual(db.store.ve_gsc_snapshots[0], first); // first snapshot not touched
  const second = db.store.ve_gsc_snapshots[1];
  assert.notEqual(second._id, first._id);
  assert.deepEqual(second.top_pages.map((x) => x.page), ["https://ex.com/a"]);
  assert.deepEqual(second.top_queries, first.top_queries); // the other half is a copy
  assert.deepEqual(second.totals, first.totals);
  assert.deepEqual(second.carried_from, { snapshot_id: String(first._id), part: "queries", created_at: first.created_at });
  // A third import (same file again) is another new doc; neither earlier one changes.
  const before = structuredClone(db.store.ve_gsc_snapshots);
  await B.importCsv(SITE, { engine: "google", csv: q }, "u1");
  assert.equal(db.store.ve_gsc_snapshots.length, 3);
  assert.deepEqual(db.store.ve_gsc_snapshots.slice(0, 2), before);
});

test("importCsv: Bing import goes to ve_bing_snapshots and never into the Google collection", async () => {
  const { db } = setup();
  await B.importCsv(SITE, { engine: "bing", csv: "Keyword,Clicks,Impressions,Avg. Position\nseo,1,10,4\n" }, "u1");
  await B.importCsv(SITE, { engine: "bing", csv: "Keyword,Clicks,Impressions,Avg. Position\nseo,2,20,3\n" }, "u1");
  assert.equal(db.store.ve_bing_snapshots.length, 2);
  assert.equal(db.store.ve_bing_snapshots[0].top_queries[0].impressions, 10);
  assert.equal(db.store.ve_bing_snapshots[1].top_queries[0].impressions, 20);
  assert.equal(db.store.ve_gsc_snapshots, undefined);
});

/* ---------------- #11 regex cuts: country, window, daily rows, CSV ---------------- */
test("cutDefs: spec patterns, all RE2 safe", () => {
  const d = G.cutDefs("acenteus-cca.com", { locations: [{ country: "United Kingdom", cities: ["London"] }], services: ["Payroll outsourcing"] });
  const by = Object.fromEntries(d.map((x) => [x.name, x]));
  assert.equal(by.Questions.regex, "^(how|what|why|when|which|can|do|does|is)\\b");
  assert.equal(by.Comparison.regex, "\\b(best|top|vs|versus|compare|alternative)\\b");
  assert.equal(by.Commercial.regex, "(cost|price|pricing|fee|£|charge)");
  assert.equal(by.Local.regex, "\\b(near me|in [a-z]+|london)\\b");
  assert.equal(by["Service: Payroll outsourcing"].regex, "outsourc(e|ed|ing)?");
  assert.equal(by["Non-branded"].mode, "exclude");
  assert.equal(by["Non-branded"].regex, "acenteus-cca|acenteus");
  for (const x of d) assert.equal(G.re2Problem(x.regex), null, x.name);
  assert.match(G.re2Problem("^(?!.*acenteus)"), /lookahead/);
  assert.match(G.re2Problem("(a)\\1"), /backreferences/);
});

test("gscCountryCode / targetCountry map the profile country to the Search Console code", () => {
  assert.equal(G.gscCountryCode("United Kingdom"), "gbr");
  assert.equal(G.gscCountryCode("india"), "ind");
  assert.equal(G.gscCountryCode("US"), "usa");
  assert.equal(G.gscCountryCode("deu"), "deu");
  assert.equal(G.gscCountryCode("Atlantis"), null);
  assert.deepEqual(G.targetCountry({ locations: [{ country: "India" }, { country: "UK" }] }), { name: "India", code: "ind" });
  assert.deepEqual(G.targetCountry(null), { name: null, code: null });
  assert.equal(G.gscWindowDays(90), 90);
  assert.equal(G.gscWindowDays(30), 28);
  assert.equal(G.gscWindowDays(undefined), 28);
});

test("pullGoogle: rows, cuts and daily split filtered to the target country, chosen window, per cut daily rows", async () => {
  const { db, calls } = setup({ profile: { locations: [{ country: "United Kingdom", cities: [] }] } });
  await G.pullGoogle(SITE, { ...CONN, gsc_window_days: 90 });
  const snap = db.store.ve_gsc_snapshots.at(-1);
  assert.equal(snap.status, "ok");
  assert.equal(snap.window_days, 90);
  assert.deepEqual(snap.country, { name: "United Kingdom", code: "gbr" });
  const [a, b] = snap.window.split(" to ").map((x) => new Date(x));
  assert.equal(Math.round((b - a) / 86400000) + 1, 90);
  const hasCountry = (rb) => rb.dimensionFilterGroups?.[0]?.filters.some((f) => f.dimension === "country" && f.operator === "equals" && f.expression === "gbr");
  assert.ok(hasCountry(calls.sa.find((rb) => rb.dimensions.join() === "query,page")));
  const cutCalls = calls.sa.filter((rb) => rb.dimensionFilterGroups?.[0]?.filters.some((f) => f.dimension === "query"));
  assert.ok(cutCalls.length > 0 && cutCalls.every(hasCountry));
  assert.ok(hasCountry(calls.sa.find((rb) => rb.dimensions.join() === "date" && !rb.dimensionFilterGroups[0].filters.some((f) => f.dimension === "query"))));
  assert.ok(!hasCountry(calls.sa.find((rb) => rb.dimensions.join() === "country"))); // the country split stays across all countries
  const q = snap.cuts.find((c) => c.name === "Questions");
  assert.equal(q.method, "gsc_api");
  assert.deepEqual(q.daily, [{ date: "2026-12-01", clicks: 0, impressions: 4, position: 5 }, { date: "2026-12-02", clicks: 1, impressions: 9, position: 3 }]);
  assert.equal(snap.cuts.at(-1).daily, null); // computed cut has no daily rows
});

test("pullGoogle: no target country means no country filter and an honest note; default window 28", async () => {
  const { db, calls } = setup();
  await G.pullGoogle(SITE, CONN);
  const snap = db.store.ve_gsc_snapshots.at(-1);
  assert.equal(snap.window_days, 28);
  assert.equal(snap.country, null);
  assert.match(snap.country_note, /No target country/);
  assert.equal(calls.sa.find((rb) => rb.dimensions.join() === "query,page").dimensionFilterGroups, undefined);
});

test("importCsv: a Search Console queries CSV gets regex cuts; a pages CSV carries them", async () => {
  const { db } = setup({ profile: { brand_name: "Ex Dental", locations: [{ country: "India" }] } });
  const q = "Top queries,Clicks,Impressions,CTR,Position\nhow much does a dentist cost in mumbai,0,100,0%,3\nbest dentist,2,50,4%,7\nex dental,1,10,10%,\n";
  await B.importCsv(SITE, { engine: "google", csv: q }, "u1");
  const snap = db.store.ve_gsc_snapshots.at(-1);
  const by = Object.fromEntries(snap.cuts.map((c) => [c.name, c]));
  assert.equal(by.Questions.method, "csv_export");
  assert.equal(by.Questions.impressions, 100);
  assert.equal(by.Comparison.queries, 1);
  assert.equal(by.Commercial.impressions, 100);
  assert.equal(by["Non-branded"].queries, 2);
  assert.equal(by["Long queries, top 5, no clicks"].queries, 1);
  assert.equal(by.Questions.daily, null);
  const nb = by["Non-branded"];
  assert.equal(nb.avg_position, Math.round(((3 * 100 + 7 * 50) / 150) * 10) / 10);
  await B.importCsv(SITE, { engine: "google", csv: "Top pages,Clicks,Impressions,CTR,Position\nhttps://ex.com/a,4,80,5%,2.1\n" }, "u1");
  assert.deepEqual(db.store.ve_gsc_snapshots.at(-1).cuts, snap.cuts);
  await B.importCsv(SITE, { engine: "bing", csv: "Keyword,Clicks,Impressions,Avg. Position\nseo,1,10,4\n" }, "u1");
  assert.equal(db.store.ve_bing_snapshots.at(-1).cuts, undefined);
});
