// node --test scripts/test-connector-app.mjs
// App connector and admin (fixer G5): SSRF guard and pinned callback (CONN-21), callback reasons and one
// same-site redirect (CONN-13), clock code (CONN-16), install identity by host plus path (CONN-08),
// link code steps and escalating website lock (CONN-15), inventory retention (CONN-09), honest admin
// score text (ADMIN-CONSOLE-SCORE-MARKER), no long dash placeholders (IMP-04).
// The database parts run only against drfizz_paritytest (MONGODB_URI from the environment or .env.local;
// never printed). TOKEN_ENCRYPTION_KEY is replaced by a test-only value for this process.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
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
process.env.TOKEN_ENCRYPTION_KEY = "connector-app-test-only-key";
delete process.env.PLUGIN_ALLOW_PRIVATE_HOSTS;

const sites = await import("../src/lib/plugin/sites.js");
const access = await import("../src/lib/plugin/access.js");
const { getCollection } = await import("../src/lib/cache/mongo.js");
const { encryptJson } = await import("../src/lib/tokenStore.js");

after(async () => {
  const p = globalThis.__drfizzMongoPromise;
  if (p) { try { (await p).close(); } catch {} }
});

async function testCol(name) {
  const c = await getCollection(name);
  assert.ok(c, "no database connection");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  return c;
}

/* ---------------- CONN-21: SSRF guard ---------------- */

test("isPrivateIp: private, reserved and IPv4 carrying IPv6 forms are refused", () => {
  const priv = [
    "10.0.0.1", "127.0.0.1", "0.0.0.0", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.255", "224.0.0.1",
    "::1", "::", "fe80::1", "fe80::1%en0", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1",
    "::ffff:127.0.0.1", "::ffff:10.1.2.3", "::ffff:192.168.0.1", "::ffff:169.254.169.254", "::ffff:172.16.5.4", "::ffff:100.64.1.1",
    "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:ac10:0001", "[::ffff:10.0.0.1]",
    "64:ff9b::a9fe:a9fe", "64:ff9b::8.8.8.8", "2002:c0a8:0101::1", "2002::1", "::127.0.0.1", "2001:db8::1",
    "not-an-ip",
  ];
  for (const ip of priv) assert.equal(sites.isPrivateIp(ip), true, ip);
  const pub = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "169.255.0.1", "::ffff:8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4001::200e"];
  for (const ip of pub) assert.equal(sites.isPrivateIp(ip), false, ip);
});

test("assertPublicHost returns the checked address to pin, refuses private ones", async () => {
  assert.deepEqual(await sites.assertPublicHost("8.8.8.8"), { address: "8.8.8.8", family: 4 });
  assert.deepEqual(await sites.assertPublicHost("[2606:4700:4700::1111]:443"), { address: "2606:4700:4700::1111", family: 6 });
  for (const h of ["127.0.0.1", "[::ffff:169.254.169.254]", "[64:ff9b::a9fe:a9fe]"]) {
    await assert.rejects(sites.assertPublicHost(h), (e) => e.code === "PRIVATE_HOST", h);
  }
});

function server(handler) {
  return new Promise((res) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => res({ s, port: s.address().port }));
  });
}

test("pinnedGet connects to the pinned address, not a fresh DNS answer", async () => {
  let seenHost = null;
  const { s, port } = await server((req, res) => { seenHost = req.headers.host; res.end("pinned"); });
  try {
    // .invalid never resolves: an answer proves the connection used the pinned address.
    const r = await sites.pinnedGet(`http://pinned-check.invalid:${port}/x`, { pin: { address: "127.0.0.1", family: 4 }, timeoutMs: 3000 });
    assert.equal(r.status, 200);
    assert.equal(r.body, "pinned");
    assert.equal(seenHost, `pinned-check.invalid:${port}`);
  } finally { s.close(); }
});

/* ---------------- CONN-13: callback reasons and one same site redirect ---------------- */

test("verifyPluginHoldsCode: specific reasons, one same site redirect followed", async () => {
  const CODE = "c".repeat(40);
  const { s, port } = await server((req, res) => {
    const u = new URL(req.url, "http://x");
    const path = u.pathname, code = u.searchParams.get("code");
    const json = (o, st = 200) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (path.startsWith("/ok/")) return json({ ok: true, match: code === CODE });
    if (path.startsWith("/redir/")) { res.writeHead(301, { location: req.url.replace("/redir/", "/ok/") }); return res.end(); }
    if (path.startsWith("/offsite/")) { res.writeHead(302, { location: `http://localhost:${port}${req.url.replace("/offsite/", "/ok/")}` }); return res.end(); }
    if (path.startsWith("/twice/")) { res.writeHead(302, { location: req.url.replace("/twice/", "/redir/") }); return res.end(); }
    if (path.startsWith("/blocked/")) return json({ code: "rest_forbidden" }, 403);
    if (path.startsWith("/boom/")) return json({ error: "x" }, 500);
    if (path.startsWith("/html/")) { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html>challenge</html>"); }
    if (path.startsWith("/slow/")) return; // never answers
    // /?rest_route= fallback of every path above: answer 404 so the first path's reason is the one reported
    return json({ code: "rest_no_route" }, 404);
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    // Without the dev flag a loopback site is refused before any request.
    let r = await sites.verifyPluginHoldsCode(`${base}/ok`, CODE);
    assert.equal(r.code, "private");

    process.env.PLUGIN_ALLOW_PRIVATE_HOSTS = "1";
    assert.deepEqual(await sites.verifyPluginHoldsCode(`${base}/ok`, CODE), { ok: true });
    assert.deepEqual(await sites.verifyPluginHoldsCode(`${base}/redir`, CODE), { ok: true }, "one same site redirect is followed");
    const cases = { offsite: "redirect", twice: "redirect", blocked: "rest_blocked", boom: "http_status", html: "rest_blocked" };
    for (const [p, code] of Object.entries(cases)) {
      r = await sites.verifyPluginHoldsCode(`${base}/${p}`, CODE);
      assert.equal(r.ok, false, p);
      assert.equal(r.code, code, `${p}: ${r.error}`);
    }
    r = await sites.verifyPluginHoldsCode(`${base}/ok`, "d".repeat(40));
    assert.equal(r.code, "code_mismatch");
    r = await sites.verifyPluginHoldsCode(`${base}/slow`, CODE, { timeoutMs: 300 });
    assert.equal(r.code, "timeout");
    r = await sites.verifyPluginHoldsCode("http://no-such-site-for-doctorfizz.invalid", CODE, { timeoutMs: 3000 });
    assert.equal(r.code, "dns");
    for (const [k, v] of Object.entries(sites.VERIFY_HELP)) assert.ok(v && !DASH.test(v), k);
  } finally {
    delete process.env.PLUGIN_ALLOW_PRIVATE_HOSTS;
    s.closeAllConnections?.();
    s.close();
  }
});

/* ---------------- CONN-16: clock code ---------------- */

test("verifySignedRequest: timestamp skew returns code clock and server_time", async () => {
  const req = (ts) => ({
    headers: new Map(Object.entries({ "x-df-site": "dfs_x", "x-df-timestamp": String(ts), "x-df-nonce": "n".repeat(20), "x-df-signature": "ab" })),
    text: async () => "", url: "https://app.example/api/plugin/heartbeat", method: "POST",
  });
  const now = Math.floor(Date.now() / 1000);
  for (const ts of [now - 3600, now + 900]) {
    const v = await sites.verifySignedRequest(req(ts));
    assert.equal(v.code, "clock");
    assert.equal(v.status, 401);
    assert.ok(Math.abs(v.server_time - now) <= 5);
    assert.ok(!DASH.test(v.error));
    const body = sites.authErrorBody(v);
    assert.deepEqual(Object.keys(body).sort(), ["code", "error", "ok", "server_time"]);
    assert.equal(body.ok, false);
  }
  assert.equal((await sites.verifySignedRequest(req("abc"))).code, undefined);
  assert.deepEqual(sites.authErrorBody({ error: "x", code: "revoked" }), { ok: false, error: "x", code: "revoked" });
  // Every signed /api/plugin/* route passes the code (and server_time) through.
  for (const r of ["dashboard", "disconnect", "heartbeat", "inventory", "changes", "recommendations/decide", "refresh"]) {
    const src = readFileSync(join(ROOT, "src/app/api/plugin", r, "route.js"), "utf8");
    assert.match(src, /NextResponse\.json\(authErrorBody\(v\)/, r);
  }
});

/* ---------------- REF-04: signed refresh route ---------------- */

test("database: POST /api/plugin/refresh queues a client refresh, then refuses inside the window", { skip: !URI && "no MONGODB_URI" }, async () => {
  const sc = await testCol("plugin_sites");
  const kc = await testCol("plugin_api_keys");
  const jc = await testCol("ve_jobs");
  const setc = await testCol("ve_refresh_settings");
  const audc = await testCol("ve_refresh_audit");
  const nc = await testCol("plugin_nonces");
  const host = "ref04-g5.test-doctorfizz.example";
  const siteId = "dfs_g5_ref04_site", keyId = "g5_ref04_key", secret = "g5-ref04-secret";
  const clean = async () => {
    await sc.deleteMany({ site_id: siteId }); await kc.deleteMany({ key_id: keyId });
    await jc.deleteMany({ site_id: siteId }); await setc.deleteMany({ site_id: siteId }); await audc.deleteMany({ site_id: siteId });
    await nc.deleteMany({ _id: { $regex: `^${siteId}:` } });
  };
  await clean();
  try {
    await kc.insertOne({ key_id: keyId, status: "active", expires_at: new Date(Date.now() + 30 * 86400000), websites: [{ url: `https://${host}`, host }], host, prefix: "g5r" });
    await sc.insertOne({ site_id: siteId, key_id: keyId, host, site_url: `https://${host}`, status: "connected", platform: "wordpress", cms: "wordpress",
      secret_enc: encryptJson({ secret }), connected_at: new Date(), last_seen_at: new Date() });
    // Weekly allowance so a client may press it once.
    await setc.insertOne({ site_id: siteId, host, allowance: "weekly" });
    const { POST } = await import("../src/app/api/plugin/refresh/route.js");
    const call = (body, skew = 0) => {
      const raw = JSON.stringify(body);
      const ts = String(Math.floor(Date.now() / 1000) + skew);
      const nonce = `n${Math.random().toString(36).slice(2)}${Date.now()}`.padEnd(20, "x");
      const sig = sites.signRequest(secret, { ts, nonce, method: "POST", path: "/api/plugin/refresh", body: raw });
      return POST(new Request("https://app.example/api/plugin/refresh", { method: "POST", body: raw,
        headers: { "x-df-site": siteId, "x-df-timestamp": ts, "x-df-nonce": nonce, "x-df-signature": sig, "content-type": "application/json" } }));
    };
    const skewed = await call({ by: "editor" }, -3600);
    assert.equal(skewed.status, 401);
    const sk = await skewed.json();
    assert.equal(sk.code, "clock");
    assert.ok(Number.isInteger(sk.server_time));

    const first = await call({ by: "editor" });
    const fb = await first.json();
    if (first.status === 402) {
      // The test db's monthly limits refused it whole: still the refusal with its status, never half queued.
      assert.equal(fb.ok, false); assert.ok(fb.error);
      assert.equal(await jc.countDocuments({ site_id: siteId }), 0);
      return;
    }
    assert.equal(first.status, 200, JSON.stringify(fb));
    assert.equal(fb.ok, true);
    assert.ok(fb.job_id);
    assert.ok(fb.next_allowed_at);
    const job = await jc.findOne({ site_id: siteId });
    assert.equal(job.requested_by, "wordpress:editor");
    assert.equal(job.payload.refresh_role, "client");
    const second = await call({ by: "editor" });
    const sb = await second.json();
    assert.ok([409, 429].includes(second.status), String(second.status));
    assert.equal(sb.ok, false);
    assert.ok(sb.error && !DASH.test(sb.error));
  } finally { await clean(); }
});

/* ---------------- CONN-08: install identity ---------------- */

test("site identity is host plus path, www and scheme ignored", () => {
  assert.equal(sites.siteUrlNorm("https://Example.com/blog/"), "example.com/blog");
  assert.equal(sites.siteIdentityKey("http://www.example.com/blog"), "example.com/blog");
  assert.equal(sites.siteIdentityKey("https://example.com"), "example.com");
  assert.ok(sites.sameInstall({ site_url: "http://www.example.com/blog" }, "https://example.com/blog"));
  assert.ok(sites.sameInstall({ site_url_norm: "www.example.com", site_url: "x" }, "https://example.com"));
  assert.ok(!sites.sameInstall({ site_url: "https://example.com" }, "https://example.com/blog"));
  assert.ok(!sites.sameInstall({ site_url: "https://example.com/blog" }, "https://example.com"));
});

test("database: a second WordPress on the same host cannot take over or revoke the first", { skip: !URI && "no MONGODB_URI" }, async () => {
  const sc = await testCol("plugin_sites");
  const host = "conn08-g5.test-doctorfizz.example";
  const clean = () => sc.deleteMany({ host: { $in: [host, `www.${host}`] } });
  await clean();
  try {
    const a = await sites.issueSiteCredentials({ keyId: "g5_k1", siteUrl: `https://${host}` });
    const b = await sites.issueSiteCredentials({ keyId: "g5_k1", siteUrl: `https://${host}/blog` });
    assert.notEqual(a.site_id, b.site_id, "another folder on the same host is another website");
    let da = await sc.findOne({ site_id: a.site_id });
    assert.equal(da.status, "connected", "connecting /blog did not revoke the root install");
    assert.equal(da.site_url_norm, host);
    assert.equal((await sc.findOne({ site_id: b.site_id })).site_url_norm, `${host}/blog`);
    // Reconnecting the root with the same key rotates the secret on the same record.
    const a2 = await sites.issueSiteCredentials({ keyId: "g5_k1", siteUrl: `https://${host}` });
    assert.equal(a2.site_id, a.site_id);
    assert.notEqual(a2.secret, a.secret);
    assert.equal((await sc.findOne({ site_id: b.site_id })).status, "connected");

    // An older record without site_url_norm is matched on its stored site_url (no migration).
    await sc.insertOne({ site_id: "dfs_g5_legacy_shop", key_id: "g5_k2", host, site_url: `https://${host}/shop`, status: "connected", connected_at: new Date(0), platform: "wordpress" });
    const legacy = await sites.issueSiteCredentials({ keyId: "g5_k2", siteUrl: `https://${host}/shop` });
    assert.equal(legacy.site_id, "dfs_g5_legacy_shop");
    // A legacy root record of key 2 is not reused for /shop2 (different path).
    const shop2 = await sites.issueSiteCredentials({ keyId: "g5_k2", siteUrl: `https://${host}/shop2` });
    assert.notEqual(shop2.site_id, "dfs_g5_legacy_shop");

    // The same install connected with another key (www form) replaces only that install.
    const c = await sites.issueSiteCredentials({ keyId: "g5_k3", siteUrl: `https://www.${host}/shop` });
    const byId = async (id) => (await sc.findOne({ site_id: id })).status;
    assert.equal(await byId("dfs_g5_legacy_shop"), "revoked");
    assert.equal((await sc.findOne({ site_id: "dfs_g5_legacy_shop" })).revoked_by, "replaced");
    assert.equal(await byId(c.site_id), "connected");
    assert.equal(await byId(a.site_id), "connected");
    assert.equal(await byId(b.site_id), "connected");
    assert.equal(await byId(shop2.site_id), "connected");
  } finally { await clean(); }
});

/* ---------------- CONN-15: steps and escalating lock ---------------- */

test("link code: only the current and previous step; lock messages are plain", () => {
  const t = 1_800_000_000_000;
  const c = access.currentStep(t);
  assert.deepEqual(access.acceptedSteps(t), [c, c - 1]);
  assert.equal(access.siteLockMs(1), 3600000);
  assert.equal(access.siteLockMs(2), 86400000);
  assert.equal(access.siteLockMs(5), 86400000);
  assert.equal(access.lockWait(t + 3600000 - 5, t), "1 hour");
  assert.equal(access.lockWait(t + 86400000 - 5, t), "24 hours");
  assert.equal(access.lockWait(t + 61000, t), "2 minutes");
  assert.ok(!DASH.test(access.siteLockedMessage(t + 1000, t)));
});

test("database: wrong codes lock the website 1 hour, then 24 hours; a future code never links", { skip: !URI && "no MONGODB_URI" }, async () => {
  const sc = await testCol("plugin_sites");
  const kc = await testCol("plugin_api_keys");
  const lc = await testCol("plugin_link_locks");
  const ac = await testCol("plugin_link_attempts");
  const uc = await testCol("plugin_link_used");
  const host = "conn15-g5.test-doctorfizz.example";
  const siteId = "dfs_g5_conn15_site";
  const keyId = "g5_conn15_key";
  const secret = "g5-link-secret-for-tests";
  const users = Array.from({ length: 6 }, (_, i) => ({ _id: `g5_conn15_user_${i}`, email: `g5-conn15-${i}@test.invalid` }));
  const clean = async () => {
    await sc.deleteMany({ site_id: siteId });
    await kc.deleteMany({ key_id: keyId });
    await lc.deleteMany({ _id: siteId });
    await ac.deleteMany({ $or: [{ site_id: siteId }, { user_id: { $in: users.map((u) => u._id) } }] });
    await uc.deleteMany({ site_id: siteId });
  };
  await clean();
  try {
    await kc.insertOne({ key_id: keyId, status: "active", expires_at: new Date(Date.now() + 30 * 86400000), websites: [{ url: `https://${host}`, host }], host, prefix: "g5" });
    await sc.insertOne({ site_id: siteId, key_id: keyId, host, site_url: `https://${host}`, status: "connected", platform: "wordpress", cms: "wordpress",
      secret_enc: encryptJson({ secret }), connected_at: new Date(), last_seen_at: new Date() });
    const now = Date.now();
    const step = access.currentStep(now);
    // A future code: never accepted (two steps ahead, so it cannot turn current while the call runs).
    const wrong = (u) => access.linkWebsite(u, host, access.linkCode(secret, access.currentStep() + 2));
    const fresh = () => {
      for (let d = 2; d < 50; d++) { const c = access.linkCode(secret, step + d); if (![step, step - 1].some((s) => access.linkCode(secret, s) === c)) return c; }
      return "123456";
    };

    // 10 wrong codes from two accounts (5 each, the account limit) lock the website for 1 hour.
    let r;
    for (let i = 0; i < 10; i++) {
      r = await wrong(users[i < 5 ? 0 : 1]);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.ok(!DASH.test(r.error), r.error);
    }
    assert.equal(r.status, 429);
    assert.match(r.error, /locked\. Try again in 1 hour\./);
    let lock = await lc.findOne({ _id: siteId });
    assert.equal(lock.level, 1);
    assert.ok(Math.abs(new Date(lock.locked_until).getTime() - (Date.now() + 3600000)) < 60000);
    // While locked, nobody can try, not even with a right code, and the try is not counted.
    r = await access.linkWebsite(users[2], host, access.linkCode(secret, access.currentStep()));
    assert.equal(r.status, 429);
    assert.match(r.error, /locked/);
    assert.equal((await lc.findOne({ _id: siteId })).wrong, 0);

    // The hour passes; the next 10 wrong codes lock it for 24 hours.
    await lc.updateOne({ _id: siteId }, { $set: { locked_until: new Date(Date.now() - 1000) } });
    for (let i = 0; i < 10; i++) r = await access.linkWebsite(users[i < 5 ? 2 : 3], host, fresh());
    assert.equal(r.status, 429);
    assert.match(r.error, /Try again in 24 hours\./);
    lock = await lc.findOne({ _id: siteId });
    assert.equal(lock.level, 2);

    // Lock over: a right code (current step) links, and the website's count starts again.
    await lc.updateOne({ _id: siteId }, { $set: { locked_until: new Date(Date.now() - 1000) } });
    r = await access.linkWebsite(users[4], host, access.linkCode(secret, access.currentStep()));
    assert.equal(r.ok, true, r.error);
    assert.equal(await lc.findOne({ _id: siteId }), null);
    assert.equal((await sc.findOne({ site_id: siteId })).linked_user_id, users[4]._id);
  } finally { await clean(); }
});

/* ---------------- CONN-09: inventory retention ---------------- */

test("inventorySyncsToDrop keeps the completed sync and the newest other one", () => {
  const s = (id, t) => ({ sync_id: id, last: new Date(t) });
  assert.deepEqual(sites.inventorySyncsToDrop([s("a", 1), s("b", 2), s("c", 3), s("d", 4)], "d").sort(), ["a", "b"]);
  // A newer sync still arriving is kept; the completed one is never dropped.
  assert.deepEqual(sites.inventorySyncsToDrop([s("a", 1), s("b", 2), s("c", 3), s("d", 4)], "c").sort(), ["a", "b"]);
  assert.deepEqual(sites.inventorySyncsToDrop([s("a", 1)], "a"), []);
  assert.deepEqual(sites.inventorySyncsToDrop([s("a", 1), s("b", 2)], "b"), []);
});

test("database: pruneInventory deletes older batches of that site only", { skip: !URI && "no MONGODB_URI" }, async () => {
  const ic = await testCol("plugin_inventory");
  const A = "dfs_g5_inv_a", B = "dfs_g5_inv_b";
  const clean = () => ic.deleteMany({ site_id: { $in: [A, B] } });
  await clean();
  try {
    const t0 = Date.now() - 10 * 86400000;
    const docs = [];
    ["s1", "s2", "s3"].forEach((sid, i) => [0, 1].forEach((b) => docs.push({ site_id: A, sync_id: sid, batch: b, total_batches: 2, items: [], received_at: new Date(t0 + i * 86400000 + b) })));
    docs.push({ site_id: B, sync_id: "s1", batch: 0, total_batches: 1, items: [], received_at: new Date(t0) });
    await ic.insertMany(docs);
    const n = await sites.pruneInventory(A, "s3", ic);
    assert.equal(n, 2);
    assert.deepEqual((await ic.distinct("sync_id", { site_id: A })).sort(), ["s2", "s3"]);
    assert.equal(await ic.countDocuments({ site_id: B }), 1, "the other site's batches are untouched");
  } finally { await clean(); }
});

/* ---------------- ADMIN-CONSOLE-SCORE-MARKER ---------------- */

test("admin console score text: partial, old method, none yet", () => {
  const src = readFileSync(join(ROOT, "src/app/components/admin/AdminConsole.js"), "utf8");
  const block = src.slice(src.indexOf("// score-text:start"), src.indexOf("// score-text:end"));
  assert.ok(block.length > 50, "score-text block not found");
  const { scoreText, scoresLine, provisionalLine } = new Function(`${block}; return { scoreText, scoresLine, provisionalLine };`)();
  const full = { method: "opt-2", seo: 81, geo: null, geo_status: "partial", geo_value: 40, geo_partial_label: "partial: On page only" };
  assert.equal(scoreText(full, "seo"), "81");
  assert.equal(scoreText(full, "geo"), "partial: On page only (40 so far)");
  assert.equal(scoreText({ method: "opt-2", seo: null, seo_status: "partial", seo_value: 33 }, "seo"), "partial (33 so far)");
  assert.equal(scoreText({ method: "opt-2", seo: null, seo_status: "no_data" }, "seo"), "none yet");
  assert.equal(scoreText({ seo: 64, geo: 20 }, "seo"), "64 (old method)");
  assert.equal(scoreText({}, "geo"), "none yet");
  assert.equal(scoresLine(null, ", "), "none yet");
  assert.equal(scoresLine({ method: "opt-2", seo: 70, geo: 55 }, ", "), "SEO 70, GEO 55");
  assert.equal(provisionalLine({ provisional: { seo: 74, geo: null } }), "SEO 74, GEO none yet");
  assert.equal(provisionalLine({ provisional: null }), "");
  const route = readFileSync(join(ROOT, "src/app/api/admin/console/route.js"), "utf8");
  for (const f of ["score_method", "seo_score_status", "geo_score_status", "seo_score_value", "geo_score_value", "seo_score_partial_label", "geo_score_partial_label", "provisional"]) {
    assert.ok(route.includes(`"$${f}"`), f);
  }
  assert.ok(!src.includes('?? "?"'), "no bare ? for a missing score");
});

/* ---------------- IMP-04 ---------------- */

test("PluginKeysPanel has no long dash placeholders", () => {
  const src = readFileSync(join(ROOT, "src/app/components/admin/PluginKeysPanel.js"), "utf8");
  assert.ok(!DASH.test(src));
});

test("connection errors are shown in plain words, never raw (QA X-25)", () => {
  const busy = sites.verifyErr({ code: "EBUSY", message: "getaddrinfo EBUSY example.com" });
  assert.equal(busy.code, "dns");
  assert.doesNotMatch(busy.error, /getaddrinfo|EBUSY/);
  const other = sites.verifyErr({ code: "EWHATEVER", message: "raw system text" });
  assert.equal(other.error, "the connection to the site failed");
  assert.equal(sites.verifyErr({ cause: { code: "ECONNREFUSED" } }).error, "the site refused the connection");
});

test("checklist CSV of an unverified website says to verify first (QA X-30)", () => {
  assert.equal(access.isPendingSite({ status: "pending_verification" }), true);
  assert.equal(access.isPendingSite({ status: "connected" }), false);
  const src = readFileSync(join(ROOT, "src/app/api/plugin-sites/checklist/route.js"), "utf8");
  assert.match(src, /includePending: true/);
  assert.match(src, /Verify this website first/);
});
