// node --test --test-concurrency=1 scripts/test-cost-gaps.mjs
// REF-06 gaps: (1) the GEO collector's Claude usage and proxy bytes reach the ledger inside a geo_run's cost scope
// (stage geo_scan, job id = run id, cache and web search tokens, message id) and nothing is written outside a scope;
// the worker's scope comes from the pull stamped on geo_runs; (2) report calls carry their own pull (x-df-pull) and
// the server's fallback never crosses websites; (3) a refresh reuses the stored GEO prompt set (D3); (4) REF-06c
// stage taxonomy and the per report breakdown; (5) REF-06b Anthropic invoice reconciliation with a mocked fetch
// (not configured, key never returned, 1h cache, per model difference); (6) the read only prod index check.
// Database tests run only against drfizz_paritytest (MONGODB_URI from the environment or .env.local; never printed).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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
process.env.GEO_CLAUDE_MODEL = "claude-sonnet-4-6";

const TAG = `gap${Date.now().toString(36)}`;
const HOST = `${TAG}.cost-gaps.example`;
const HOST2 = `${TAG}-other.cost-gaps.example`;

const { NextRequest } = await import("next/server.js");
const { getCollection } = await import("../src/lib/cache/mongo.js");
const { withCostScope } = await import("../src/lib/cost/context.js");
const { EVENTS, PULLS } = await import("../src/lib/cost/schema.js");
const events = await import("../src/lib/cost/events.js");
const collector = await import("../src/lib/seo/geo/collector.js");
const worker = await import("../src/lib/seo/geo/worker.js");
const stages = await import("../src/lib/cost/stages.js");
const { stageBreakdown } = await import("../src/lib/cost/adminLedger.js");
const recon = await import("../src/lib/cost/anthropicRecon.js");
const { checkIndexes, OLD_NAME, WANTED_NAME } = await import("./check-cost-indexes.mjs");

async function col(name) {
  const c = await getCollection(name);
  assert.ok(c, "no database connection");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  return c;
}

after(async () => {
  if (skip) return;
  try {
    const ev = await col(EVENTS); await ev.deleteMany({ host: { $in: [HOST, HOST2] } });
    const pu = await col(PULLS); await pu.deleteMany({ $or: [{ host: { $in: [HOST, HOST2] } }, { _id: { $regex: `^${TAG}` } }] });
    for (const [c, q] of [["geo_projects", { brand_domain: HOST }], ["geo_prompts", { target_domain: HOST }], ["geo_runs", { target_domain: HOST }]]) {
      try { await (await col(c)).deleteMany(q); } catch {}
    }
  } catch {}
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

// ── 1. GEO collector cost hooks ─────────────────────────────────────────────
const fakeClaude = (id) => ({ messages: { create: async () => ({
  id, model: "claude-sonnet-4-6",
  usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 100, cache_read_input_tokens: 400, server_tool_use: { web_search_requests: 2 } },
  content: [{ type: "text", text: "Answer with a source https://example.org/a", citations: [{ url: "https://example.org/b" }] }],
}) } });

test("collector Claude: usage, model and message id ride on the answer; inside a geo_run scope one event, stage geo_scan", { skip }, async () => {
  const run = { run_id: `${TAG}-run1`, pull_id: `${TAG}-pull-geo`, cost_user_id: "u1", cost_user_email: "A@x.example", cost_trigger: "refresh", target_domain: HOST };
  const scope = worker.geoRunScope(run, { brand_domain: HOST });
  assert.equal(scope.pull_id, run.pull_id);
  assert.equal(scope.stage, "geo_scan");
  assert.equal(scope.job_id, run.run_id);
  assert.equal(scope.trigger, "refresh");
  const msgId = `${TAG}-msg-1`;
  const r = await withCostScope(scope, () => collector.askClaudeAPI("best dentist", "", { client: fakeClaude(msgId) }));
  assert.equal(r.request_id, msgId);
  assert.equal(r.model, "claude-sonnet-4-6");
  assert.equal(r.usage.cache_read_input_tokens, 400);
  const ev = await (await col(EVENTS)).find({ provider_request_id: msgId }).toArray();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].part, "claude_geo_answer");
  assert.equal(ev[0].stage, "geo_scan");
  assert.equal(ev[0].job_id, run.run_id);
  assert.equal(ev[0].pull_id, run.pull_id);
  assert.equal(ev[0].units.tokens.cache_read, 400);
  assert.equal(ev[0].units.tokens.cache_write, 100);
  assert.equal(ev[0].units.web_search_requests, 2);
  assert.ok(ev[0].real_cost_usd > 0, "priced by token usage x price");
  assert.equal(ev[0].cost_source, "token_usage_x_price");
  // the worker's actual_cost_usd is the ledger sum of the run's events, never an estimate
  assert.equal(await worker.ledgerCostForRun(run.pull_id, run.run_id), ev[0].real_cost_usd);
  assert.equal(await worker.ledgerCostForRun(run.pull_id, `${TAG}-no-such-run`), null);
});

test("collector Claude outside any scope (scripts/geo-run-one.mjs): nothing written, usage returned for the engine", { skip }, async () => {
  const msgId = `${TAG}-msg-noscope`;
  const r = await collector.askClaudeAPI("best dentist", "", { client: fakeClaude(msgId) });
  assert.equal(r.request_id, msgId);
  assert.ok(r.usage);
  assert.equal(await (await col(EVENTS)).countDocuments({ provider_request_id: msgId }), 0);
});

test("unstamped geo_run (queued before REF-06 or by an admin tool) records under the day's system pull", () => {
  const s = worker.geoRunScope({ run_id: "r", target_domain: `https://www.${HOST}/x` }, null);
  assert.match(s.pull_id, new RegExp(`^sys:${HOST.replace(/\./g, "\\.")}:\\d{4}-\\d{2}-\\d{2}$`));
  assert.equal(s.trigger, "system");
});

test("proxy bytes: request + response sizes summed per finished request; ledgered as units with cost unknown", { skip }, async () => {
  const ctx = new EventEmitter();
  const m = collector.meterContextBytes(ctx);
  ctx.emit("requestfinished", { sizes: async () => ({ requestHeadersSize: 100, requestBodySize: 20, responseHeadersSize: 300, responseBodySize: 5000 }) });
  ctx.emit("requestfinished", { sizes: async () => ({ requestHeadersSize: 80, requestBodySize: 0, responseHeadersSize: 200, responseBodySize: 1000 }) });
  ctx.emit("requestfinished", { sizes: () => { throw new Error("gone"); } });
  assert.equal(await m.settle(), 6700);
  m.stop();
  ctx.emit("requestfinished", { sizes: async () => ({ responseBodySize: 999 }) });
  assert.equal(await m.settle(), 6700, "no counting after stop");

  const scope = worker.geoRunScope({ run_id: `${TAG}-run2`, pull_id: `${TAG}-pull-geo`, target_domain: HOST }, null);
  await withCostScope(scope, () => collector._ledgerProxy("chatgpt", 6700, 1));
  await collector._ledgerProxy("chatgpt", 1234, 1); // outside a scope: not written here (the engine records it)
  const ev = await (await col(EVENTS)).find({ host: HOST, provider: "proxy" }).toArray();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].units.bytes, 6700);
  assert.equal(ev[0].real_cost_usd, null, "no rate set: unknown, never a guess");
  assert.equal(ev[0].stage, "geo_scan");
});

test("geo-run-one prints usage, model, request_id and proxy_bytes (never a key or proxy credential)", () => {
  const src = readFileSync(join(ROOT, "scripts/geo-run-one.mjs"), "utf8");
  for (const k of ["usage:", "model:", "request_id:", "proxy_bytes:"]) assert.ok(src.includes(k), k);
  assert.ok(!/GEO_LOCAL_PROXY_PASSWORD|GEO_LOCAL_PROXY_USERNAME|ANTHROPIC_API_KEY/.test(src.split("const cost =")[1].split("\n")[0]));
});

// ── 2. Report pull: header first, fallback same website only ────────────────
test("client: every report API call carries this website's pull id; other origins and the pull routes do not", async () => {
  const mem = (m = new Map()) => ({ getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) });
  globalThis.window = { sessionStorage: mem(), localStorage: mem(), location: { origin: "https://app.example" } };
  try {
    const cp = await import(`../src/lib/cost/clientPull.js?x=${TAG}`);
    window.localStorage.setItem("websiteData", JSON.stringify({ site: `https://www.${HOST}/` }));
    let calls = 0;
    const fetchImpl = async (url, init) => { calls++; assert.equal(url, "/api/report/pull/start"); assert.equal(JSON.parse(init.body).host, HOST); return { ok: true, json: async () => ({ pull_id: `${TAG}-cp1` }) }; };
    const [a, b] = await Promise.all([cp.ensureReportPull(HOST, { fetchImpl }), cp.ensureReportPull(HOST, { fetchImpl })]);
    assert.equal(a, `${TAG}-cp1`); assert.equal(b, a); assert.equal(calls, 1, "one pull per run");
    const h = cp.pullHeadersFor("/api/seo/gmb", { origin: "https://app.example" });
    assert.deepEqual(h.headers, { "x-df-pull": `${TAG}-cp1`, "x-df-host": HOST });
    assert.equal(cp.pullHeadersFor("https://other.example/api/seo", { origin: "https://app.example" }), null);
    assert.equal(cp.pullHeadersFor("/api/report/pull/start", { origin: "https://app.example" }), null);
    assert.equal(cp.pullHeadersFor("/api/admin/costs/pulls", { origin: "https://app.example" }), null);
    // another website: the stored pull is not used for it
    window.localStorage.setItem("websiteData", JSON.stringify({ site: HOST2 }));
    assert.equal(cp.pullHeadersFor("/api/seo/gmb", { origin: "https://app.example" }), null);
    const c = await cp.ensureReportPull(HOST2, { fetchImpl: async () => ({ ok: true, json: async () => ({ pull_id: `${TAG}-cp2` }) }) });
    assert.equal(c, `${TAG}-cp2`);
    // Step5Slide2 starts the pull of the run before its report calls
    const s5 = readFileSync(join(ROOT, "src/app/components/Step5Slide2.js"), "utf8");
    assert.ok(/installPullHeaders\(\);\s*\n\s*await ensureReportPull\(/.test(s5));
  } finally { delete globalThis.window; }
});

test("server: x-df-pull wins; with no header the fallback is the same website's open pull, never another website's", { skip }, async () => {
  const { resolveReportScope } = await import("../src/lib/cost/reportScope.js");
  const A = await events.openPull({ pull_id: `${TAG}-srvA`, product: "report", trigger: "first_pull", user: null, host: HOST });
  const req = (h) => new NextRequest("https://app.example/api/seo/gmb", { method: "GET", headers: h });
  const s1 = await resolveReportScope(req({ "x-df-pull": A._id, "x-df-host": HOST }), { user: null });
  assert.equal(s1.pull_id, A._id);
  const s2 = await resolveReportScope(req({ "x-df-host": HOST }), { user: null });
  assert.equal(s2.pull_id, A._id, "same website: reuses the open pull");
  const s3 = await resolveReportScope(req({ "x-df-host": HOST2 }), { user: null });
  assert.notEqual(s3.pull_id, A._id, "another website never joins this pull");
  assert.equal(s3.host, HOST2);
  // a header naming a pull of another user is ignored (falls back to this request's own website)
  const B = await events.openPull({ pull_id: `${TAG}-srvB`, product: "report", trigger: "first_pull", user: { id: "someone-else", email: "o@x.example" }, host: HOST });
  const s4 = await resolveReportScope(req({ "x-df-pull": B._id, "x-df-host": HOST }), { user: null });
  assert.equal(s4.pull_id, A._id);
  // a header naming this user's (refresh) pull of ANOTHER website is ignored: no cache skip for that website
  const s5 = await resolveReportScope(req({ "x-df-pull": A._id, "x-df-host": HOST2 }), { user: null });
  assert.notEqual(s5.pull_id, A._id, "a pull of one website never scopes another website's calls");
  assert.equal(s5.host, HOST2);
});

// ── 3. D3: a refresh reuses the stored GEO prompt set ───────────────────────
test("refresh of the same website reuses the stored prompt set; another website or no refresh does not", { skip }, async () => {
  const store = await import("../src/lib/seo/geo/model/geoStore.js");
  const { reuseStoredSet } = await import("../src/lib/seo/geo/promptReuse.js");
  const proj = await store.createGeoProject({ brand_name: TAG, brand_domain: HOST });
  assert.ok(proj?.project_id);
  await store.saveGeoPrompts(proj.project_id, [
    { prompt_text: "which clinic is best for implants", status: "approved" },
    { prompt_text: "how much do braces cost", status: "pending" },
  ], { target_domain: HOST });
  const refresh = { pull_id: "x", refresh: true, host: HOST };
  const r = await reuseStoredSet(HOST, refresh);
  assert.equal(r.reused, true);
  assert.equal(r.prompts.length, 2);
  assert.equal(r.approved_prompt_ids.length, 1);
  assert.equal(await reuseStoredSet(HOST, { ...refresh, refresh: false }), null);
  assert.equal(await reuseStoredSet(HOST, { ...refresh, host: HOST2 }), null);
  assert.equal(await reuseStoredSet(HOST2, { ...refresh, host: HOST2 }), null, "nothing stored: authored as usual");
  const onboard = readFileSync(join(ROOT, "src/app/api/seo/geo/prompts/onboard/route.js"), "utf8");
  assert.ok(onboard.indexOf("reuseStoredSet(domain)") > 0 && onboard.indexOf("reuseStoredSet(domain)") < onboard.indexOf("regenerate: true"), "reuse is checked before a new set is authored");
});

// ── 4. REF-06c stages ───────────────────────────────────────────────────────
test("stage taxonomy: onboarding steps 1..6 then the report stages; x-df-stage wins over the path", () => {
  assert.deepEqual(stages.STAGE_IDS, ["onboarding_taxonomy", "onboarding_bootstrap", "onboarding_keywords", "onboarding_competitors", "onboarding_geo_prompts", "onboarding_validate",
    "validation", "crawl", "seo", "gmb", "competitors", "keyword_gap", "competitor_audit", "geo_scan", "strategic_plan", "analysis"]);
  const cases = {
    "/api/seo/business-taxonomy": "onboarding_taxonomy", "/api/onboarding/bootstrap": "onboarding_bootstrap", "/api/keywords/suggest": "onboarding_keywords",
    "/api/competitors/suggest": "onboarding_competitors", "/api/seo/geo/prompts/onboard": "onboarding_geo_prompts", "/api/seo/validate-inputs": "onboarding_validate",
    "/api/seo/website-crawl": "crawl", "/api/seo": "seo", "/api/seo/gmb": "gmb", "/api/seo/keyword-gap": "keyword_gap", "/api/seo/competitor-audit": "competitor_audit",
    "/api/seo/geo/ensure": "geo_scan", "/api/seo/strategic-plan": "strategic_plan", "/api/report/generate-analysis": "analysis",
  };
  for (const [p, s] of Object.entries(cases)) assert.equal(stages.stageForPath(p), s, p);
  const req = new NextRequest("https://app.example/api/competitors/suggest", { method: "POST", headers: { "x-df-stage": "competitors" } });
  assert.equal(stages.stageOfRequest(req), "competitors");
  const bad = new NextRequest("https://app.example/api/competitors/suggest", { method: "POST", headers: { "x-df-stage": "nonsense" } });
  assert.equal(stages.stageOfRequest(bad), "onboarding_competitors");
});

test("per report breakdown: stages in run order, running totals, unknown costs counted not summed", () => {
  const b = stageBreakdown([
    { stage: "analysis", part: "claude_report_analysis", real_cost_usd: 0.5, exact: true },
    { stage: "onboarding_taxonomy", part: "claude_copy", real_cost_usd: 0.01, exact: true },
    { stage: "gmb", part: "report_gmb_info", real_cost_usd: 0.002, exact: true },
    { stage: "geo_scan", part: "proxy_bandwidth", real_cost_usd: null },
    { stage: null, part: "x", real_cost_usd: 0.1, exact: true },
  ]);
  assert.deepEqual(b.stages.map((s) => s.stage), ["onboarding_taxonomy", "gmb", "geo_scan", "analysis", "unstaged"]);
  assert.deepEqual(b.stages.map((s) => s.running_usd), [0.01, 0.012, 0.012, 0.512, 0.612]);
  assert.equal(b.total_usd, 0.612);
  assert.equal(b.unknown, 1);
  const panel = readFileSync(join(ROOT, "src/app/components/admin/CostsPanel.js"), "utf8");
  assert.ok(panel.includes("<StageBreakdown"));
});

// ── 5. REF-06b Anthropic invoice reconciliation ─────────────────────────────
const KEY = "sk-ant-admin01-TESTKEY-never-shown";
function mockFetch(pages, seen) {
  return async (url, init) => {
    seen.push({ url, headers: init.headers });
    const u = new URL(url);
    const p = pages[u.searchParams.get("page") || "first"];
    return { ok: true, status: 200, json: async () => p };
  };
}
const PAGES = {
  first: { data: [
    { starting_at: "2026-11-03T00:00:00Z", ending_at: "2026-11-04T00:00:00Z", results: [
      { amount: "250.0", currency: "USD", cost_type: "tokens", model: "claude-sonnet-4-6", description: "Claude Sonnet 4.6 Usage - Input Tokens" },
      { amount: "50", currency: "USD", cost_type: "web_search", model: null, description: "Web search" },
    ] },
  ], has_more: true, next_page: "p2" },
  p2: { data: [
    { starting_at: "2026-12-01T00:00:00Z", ending_at: "2026-12-02T00:00:00Z", results: [
      { amount: "100", currency: "USD", cost_type: "tokens", model: "claude-opus-4-8", description: "Claude Opus Usage - Output Tokens" },
    ] },
  ], has_more: false, next_page: null },
};

test("Anthropic reconciliation: not configured without a key; endpoint, headers, paging; billed vs ledger per month and model", async () => {
  assert.deepEqual(await recon.anthropicReconciliation({ key: "", useCache: false }), { configured: false });
  const seen = [];
  const ledgerImpl = async () => ({ "2026-11": { total: 2.9, unknown: 1, calls: 5, models: { "claude-sonnet-4-6": { usd: 2.4, unknown: 1, calls: 5 }, web_search: { usd: 0.5, unknown: 0, calls: 0 } } } });
  const r = await recon.anthropicReconciliation({ key: KEY, monthsBack: 2, now: new Date("2026-12-14T10:00:00Z"), fetchImpl: mockFetch(PAGES, seen), ledgerImpl, useCache: false });
  assert.equal(seen.length, 2, "follows next_page");
  const u = new URL(seen[0].url);
  assert.equal(u.origin + u.pathname, "https://api.anthropic.com/v1/organizations/cost_report");
  assert.equal(u.searchParams.get("bucket_width"), "1d");
  assert.ok(Number(u.searchParams.get("limit")) <= 31);
  assert.deepEqual(u.searchParams.getAll("group_by[]"), ["description"]);
  assert.equal(u.searchParams.get("starting_at"), "2026-11-01T00:00:00.000Z");
  assert.equal(seen[0].headers["x-api-key"], KEY);
  assert.ok(seen[0].headers["anthropic-version"]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.months.map((m) => m.month), ["2026-11", "2026-12"]);
  const nov = r.months[0];
  assert.equal(nov.billed_usd, 3); assert.equal(nov.ledger_usd, 2.9); assert.equal(nov.difference_usd, 0.1);
  const sonnet = nov.models.find((m) => m.model === "claude-sonnet-4-6");
  assert.equal(sonnet.billed_usd, 2.5); assert.equal(sonnet.ledger_usd, 2.4); assert.equal(sonnet.difference_usd, 0.1); assert.equal(sonnet.ledger_unknown, 1);
  assert.equal(nov.models.find((m) => m.model === "web_search").difference_usd, 0);
  assert.equal(r.months[1].billed_usd, 1); assert.equal(r.months[1].ledger_usd, 0);
  assert.ok(!JSON.stringify(r).includes(KEY), "the key is never returned");
});

test("Anthropic reconciliation: errors carry no key, and a good answer is cached for an hour", async () => {
  const bad = await recon.anthropicReconciliation({ key: KEY, useCache: false, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: `bad key ${KEY}` } }) }), ledgerImpl: async () => ({}) });
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes(KEY));
  const thrown = await recon.anthropicReconciliation({ key: KEY, useCache: false, fetchImpl: async () => { throw new Error(`net ${KEY}`); }, ledgerImpl: async () => ({}) });
  assert.ok(!JSON.stringify(thrown).includes(KEY));
  delete globalThis.__dfAnthropicRecon;
  let n = 0;
  const f = async () => { n++; return { ok: true, status: 200, json: async () => ({ data: [], has_more: false, next_page: null }) }; };
  const a = await recon.anthropicReconciliation({ key: KEY, fetchImpl: f, ledgerImpl: async () => ({}) });
  const b = await recon.anthropicReconciliation({ key: KEY, fetchImpl: f, ledgerImpl: async () => ({}) });
  assert.equal(n, 1); assert.equal(a.cached, false); assert.equal(b.cached, true);
  delete globalThis.__dfAnthropicRecon;
});

test("Anthropic reconciliation route: admins only, never echoes the key", async () => {
  const src = readFileSync(join(ROOT, "src/app/api/admin/costs/anthropic/route.js"), "utf8");
  assert.ok(src.includes("requireAdmin(req)") && src.includes("sameOrigin(req)"));
  assert.ok(!/ANTHROPIC_ADMIN_KEY/.test(src.replace(/^\s*\/\/.*$/gm, "")), "the route never reads or returns the key itself");
});

// ── 6. read only prod index check ───────────────────────────────────────────
test("index check flags the old provider_1_provider_request_id_1 index and passes the ledger's own", () => {
  const good = { name: WANTED_NAME, key: { provider: 1, provider_request_id: 1 }, unique: true, partialFilterExpression: { provider_request_id: { $type: "string" } } };
  const id = { name: "_id_", key: { _id: 1 } };
  assert.deepEqual(checkIndexes([id, good]).ok, true);
  assert.equal(checkIndexes([id, good]).wanted_present, true);
  const r = checkIndexes([id, { name: OLD_NAME, key: { provider: 1, provider_request_id: 1 } }]);
  assert.equal(r.ok, false); assert.equal(r.flagged[0].name, OLD_NAME); assert.equal(r.wanted_present, false);
  assert.equal(checkIndexes([{ name: "other", key: { provider: 1, provider_request_id: 1 }, unique: true }]).ok, false);
  const src = readFileSync(join(ROOT, "scripts/check-cost-indexes.mjs"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(!/createIndex|dropIndex|insert|update|delete/i.test(src), "read only");
});
