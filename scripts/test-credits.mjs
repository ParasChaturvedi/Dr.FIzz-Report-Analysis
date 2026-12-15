// node --test scripts/test-credits.mjs
// Client credits (owner 2026-12-15, docs/visibility-engine/CREDITS-DESIGN.md): price not set blocks, reserve is atomic
// (50 requests at once with credits for 10 pass exactly 10, the balance never goes below 0), allowance spent before
// top up, settle and release are idempotent, partial settle refunds the rest, the sweeper frees expired holds,
// shadow mode never blocks, the monthly allowance resets once, the ledger only grows. Five part real cost: unknown
// rates stay null (never 0), VPS share by runtime. Content AI and Trends parsers return real numbers or nothing.
// Mongo: drfizz_paritytest_credits_<pid> only (dropped at the end). MONGODB_URI from the environment or .env.local.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MongoClient } from "mongodb";
import * as core from "../src/lib/credits/core.js";
import * as rates from "../src/lib/cost/rates.js";
import { parseRelated, parseSerp, cleanKeyword } from "../src/lib/plugin/contentAi.js";
import { parseExplore, normKeywords, cacheKey } from "../src/lib/seo/trends.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DB = `drfizz_paritytest_credits_${process.pid}`;
function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = join(ROOT, ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}
let client, db;
const col = async (n) => db.collection(n);
const U = "user-credits-test";
before(async () => { client = new MongoClient(mongoUri()); await client.connect(); db = client.db(TEST_DB); });
after(async () => { if (db) await db.dropDatabase(); await client?.close(); });

const wipe = async () => { for (const c of [core.ACCOUNTS, core.LEDGER, core.PRICES, core.HOLDS, core.PRICE_AUDIT, rates.RATES, rates.RATES_AUDIT, "ve_cost_events", "ve_jobs"]) await db.collection(c).deleteMany({}); };
const acct = async () => db.collection(core.ACCOUNTS).findOne({ user_id: U });

test("price not set blocks the action (enforced) and is only a shadow row when not enforced", async () => {
  await wipe();
  await core.grantTopup(col, { userId: U, credits: 100, by: "t" });
  const r = await core.reserve(col, { userId: U, action: "report_full", enforce: true });
  assert.equal(r.ok, false); assert.equal(r.code, "PRICE_NOT_SET"); assert.equal(r.error, "Not available yet");
  const s = await core.reserve(col, { userId: U, action: "report_full", enforce: false });
  assert.equal(s.ok, true); assert.equal(s.shadow, true); assert.equal(s.hold_id, null);
  assert.equal((await acct()).topup_left, 100);
  assert.equal(await db.collection(core.LEDGER).countDocuments({ kind: "shadow_block" }), 1);
});

test("unknown action and bad prices are refused", async () => {
  await wipe();
  assert.equal((await core.reserve(col, { userId: U, action: "nope", enforce: true })).code, "UNKNOWN_ACTION");
  assert.ok((await core.setPrice(col, { action: "trends", credits: -1, by: "t" })).error);
  assert.ok((await core.setPrice(col, { action: "trends", credits: 1.5e9, by: "t" })).error);
  assert.ok((await core.setPrice(col, { action: "x", credits: 1, by: "t" })).error);
  const ok = await core.setPrice(col, { action: "trends", credits: 3, by: "t" });
  assert.equal(ok.credits, 3);
  assert.equal(await db.collection(core.PRICE_AUDIT).countDocuments({ action: "trends" }), 1);
});

test("50 reserves at once with credits for 10: exactly 10 pass, balance never negative", async () => {
  await wipe();
  await core.setPrice(col, { action: "content_ai_write", credits: 5, by: "t" });
  await core.grantTopup(col, { userId: U, credits: 50, by: "t" });
  const rs = await Promise.all(Array.from({ length: 50 }, () => core.reserve(col, { userId: U, action: "content_ai_write", enforce: true })));
  const ok = rs.filter((r) => r.ok);
  assert.equal(ok.length, 10);
  assert.ok(rs.filter((r) => !r.ok).every((r) => r.code === "OUT_OF_CREDITS"));
  const a = await acct();
  assert.equal(a.topup_left, 0); assert.ok(a.allowance_left >= 0);
  assert.equal(await db.collection(core.HOLDS).countDocuments({ status: "open" }), 10);
  // settle and release each twice, in parallel: only one of each counts
  await Promise.all(ok.slice(0, 5).flatMap((r) => [core.settle(col, r.hold_id), core.settle(col, r.hold_id), core.release(col, r.hold_id)]));
  await Promise.all(ok.slice(5).flatMap((r) => [core.release(col, r.hold_id), core.release(col, r.hold_id)]));
  const b = await acct();
  const settled = await db.collection(core.HOLDS).countDocuments({ status: "settled" });
  assert.ok(settled >= 1 && settled <= 5);
  assert.equal(b.topup_left, 50 - settled * 5); // each hold counted once, whichever of settle or release won
  assert.equal(await db.collection(core.LEDGER).countDocuments({ kind: { $in: ["settle", "release"] } }), 10);
});

test("allowance first, then top up; partial settle refunds to the right buckets", async () => {
  await wipe();
  await core.setPrice(col, { action: "geo_prompt_run", credits: 2, by: "t" });
  await core.setAllowance(col, { userId: U, monthly: 10, by: "t" });
  await core.grantTopup(col, { userId: U, credits: 20, by: "t" });
  const r = await core.reserve(col, { userId: U, action: "geo_prompt_run", qty: 10, enforce: true }); // 20 credits
  assert.equal(r.credits, 20);
  let a = await acct(); assert.equal(a.allowance_left, 0); assert.equal(a.topup_left, 10);
  await core.settle(col, r.hold_id, { credits: 6 });   // 14 back: 10 allowance, 4 top up
  a = await acct(); assert.equal(a.allowance_left, 10); assert.equal(a.topup_left, 14);
  const bal = await core.balance(col, U);
  assert.equal(bal.available, 24); assert.equal(bal.held, 0);
});

test("monthly reset happens once; top up stays", async () => {
  await wipe();
  await core.setAllowance(col, { userId: U, monthly: 30, by: "t" });
  await core.grantTopup(col, { userId: U, credits: 7, by: "t" });
  await db.collection(core.ACCOUNTS).updateOne({ user_id: U }, { $set: { allowance_left: 3, allowance_month: "2000-01" } });
  await Promise.all([core.balance(col, U), core.balance(col, U), core.balance(col, U)]);
  const a = await acct();
  assert.equal(a.allowance_left, 30); assert.equal(a.topup_left, 7);
  assert.equal(await db.collection(core.LEDGER).countDocuments({ kind: "allowance_reset" }), 1);
});

test("sweeper releases expired holds only", async () => {
  await wipe();
  await core.setPrice(col, { action: "plugin_refresh", credits: 4, by: "t" });
  await core.grantTopup(col, { userId: U, credits: 8, by: "t" });
  const old = await core.reserve(col, { userId: U, action: "plugin_refresh", enforce: true, now: new Date(Date.now() - 7 * 3600e3), ttlMs: 3600e3 });
  const fresh = await core.reserve(col, { userId: U, action: "plugin_refresh", enforce: true });
  assert.equal(await core.sweep(col), 1);
  assert.equal((await db.collection(core.HOLDS).findOne({ hold_id: old.hold_id })).status, "released");
  assert.equal((await db.collection(core.HOLDS).findOne({ hold_id: fresh.hold_id })).status, "open");
  assert.equal((await acct()).topup_left, 4);
});

test("no account user and zero balance are refused when enforced", async () => {
  await wipe();
  await core.setPrice(col, { action: "trends", credits: 1, by: "t" });
  assert.equal((await core.reserve(col, { userId: null, action: "trends", enforce: true })).code, "NO_ACCOUNT_USER");
  const r = await core.reserve(col, { userId: U, action: "trends", enforce: true });
  assert.equal(r.code, "OUT_OF_CREDITS"); assert.equal(r.error, "Out of credits. Ask your DoctorFizz admin for more.");
});

test("ledger is insert only: no update or delete code path on it", () => {
  for (const f of ["src/lib/credits/core.js", "src/lib/credits/index.js", "src/lib/credits/admin.js", "src/lib/credits/plugin.js", "engine/dfve/credits.py"]) {
    const s = readFileSync(join(ROOT, f), "utf8");
    assert.ok(!/LEDGER\)?\)?\.?\s*(update|delete|replace|findOneAnd)/i.test(s.replace(/\n/g, " ").match(/col\((core\.)?LEDGER\)[^;]{0,60}/g)?.join(" ") || ""), f);
    assert.ok(!/\blc\??\.(updateOne|updateMany|deleteOne|deleteMany|replaceOne|findOneAndUpdate)/.test(s), f);
  }
});

test("client copy has no dollar sign and no em or en dash", async () => {
  await wipe();
  const p = await core.clientPrices(col);
  const txt = JSON.stringify(p) + core.OUT_OF_CREDITS + core.PRICE_NOT_SET + core.UNCHECKED;
  assert.ok(!/[$–—]/.test(txt));
  assert.ok(p.every((x) => x.credits === null && x.available === false));
  assert.ok(p.find((x) => x.action === "ghost_draft"));
});

test("five part real cost: unset rates are unknown, never 0; VPS share by runtime", async () => {
  await wipe();
  const ev = db.collection("ve_cost_events");
  await ev.insertMany([
    { pull_id: "p1", provider: "dataforseo", real_cost_usd: 0.5 }, { pull_id: "p1", provider: "anthropic", real_cost_usd: 0.25 },
    { pull_id: "p1", provider: "moz", units: { rows: 100 } }, { pull_id: "p1", provider: "proxy", units: { bytes: 2e9 } }]);
  const t = new Date(); const t0 = new Date(t.getTime() - 3600e3);
  await db.collection("ve_jobs").insertMany([
    { _id: "j1", started_at: t0, finished_at: new Date(t0.getTime() + 600e3) },
    { _id: "j2", started_at: t0, finished_at: new Date(t0.getTime() + 1800e3) }]);
  let r = await rates.fiveParts(col, { match: { pull_id: "p1" }, jobMatch: { _id: "j1" }, at: t });
  assert.equal(r.parts.dataforseo, 0.5); assert.equal(r.parts.anthropic, 0.25);
  assert.equal(r.parts.moz, null); assert.equal(r.parts.proxy, null); assert.equal(r.parts.vps, null);
  assert.deepEqual(r.unknown.sort(), ["moz", "proxy", "vps"]);
  await rates.setRate(col, { key: "moz_usd_per_row", value: 0.001, by: "t" });
  await rates.setRate(col, { key: "proxy_usd_per_gb", value: 3, by: "t" });
  await rates.setRate(col, { key: "vps_usd_per_month", value: 24, by: "t" });
  assert.ok((await rates.setRate(col, { key: "vps_usd_per_month", value: -1, by: "t" })).error);
  r = await rates.fiveParts(col, { match: { pull_id: "p1" }, jobMatch: { _id: "j1" }, at: t });
  assert.equal(r.parts.moz, 0.1); assert.equal(r.parts.proxy, 6); assert.equal(r.parts.vps, 6); // 600 / 2400 s of 24
  assert.equal(r.unknown.length, 0);
  assert.equal(await db.collection(rates.RATES_AUDIT).countDocuments({}), 3);
});

test("content AI and trends parsers keep real values or nothing", () => {
  assert.equal(cleanKeyword("  a   b "), "a b");
  const rel = parseRelated({ tasks: [{ result: [{ items: [{ keyword_data: { keyword: "k", keyword_info: { search_volume: 90 } } }, { keyword_data: {} }] }] }] });
  assert.deepEqual(rel, [{ keyword: "k", volume: 90, cpc: null, difficulty: null, intent: null }]);
  const s = parseSerp({ tasks: [{ result: [{ items: [{ type: "people_also_ask", items: [{ title: "q1" }, { title: "q1" }] }, { type: "organic", title: "T", url: "u", rank_absolute: 1 }] }] }] });
  assert.deepEqual(s.questions, ["q1"]); assert.equal(s.top_results[0].rank, 1);
  assert.deepEqual(normKeywords("A, b ,a,c,d,e,f"), ["a", "b", "c", "d", "e"]);
  assert.equal(cacheKey(["b", "a"], null, "x"), "a|b::-::x");
  assert.equal(parseExplore({ tasks: [{ result: [{ items: [] }] }] }, ["a"]), null);
  const g = parseExplore({ tasks: [{ result: [{ items: [{ type: "google_trends_graph", keywords: ["A"], data: [{ date_from: "2026-01-01", values: [null] }, { date_from: "2026-01-08", values: [40] }] }] }] }] }, ["a"]);
  assert.deepEqual(g.points.map((p) => p.values.a), [null, 40]);
});
