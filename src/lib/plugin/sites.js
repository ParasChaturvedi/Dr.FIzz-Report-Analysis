// src/lib/plugin/sites.js
// ─────────────────────────────────────────────────────────────────────────────
// DoctorFizz Visibility Engine — WordPress plugin connector (server side).
//
// Connect flow (one-time, per site), API-key based:
//   1. The DoctorFizz key admin creates an API key (see apiKeys.js) and gives it
//      to the client.
//      Each key is issued for one website and an access period.
//   2. The client pastes the key into the plugin. The plugin holds a random
//      verify code and calls POST /api/plugin/connect/key server-to-server with
//      { api_key, site, verify_code }.
//   3. If the key is active, inside its period and issued for this website, we prove
//      the plugin really runs on that domain: we call back
//      <site>/wp-json/doctorfizz/v1/verify?code=… and the plugin answers ok only
//      when the code matches the one it is holding.
//   4. We issue site_id + a 32-byte secret (returned once, stored encrypted with
//      TOKEN_ENCRYPTION_KEY). Every later plugin request is HMAC-signed.
//      Revoking the key revokes every site connected with it.
//
// Collections (all new, created lazily; nothing existing is touched):
//   plugin_api_keys       admin-issued keys (apiKeys.js)
//   plugin_sites          one doc per connected site
//   plugin_nonces         replay protection for signed requests (TTL)
//   plugin_inventory      immutable inventory batches sent by the plugin
// ─────────────────────────────────────────────────────────────────────────────
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { lookup } from "dns/promises";
import net from "net";
import { getCollection } from "@/lib/cache/mongo";
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { keysCol, keyState } from "@/lib/plugin/apiKeys";

export const SIGNATURE_WINDOW_SEC = 300;

export const sitesCol = () => getCollection("plugin_sites");
const noncesCol = () => getCollection("plugin_nonces");
export const inventoryCol = () => getCollection("plugin_inventory");

let _indexesReady = false;
export async function ensurePluginIndexes() {
  if (_indexesReady) return;
  try {
    const s = await sitesCol();
    if (s) {
      await s.createIndex({ site_id: 1 }, { unique: true });
      await s.createIndex({ key_id: 1, host: 1 });
    }
    const n = await noncesCol();
    if (n) await n.createIndex({ expires_at: 1 }, { expireAfterSeconds: 0 });
    const i = await inventoryCol();
    if (i) await i.createIndex({ site_id: 1, sync_id: 1, batch: 1 }, { unique: true });
    _indexesReady = true;
  } catch {
    /* best-effort, same as the auth indexes */
  }
}

const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");
const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

// ── URL helpers ─────────────────────────────────────────────────────────────

// Canonical form of a site's home URL: scheme + host (+ path for subdirectory
// installs), no trailing slash, no query/hash. null when it is not a usable URL.
export function normalizeSiteUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.host.toLowerCase()}${path}`;
  } catch {
    return null;
  }
}

export function hostOf(url) {
  try { return new URL(url).host.toLowerCase(); } catch { return null; }
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") ||
    v.startsWith("fe80") || v.startsWith("::ffff:127.") || v.startsWith("::ffff:10.") ||
    v.startsWith("::ffff:192.168.");
}

// SSRF guard for the ownership callback: the site host must resolve only to
// public addresses. PLUGIN_ALLOW_PRIVATE_HOSTS=1 lets local development connect
// a WordPress running on localhost.
export async function assertPublicHost(host) {
  if (process.env.PLUGIN_ALLOW_PRIVATE_HOSTS === "1") return;
  const name = String(host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!name) throw new Error("invalid host");
  const addrs = net.isIP(name) ? [{ address: name }] : await lookup(name, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error("site host does not resolve to a public address");
  }
}

// ── Ownership callback ──────────────────────────────────────────────────────

// Ask the site's plugin to confirm it is holding this code. Tries the pretty
// REST path first, then ?rest_route= for sites without pretty permalinks.
export async function verifyPluginHoldsCode(siteUrl, code) {
  const host = hostOf(siteUrl);
  await assertPublicHost(host);
  const q = `code=${encodeURIComponent(code)}`;
  const candidates = [
    `${siteUrl}/wp-json/doctorfizz/v1/verify?${q}`,
    `${siteUrl}/?rest_route=/doctorfizz/v1/verify&${q}`,
  ];
  let lastError = "no response";
  for (const url of candidates) {
    try {
      const r = await fetch(url, {
        method: "GET",
        redirect: "manual", // never follow a redirect to another host
        headers: { accept: "application/json", "user-agent": "DoctorFizz-Connector/1.0" },
        signal: AbortSignal.timeout(10000),
        cache: "no-store",
      });
      if (r.status !== 200) { lastError = `HTTP ${r.status}`; continue; }
      const data = await r.json().catch(() => null);
      if (data && data.ok === true && data.match === true) return { ok: true };
      lastError = "plugin did not confirm the code";
    } catch (e) {
      lastError = e?.name === "TimeoutError" ? "timed out" : (e?.message || "fetch failed");
    }
  }
  return { ok: false, error: lastError };
}

// ── Sites ───────────────────────────────────────────────────────────────────

// Issue (or re-issue) credentials for a site connected with an API key.
// Reconnecting the same host with the same key rotates the secret on the
// existing record instead of duplicating it.
export async function issueSiteCredentials({ keyId, siteUrl, meta = {} }) {
  await ensurePluginIndexes();
  const col = await sitesCol();
  if (!col) throw new Error("DB unavailable");
  const secret = randomToken(32);
  const now = new Date();
  const host = hostOf(siteUrl);
  const existing = await col.findOne({ key_id: keyId, host });
  const site_id = existing?.site_id || `dfs_${randomToken(12)}`;
  await col.updateOne(
    { site_id },
    {
      $set: {
        site_id,
        key_id: keyId,
        site_url: siteUrl,
        host,
        cms: "wordpress",
        platform: "wordpress",
        secret_enc: encryptJson({ secret }),
        status: "connected",
        connected_at: now,
        updated_at: now,
        meta: sanitizeMeta(meta),
      },
      // A non-WordPress record of the same key and host (added by URL) becomes
      // this plugin site: its verification fields no longer apply.
      $unset: { revoked_at: "", revoked_by: "", verify_token: "", verify_token_created_at: "", verified: "", pending_user_id: "", pending_email: "" },
      $setOnInsert: { created_at: now },
    },
    { upsert: true }
  );
  // One live connection per website: an older record for the same host (for
  // example from an earlier key) is closed so it can no longer sign requests.
  const bare = host.replace(/^www\./, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await revokeSites({ host: { $regex: `^(www\\.)?${bare}$`, $options: "i" }, site_id: { $ne: site_id }, status: "connected" }, "replaced");
  return { site_id, secret };
}

// Revoke one site, or every site of a key. `by` is recorded for the audit trail.
export async function revokeSites(filter, by) {
  const col = await sitesCol();
  if (!col) return 0;
  const r = await col.updateMany(
    { ...filter, status: "connected" },
    { $set: { status: "revoked", revoked_at: new Date(), revoked_by: by }, $unset: { secret_enc: "" } }
  );
  return r.modifiedCount || 0;
}

export function sanitizeMeta(m = {}) {
  const s = (v, n = 200) => (v == null ? null : String(v).slice(0, n));
  return {
    plugin_version: s(m.plugin_version, 20),
    wp_version: s(m.wp_version, 20),
    php_version: s(m.php_version, 20),
    seo_plugin: s(m.seo_plugin, 40),
    theme: s(m.theme, 120),
    locale: s(m.locale, 20),
    timezone: s(m.timezone, 60),
    multisite: !!m.multisite,
    permalinks: s(m.permalinks, 120),
    site_name: s(m.site_name, 200),
  };
}

export function publicSite(doc) {
  if (!doc) return null;
  return {
    site_id: doc.site_id,
    key_id: doc.key_id || null,
    site_url: doc.site_url,
    host: doc.host,
    cms: doc.cms,
    status: doc.status,
    connected_at: doc.connected_at,
    revoked_at: doc.revoked_at || null,
    revoked_by: doc.revoked_by || null,
    last_seen_at: doc.last_seen_at || null,
    last_inventory: doc.last_inventory || null,
    linked_email: doc.linked_email || null,
    linked_at: doc.linked_at || null,
    meta: doc.meta || {},
  };
}

// ── Signed requests ─────────────────────────────────────────────────────────
//
// Plugin signs: hex(HMAC-SHA256(secret, `${ts}\n${nonce}\n${METHOD}\n${path}\n${sha256hex(body)}`))
// Headers: X-DF-Site, X-DF-Timestamp (unix seconds), X-DF-Nonce, X-DF-Signature.

export function signatureBase({ ts, nonce, method, path, body }) {
  return `${ts}\n${nonce}\n${String(method).toUpperCase()}\n${path}\n${sha256(body || "")}`;
}

export function signRequest(secret, parts) {
  return createHmac("sha256", secret).update(signatureBase(parts)).digest("hex");
}

// Verify a signed plugin request. Reads the raw body (so the signature covers
// exactly what was sent) and returns { site, body } or { error, status }.
// opts.allowExpired: the disconnect route still works after the access period
// ends, so removing the plugin always closes the site in DoctorFizz.
export async function verifySignedRequest(req, opts = {}) {
  const siteId = req.headers.get("x-df-site");
  const ts = req.headers.get("x-df-timestamp");
  const nonce = req.headers.get("x-df-nonce");
  const sig = req.headers.get("x-df-signature");
  if (!siteId || !ts || !nonce || !sig) return { error: "missing signature headers", status: 401 };
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return { error: "bad nonce", status: 401 };
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > SIGNATURE_WINDOW_SEC) {
    return { error: "timestamp outside the allowed window (check the site's clock)", status: 401 };
  }
  const raw = await req.text();
  const col = await sitesCol();
  if (!col) return { error: "DB unavailable", status: 503 };
  const site = await col.findOne({ site_id: siteId });
  if (!site) return { error: "unknown site", status: 401 };
  if (site.status !== "connected") return { error: "site connection revoked", status: 401, code: "revoked" };
  if (site.platform === "other" || !site.secret_enc) return { error: "this website was added by URL and has no plugin connection", status: 401, code: "no_plugin" };
  // The API key this site connected with must still be active and in its period.
  const kc = await keysCol();
  const key = kc && site.key_id ? await kc.findOne({ key_id: site.key_id }, { projection: { status: 1, expires_at: 1 } }) : null;
  const ks = keyState(key);
  if (ks === "expired" && !opts.allowExpired) return { error: "This site's DoctorFizz access period has ended. Ask your DoctorFizz admin to extend the API key.", status: 403, code: "expired" };
  if (ks !== "active" && !(ks === "expired" && opts.allowExpired)) return { error: "API key revoked", status: 401, code: "revoked" };

  let secret;
  try { secret = decryptJson(site.secret_enc).secret; } catch { return { error: "credential error", status: 500 }; }
  const path = new URL(req.url).pathname;
  const expected = Buffer.from(signRequest(secret, { ts, nonce, method: req.method, path, body: raw }), "hex");
  const given = Buffer.from(String(sig), "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { error: "bad signature", status: 401 };
  }

  // Replay protection: each nonce is accepted once within the window.
  await ensurePluginIndexes();
  const n = await noncesCol();
  if (n) {
    try {
      await n.insertOne({ _id: `${siteId}:${nonce}`, expires_at: new Date(Date.now() + 2 * SIGNATURE_WINDOW_SEC * 1000) });
    } catch (e) {
      if (e?.code === 11000) return { error: "replayed request", status: 401 };
      throw e;
    }
  }

  let body = {};
  if (raw) {
    try { body = JSON.parse(raw); } catch { return { error: "invalid JSON", status: 400 }; }
  }
  return { site, body, key };
}

export async function touchSite(siteId, set = {}) {
  const col = await sitesCol();
  if (!col) return;
  await col.updateOne({ site_id: siteId }, { $set: { last_seen_at: new Date(), ...set } });
}
