// node --test scripts/test-cost-ledger.mjs
// REF-06 cost ledger, app side: event and pull shape (same schema as the engine), $inc totals under concurrency,
// dedupe by provider request id, unknown cost kept null, the cost scope through Promise.all, DataForSEO real cost
// per task (dfsFetch), Claude token usage x price (cache write, cache read, web search, Haiku long card, parity with
// engine/dfve/paid_cache.py CLAUDE_PRICES), Moz units with no rate = "unknown (rate not set)", IST month boundary,
// CSV escaping, the admin cost routes (non admin 403, other origin 403, admin 200, pull parts, CSV), and no cost in
// report payloads (by-id needs a session and strips metrics.cost; generate-analysis and the legacy renderer no longer
// write or show it). Runs only against drfizz_paritytest (MONGODB_URI from the environment or .env.local; never printed).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = pathToFileURL(join(ROOT, "src") + "/").href;
const TEST_DB = "drfizz_paritytest";

register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) {
      const u = new URL(spec.slice(2), ${JSON.stringify(SRC)}).href;
      return next(/\\.(m?js|json)$/.test(u) ? u : u + ".js", ctx);
    }
    if (spec === "next/server") return next("next/server.js", ctx);
    if (/^\\.\\.?\\//.test(spec) && !/\\.(m?js|json)$/.test(spec)) return next(spec + ".js", ctx);
    return next(spec, ctx);
  }`));

function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = join(ROOT, ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}
const URI = mongoUri();
if (URI) process.env.MONGODB_URI = URI;
process.env.MONGODB_DB = TEST_DB;
const skip = !URI && "no MONGODB_URI";

const TAG = `cost${Date.now().toString(36)}`;
const DOMAIN = "cost-test.doctorfizz.example";
const HOST = `${TAG}.${DOMAIN}`;

const { NextRequest } = await import("next/server.js");
const { getCollection } = await import("../src/lib/cache/mongo.js");
const { createSession } = await import("../src/lib/auth/session.js");
const { withCostScope, currentScope } = await import("../src/lib/cost/context.js");
const schema = await import("../src/lib/cost/schema.js");
const events = await import("../src/lib/cost/events.js");
const { dfsFetch, recordDfsResponse } = await import("../src/lib/cost/dfs.js");
const { recordClaudeUsage } = await import("../src/lib/cost/anthropic.js");
const { recordUnits, recordUnmetered } = await import("../src/lib/cost/providers.js");
const prices = await import("../src/lib/cost/prices.js");
const ist = await import("../src/lib/cost/ist.js");
const ledger = await import("../src/lib/cost/adminLedger.js");
const { stripReportCost } = await import("../src/lib/cost/clientSafe.js");
const pullsRoute = await import("../src/app/api/admin/costs/pulls/route.js");
const summaryRoute = await import("../src/app/api/admin/costs/summary/route.js");
const exportRoute = await import("../src/app/api/admin/costs/export/route.js");
const byIdRoute = await import("../src/app/api/report/by-id/route.js");

async function col(name) {
  const c = await getCollection(name);
  assert.ok(c, "no database connection");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  return c;
}
const pid = (n) => `${TAG}-pull-${n}`;
const scope = (n, extra = {}) => ({ pull_id: pid(n), product: "report", trigger: "first_pull", user_id: null, user_email: null, host: HOST, ...extra });
const r6 = (x) => Math.round(x * 1e6) / 1e6;

const T = {};
async function makeUser(key, role) {
  const uc = await col("users");
  const now = new Date();
  const doc = { email: `${TAG}-${key}@${DOMAIN}`, name: `${TAG} ${key}`, provider: "email", role, credits: 10, createdAt: now, updatedAt: now };
  const r = await uc.insertOne(doc);
  T[key] = { ...doc, _id: r.insertedId, sid: (await createSession(r.insertedId, { ua: "cost-ledger-test" })).id };
}
async function cleanup() {
  if (!URI) return;
  await (await col("ve_cost_events")).deleteMany({ $or: [{ host: { $regex: `${TAG}` } }, { pull_id: { $regex: `^${TAG}` } }] });
  await (await col("ve_cost_pulls")).deleteMany({ $or: [{ host: { $regex: `${TAG}` } }, { _id: { $regex: `^${TAG}` } }] });
  await (await col("users")).deleteMany({ email: { $regex: `^${TAG}` } });
  await (await col("auth_sessions")).deleteMany({ userId: { $in: Object.values(T).map((u) => u._id).flatMap((i) => [i, String(i)]) } });
  await (await col("data_cache")).deleteMany({ domain: { $regex: `^${TAG}` } });
}
before(async () => { if (URI) { await col("ve_cost_events"); await makeUser("admin", "admin"); await makeUser("user", "user"); } });
after(async () => {
  try { await cleanup(); } finally {
    const p = globalThis.__drfizzMongoPromise;
    if (p) { try { (await p).close(); } catch {} }
  }
});

const req = (path, sid, init = {}) => new NextRequest(`https://app.example${path}`, { ...init, headers: { ...(sid ? { cookie: `df_user=${sid}` } : {}), ...(init.headers || {}) } });

test("event document has the engine schema and the money rules", () => {
  const ev = schema.eventDoc(scope(0, { user_id: "u1", user_email: "a@b.c" }), { part: "report_keywords", provider: "dataforseo", endpoint: "x", units: { keywords: 3 }, real_cost_usd: 0.0123456789, cost_source: "provider_reported", provider_request_id: "t1" });
  for (const k of ["pull_id", "product", "trigger", "user_id", "user_email", "site_id", "host", "report_id", "refresh_id", "job_id", "part", "provider", "endpoint", "units", "real_cost_usd", "cost_source", "exact", "price_ref", "ok", "http_status", "error", "at", "backfilled", "origin", "provider_request_id"]) assert.ok(k in ev, `missing ${k}`);
  assert.equal(ev.real_cost_usd, 0.012346);
  assert.equal(ev.exact, true);
  assert.equal(ev.origin, "app");
  const unk = schema.eventDoc(scope(0), { part: "moz", provider: "moz", real_cost_usd: null, cost_source: "units_x_contract_rate" });
  assert.equal(unk.real_cost_usd, null);
  assert.equal(unk.exact, false);
  const bad = schema.eventDoc(scope(0), { provider: "nope", real_cost_usd: "x" });
  assert.equal(bad.provider, "unknown");
  assert.equal(bad.real_cost_usd, null);
  assert.equal(bad.cost_source, "unmetered");
  assert.deepEqual(schema.TRIGGERS, ["first_pull", "refresh", "scheduled", "rerun", "admin_manual", "system"]);
});

test("pull totals add up exactly under 40 concurrent events, and the scope survives Promise.all", { skip }, async () => {
  await withCostScope(scope(1), async () => {
    await Promise.all(Array.from({ length: 40 }, (_, i) => (async () => {
      await new Promise((r) => setTimeout(r, i % 7));
      assert.equal(currentScope().pull_id, pid(1));
      return events.recordCostEvent({ part: i % 2 ? "report_keywords" : "report_backlinks", provider: "dataforseo", endpoint: "e", real_cost_usd: 0.0025, cost_source: "provider_reported", provider_request_id: `${TAG}-c-${i}` });
    })()));
  });
  const p = await (await col("ve_cost_pulls")).findOne({ _id: pid(1) });
  assert.equal(p.events, 40);
  assert.equal(r6(p.total_usd), 0.1);
  assert.equal(p.by_provider.dataforseo.calls, 40);
  assert.equal(p.by_part.report_keywords.calls, 20);
  assert.equal(p.status, "open");
  assert.equal(p.host, HOST);
  assert.equal(await (await col("ve_cost_events")).countDocuments({ pull_id: pid(1) }), 40);
});

test("the same provider request id is counted once", { skip }, async () => {
  await withCostScope(scope(2), async () => {
    const a = await events.recordCostEvent({ part: "p", provider: "dataforseo", real_cost_usd: 0.01, cost_source: "provider_reported", provider_request_id: `${TAG}-dup` });
    const b = await events.recordCostEvent({ part: "p", provider: "dataforseo", real_cost_usd: 0.01, cost_source: "provider_reported", provider_request_id: `${TAG}-dup` });
    assert.ok(a);
    assert.equal(b, null);
  });
  const p = await (await col("ve_cost_pulls")).findOne({ _id: pid(2) });
  assert.equal(p.events, 1);
  assert.equal(r6(p.total_usd), 0.01);
});

test("an unknown cost stays null and is counted as unknown, never as $0 spend", { skip }, async () => {
  await withCostScope(scope(3), async () => {
    await recordUnmetered({ provider: "rapidapi", part: "rapidapi_audit", endpoint: "audit" });
    const m = await recordUnits({ provider: "moz", part: "moz_url_metrics", endpoint: "url_metrics", units: { rows: 4 } });
    assert.equal(m.real_cost_usd, null);
    assert.equal(m.cost_source, "units_x_contract_rate");
    assert.equal(ledger.sourceText(m), "unknown (rate not set)");
  });
  const p = await (await col("ve_cost_pulls")).findOne({ _id: pid(3) });
  assert.equal(p.unknown_cost_events, 2);
  assert.equal(p.total_usd, 0);
  assert.deepEqual(prices.UNIT_RATES, {}, "D8: no contract rate may be set until the owner gives it");
  assert.equal(prices.unitsUsd("moz", { rows: 10 }), null);
  assert.equal(prices.unitsUsd("proxy", { bytes: 1e9 }), null);
});

test("an event outside any scope goes to the day's system pull", { skip }, async () => {
  const ev = await events.recordCostEvent({ host: HOST, part: "x", provider: "google_psi", real_cost_usd: 0, cost_source: "free" });
  assert.equal(ev.trigger, "system");
  assert.equal(ev.pull_id, schema.systemPullId(HOST));
  const p = await (await col("ve_cost_pulls")).findOne({ _id: schema.systemPullId(HOST) });
  assert.equal(p.trigger, "system");
});

test("DataForSEO: one event per task with the cost DataForSEO reports", { skip }, async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ status_code: 20000, cost: 0.0301, tasks: [
    { id: `${TAG}-t1`, status_code: 20000, cost: 0.0101, data: { keywords: ["a", "b"] }, result: [{ items_count: 7 }] },
    { id: `${TAG}-t2`, status_code: 20000, cost: 0.02, data: { target: "x.com" }, result: [{ items_count: 3 }] },
  ] }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    await withCostScope(scope(4), async () => {
      const res = await dfsFetch("https://api.dataforseo.com/v3/dataforseo_labs/google/keyword_overview/live", { method: "POST", body: "[]" });
      const body = await res.json();
      assert.equal(body.tasks.length, 2, "the caller still reads the original response");
      await recordDfsResponse({ endpoint: "serp/google/organic/live/advanced", json: { cost: 0.002, tasks: [{ id: `${TAG}-t3`, status_code: 20000, cost: null }] } });
      await recordDfsResponse({ endpoint: "serp/x", json: null, ok: false, httpStatus: 500 });
    });
  } finally { globalThis.fetch = real; }
  const evs = await (await col("ve_cost_events")).find({ pull_id: pid(4) }).sort({ at: 1 }).toArray();
  assert.equal(evs.length, 4);
  assert.equal(evs[0].real_cost_usd, 0.0101);
  assert.equal(evs[0].units.keywords, 2);
  assert.equal(evs[0].units.items_returned, 7);
  assert.equal(evs[0].provider_request_id, `${TAG}-t1`);
  assert.equal(evs[0].cost_source, "provider_reported");
  assert.equal(evs[1].real_cost_usd, 0.02);
  assert.equal(evs[2].real_cost_usd, 0.002, "single task without its own cost takes the top level cost");
  assert.equal(evs[3].real_cost_usd, null);
  assert.equal(evs[3].cost_source, "unmetered");
  const p = await (await col("ve_cost_pulls")).findOne({ _id: pid(4) });
  assert.equal(r6(p.total_usd), 0.0321);
  assert.equal(p.unknown_cost_events, 1);
});

test("Claude: token usage x price with cache write, cache read and web search", { skip }, async () => {
  const usage = { input_tokens: 10000, output_tokens: 2000, cache_creation_input_tokens: 4000, cache_read_input_tokens: 50000, server_tool_use: { web_search_requests: 3 } };
  // Opus 5.5: 10k x 4 + 2k x 20 + 4k x 5 + 50k x 0.20 = 0.04 + 0.04 + 0.02 + 0.01 = 0.11, + 3 x 0.01 = 0.14
  assert.equal(prices.claudeUsd("claude-opus-5-5", usage), 0.14);
  // Haiku 5.5 long card (64k > 100k? no): 10k+4k+50k = 64k, short card: 0.001 + 0.001 + 0.0005 + 0.0005 + 0.03
  assert.equal(prices.claudeUsd("claude-haiku-5-5", usage), 0.033);
  const long = { input_tokens: 120000, output_tokens: 1000 };
  assert.equal(prices.claudeUsd("claude-haiku-5-5", long), r6(120000 * 0.5 / 1e6 + 1000 * 2.5 / 1e6));
  assert.equal(prices.claudeUsd("claude-sonnet-4-6-20260101", { input_tokens: 1e6 }), 3);
  assert.equal(prices.claudeUsd("claude-unknown-9", usage), null);
  await withCostScope(scope(5), async () => {
    const ev = await recordClaudeUsage({ id: `${TAG}-msg1`, usage }, "claude-opus-5-5", "claude_report_analysis");
    assert.equal(ev.real_cost_usd, 0.14);
    assert.equal(ev.cost_source, "token_usage_x_price");
    assert.deepEqual(ev.units.tokens, { input: 10000, output: 2000, cache_write: 4000, cache_read: 50000 });
    assert.equal(ev.units.web_search_requests, 3);
    assert.equal(ev.provider_request_id, `${TAG}-msg1`);
    const unk = await recordClaudeUsage({ id: `${TAG}-msg2`, usage }, "claude-unknown-9", "claude_x");
    assert.equal(unk.real_cost_usd, null);
  });
  assert.equal(ledger.sourceText({ real_cost_usd: 0.14, cost_source: "token_usage_x_price" }), schema.COST_SOURCE_LABELS.token_usage_x_price);
});

test("Claude price card and unit rates match the engine's shared tables (engine/dfve/prices/*.json)", () => {
  const card = JSON.parse(readFileSync(join(ROOT, "engine/dfve/prices/anthropic.json"), "utf8"));
  assert.equal(prices.ANTHROPIC_PRICE_REF, card.version, "price_ref must name the engine table version");
  for (const [model, eng] of Object.entries(card.models)) assert.deepEqual(prices.ANTHROPIC_PRICES[model], eng, `${model} drifted from the engine table`);
  for (const [tool, usd] of Object.entries(card.server_tools_usd_per_request)) assert.equal(prices.ANTHROPIC_SERVER_TOOL_USD[tool], usd, `${tool} drifted`);
  const units = JSON.parse(readFileSync(join(ROOT, "engine/dfve/prices/units.json"), "utf8"));
  assert.equal(prices.UNITS_PRICE_REF, units.version);
  const setInEngine = Object.entries(units.rates).filter(([, r]) => r.usd_per_unit != null).map(([k]) => k);
  assert.deepEqual(setInEngine, Object.keys(prices.UNIT_RATES), "a contract rate is set on one side only");
});

test("IST months: 31 Dec 19:00 UTC is already January in India", () => {
  assert.equal(ist.istMonthKey(new Date("2026-12-31T19:00:00Z")), "2027-01");
  assert.equal(ist.istMonthKey(new Date("2026-12-31T18:29:59Z")), "2026-12");
  const r = ist.istMonthRange("2027-01");
  assert.equal(r.start.toISOString(), "2026-12-31T18:30:00.000Z");
  assert.equal(r.end.toISOString(), "2027-01-31T18:30:00.000Z");
  assert.equal(ist.istMonthRange("2027-13"), null);
  assert.equal(ist.formatIST(new Date("2026-12-11T12:00:00Z")), "11 Dec 2026, 17:30 IST");
});

test("CSV cells are escaped and cannot start a formula", () => {
  assert.equal(ledger.csvCell('a,"b"\nc'), '"a,""b""\nc"');
  assert.equal(ledger.csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(ledger.csvCell("-1"), "'-1");
  assert.equal(ledger.csvCell(null), "");
  assert.equal(ledger.csvCell({ rows: 2 }), '"{""rows"":2}"');
});

test("admin cost routes: signed out 401, non admin 403, other origin 403, admin gets pulls, parts, month totals and CSV", { skip }, async () => {
  const q = `?host=${HOST}&month=${ist.istMonthKey()}`;
  for (const route of [pullsRoute, summaryRoute, exportRoute]) {
    assert.equal((await route.GET(req(`/api/admin/costs/x${q}`))).status, 401);
    assert.equal((await route.GET(req(`/api/admin/costs/x${q}`, T.user.sid))).status, 403);
    assert.equal((await route.GET(req(`/api/admin/costs/x${q}`, T.admin.sid, { headers: { origin: "https://evil.example" } }))).status, 403);
  }
  const list = await (await pullsRoute.GET(req(`/api/admin/costs/pulls${q}`, T.admin.sid))).json();
  assert.ok(list.ok);
  assert.ok(list.pulls.some((p) => p.id === pid(4)));
  const p4 = list.pulls.find((p) => p.id === pid(4));
  assert.match(p4.at_ist, / IST$/);
  assert.equal(p4.total_usd, 0.0321);
  const det = await (await pullsRoute.GET(req(`/api/admin/costs/pulls?id=${pid(4)}`, T.admin.sid))).json();
  assert.equal(det.parts.reduce((a, g) => a + g.events.length, 0), 4);
  assert.ok(det.parts.every((g) => g.events.every((e) => "source_text" in e && "units" in e && "endpoint" in e && "provider" in e)));
  const sum = await (await summaryRoute.GET(req(`/api/admin/costs/summary${q}`, T.admin.sid))).json();
  assert.ok(sum.ok);
  const site = sum.by_site.find((s) => s.host === HOST || s.key === HOST);
  assert.ok(site, "month total for the test website");
  assert.ok(site.usd > 0.2);
  assert.ok(sum.by_user.some((u) => u.user_id === null));
  const csvRes = await exportRoute.GET(req(`/api/admin/costs/export${q}`, T.admin.sid));
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get("content-type"), /text\/csv/);
  const csv = await csvRes.text();
  const lines = csv.trim().split("\r\n");
  assert.equal(lines[0].split(",")[0], "pull_id");
  assert.ok(lines.length >= 10);
  assert.ok(csv.includes("unknown (rate not set)"));
  assert.ok(csv.includes(`${TAG}-t1`));
});

test("report payloads carry no cost: by-id needs a session and strips metrics.cost; the code no longer writes or shows it", { skip }, async () => {
  const id = `${TAG}-rep1`;
  const { putCached } = await import("../src/lib/cache/mongo.js");
  await putCached({ domain: id, dataType: "report-by-id", source: "report-by-id",
    payload: { id, reportType: "website", data: { domain: HOST, metrics: { completeness: 90, cost: { totalUSD: 1.23, inr: 100 } } } } });
  assert.equal((await byIdRoute.GET(req(`/api/report/by-id?id=${id}`))).status, 401);
  const r = await byIdRoute.GET(req(`/api/report/by-id?id=${id}`, T.user.sid));
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 200));
  assert.ok(!JSON.stringify(body).includes("totalUSD"));
  assert.equal(body.data?.metrics?.completeness ?? body.metrics?.completeness, 90);
  assert.deepEqual(stripReportCost({ metrics: { cost: 1, a: 2 } }), { metrics: { a: 2 } });
  const gen = readFileSync(join(ROOT, "src/app/api/report/generate-analysis/route.js"), "utf8");
  assert.ok(!/metrics\s*[:=][^\n]*\bcost\s*:/.test(gen) && !/metrics\.cost\s*=/.test(gen), "generate-analysis must not write metrics.cost");
  const legacy = readFileSync(join(ROOT, "src/app/components/report/DoctorFizzReport.js"), "utf8");
  assert.ok(!/Report Cost/.test(legacy), "the legacy cost panel is gone");
});

test("report end to end on a saved report: generate-analysis and report/cached run in the user's pull, return no cost, close the pull", { skip }, async () => {
  const genRoute = await import("../src/app/api/report/generate-analysis/route.js");
  const cachedRoute = await import("../src/app/api/report/cached/route.js");
  const { putCached } = await import("../src/lib/cache/mongo.js");
  const { reportCacheType } = await import("../src/lib/cache/report-key.js");
  const host = `${TAG}-e2e.example`;
  const body = { url: `https://${host}/`, businessData: { businessName: "E2E Test" }, competitorData: { businessCompetitors: [], searchCompetitors: [] }, countryCode: "in" };
  const dt = reportCacheType({ reportType: "website", businessData: body.businessData, competitorData: body.competitorData, countryCode: "in" });
  // A report stored before REF-06: it still carries metrics.cost.
  await putCached({ domain: host, dataType: dt, source: "test", payload: { domain: host, summary: "ok", metrics: { completeness: { score: 80 }, cost: { usd: 1.5, inr: 125 } } } });
  const post = (route, sid) => route.POST(req("/api/report/x", sid, { method: "POST", headers: { "content-type": "application/json", origin: "https://app.example" }, body: JSON.stringify(body) }));
  // report/cached: signed out is refused; signed in finds it without the cost
  assert.equal((await post(cachedRoute)).status, 401);
  const c = await (await post(cachedRoute, T.user.sid)).json();
  assert.equal(c.found, true);
  assert.ok(!JSON.stringify(c).includes("\"cost\""), "report/cached returns no cost");
  // generate-analysis cache hit: the saved report, no cost, the pull closed with the report keys
  const g = await post(genRoute, T.user.sid);
  const gj = await g.json();
  assert.equal(g.status, 200, JSON.stringify(gj).slice(0, 200));
  assert.equal(gj.data.summary, "ok");
  assert.ok(!("cost" in (gj.data.metrics || {})), "generate-analysis returns no cost");
  const pu = await col("ve_cost_pulls");
  const p = await pu.findOne({ product: "report", user_id: String(T.user._id), host });
  assert.ok(p, "the report ran inside a pull of this user and website");
  assert.equal(p.trigger, "first_pull");
  assert.equal(p.status, "closed");
  assert.equal(p.served_from_cache, true);
  assert.equal(p.report_id, dt);
  const stored = await byIdRoute.GET(req(`/api/report/by-id?id=${gj.id}`, T.user.sid));
  assert.ok(!JSON.stringify(await stored.json()).includes("\"cost\""), "the report-by-id copy has no cost");
  // a second run of the same website by the same user is a rerun (D2)
  await post(genRoute, T.user.sid);
  const p2 = await pu.find({ product: "report", user_id: String(T.user._id), host }).sort({ started_at: -1 }).limit(1).next();
  assert.equal(p2.trigger, "rerun");
  await pu.deleteMany({ host });
  await (await col("data_cache")).deleteMany({ $or: [{ domain: host }, { domain: gj.id }] });
});
