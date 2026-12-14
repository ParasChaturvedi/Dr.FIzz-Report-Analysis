// node --test scripts/test-refresh-permission.mjs
// REF-05 refresh permission (owner 2026-12-11): the admin sets Daily / Weekly / Every 2 weeks / Monthly per USER;
// it applies to all that user's websites; a per website override wins; no setting or no linked user is Monthly (D7,
// cost attributed to the plugin key's admin). next_allowed = data date + cadence (calendar month for Monthly, D1).
// Clients get only can_refresh, next_allowed_at and the data date: no cadence, no cost, anywhere. The report tool
// enforces it too (429 with only the date), and a report refresh re-pulls every paid cache entry (D3). The admin
// route is admin only, same origin only, audited. Runs only against drfizz_paritytest (MONGODB_URI from the
// environment or .env.local; never printed).
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = pathToFileURL(join(ROOT, "src") + "/").href;
const TEST_DB = "drfizz_paritytest";
const DASH = /[–—]/;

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

const TAG = `perm${Date.now().toString(36)}`;
const DOMAIN = "perm-test.doctorfizz.example";
const HOST = `${TAG}.${DOMAIN}`;

const { NextRequest } = await import("next/server.js");
const { getCollection, putCached, getCached } = await import("../src/lib/cache/mongo.js");
const { createSession } = await import("../src/lib/auth/session.js");
const { publicUser } = await import("../src/lib/auth/users.js");
const allow = await import("../src/lib/refresh/allowance.js");
const core = await import("../src/lib/plugin/refreshCore.js");
const { clientDashboard, clientJob, clientRefresh, clientSkipped } = await import("../src/lib/cost/clientSafe.js");
const { withCostScope } = await import("../src/lib/cost/context.js");
const { scopeFromPull, startReportPull } = await import("../src/lib/cost/reportScope.js");
const permRoute = await import("../src/app/api/admin/refresh-permission/route.js");
const startRoute = await import("../src/app/api/report/pull/start/route.js");
const stateRoute = await import("../src/app/api/report/refresh-state/route.js");

async function col(name) {
  const c = await getCollection(name);
  assert.ok(c, "no database connection");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  return c;
}
const T = {};
async function makeUser(key, extra = {}) {
  const uc = await col("users");
  const now = new Date();
  const doc = { email: `${TAG}-${key}@${DOMAIN}`, name: `${TAG} ${key}`, provider: "email", role: "user", credits: 10, createdAt: now, updatedAt: now, ...extra };
  const r = await uc.insertOne(doc);
  T[key] = { ...doc, _id: r.insertedId, sid: (await createSession(r.insertedId, { ua: "refresh-permission-test" })).id };
  return T[key];
}
async function cleanup() {
  if (!URI) return;
  const re = { $regex: TAG };
  await (await col("users")).deleteMany({ email: { $regex: `^${TAG}` } });
  await (await col("auth_sessions")).deleteMany({ userId: { $in: Object.values(T).flatMap((u) => [u._id, String(u._id)]) } });
  await (await col("user_activity")).deleteMany({ $or: [{ email: { $regex: `^${TAG}` } }, { detail: re }] });
  for (const n of ["ve_refresh_settings", "ve_refresh_audit", "ve_jobs", "ve_cost_pulls", "ve_cost_events", "report_refresh_state", "plugin_sites", "plugin_api_keys"]) {
    await (await col(n)).deleteMany({ $or: [{ host: re }, { site_id: re }, { key_id: re }, { user_email: { $regex: `^${TAG}` } }] });
  }
  await (await col("data_cache")).deleteMany({ domain: re });
}
before(async () => {
  if (!URI) return;
  await cleanup();
  await makeUser("admin", { role: "admin" });
  await makeUser("client");
  await makeUser("keyowner");
});
after(async () => {
  try { await cleanup(); } finally {
    const p = globalThis.__drfizzMongoPromise;
    if (p) { try { (await p).close(); } catch {} }
  }
});

const H = (sid, extra = {}) => ({ ...(sid ? { cookie: `df_user=${sid}` } : {}), "content-type": "application/json", ...extra });
const post = async (route, path, sid, body, extra) => {
  const r = await route.POST(new NextRequest(`https://app.example${path}`, { method: "POST", headers: H(sid, extra), body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json() };
};
const get = async (route, path, sid) => {
  const r = await route.GET(new NextRequest(`https://app.example${path}`, { headers: H(sid) }));
  return { status: r.status, body: await r.json() };
};
// Every key anywhere in a client payload, and every string.
function walk(x, keys = [], strs = []) {
  if (Array.isArray(x)) x.forEach((v) => walk(v, keys, strs));
  else if (x && typeof x === "object" && !(x instanceof Date)) for (const [k, v] of Object.entries(x)) { keys.push(k); walk(v, keys, strs); }
  else if (typeof x === "string") strs.push(x);
  return { keys, strs };
}
const FORBIDDEN_KEYS = /^(allowance|allowances|allowance_source|cadence|refresh_permission|cost|costs|usd|.*_usd|estimate|limits|budgets?|history|by_allowance|user_cadence|site_override)$/;
const FORBIDDEN_TEXT = /(\$\s?\d|\bUSD\b|\bdaily\b|\bweekly\b|every 2 weeks|\bbiweekly\b|once a (day|month|week)|allowance|cadence)/i;
function assertClientSafe(payload, label) {
  const { keys, strs } = walk(payload);
  const badK = keys.filter((k) => FORBIDDEN_KEYS.test(k));
  assert.deepEqual(badK, [], `${label}: forbidden keys ${badK.join(", ")}`);
  const badS = strs.filter((s) => FORBIDDEN_TEXT.test(s));
  assert.deepEqual(badS, [], `${label}: forbidden text`);
}

test("next allowed date for every cadence, calendar months clamp (31 Jan + 1 month = 28 Feb)", () => {
  const d = new Date("2027-01-31T10:00:00Z");
  assert.equal(allow.nextAllowedAt(d, "daily").toISOString(), "2027-02-01T10:00:00.000Z");
  assert.equal(allow.nextAllowedAt(d, "weekly").toISOString(), "2027-02-07T10:00:00.000Z");
  assert.equal(allow.nextAllowedAt(d, "biweekly").toISOString(), "2027-02-14T10:00:00.000Z");
  assert.equal(allow.nextAllowedAt(d, "monthly").toISOString(), "2027-02-28T10:00:00.000Z");
  assert.equal(allow.nextAllowedAt(new Date("2028-01-31T00:00:00Z"), "monthly").toISOString(), "2028-02-29T00:00:00.000Z");
  assert.equal(allow.nextAllowedAt(new Date("2026-12-11T00:00:00Z"), "monthly").toISOString(), "2027-01-11T00:00:00.000Z");
  assert.equal(allow.nextAllowedAt(null, "weekly"), null, "no data yet: allowed now");
  assert.equal(allow.nextAllowedAt(d, "hourly").toISOString(), "2027-02-28T10:00:00.000Z", "unknown cadence is Monthly");
  assert.equal(allow.canRefreshAt(d, "weekly", new Date("2027-02-07T09:59:59Z")), false);
  assert.equal(allow.canRefreshAt(d, "weekly", new Date("2027-02-07T10:00:00Z")), true);
  assert.equal(allow.canRefreshAt(null, "monthly"), true);
  for (const c of ["daily", "weekly", "biweekly", "monthly"]) {
    const now = new Date("2027-03-15T08:00:00Z");
    assert.ok(allow.canRefreshAt(allow.latestAllowedDataDate(now, c), c, now), `${c}: the inverse is allowed at now`);
  }
  assert.deepEqual(allow.CADENCES.map((c) => c.label), ["Daily", "Weekly", "Every 2 weeks", "Monthly"]);
  for (const c of allow.CADENCES) assert.ok(!DASH.test(c.label));
});

test("precedence: website override, then the user's setting, then Monthly", () => {
  const u = { refresh_permission: { cadence: "weekly" } };
  assert.deepEqual(allow.effectiveCadence({ user: u, siteOverride: "daily" }), { cadence: "daily", source: "site" });
  assert.deepEqual(allow.effectiveCadence({ user: u }), { cadence: "weekly", source: "user" });
  assert.deepEqual(allow.effectiveCadence({ user: u, siteOverride: "bogus" }), { cadence: "weekly", source: "user" });
  assert.deepEqual(allow.effectiveCadence({}), { cadence: "monthly", source: "default" });
  assert.deepEqual(allow.effectiveCadence({ user: { refresh_permission: { cadence: "x" } } }), { cadence: "monthly", source: "default" });
  // the older per website field counts as an override only when it is not monthly and no new override is stored
  assert.equal(core.siteOverrideOf({ allowance: "weekly" }), "weekly");
  assert.equal(core.siteOverrideOf({ allowance: "monthly" }), null);
  assert.equal(core.siteOverrideOf({ allowance: "weekly", allowance_override: null }), null);
  assert.equal(core.siteOverrideOf({ allowance_override: "daily" }), "daily");
});

test("publicUser (what /api/auth/me returns) never carries the refresh permission", () => {
  const p = publicUser({ _id: "x", email: "a@b.c", refresh_permission: { cadence: "daily", set_by: "z" } });
  assert.equal("refresh_permission" in p, false);
});

test("admin route: signed out 401, non admin 403, other origin 403, bad cadence 400, saved and audited", { skip }, async () => {
  const body = { user_id: String(T.client._id), cadence: "weekly" };
  assert.equal((await post(permRoute, "/api/admin/refresh-permission", null, body)).status, 401);
  assert.equal((await post(permRoute, "/api/admin/refresh-permission", T.client.sid, body)).status, 403);
  assert.equal((await post(permRoute, "/api/admin/refresh-permission", T.admin.sid, body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(permRoute, "/api/admin/refresh-permission", T.admin.sid, { ...body, cadence: "hourly" })).status, 400);
  const ok = await post(permRoute, "/api/admin/refresh-permission", T.admin.sid, body);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.cadence, ok.body.previous], ["weekly", "monthly"]);
  assert.ok(!DASH.test(JSON.stringify(ok.body)));
  const u = await (await col("users")).findOne({ _id: T.client._id });
  assert.equal(u.refresh_permission.cadence, "weekly");
  assert.equal(u.refresh_permission.set_by, T.admin.email);
  const a = await (await col("ve_refresh_audit")).findOne({ event: "permission_changed", user_id: String(T.client._id) });
  assert.deepEqual([a.from, a.to, a.role], ["monthly", "weekly", "admin"]);
  assert.equal((await post(permRoute, "/api/admin/refresh-permission", T.admin.sid, body)).body.unchanged, true);
});

test("plugin: the user's permission applies to their linked website; an override wins; the client view is clean", { skip }, async () => {
  const sc = await col("plugin_sites");
  const site = { site_id: `${TAG}_s1`, host: `www.${HOST}`, linked_user_id: String(T.client._id), key_id: `${TAG}_k1` };
  await sc.insertOne({ ...site });
  const c = (n) => getCollection(n);
  const deps = { getBudget: async () => ({ cost_cap_usd: 10, spent_usd: 0 }), enqueue: async () => ({ ok: true, job_id: `${TAG}-job`, already: false }) };
  const now = new Date();
  let st = await core.refreshState(c, deps, { site, isAdmin: true, now });
  assert.deepEqual([st.allowance, st.allowance_source, st.user_cadence], ["weekly", "user", "weekly"]);
  // client view: only the allowed keys, no cadence, no cost, and the deep scan of a whole dashboard
  const cl = await core.refreshState(c, deps, { site, isAdmin: false, now });
  assert.deepEqual(Object.keys(cl).sort(), ["blocked_reason", "can_refresh", "data_from", "label", "next_allowed_at", "next_auto_at", "running"]);
  assertClientSafe(cl, "refreshState client");
  const dash = clientDashboard({ host: site.host, limits: { cost_cap_usd: 10, spent_usd: 3 }, refresh: st,
    engine: { job: { status: "done", result: { pages: 3, notes: ["Paid data skipped: the monthly limit of $10.00 is reached.", "3 pages crawled."], refresh: { estimate_usd: 1.2 }, dataforseo: { cost: 0.4 } } } },
    sources: { dataforseo: { status: "ok", note: "Spent USD 3.20 of USD 10.00 this month." } },
    paid_data: { policy: "Paid data is pulled once a month." } });
  assertClientSafe(dash, "clientDashboard");
  assert.deepEqual(dash.engine.job.result.notes, ["3 pages crawled."]);
  // money in system notes stored on other engine documents (keyword set, LLM mentions, old capped snapshot errors)
  const dash2 = clientDashboard({ shortlist: { shortlist_note: "Skipped: USD 0.40 left of the limit.", items: [{ keyword: "plans from $9" }] },
    llm_mentions: { rows: [{ note: "LLM mentions skipped: not enough of this month's DataForSEO limit left (USD 0.10 left)." }] },
    baseline: { notes: ["Paid data skipped: $3 left.", "Complete."] }, sources: { dataforseo: { keywords_note: "Capped at USD 10." } } });
  assertClientSafe({ a: dash2.shortlist.shortlist_note, b: dash2.llm_mentions.rows[0].note, c: dash2.baseline.notes, d: dash2.sources.dataforseo.keywords_note }, "clientDashboard notes");
  assert.deepEqual(dash2.baseline.notes, ["Complete."]);
  assert.equal(dash2.shortlist.items[0].keyword, "plans from $9", "site content is not changed");
  assertClientSafe(clientJob({ status: "done", result: { refresh: { estimate_usd: 2 }, internal: { x: 1 } } }), "clientJob");
  assertClientSafe(clientRefresh(st), "clientRefresh of the admin view");
  assertClientSafe(clientSkipped([{ key: "ai_answers", label: "AI answer checks", usd: 0.5 }]), "clientSkipped");
  // the per website override wins; "user" clears it
  await core.setAllowance(c, { site, allowance: "daily", by: "app:admin", now });
  st = await core.refreshState(c, deps, { site, isAdmin: true, now });
  assert.deepEqual([st.allowance, st.allowance_source, st.site_override], ["daily", "site", "daily"]);
  await core.setAllowance(c, { site, allowance: "user", by: "app:admin", now });
  st = await core.refreshState(c, deps, { site, isAdmin: true, now });
  assert.deepEqual([st.allowance, st.allowance_source, st.site_override], ["weekly", "user", null]);
  // a held client is told only the date
  await (await col("ve_refresh_settings")).updateOne({ site_id: site.site_id }, { $set: { last_refresh_at: now } });
  const held = await core.requestRefresh(c, deps, { site, isAdmin: false, by: "app:client", now: new Date(now.getTime() + 3600e3) });
  assert.equal(held.status, 429);
  assert.match(held.error, /^Next refresh possible from \d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2} IST\.$/);
  assertClientSafe({ error: held.error }, "refusal");
});

test("plugin: a website with no linked user is Monthly and its cost goes to the key's admin (D7)", { skip }, async () => {
  await (await col("plugin_api_keys")).insertOne({ key_id: `${TAG}_k2`, created_by: T.keyowner.email, client_name: TAG });
  const site = { site_id: `${TAG}_s2`, host: `two.${HOST}`, key_id: `${TAG}_k2` };
  await (await col("plugin_sites")).insertOne({ ...site });
  const c = (n) => getCollection(n);
  const st = await core.refreshState(c, { getBudget: async () => null }, { site, isAdmin: true, now: new Date() });
  assert.deepEqual([st.allowance, st.allowance_source, st.user_email], ["monthly", "default", null]);
  const who = await allow.costUserForSite(c, site);
  assert.deepEqual([who.id, who.email, who.via], [String(T.keyowner._id), T.keyowner.email, "key_admin"]);
  const pull = await core.openPluginPull(c, { site, trigger: "first_pull" });
  assert.deepEqual(pull.payload, { pull_id: pull.pull_id, trigger: "first_pull", user_id: String(T.keyowner._id), user_email: T.keyowner.email });
  const doc = await (await col("ve_cost_pulls")).findOne({ _id: pull.pull_id });
  assert.deepEqual([doc.product, doc.trigger, doc.user_email, doc.user_via], ["plugin", "first_pull", T.keyowner.email, "key_admin"]);
  await core.settlePluginPull(c, pull.pull_id, { ok: false });
  assert.equal((await (await col("ve_cost_pulls")).findOne({ _id: pull.pull_id })).status, "closed");
});

test("report tool: refresh held by the user's permission, the client sees only the date, admins are never held", { skip }, async () => {
  const host = `rep.${HOST}`;
  assert.equal((await post(startRoute, "/api/report/pull/start", null, { host, refresh: true })).status, 401);
  assert.equal((await post(startRoute, "/api/report/pull/start", T.client.sid, { host, refresh: true }, { origin: "https://evil.example" })).status, 403);
  // client (weekly, set above): no data yet, so the first refresh is allowed
  const first = await post(startRoute, "/api/report/pull/start", T.client.sid, { host, refresh: true });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.trigger, "refresh");
  assert.deepEqual(Object.keys(first.body).sort(), ["can_refresh", "data_date", "next_allowed_at", "ok", "pull_id", "trigger"]);
  const in7 = Date.parse(first.body.next_allowed_at) - Date.now();
  assert.ok(in7 > 6.9 * 86400e3 && in7 <= 7 * 86400e3 + 5000, "weekly: next refresh 7 days on");
  const pull = await (await col("ve_cost_pulls")).findOne({ _id: first.body.pull_id });
  assert.deepEqual([pull.product, pull.trigger, pull.refresh, pull.user_email, pull.host], ["report", "refresh", true, T.client.email, host]);
  assert.ok(await (await col("ve_refresh_audit")).findOne({ event: "report_refresh_started", pull_id: first.body.pull_id }));
  // pressed again: 429 with the date only
  const again = await post(startRoute, "/api/report/pull/start", T.client.sid, { host, refresh: true });
  assert.equal(again.status, 429);
  assert.match(again.body.error, /^Next refresh possible from \d{1,2} [A-Z][a-z]{2} \d{4}\.$/);
  assertClientSafe(again.body, "report 429");
  const st = await get(stateRoute, `/api/report/refresh-state?host=${host}`, T.client.sid);
  assert.equal(st.status, 200);
  assert.deepEqual(Object.keys(st.body).sort(), ["can_refresh", "data_date", "next_allowed_at"]);
  assert.equal(st.body.can_refresh, false);
  assert.equal((await get(stateRoute, `/api/report/refresh-state?host=${host}`, null)).status, 401);
  // two presses at once by a fresh user: exactly one refresh starts
  const fresh = await makeUser("fresh", { refresh_permission: { cadence: "daily" } });
  const both = await Promise.all([1, 2].map(() => startReportPull({ user: fresh, host, refresh: true })));
  assert.equal(both.filter((x) => x.ok).length, 1);
  // the admin is never held, and the pull is admin_manual (D6)
  const adm = await post(startRoute, "/api/report/pull/start", T.admin.sid, { host, refresh: true });
  assert.equal(adm.status, 200);
  assert.equal(adm.body.trigger, "admin_manual");
  // a normal run (no refresh) is ledgered as first_pull, a later one with changed inputs as rerun (D2)
  await (await col("ve_cost_pulls")).updateMany({ host, user_id: String(T.client._id) }, { $set: { status: "closed" } });
  const rerun = await post(startRoute, "/api/report/pull/start", T.client.sid, { host });
  assert.equal(rerun.body.trigger, "rerun");
});

test("report refresh re-pulls every paid cache entry (D3); stored reports and sessions stay", { skip }, async () => {
  const host = `d3.${HOST}`;
  await putCached({ domain: host, dataType: "keyword-gap:test", payload: { keywords: [{ k: "a", v: 10 }] }, source: "test" });
  await putCached({ domain: host, dataType: "report-by-id", payload: { id: "r", data: { a: 1 } }, source: "test" });
  await new Promise((r) => setTimeout(r, 20));
  const r = await startReportPull({ user: T.admin, host, refresh: true });
  assert.ok(r.ok);
  const pull = await (await col("ve_cost_pulls")).findOne({ _id: r.pull_id });
  assert.ok(await getCached({ domain: host, dataType: "keyword-gap:test" }), "outside the refresh the cache serves");
  await withCostScope(scopeFromPull(pull), async () => {
    assert.equal(await getCached({ domain: host, dataType: "keyword-gap:test" }), null, "inside the refresh the paid entry is pulled again");
    assert.ok(await getCached({ domain: host, dataType: "report-by-id" }), "a stored report is not paid data");
  });
});
