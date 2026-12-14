// node --test scripts/test-admin-crud.mjs
// Admin console full CRUD (owner requirement 2026-12-10): change login email (validation, case-insensitive
// uniqueness, every stored reference follows, Google sign in by account id, audit entries, other sessions end,
// notice email skipped when no mail sender is set up), rank guards (only a key admin changes or appoints a
// key admin, no self delete, disable or demote, the last admin stays), delete user with websites kept or moved
// (plugin access rules), set password link, sign out everywhere, disabled accounts refused at login, website
// link rules, disconnect and delete, saved report list and delete, plugin key audit entries, the older
// /api/admin/user-update route under the same guards.
// Runs only against drfizz_paritytest (MONGODB_URI from the environment or .env.local; never printed).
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

// "@/x" imports resolve to src/x(.js), as in the Next.js build.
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
process.env.MONGODB_DB = TEST_DB; // read by src/lib/cache/mongo.js at import: every collection below is in the test db
delete process.env.RESEND_API_KEY; // no mail sender: notices must be skipped and reported as such
delete process.env.AUTH_MAIL_FROM;
delete process.env.APP_URL;

const TAG = `crud${Date.now().toString(36)}`;
const DOMAIN = "crud-test.doctorfizz.example";
const mail = (who) => `${TAG}-${who}@${DOMAIN}`;
const KEY_ADMIN = mail("keyadmin");
process.env.PLUGIN_KEY_ADMINS = KEY_ADMIN; // the key admin through the server settings, test account only
const skip = !URI && "no MONGODB_URI";

const { NextRequest } = await import("next/server.js");
const { getCollection } = await import("../src/lib/cache/mongo.js");
const { createSession, getSessionUser } = await import("../src/lib/auth/session.js");
const { hashPassword } = await import("../src/lib/auth/password.js");
const { upsertGoogleUser } = await import("../src/lib/auth/users.js");
const { isKeyAdmin } = await import("../src/lib/plugin/apiKeys.js");
const guards = await import("../src/lib/auth/adminUsers.js");
const consoleRoute = await import("../src/app/api/admin/console/route.js");
const legacyRoute = await import("../src/app/api/admin/user-update/route.js");
const loginRoute = await import("../src/app/api/auth/user/login/route.js");
const resetRoute = await import("../src/app/api/auth/user/reset/route.js");
const keysRoute = await import("../src/app/api/admin/plugin-keys/route.js");

async function col(name) {
  const c = await getCollection(name);
  assert.ok(c, "no database connection");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  return c;
}

const headers = (sid) => ({ cookie: `df_user=${sid}`, "content-type": "application/json", "user-agent": "admin-crud-test" });
async function post(sid, body, route = consoleRoute, path = "/api/admin/console") {
  const r = await route.POST(new NextRequest(`https://app.example${path}`, { method: "POST", headers: headers(sid), body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json() };
}
async function get(sid, params) {
  const r = await consoleRoute.GET(new NextRequest(`https://app.example/api/admin/console?${new URLSearchParams(params)}`, { headers: headers(sid) }));
  return { status: r.status, body: await r.json() };
}
async function login(email, password) {
  const r = await loginRoute.POST(new NextRequest("https://app.example/api/auth/user/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) }));
  return { status: r.status, body: await r.json() };
}

// Test accounts: K key admin (server settings), A and B admins, U a user with password and Google, V a user.
const T = {};
const PW = "crud-test-pass-1";
const ids = () => Object.values(T).filter((x) => x?._id).map((x) => String(x._id));

async function makeUser(key, extra = {}) {
  const uc = await col("users");
  const { salt, hash } = hashPassword(PW);
  const now = new Date();
  const doc = { email: mail(key), name: `${TAG} ${key}`, passwordSalt: salt, passwordHash: hash, provider: "email", googleId: null, avatar: null,
    role: "user", credits: 100, newsletter: false, createdAt: now, updatedAt: now, lastLoginAt: null, ...extra };
  const r = await uc.insertOne(doc);
  T[key] = { ...doc, _id: r.insertedId };
  T[key].sid = (await createSession(r.insertedId, { ua: "admin-crud-test" })).id;
  return T[key];
}

async function cleanup() {
  if (!URI) return;
  const uid = ids();
  const re = { $regex: `^${TAG}` };
  await (await col("users")).deleteMany({ $or: [{ email: { $regex: `@${DOMAIN.replace(/\./g, "\\.")}$` } }, { name: re }] });
  await (await col("auth_sessions")).deleteMany({ userId: { $in: uid } });
  await (await col("user_activity")).deleteMany({ $or: [{ userId: { $in: uid } }, { ua: "admin-crud-test" }] });
  await (await col("plugin_sites")).deleteMany({ site_id: re });
  await (await col("plugin_api_keys")).deleteMany({ $or: [{ key_id: re }, { client_name: re }] });
  await (await col("plugin_renewal_requests")).deleteMany({ key_id: re });
  await (await col("password_resets")).deleteMany({ userId: { $in: uid } });
  await (await col("ve_connections")).deleteMany({ site_id: re });
  await (await col("ve_weekly_reports")).deleteMany({ site_id: re });
  await (await col("data_cache")).deleteMany({ domain: re, data_type: "report-by-id" });
}

before(async () => { if (URI) await cleanup(); });
after(async () => {
  try { await cleanup(); } finally {
    const p = globalThis.__drfizzMongoPromise;
    if (p) { try { (await p).close(); } catch {} }
  }
});

test("database: the last active admin cannot be deleted, disabled or demoted", { skip }, async () => {
  const before = await guards.activeAdminCount();
  const A = await makeUser("a", { role: "admin" });
  assert.equal(await guards.activeAdminCount(), before + 1);
  if (before === 0) {
    // A is the only admin in the test database: an actor outside it cannot remove the last one.
    const ghost = { _id: "000000000000000000000000", email: mail("ghost"), role: "admin" };
    for (const action of ["delete", "disable", "demote"]) {
      assert.match(await guards.guardTarget(ghost, A, action), /last admin/);
    }
    assert.equal(await guards.guardTarget(ghost, A, "edit"), null);
  }
  // Own account: never deleted, disabled or demoted.
  assert.match(await guards.guardTarget(A, A, "delete"), /own account/);
  assert.match(await guards.guardTarget(A, A, "disable"), /own account/);
  assert.match(await guards.guardTarget(A, A, "demote"), /own admin role/);
});

test("database: set up accounts, a key, websites and references", { skip }, async () => {
  await makeUser("keyadmin");
  await makeUser("b", { role: "admin" });
  await makeUser("u", { provider: "both", googleId: `${TAG}-google-sub-u` });
  await makeUser("v");
  assert.equal(guards.rankOf(T.keyadmin), 2);
  assert.equal(guards.rankOf(T.a), 1);
  assert.equal(guards.rankOf(T.u), 0);
  const now = new Date();
  await (await col("plugin_api_keys")).insertMany([
    { key_id: `${TAG}_k1`, key_hash: `${TAG}-hash-k1`, prefix: "dfk_crudk1", client_name: `${TAG} client one`, client_email: mail("u"), status: "active", expires_at: new Date(Date.now() + 30 * 86400000),
      websites: [{ url: `https://one.${DOMAIN}`, host: `one.${DOMAIN}` }], host: `one.${DOMAIN}`, created_at: now },
    { key_id: `${TAG}_k2`, key_hash: `${TAG}-hash-k2`, prefix: "dfk_crudk2", client_name: `${TAG} client two`, client_email: null, status: "active", expires_at: new Date(Date.now() + 30 * 86400000),
      websites: [{ url: `https://two.${DOMAIN}`, host: `two.${DOMAIN}` }], host: `two.${DOMAIN}`, created_at: now },
  ]);
  await (await col("plugin_sites")).insertMany([
    { site_id: `${TAG}_s1`, key_id: `${TAG}_k1`, host: `one.${DOMAIN}`, site_url: `https://one.${DOMAIN}`, status: "connected", platform: "wordpress", secret_enc: "test-only",
      linked_user_id: String(T.u._id), linked_email: mail("u"), linked_at: now, connected_at: now, created_at: now, last_seen_at: now },
    { site_id: `${TAG}_s2`, key_id: `${TAG}_k2`, host: `two.${DOMAIN}`, site_url: `https://two.${DOMAIN}`, status: "connected", platform: "wordpress", secret_enc: "test-only", connected_at: now, created_at: now },
    { site_id: `${TAG}_s3`, key_id: `${TAG}_k1`, host: `three.${DOMAIN}`, site_url: `https://three.${DOMAIN}`, status: "connected", platform: "wordpress", connected_at: now, created_at: now },
    { site_id: `${TAG}_p1`, host: `pending.${DOMAIN}`, site_url: `https://pending.${DOMAIN}`, status: "pending_verification", platform: "other",
      pending_user_id: String(T.u._id), pending_email: mail("u"), created_at: now },
  ]);
  await (await col("plugin_renewal_requests")).insertOne({ key_id: `${TAG}_k1`, site_id: `${TAG}_s1`, host: `one.${DOMAIN}`, user_id: String(T.u._id), email: mail("u"), status: "open", created_at: now });
  await (await col("password_resets")).insertOne({ token: `${TAG}-old-token`, userId: String(T.u._id), email: mail("u"), createdAt: now, expiresAt: new Date(Date.now() + 1800000), used: false });
  await createSession(T.u._id, { ua: "admin-crud-test second device" });
});

test("database: only admins reach the console", { skip }, async () => {
  const r = await get(T.u.sid, { section: "users" });
  assert.equal(r.status, 403);
  const ok = await get(T.a.sid, { section: "users" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.me_key_admin, false);
  assert.equal((await get(T.keyadmin.sid, { section: "users" })).body.me_key_admin, true);
  const one = await get(T.a.sid, { section: "user", id: String(T.u._id) });
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.user.sign_in, { password: true, google_linked: true, key_admin_by_server: false });
  assert.equal(one.body.user.passwordHash, undefined);
  assert.equal(one.body.user.passwordSalt, undefined);
  assert.equal(one.body.mail_configured, false);
  assert.equal(one.body.can.manage, true);
  assert.equal((await get(T.a.sid, { section: "user", id: String(T.keyadmin._id) })).body.can.manage, false);
});

test("database: change login email validates format and case-insensitive uniqueness", { skip }, async () => {
  const id = String(T.u._id);
  for (const bad of ["", "not-an-email", "a b@x.com", "x@y"]) {
    const r = await post(T.a.sid, { op: "user_email", id, email: bad });
    assert.equal(r.status, 400, bad);
    assert.ok(!DASH.test(r.body.error));
  }
  const dupe = await post(T.a.sid, { op: "user_email", id, email: mail("v").toUpperCase() });
  assert.equal(dupe.status, 409);
  assert.match(dupe.body.error, /already uses this email/);
  const same = await post(T.a.sid, { op: "user_email", id, email: `  ${mail("u").toUpperCase()} ` });
  assert.equal(same.status, 400);
  // A plain admin cannot change a key admin's email.
  const rank = await post(T.a.sid, { op: "user_email", id: String(T.keyadmin._id), email: mail("keyadmin-new") });
  assert.equal(rank.status, 403);
  assert.equal((await (await col("users")).findOne({ _id: T.keyadmin._id })).email, KEY_ADMIN);
});

test("database: change login email updates the account and every reference, ends sessions, logs who/old/new/when", { skip }, async () => {
  const uc = await col("users");
  const oldEmail = mail("u");
  const newEmail = mail("u-renamed");
  const started = new Date(Date.now() - 1000);
  const r = await post(T.a.sid, { op: "user_email", id: String(T.u._id), email: newEmail.toUpperCase(), notify: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.old, oldEmail);
  assert.equal(r.body.email, newEmail);
  assert.equal(r.body.notice, "not_configured"); // no mail sender: skipped, and the console says so
  assert.equal(r.body.sessions_ended, 2);
  assert.deepEqual(r.body.updated, { websites: 1, pending_websites: 1, renewal_requests: 1, key_contacts: 1, reset_links_cancelled: 1 });

  const u = await uc.findOne({ _id: T.u._id });
  assert.equal(u.email, newEmail);
  assert.equal(u.previous_emails.at(-1).email, oldEmail);
  assert.equal(u.previous_emails.at(-1).changed_by, mail("a"));
  assert.ok(u.email_changed_at >= started);
  assert.equal(u.googleId, `${TAG}-google-sub-u`);
  assert.equal((await (await col("plugin_sites")).findOne({ site_id: `${TAG}_s1` })).linked_email, newEmail);
  assert.equal((await (await col("plugin_sites")).findOne({ site_id: `${TAG}_p1` })).pending_email, newEmail);
  assert.equal((await (await col("plugin_renewal_requests")).findOne({ key_id: `${TAG}_k1` })).email, newEmail);
  assert.equal((await (await col("plugin_api_keys")).findOne({ key_id: `${TAG}_k1` })).client_email, newEmail);
  assert.equal(await (await col("password_resets")).countDocuments({ userId: String(T.u._id) }), 0);
  assert.equal(await (await col("auth_sessions")).countDocuments({ userId: String(T.u._id) }), 0);
  assert.equal(await getSessionUser(T.u.sid), null);
  assert.ok(await getSessionUser(T.a.sid), "the admin stays signed in");

  const ac = await col("user_activity");
  const audit = await ac.findOne({ userId: String(T.a._id), type: "admin", detail: { $regex: "^user_email:" } });
  assert.ok(audit, "admin audit entry");
  assert.ok(audit.detail.includes(oldEmail) && audit.detail.includes(newEmail));
  assert.equal(audit.email, mail("a"));
  assert.ok(audit.at >= started);
  const mine = await ac.findOne({ userId: String(T.u._id), type: "account" });
  assert.ok(mine && mine.detail.includes(oldEmail) && mine.detail.includes(newEmail) && mine.detail.includes(mail("a")));
  T.u.email = newEmail;
});

test("database: sign in after the change: new email works, old fails, Google stays on the same account", { skip }, async () => {
  assert.equal((await login(mail("u"), PW)).status, 401);
  const ok = await login(mail("u-renamed"), PW);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.email, mail("u-renamed"));
  // Google answers with the OLD Google address but the same account id (sub): same DoctorFizz account, no new one.
  const g = await upsertGoogleUser({ email: mail("u"), name: "x", googleId: `${TAG}-google-sub-u`, avatar: null });
  assert.equal(String(g._id), String(T.u._id));
  assert.equal(g.email, mail("u-renamed"));
  const uc = await col("users");
  assert.equal(await uc.countDocuments({ email: mail("u") }), 0, "no second account with the old email");
  assert.equal((await uc.findOne({ _id: T.u._id })).email, mail("u-renamed"), "Google sign in does not undo the change");
});

test("database: a key admin through the server settings keeps the power after an email change; own session stays", { skip }, async () => {
  const other = await createSession(T.keyadmin._id, { ua: "admin-crud-test other" });
  const r = await post(T.keyadmin.sid, { op: "user_email", id: String(T.keyadmin._id), email: mail("keyadmin-moved") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.sessions_ended, 1);
  const k = await (await col("users")).findOne({ _id: T.keyadmin._id });
  assert.equal(k.plugin_key_admin, true);
  assert.equal(isKeyAdmin(k), true);
  assert.ok(await getSessionUser(T.keyadmin.sid), "the current session stays");
  assert.equal(await getSessionUser(other.id), null);
});

test("database: roles: only a key admin appoints or removes key admin; no self demotion; no silent flag write", { skip }, async () => {
  const uc = await col("users");
  // Saving the form with an unchanged role does not write the key admin flag.
  const b = await post(T.b.sid, { op: "user_update", id: String(T.b._id), name: `${TAG} b renamed`, role: "admin" });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal((await uc.findOne({ _id: T.b._id })).plugin_key_admin, undefined);
  const grant = await post(T.a.sid, { op: "user_update", id: String(T.v._id), role: "key_admin" });
  assert.equal(grant.status, 403);
  const selfDemote = await post(T.a.sid, { op: "user_update", id: String(T.a._id), role: "user" });
  assert.ok([400, 403].includes(selfDemote.status));
  assert.equal((await uc.findOne({ _id: T.a._id })).role, "admin");
  const kGrant = await post(T.keyadmin.sid, { op: "user_update", id: String(T.b._id), role: "key_admin" });
  assert.equal(kGrant.status, 200, JSON.stringify(kGrant.body));
  assert.equal((await uc.findOne({ _id: T.b._id })).plugin_key_admin, true);
  // Now B outranks A: A can neither demote, disable, delete nor edit B.
  for (const body of [{ op: "user_update", role: "user" }, { op: "user_update", disabled: true }, { op: "user_update", credits: 5 }, { op: "user_delete" }, { op: "user_password_link" }, { op: "user_sessions_end" }]) {
    const r = await post(T.a.sid, { ...body, id: String(T.b._id) });
    assert.equal(r.status, 403, JSON.stringify(body));
  }
  const back = await post(T.keyadmin.sid, { op: "user_update", id: String(T.b._id), role: "admin" });
  assert.equal(back.status, 200);
  assert.equal((await uc.findOne({ _id: T.b._id })).plugin_key_admin, false);
  // Self delete and self disable refused.
  assert.ok([400, 403].includes((await post(T.a.sid, { op: "user_delete", id: String(T.a._id) })).status));
  assert.ok([400, 403].includes((await post(T.a.sid, { op: "user_update", id: String(T.a._id), disabled: true })).status));
});

test("database: the older /api/admin/user-update route follows the same guards", { skip }, async () => {
  const self = await post(T.a.sid, { userId: String(T.a._id), role: "user" }, legacyRoute, "/api/admin/user-update");
  assert.equal(self.status, 403, JSON.stringify(self.body));
  const key = await post(T.a.sid, { userId: String(T.keyadmin._id), role: "user" }, legacyRoute, "/api/admin/user-update");
  assert.equal(key.status, 403);
  const ok = await post(T.a.sid, { userId: String(T.v._id), credits: 42 }, legacyRoute, "/api/admin/user-update");
  assert.equal(ok.status, 200);
  assert.equal((await (await col("users")).findOne({ _id: T.v._id })).credits, 42);
  const log = await (await col("user_activity")).findOne({ userId: String(T.a._id), detail: { $regex: "^user_update: .*credits 42" } });
  assert.ok(log && !log.detail.includes("{"), "readable log detail");
});

test("database: set password link works for the account and sets a password", { skip }, async () => {
  const r = await post(T.a.sid, { op: "user_password_link", id: String(T.v._id), notify: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.notice, "not_configured");
  const token = new URL(r.body.link).searchParams.get("reset");
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.ok(new Date(r.body.expires_at).getTime() > Date.now() + 23 * 3600000);
  const log = await (await col("user_activity")).findOne({ userId: String(T.a._id), detail: { $regex: "^user_password_link:" } });
  assert.ok(log && !log.detail.includes(token), "the link is never written to the log");
  const res = await resetRoute.POST(new Request("https://app.example/api/auth/user/reset", { method: "POST", body: JSON.stringify({ token, password: "crud-new-pass-2" }) }));
  assert.equal(res.status, 200);
  assert.equal((await login(mail("v"), "crud-new-pass-2")).status, 200);
});

test("database: disable refuses sign in with a clear message; sign out everywhere ends sessions", { skip }, async () => {
  await createSession(T.v._id, { ua: "admin-crud-test" });
  const end = await post(T.a.sid, { op: "user_sessions_end", id: String(T.v._id) });
  assert.equal(end.status, 200);
  assert.ok(end.body.ended >= 1);
  assert.equal(await (await col("auth_sessions")).countDocuments({ userId: String(T.v._id) }), 0);
  assert.equal((await post(T.a.sid, { op: "user_update", id: String(T.v._id), disabled: true })).status, 200);
  const r = await login(mail("v"), "crud-new-pass-2");
  assert.equal(r.status, 403);
  assert.match(r.body.error, /disabled/);
  assert.equal(await (await col("auth_sessions")).countDocuments({ userId: String(T.v._id) }), 0);
  assert.equal((await post(T.a.sid, { op: "user_update", id: String(T.v._id), disabled: false })).status, 200);
  assert.equal((await login(mail("v"), "crud-new-pass-2")).status, 200);
});

test("database: website owner change follows the plugin access rules", { skip }, async () => {
  // V gets s2 (key two). Then s1 (key one) would mix two keys on one account: refused.
  const first = await post(T.a.sid, { op: "site_link", site_id: `${TAG}_s2`, email: mail("v") });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const mix = await post(T.a.sid, { op: "site_link", site_id: `${TAG}_s1`, email: mail("v") });
  assert.equal(mix.status, 409);
  assert.match(mix.body.error, /one key/);
  // U holds s1 (key one, 1 website approved): a second key one website is over the limit.
  const limit = await post(T.a.sid, { op: "site_link", site_id: `${TAG}_s3`, email: mail("u-renamed") });
  assert.equal(limit.status, 409);
  assert.match(limit.body.error, /allows 1 website/);
  const pending = await post(T.a.sid, { op: "site_link", site_id: `${TAG}_p1`, email: mail("v") });
  assert.equal(pending.status, 409);
  assert.equal((await post(T.a.sid, { op: "site_unlink", site_id: `${TAG}_s2` })).status, 200);
});

test("database: delete user: dry run lists the plan, websites move to another account, nothing else lost", { skip }, async () => {
  const sc = await col("plugin_sites");
  const dry = await post(T.a.sid, { op: "user_delete", id: String(T.u._id), dry_run: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual(dry.body.plan.websites, [`one.${DOMAIN}`]);
  assert.deepEqual(dry.body.plan.pending_websites, [`pending.${DOMAIN}`]);
  assert.equal(dry.body.plan.renewal_requests, 1);
  assert.ok(await (await col("users")).findOne({ _id: T.u._id }), "a dry run changes nothing");
  const noOne = await post(T.a.sid, { op: "user_delete", id: String(T.u._id), reassign_email: mail("nobody") });
  assert.equal(noOne.status, 404);
  assert.ok(await (await col("users")).findOne({ _id: T.u._id }));
  const r = await post(T.a.sid, { op: "user_delete", id: String(T.u._id), reassign_email: mail("v") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.moved, 1);
  assert.equal(r.body.pending_closed, 1);
  assert.equal(r.body.renewals_closed, 1);
  assert.equal(await (await col("users")).countDocuments({ _id: T.u._id }), 0);
  const s1 = await sc.findOne({ site_id: `${TAG}_s1` });
  assert.equal(s1.linked_user_id, String(T.v._id));
  assert.equal(s1.linked_email, mail("v"));
  const p1 = await sc.findOne({ site_id: `${TAG}_p1` });
  assert.equal(p1.status, "revoked");
  assert.equal(p1.pending_user_id, undefined);
  assert.equal((await (await col("plugin_renewal_requests")).findOne({ key_id: `${TAG}_k1` })).status, "closed");
  assert.ok(await (await col("user_activity")).findOne({ userId: String(T.u._id), type: "account" }), "the activity log is kept");
  const log = await (await col("user_activity")).findOne({ userId: String(T.a._id), detail: { $regex: "^user_delete:" } });
  assert.ok(log.detail.includes(mail("v")));
});

test("database: delete user without a receiver keeps the websites visible and unlinked", { skip }, async () => {
  const w = await makeUser("w");
  await (await col("plugin_sites")).updateOne({ site_id: `${TAG}_s2` }, { $set: { linked_user_id: String(w._id), linked_email: w.email } });
  const r = await post(T.a.sid, { op: "user_delete", id: String(w._id) });
  assert.equal(r.status, 200);
  assert.equal(r.body.unlinked, 1);
  const s2 = await (await col("plugin_sites")).findOne({ site_id: `${TAG}_s2` });
  assert.equal(s2.linked_user_id, undefined);
  assert.equal(s2.unlinked_by, mail("a"));
  const list = await get(T.a.sid, { section: "sites" });
  assert.ok(list.body.sites.some((s) => s.site_id === `${TAG}_s2` && !s.linked_email && s.unlinked_by === mail("a")));
});

test("database: website disconnect revokes like the keys panel; delete only after, history kept and counted", { skip }, async () => {
  const sc = await col("plugin_sites");
  await (await col("ve_connections")).insertOne({ site_id: `${TAG}_s3`, provider: "google", status: "connected" });
  await (await col("ve_weekly_reports")).insertOne({ site_id: `${TAG}_s3`, week_start: new Date(), seo_score: 50 });
  const early = await post(T.a.sid, { op: "site_delete", site_id: `${TAG}_s3` });
  assert.equal(early.status, 409);
  assert.match(early.body.error, /Disconnect/);
  const d = await post(T.a.sid, { op: "site_disconnect", site_id: `${TAG}_s3` });
  assert.equal(d.status, 200);
  const s3 = await sc.findOne({ site_id: `${TAG}_s3` });
  assert.equal(s3.status, "revoked");
  assert.equal(s3.secret_enc, undefined);
  const dry = await post(T.a.sid, { op: "site_delete", site_id: `${TAG}_s3`, dry_run: true });
  assert.equal(dry.body.plan.connections, 1);
  assert.equal(dry.body.plan.kept.weekly_reports, 1);
  const del = await post(T.a.sid, { op: "site_delete", site_id: `${TAG}_s3` });
  assert.equal(del.status, 200);
  assert.equal(await sc.countDocuments({ site_id: `${TAG}_s3` }), 0);
  assert.equal(await (await col("ve_connections")).countDocuments({ site_id: `${TAG}_s3` }), 0);
  assert.equal(await (await col("ve_weekly_reports")).countDocuments({ site_id: `${TAG}_s3` }), 1, "history kept");
});

test("database: saved reports are listed without their payload and can be deleted", { skip }, async () => {
  const dc = await col("data_cache");
  const rid = `${TAG}-report-1`;
  await dc.insertMany([
    { domain: rid, data_type: "report-by-id", payload: { id: rid, reportType: "website", data: { big: "x".repeat(1000) } }, for_client_domain: `one.${DOMAIN}`, fetched_at: new Date(Date.now() - 60000) },
    { domain: rid, data_type: "report-by-id", payload: { id: rid, reportType: "website", data: {} }, for_client_domain: `one.${DOMAIN}`, fetched_at: new Date() },
  ]);
  const list = await get(T.a.sid, { section: "reports", q: TAG });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const row = list.body.reports.find((r) => r.id === rid);
  assert.ok(row);
  assert.equal(row.client_domain, `one.${DOMAIN}`);
  assert.equal(row.type, "website");
  assert.equal(row.copies, 2);
  assert.equal(row.data, undefined);
  assert.equal((await post(T.a.sid, { op: "report_delete", id: "../bad" })).status, 400);
  const del = await post(T.a.sid, { op: "report_delete", id: rid });
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, 2);
  assert.equal(await dc.countDocuments({ domain: rid }), 0);
});

test("database: plugin key changes are written to the activity log; a plain admin gets 403", { skip }, async () => {
  const denied = await post(T.a.sid, { action: "delete", key_id: `${TAG}_k2` }, keysRoute, "/api/admin/plugin-keys");
  assert.equal(denied.status, 403);
  const c = await post(T.keyadmin.sid, { action: "create", client_name: `${TAG} log client`, websites: [`log.${DOMAIN}`], amount: 1, unit: "months" }, keysRoute, "/api/admin/plugin-keys");
  assert.equal(c.status, 200, JSON.stringify(c.body));
  const keyId = c.body.record.key_id;
  const del = await post(T.keyadmin.sid, { action: "delete", key_id: keyId }, keysRoute, "/api/admin/plugin-keys");
  assert.equal(del.status, 200);
  const ac = await col("user_activity");
  const made = await ac.findOne({ userId: String(T.keyadmin._id), detail: { $regex: "^plugin_key_create:" } });
  const gone = await ac.findOne({ userId: String(T.keyadmin._id), detail: { $regex: "^plugin_key_delete:" } });
  assert.ok(made && made.detail.includes(`log.${DOMAIN}`));
  assert.ok(gone && gone.detail.includes(`${TAG} log client`), "a deleted key leaves an audit trace");
  assert.ok(!made.detail.includes(c.body.key), "the full key is never logged");
});

test("database: create user: duplicate in another case refused, blank credits use the default", { skip }, async () => {
  const dup = await post(T.a.sid, { op: "user_create", email: mail("v").toUpperCase() });
  assert.equal(dup.status, 409);
  const r = await post(T.a.sid, { op: "user_create", email: mail("new"), name: `${TAG} new`, role: "user", credits: "" });
  assert.equal(r.status, 200);
  const u = await (await col("users")).findOne({ email: mail("new") });
  assert.ok(u.credits > 0);
  assert.equal((await post(T.a.sid, { op: "user_create", email: mail("new2"), role: "key_admin" })).status, 403);
});

test("database: review hardening: freed admin addresses, key admin escalation, disabled key admin, CSRF, hidden characters, reset once", { skip }, async () => {
  const uc = await col("users");
  const { createEmailUser } = await import("../src/lib/auth/users.js");
  // KEY_ADMIN was moved off its account earlier and is still in PLUGIN_KEY_ADMINS: nobody opens a new account with it.
  assert.equal((await createEmailUser({ email: KEY_ADMIN, password: PW })).error, "exists");
  await assert.rejects(upsertGoogleUser({ email: KEY_ADMIN, name: "x", googleId: `${TAG}-google-sub-intruder`, avatar: null }), (e) => e.code === "reserved");
  assert.equal(await uc.countDocuments({ email: KEY_ADMIN }), 0);
  // A plain admin can neither give that address to an account nor create it.
  const give = await post(T.a.sid, { op: "user_email", id: String(T.v._id), email: KEY_ADMIN });
  assert.equal(give.status, 403);
  assert.equal((await post(T.a.sid, { op: "user_create", email: KEY_ADMIN })).status, 403);
  assert.equal((await uc.findOne({ _id: T.v._id })).email, mail("v"));
  // An account that the server settings make admin cannot be deleted (its address would be free for sign up).
  const listed = await makeUser("listed", { role: "admin" });
  const prev = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = `${prev || "info@itzfizz.com"},${listed.email}`;
  try {
    const d = await post(T.keyadmin.sid, { op: "user_delete", id: String(listed._id) });
    assert.equal(d.status, 409);
    assert.ok(await uc.findOne({ _id: listed._id }));
  } finally {
    if (prev == null) delete process.env.ADMIN_EMAILS; else process.env.ADMIN_EMAILS = prev;
  }
  // A disabled key admin still outranks a plain admin: no enable, no password link.
  const dk = await makeUser("dk", { role: "admin", plugin_key_admin: true, disabled: true });
  assert.equal(guards.rankOf(dk), 2);
  assert.equal((await post(T.a.sid, { op: "user_update", id: String(dk._id), disabled: false })).status, 403);
  assert.equal((await post(T.a.sid, { op: "user_password_link", id: String(dk._id) })).status, 403);
  assert.equal((await uc.findOne({ _id: dk._id })).disabled, true);
  // CSRF: a change sent from another site is refused before anything runs.
  const xs = await consoleRoute.POST(new NextRequest("https://app.example/api/admin/console", { method: "POST",
    headers: { ...headers(T.a.sid), origin: "https://evil.example" }, body: JSON.stringify({ op: "user_update", id: String(T.v._id), credits: 1 }) }));
  assert.equal(xs.status, 403);
  const xk = await keysRoute.POST(new NextRequest("https://app.example/api/admin/plugin-keys", { method: "POST",
    headers: { ...headers(T.keyadmin.sid), origin: "https://evil.example" }, body: JSON.stringify({ action: "delete", key_id: `${TAG}_k2` }) }));
  assert.equal(xk.status, 403);
  const same = await consoleRoute.POST(new NextRequest("https://app.example/api/admin/console", { method: "POST",
    headers: { ...headers(T.a.sid), origin: "https://app.example" }, body: JSON.stringify({ op: "user_update", id: String(T.v._id), credits: 7 }) }));
  assert.equal(same.status, 200);
  // Hidden characters in a new login email.
  const zw = await post(T.a.sid, { op: "user_email", id: String(T.v._id), email: `${TAG}-v​@${DOMAIN}` });
  assert.equal(zw.status, 400);
  assert.match(zw.body.error, /hidden characters/);
  // A set password link works once.
  const l = await post(T.a.sid, { op: "user_password_link", id: String(T.v._id) });
  const token = new URL(l.body.link).searchParams.get("reset");
  const use = () => resetRoute.POST(new Request("https://app.example/api/auth/user/reset", { method: "POST", body: JSON.stringify({ token, password: "crud-new-pass-3" }) }));
  const [r1, r2] = await Promise.all([use(), use()]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 400]);
});
