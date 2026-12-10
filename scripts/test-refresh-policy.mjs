// node --test scripts/test-refresh-policy.mjs
// Data refresh allowance (src/lib/plugin/refreshCore.js, owner decision 2026-12-09): prices match the engine,
// cost per refresh and per month, the client window, the monthly cost limits (refused whole, with the parts
// that would be skipped), the atomic claim and the audit record. The database part runs only against
// drfizz_paritytest (MONGODB_URI from the environment or .env.local; it is never printed).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  ALLOWANCES, DEFAULT_ALLOWANCE, PER_PROMPT, PRICES, AUDIT, SETTINGS, budgetsFor, capCheck, dataStampLabel, estimateCosts,
  maxClientRefreshes, nextAutoAt, refreshWindow, refreshState, requestRefresh, setAllowance,
} from "../src/lib/plugin/refreshCore.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DASH = /[–—…]/;
const py = (f) => readFileSync(join(ROOT, "engine/dfve", f), "utf8");
const num = (src, re) => { const m = src.match(re); assert.ok(m, String(re)); return Number(m[1]); };

test("prices are the engine's own constants", () => {
  const lr = py("llm_runs.py");
  for (const [k, v] of Object.entries(PRICES.ai_engines)) {
    assert.equal(num(lr, new RegExp(`"${k}": \\([^)]*?, ([0-9.]+)\\),`)), v, k);
  }
  assert.equal(num(lr, /^RUNS_PER_MONTH = (\d+)/m), PRICES.runs_per_month);
  assert.equal(num(lr, /^OTHER_MONTHLY_FLOOR_USD = ([0-9.]+)/m), PRICES.keyword_data);
  const dfs = py("dataforseo.py");
  assert.equal(num(dfs, /^LLM_MENTIONS_ESTIMATE = ([0-9.]+)/m), PRICES.llm_mentions_per_target);
  const depth = num(dfs, /^BING_SERP_DEPTH = (\d+)/m);
  assert.equal(Math.round(0.002 * Math.floor(depth / 10) * 10000) / 10000, PRICES.bing_per_keyword);
  assert.match(dfs, /BING_SERP_ESTIMATE = round\(0\.002 \* \(BING_SERP_DEPTH \/\/ 10\), 4\)/);
  assert.equal(num(py("bing_ranks.py"), /^MAX_KEYWORDS = (\d+)/m), PRICES.bing_max_keywords);
  assert.equal(num(py("llm_mentions.py"), /^MAX_TARGETS = (\d+)/m), PRICES.mentions_max_targets);
  assert.equal(PER_PROMPT, 0.123);
});

test("cost per refresh and per month for each allowance", () => {
  const e = estimateCosts({ prompts: 10, mention_targets: 3, bing_keywords: 25, claude_cycle_usd: 0.8 }, { dataforseo: 10, anthropic: 10 });
  const part = (k) => e.refresh.parts.find((p) => p.key === k).usd;
  assert.equal(part("keyword_data"), 0.15);
  assert.equal(part("llm_mentions"), 0.39);
  assert.equal(part("bing_ranks"), 0.12); // capped at 20 keywords
  assert.equal(part("ai_answers"), 1.23); // one run per prompt
  assert.equal(e.refresh.dataforseo, 1.89);
  assert.equal(e.refresh.anthropic, 0.8);
  assert.equal(e.cycle.parts.find((p) => p.key === "ai_answers").usd, 3.69); // 3 runs in the monthly cycle
  const m = Object.fromEntries(e.by_allowance.map((x) => [x.key, x]));
  assert.deepEqual(ALLOWANCES.map((a) => a.key), ["monthly", "biweekly", "weekly", "daily"]);
  assert.equal(DEFAULT_ALLOWANCE, "monthly");
  assert.deepEqual(["monthly", "biweekly", "weekly", "daily"].map(maxClientRefreshes), [0, 2, 4, 30]);
  assert.equal(m.monthly.month_dataforseo_usd, e.cycle.dataforseo);
  assert.equal(m.monthly.per_refresh_usd, null);
  assert.equal(m.weekly.month_dataforseo_usd, Math.round((e.cycle.dataforseo + 4 * 1.89) * 10000) / 10000);
  assert.equal(m.monthly.over_cap.dataforseo, false);
  assert.equal(m.daily.over_cap.dataforseo, true); // 30 refreshes cannot fit a USD 10 limit
});

test("unknown counts stay unknown, never guessed", () => {
  const e = estimateCosts({ prompts: null, mention_targets: null, bing_keywords: null, claude_cycle_usd: null });
  assert.equal(e.refresh.incomplete, true);
  assert.equal(e.refresh.dataforseo, 0.15);
  for (const p of e.refresh.parts.filter((x) => x.key !== "keyword_data")) assert.equal(p.usd, null, p.key);
  for (const p of e.refresh.parts) assert.ok(!DASH.test(p.detail + p.label), p.key);
});

test("client window: monthly waits for the 1st, others count from the last refresh, admin is never held", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const m = refreshWindow({ allowance: "monthly", isAdmin: false, lastRefreshAt: null, lastPaidAt: null, now });
  assert.equal(m.allowed, false);
  assert.equal(m.next_allowed_at.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.ok(!DASH.test(m.reason));
  const w = refreshWindow({ allowance: "weekly", isAdmin: false, lastRefreshAt: new Date("2026-12-05T09:00:00Z"), lastPaidAt: new Date("2026-12-01T03:00:00Z"), now });
  assert.equal(w.allowed, false);
  assert.equal(w.next_allowed_at.toISOString(), "2026-12-12T09:00:00.000Z");
  assert.ok(!DASH.test(w.reason));
  // the automatic monthly pull counts as a refresh too
  const b = refreshWindow({ allowance: "biweekly", isAdmin: false, lastRefreshAt: null, lastPaidAt: new Date("2026-12-01T03:00:00Z"), now });
  assert.equal(b.allowed, false);
  assert.equal(b.next_allowed_at.toISOString(), "2026-12-15T03:00:00.000Z");
  assert.equal(refreshWindow({ allowance: "daily", isAdmin: false, lastRefreshAt: new Date("2026-12-09T11:00:00Z"), now }).allowed, true);
  assert.equal(refreshWindow({ allowance: "monthly", isAdmin: true, lastRefreshAt: now, now }).allowed, true);
});

test("a refresh over a monthly limit is refused whole and names the parts that would be skipped", () => {
  const est = estimateCosts({ prompts: 10, mention_targets: 3, bing_keywords: 10, claude_cycle_usd: 0.5 }).refresh;
  const ok = capCheck(est, { dataforseo: { cap: 10, spent: 2 }, anthropic: { cap: 10, spent: 1 } }, { host: "a.com" });
  assert.deepEqual(ok, { ok: true, skipped: [], message: null });
  const r = capCheck(est, { dataforseo: { cap: 10, spent: 9.4 }, anthropic: { cap: 10, spent: 1 } }, { host: "a.com", now: new Date("2026-12-10T00:00:00Z") });
  assert.equal(r.ok, false);
  // 0.60 left: keyword data (0.15), LLM mentions (0.39) and Bing (0.06) fit, AI answers (1.23) does not
  assert.deepEqual(r.skipped.map((s) => s.key), ["ai_answers"]);
  const tight = capCheck(est, { dataforseo: { cap: 10, spent: 9.5 } }, { host: "a.com" });
  assert.deepEqual(tight.skipped.map((s) => s.key), ["llm_mentions", "ai_answers"]); // 0.50 left: mentions do not fit, Bing still does
  assert.match(r.message, /Refresh not started/);
  assert.match(r.message, /\$0\.60 is left of this month's \$10\.00 limit for a\.com/);
  assert.match(r.message, /AI answer checks \(about \$1\.23\)/);
  assert.match(r.message, /1 Jan 2027/);
  assert.ok(!DASH.test(r.message));
  const c = capCheck(est, { dataforseo: { cap: 10, spent: 0 }, anthropic: { cap: 1, spent: 0.9 } }, { host: "a.com" });
  assert.equal(c.ok, false);
  assert.deepEqual(c.skipped.map((s) => s.key), ["claude"]);
});

test("REF-03: the Claude limit of all websites together is checked too and named in the refusal", async () => {
  const est = estimateCosts({ prompts: 10, mention_targets: 3, bing_keywords: 10, claude_cycle_usd: 0.5 }).refresh;
  const now = new Date("2026-12-10T00:00:00Z");
  // the site's own Claude limit has room, the global one does not
  const g = capCheck(est, { dataforseo: { cap: 10, spent: 0 }, anthropic: { cap: 10, spent: 0 }, anthropic_global: { cap: 300, spent: 299.8 } }, { host: "a.com", now });
  assert.equal(g.ok, false);
  assert.deepEqual(g.skipped.map((s) => s.key), ["claude"]);
  assert.match(g.message, /\$0\.20 is left of this month's \$300\.00 limit for all websites together/);
  assert.doesNotMatch(g.message, /limit for a\.com/);
  assert.ok(!DASH.test(g.message));
  // both Claude limits short: one line each, the skipped part listed once
  const both = capCheck(est, { anthropic: { cap: 1, spent: 0.9 }, anthropic_global: { cap: 300, spent: 300 } }, { host: "a.com", now });
  assert.equal(both.skipped.length, 1);
  assert.match(both.message, /limit for a\.com\..*limit for all websites together/);
  // a client is told the limit of all websites together has no room, without the spend of every website
  const cl = capCheck(est, { anthropic_global: { cap: 300, spent: 299.8 } }, { host: "a.com", now, showGlobal: false });
  assert.equal(cl.ok, false);
  assert.deepEqual(cl.skipped.map((s) => s.key), ["claude"]);
  assert.match(cl.message, /monthly Claude limit for all websites together has no room/);
  assert.doesNotMatch(cl.message, /\$300|\$0\.20/);
  assert.ok(!DASH.test(cl.message));
  // room everywhere: ok
  assert.equal(capCheck(est, { anthropic_global: { cap: 300, spent: 10 } }, { host: "a.com" }).ok, true);
  // budgetsFor reads the global budget when the deps offer it, and leaves it out when they do not
  const site = async (h, p) => ({ cost_cap_usd: 10, spent_usd: p === "anthropic" ? 1 : 2 });
  const withG = await budgetsFor({ getBudget: site, getGlobalBudget: async (p) => (p === "anthropic" ? { cost_cap_usd: 300, spent_usd: 42.5 } : null) }, "a.com");
  assert.deepEqual(withG, { dataforseo: { cap: 10, spent: 2 }, anthropic: { cap: 10, spent: 1 }, anthropic_global: { cap: 300, spent: 42.5 } });
  assert.equal((await budgetsFor({ getBudget: site }, "a.com")).anthropic_global, null);
  assert.equal((await budgetsFor({ getBudget: site, getGlobalBudget: async () => null }, "a.com")).anthropic_global, null);
});

test("data date label", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  // without the last analysis date: the first week of next month (weekly schedule), never a made up exact day
  assert.equal(dataStampLabel(new Date("2026-12-03T05:00:00Z"), now), "Data from 3 Dec 2026, next refresh between 1 Jan 2027 and 7 Jan 2027.");
  assert.equal(dataStampLabel(new Date("2026-11-03T05:00:00Z"), now), "Data from 3 Nov 2026. This month's refresh has not run yet.");
  assert.equal(dataStampLabel(null, now), "No data pulled yet. Next refresh between 1 Jan 2027 and 7 Jan 2027.");
  // with it: the first weekly run on or after the 1st (worker.py schedule, REANALYZE_DAYS 7)
  const next = nextAutoAt(new Date("2026-12-07T10:00:00Z"), now);
  assert.equal(next.toISOString(), "2027-01-04T10:00:00.000Z");
  assert.equal(dataStampLabel(new Date("2026-12-07T10:30:00Z"), now, next), "Data from 7 Dec 2026, next refresh 4 Jan 2027.");
  assert.equal(nextAutoAt(new Date("2026-12-25T00:00:00Z"), now).toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(nextAutoAt(null, now).toISOString(), "2027-01-01T00:00:00.000Z");
  for (const l of [dataStampLabel(null, now), dataStampLabel(now, now, next)]) assert.ok(!DASH.test(l));
});

/* ---------------- database: drfizz_paritytest only ---------------- */
function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = join(ROOT, ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}
const URI = mongoUri();
const TEST_DB = "drfizz_paritytest";

test("database: allowance, window, limits, atomic claim and audit", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db(TEST_DB);
  assert.equal(db.databaseName, TEST_DB); // never the production "drfizz"
  const col = async (n) => db.collection(n);
  const site = { site_id: `test-refresh-${Date.now()}`, host: "www.refresh-test.example" };
  const sid = site.site_id;
  const cleanup = () => Promise.all([SETTINGS, AUDIT, "ve_jobs", "ve_prompt_sets", "ve_prompts", "ve_dfs_snapshots", "ve_cost_ledger"]
    .map((n) => db.collection(n).deleteMany({ $or: [{ site_id: sid }, { host: "refresh-test.example" }] })));
  let spent = 0;
  const enqueued = [];
  const deps = {
    getBudget: async (host, provider) => ({ cost_cap_usd: 10, spent_usd: provider === "dataforseo" ? spent : 0 }),
    enqueue: async (s, opts) => {
      const open = await db.collection("ve_jobs").findOne({ type: "analyze", site_id: s.site_id, status: { $in: ["queued", "running"] } });
      if (open) return { ok: true, job_id: String(open._id), already: true };
      const r = await db.collection("ve_jobs").insertOne({ type: "analyze", site_id: s.site_id, host: s.host, payload: { ...opts.payload }, status: "queued", reason: opts.reason, requested_by: opts.by, created_at: new Date() });
      enqueued.push(opts);
      return { ok: true, job_id: String(r.insertedId), already: false };
    },
  };
  const finishJobs = () => db.collection("ve_jobs").updateMany({ site_id: sid }, { $set: { status: "done", finished_at: new Date() } });
  try {
    await cleanup();
    await db.collection("ve_prompt_sets").insertOne({ site_id: sid, version: 2, status: "active" });
    await db.collection("ve_prompts").insertMany([1, 2, 3, 4].map((i) => ({ site_id: sid, prompt_set_version: 2, code: `P${i}` })));
    const now = new Date("2026-12-10T12:00:00Z");

    // no settings document: monthly, client is held until the 1st, admin sees costs
    const st0 = await refreshState(col, deps, { site, isAdmin: false, now });
    assert.equal(st0.allowance, "monthly");
    assert.equal(st0.can_refresh, false);
    assert.equal(st0.cost, undefined); // costs are for the admin only
    const r0 = await requestRefresh(col, deps, { site, isAdmin: false, by: "app:client@x.com", now });
    assert.equal(r0.status, 429);
    assert.equal(r0.next_allowed_at, "2027-01-01T00:00:00.000Z");
    const adminState = await refreshState(col, deps, { site, isAdmin: true, now });
    assert.equal(adminState.cost.inputs.prompts, 4);
    assert.equal(adminState.cost.refresh.parts.find((p) => p.key === "ai_answers").usd, 0.492);

    // admin sets weekly (audit record), the client may refresh once, then waits 7 days
    assert.equal((await setAllowance(col, { site, allowance: "hourly", by: "app:admin@x.com", now })).error.length > 0, true);
    const sa = await setAllowance(col, { site, allowance: "weekly", by: "app:admin@x.com", now });
    assert.deepEqual([sa.ok, sa.previous, sa.allowance], [true, "monthly", "weekly"]);
    const r1 = await requestRefresh(col, deps, { site, isAdmin: false, by: "app:client@x.com", now });
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.next_allowed_at, "2026-12-17T12:00:00.000Z");
    assert.equal(enqueued.at(-1).payload.refresh, true);
    assert.equal(enqueued.at(-1).payload.reuse_prompt_set, true);
    assert.equal(enqueued.at(-1).payload.prompt_set_version, 2);
    // REF-01: no re-pull unless the app flag (DFVE_REFRESH_REPULL=1, deps.engineRepull) is on
    assert.equal(enqueued.at(-1).payload.repull, false);
    // a job is open: refused, even for the admin
    assert.equal((await requestRefresh(col, deps, { site, isAdmin: true, by: "app:admin@x.com", now })).status, 409);
    await finishJobs();
    const later = new Date("2026-12-12T12:00:00Z");
    const r2 = await requestRefresh(col, deps, { site, isAdmin: false, by: "app:client@x.com", now: later });
    assert.equal(r2.status, 429);
    assert.equal(r2.next_allowed_at, "2026-12-17T12:00:00.000Z");
    // the admin is not held by the window
    const r3 = await requestRefresh(col, deps, { site, isAdmin: true, by: "app:admin@x.com", now: later });
    assert.equal(r3.ok, true, r3.error);
    await finishJobs();

    // two admin tabs at the same moment: exactly one job is queued (claim lock, not only the open job read)
    const jobsBefore = await db.collection("ve_jobs").countDocuments({ site_id: sid });
    const twoAdmins = await Promise.all([1, 2].map(() => requestRefresh(col, deps, { site, isAdmin: true, by: "app:admin@x.com", now: later })));
    assert.equal(twoAdmins.filter((x) => x.ok).length, 1);
    assert.equal(await db.collection("ve_jobs").countDocuments({ site_id: sid }), jobsBefore + 1);
    assert.equal((await db.collection(SETTINGS).findOne({ site_id: sid })).refresh_lock_until, null); // lock released
    await finishJobs();

    // repeated refused presses write one audit record a minute, not one each
    const spam = await Promise.all([1, 2, 3].map(() => requestRefresh(col, deps, { site, isAdmin: false, by: "app:spam@x.com", now: later })));
    assert.ok(spam.every((x) => x.status === 429));
    assert.ok((await db.collection(AUDIT).countDocuments({ site_id: sid, by: "app:spam@x.com" })) <= 3);
    await requestRefresh(col, deps, { site, isAdmin: false, by: "app:spam@x.com", now: later });
    const spamCount = await db.collection(AUDIT).countDocuments({ site_id: sid, by: "app:spam@x.com" });
    await requestRefresh(col, deps, { site, isAdmin: false, by: "app:spam@x.com", now: later });
    assert.equal(await db.collection(AUDIT).countDocuments({ site_id: sid, by: "app:spam@x.com" }), spamCount);

    // two presses at the same moment: exactly one passes
    const t = new Date("2026-12-25T12:00:00Z");
    const both = await Promise.all([1, 2].map(() => requestRefresh(col, deps, { site, isAdmin: false, by: "app:client@x.com", now: t })));
    assert.equal(both.filter((x) => x.ok).length, 1);
    await finishJobs();

    // over the limit: refused whole, nothing queued, the window is not used up
    spent = 9.9;
    const before = enqueued.length;
    const t2 = new Date("2027-01-02T12:00:00Z");
    const r4 = await requestRefresh(col, deps, { site, isAdmin: false, by: "app:client@x.com", now: t2 });
    assert.equal(r4.status, 402);
    assert.ok(r4.skipped.some((s) => s.key === "ai_answers"));
    assert.ok(!DASH.test(r4.error));
    assert.equal(enqueued.length, before);
    spent = 0;
    // REF-03: the global Claude limit (all websites together) refuses the refresh whole, for the admin too
    const globalFull = { ...deps, getGlobalBudget: async () => ({ cost_cap_usd: 300, spent_usd: 300 }) };
    await db.collection("ve_cost_ledger").insertOne({ host: "refresh-test.example", site_id: sid, provider: "anthropic", usd: 0.4, at: new Date("2026-11-15T00:00:00Z") });
    const rg = await requestRefresh(col, globalFull, { site, isAdmin: true, by: "app:admin@x.com", now: t2 });
    assert.equal(rg.status, 402);
    assert.match(rg.error, /for all websites together/);
    assert.deepEqual(rg.skipped.map((s) => s.key), ["claude"]);
    assert.equal(enqueued.length, before);
    // REF-01: with the app flag on the payload asks the engine to re-pull
    const r5 = await requestRefresh(col, { ...deps, engineRepull: true }, { site, isAdmin: false, by: "app:client@x.com", now: t2 });
    assert.equal(r5.ok, true, r5.error);
    assert.equal(enqueued.at(-1).payload.repull, true);

    const events = await db.collection(AUDIT).find({ site_id: sid }).sort({ at: 1 }).toArray();
    const kinds = events.map((e) => e.event);
    assert.ok(kinds.includes("allowance_changed") && kinds.includes("refresh_queued") && kinds.includes("refresh_refused"));
    assert.ok(events.every((e) => e.by && e.role && e.at));
    const st = await db.collection(SETTINGS).findOne({ site_id: sid });
    assert.equal(st.allowance, "weekly");
    assert.equal(st.last_refresh_role, "client");
    assert.ok(st.last_refresh_job_id);
  } finally {
    await cleanup();
    await client.close();
  }
});
