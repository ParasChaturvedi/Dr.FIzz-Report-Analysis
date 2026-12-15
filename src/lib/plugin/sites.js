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
import http from "http";
import https from "https";
import { getCollection } from "@/lib/cache/mongo";
import { encryptJson, decryptJson } from "@/lib/tokenStore";
import { bareHost, keysCol, keyState } from "@/lib/plugin/apiKeys";
import { sanitizeContentMeta } from "@/lib/plugin/contentChangesCore";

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

// Expand an IPv6 address to its 8 hextets (numbers). Handles "::", an embedded
// dotted IPv4 tail (::ffff:10.0.0.1) and a zone id (fe80::1%eth0). null when invalid.
function ipv6Hextets(ip) {
  const v = String(ip).toLowerCase().replace(/%.*$/, "");
  if (!net.isIPv6(v)) return null;
  let [head, tail] = v.includes("::") ? v.split("::") : [v, null];
  const part = (x) => (x ? x.split(":") : []);
  let h = part(head), t = tail == null ? [] : part(tail);
  const v4 = (arr) => {
    const last = arr[arr.length - 1];
    if (last && last.includes(".")) {
      const o = last.split(".").map(Number);
      arr.splice(arr.length - 1, 1, ((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16));
    }
  };
  if (tail == null) v4(h); else v4(t);
  const fill = tail == null ? 0 : 8 - h.length - t.length;
  const all = [...h, ...Array(Math.max(0, fill)).fill("0"), ...t].map((x) => parseInt(x || "0", 16));
  return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? all : null;
}

function isPrivateIpv4(ip) {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

// Whether an address must never be called by the ownership callback (QA CONN-21):
// loopback, private, link local (169.254/16, fe80::/10), carrier grade NAT
// (100.64/10), multicast and reserved, unique local (fc00::/7), and IPv6 forms
// that carry an IPv4 address (IPv4 mapped ::ffff:0:0/96, IPv4 compatible ::/96,
// NAT64 64:ff9b::/96, 6to4 2002::/16): those are judged by, or refused for, the
// IPv4 address inside them.
export function isPrivateIp(ip) {
  const raw = String(ip || "").trim().replace(/^\[|\]$/g, "");
  if (net.isIPv4(raw)) return isPrivateIpv4(raw);
  const h = ipv6Hextets(raw);
  if (!h) return true; // not an address we understand: refuse
  const v4of = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero5 = h.slice(0, 5).every((x) => x === 0);
  if (zero5 && h[5] === 0xffff) return isPrivateIpv4(v4of(h[6], h[7])); // ::ffff:a.b.c.d
  if (zero5 && h[5] === 0) return true; // ::, ::1 and IPv4 compatible ::a.b.c.d (deprecated, never a public site)
  if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) return true; // NAT64 64:ff9b::/96
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 1) return true; // local use NAT64 64:ff9b:1::/48
  if (h[0] === 0x2002) return true; // 6to4
  if ((h[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true; // link local fe80::/10
  if ((h[0] & 0xffc0) === 0xfec0) return true; // site local (deprecated) fec0::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // multicast
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
  if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard 100::/64
  return false;
}

// SSRF guard for the ownership callback: the site host must resolve only to
// public addresses. Returns the address to connect to ({ address, family }) so
// the request uses exactly the address that was checked (no second DNS answer,
// QA CONN-21), or null when PLUGIN_ALLOW_PRIVATE_HOSTS=1 lets local development
// connect a WordPress running on localhost (normal resolution then).
export async function assertPublicHost(host) {
  if (process.env.PLUGIN_ALLOW_PRIVATE_HOSTS === "1") return null;
  const name = String(host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!name) throw new Error("invalid host");
  const addrs = net.isIP(name) ? [{ address: name, family: net.isIP(name) }] : await lookup(name, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
    const e = new Error("site host does not resolve to a public address");
    e.code = "PRIVATE_HOST";
    throw e;
  }
  return { address: addrs[0].address, family: addrs[0].family || net.isIP(addrs[0].address) };
}

// One GET with the connection pinned to `pin` (when given). TLS still checks the
// certificate for the URL's host name. Never follows redirects. Resolves
// { status, location, body } (body capped at 64 KB).
export function pinnedGet(url, { pin = null, timeoutMs = 10000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const mod = u.protocol === "https:" ? https : http;
    const lookupFn = pin
      ? (hostname, opts, cb) => {
          if (typeof opts === "function") { cb = opts; opts = {}; }
          if (opts && opts.all) cb(null, [{ address: pin.address, family: pin.family }]);
          else cb(null, pin.address, pin.family);
        }
      : undefined;
    const req = mod.request(u, { method: "GET", headers, ...(lookupFn ? { lookup: lookupFn } : {}) }, (res) => {
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size <= 65536) chunks.push(c);
        else res.destroy();
      });
      res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode, location: res.headers.location || null, body: Buffer.concat(chunks).toString("utf8") }); });
      res.on("close", () => { clearTimeout(timer); resolve({ status: res.statusCode, location: res.headers.location || null, body: Buffer.concat(chunks).toString("utf8") }); });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => { const e = new Error("timed out"); e.name = "TimeoutError"; req.destroy(e); }, timeoutMs);
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end();
  });
}

// ── Ownership callback ──────────────────────────────────────────────────────

// Why the callback failed, with help for the person connecting (QA CONN-13).
export const VERIFY_HELP = {
  redirect: "The site sent DoctorFizz to another address. Make sure the WordPress Address and Site Address in Settings > General match the address you connected, and that the site does not redirect /wp-json/ to another domain.",
  rest_blocked: "The site's REST API (/wp-json/) is blocked or the DoctorFizz plugin is not active. Allow /wp-json/doctorfizz/ in your security plugin or firewall, check the plugin is active, then try again.",
  timeout: "The site took longer than 10 seconds to answer. Check the site is up and not blocking server requests, then try again.",
  dns: "The site's address could not be found. Check the domain points to your server, then try again.",
  http_status: "The site answered with an error. Check the site works and that /wp-json/ opens in a browser, then try again.",
  code_mismatch: "The plugin answered but did not confirm the code. Open the DoctorFizz screen in WordPress again and reconnect.",
  private: "The site's address points to a private network, which DoctorFizz cannot reach. Connect the public address of the site.",
  network: "DoctorFizz could not reach the site. Check the site is up and accepts HTTPS connections, then try again.",
};
// Most specific first: when the two REST paths fail differently, the reported reason is the more useful one.
const VERIFY_RANK = ["code_mismatch", "redirect", "rest_blocked", "http_status", "timeout", "private", "dns", "network"];

export function verifyErr(e) {
  const c = e?.code || e?.cause?.code;
  if (c === "PRIVATE_HOST") return { code: "private", error: "site host does not resolve to a public address" };
  if (e?.name === "TimeoutError" || c === "ETIMEDOUT") return { code: "timeout", error: "timed out" };
  if (c === "ENOTFOUND" || c === "ENODATA" || c === "ESERVFAIL") return { code: "dns", error: "the site's address could not be found" };
  // Lookup failures on DoctorFizz's side (QA X-25: raw "getaddrinfo EBUSY" reached the user): honest text, never the raw error.
  if (c === "EAI_AGAIN" || c === "EBUSY" || c === "ECONNREFUSED_DNS" || /getaddrinfo/i.test(String(e?.message || ""))) {
    return { code: "dns", error: "the site's address could not be looked up just now, try again in a minute" };
  }
  return { code: "network", error: networkErrText(c) };
}

// Plain words for a connection error code; the raw system message is never shown.
export function networkErrText(c) {
  if (c === "ECONNREFUSED") return "the site refused the connection";
  if (c === "ECONNRESET" || c === "EPIPE") return "the connection was closed by the site";
  if (c === "EHOSTUNREACH" || c === "ENETUNREACH") return "the site could not be reached";
  if (c && /^(ERR_TLS|CERT_|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED)/.test(String(c))) return "the site's HTTPS certificate could not be checked";
  return "the connection to the site failed";
}

// Ask the site's plugin to confirm it is holding this code. Tries the pretty
// REST path first, then ?rest_route= for sites without pretty permalinks.
// One redirect to the same site (http to https, www or not) is followed, after
// the SSRF check runs again on its host; any other redirect is refused.
// Returns { ok: true } or { ok: false, code, error } with code one of VERIFY_HELP.
export async function verifyPluginHoldsCode(siteUrl, code, { timeoutMs = 10000 } = {}) {
  const host = hostOf(siteUrl);
  let pin;
  try { pin = await assertPublicHost(host); } catch (e) { return { ok: false, ...verifyErr(e) }; }
  const q = `code=${encodeURIComponent(code)}`;
  const candidates = [
    `${siteUrl}/wp-json/doctorfizz/v1/verify?${q}`,
    `${siteUrl}/?rest_route=/doctorfizz/v1/verify&${q}`,
  ];
  const headers = { accept: "application/json", "user-agent": "DoctorFizz-Connector/1.0" };
  const fails = [];
  for (const first of candidates) {
    try {
      let url = first;
      let r = await pinnedGet(url, { pin, timeoutMs, headers });
      if (r.status >= 300 && r.status < 400) {
        let next = null;
        try { next = r.location ? new URL(r.location, url) : null; } catch { next = null; }
        const same = next && (next.protocol === "https:" || next.protocol === "http:") && !next.username && !next.password &&
          bareHost(next.host) === bareHost(new URL(url).host);
        if (!same) { fails.push({ code: "redirect", error: `redirected to ${next ? next.host : "an unknown address"}` }); continue; }
        let pin2;
        try { pin2 = await assertPublicHost(next.host); } catch (e) { fails.push(verifyErr(e)); continue; }
        url = next.toString();
        r = await pinnedGet(url, { pin: pin2, timeoutMs, headers });
        if (r.status >= 300 && r.status < 400) { fails.push({ code: "redirect", error: "redirected more than once" }); continue; }
      }
      if ([401, 403, 404, 405].includes(r.status)) { fails.push({ code: "rest_blocked", error: `HTTP ${r.status}` }); continue; }
      if (r.status !== 200) { fails.push({ code: "http_status", error: `HTTP ${r.status}` }); continue; }
      let data = null;
      try { data = JSON.parse(r.body); } catch { data = null; }
      // A 200 that is not JSON is a firewall or challenge page, or a theme page in place of the REST API.
      if (!data || typeof data !== "object") { fails.push({ code: "rest_blocked", error: "the REST API answered with a web page, not JSON" }); continue; }
      if (data.ok === true && data.match === true) return { ok: true };
      fails.push({ code: "code_mismatch", error: "plugin did not confirm the code" });
    } catch (e) {
      fails.push(verifyErr(e));
    }
  }
  fails.sort((a, b) => VERIFY_RANK.indexOf(a.code) - VERIFY_RANK.indexOf(b.code));
  return { ok: false, ...(fails[0] || { code: "network", error: "no response" }) };
}

// ── Sites ───────────────────────────────────────────────────────────────────

// Identity of one WordPress install (QA CONN-08): host plus path, so a second
// WordPress on the same host in another folder (example.com/blog next to
// example.com) is a different website. The scheme is not part of it (a site
// moving to https stays the same site). site_url_norm keeps the host as given;
// siteIdentityKey also drops "www." so www and bare count as one website.
export function siteUrlNorm(url) {
  const n = normalizeSiteUrl(url);
  return n ? n.replace(/^https?:\/\//, "") : null;
}
export function siteIdentityKey(url) {
  const n = siteUrlNorm(url);
  return n ? n.replace(/^www\./, "") : null;
}
// The identity of a stored site: site_url_norm when written, else its stored
// site_url (older records have no site_url_norm; nothing is migrated).
export const docIdentityKey = (doc) => (doc?.site_url_norm ? doc.site_url_norm.replace(/^www\./, "") : siteIdentityKey(doc?.site_url));
export const sameInstall = (doc, url) => !!doc && !!siteIdentityKey(url) && docIdentityKey(doc) === siteIdentityKey(url);

// Issue (or re-issue) credentials for a site connected with an API key.
// Reconnecting the same install (host plus path) with the same key rotates the
// secret on the existing record instead of duplicating it. Key approval stays
// on the host (connect route); identity here is host plus path.
export async function issueSiteCredentials({ keyId, siteUrl, meta = {} }) {
  await ensurePluginIndexes();
  const col = await sitesCol();
  if (!col) throw new Error("DB unavailable");
  const secret = randomToken(32);
  const now = new Date();
  const host = hostOf(siteUrl);
  const norm = siteUrlNorm(siteUrl);
  // Same key and exact host, then the install must match (records without site_url_norm match on their site_url).
  const sameHost = await col.find({ key_id: keyId, host }).sort({ connected_at: -1 }).limit(50).toArray();
  const existing = sameHost.find((d) => d.site_url_norm === norm) || sameHost.find((d) => !d.site_url_norm && sameInstall(d, siteUrl)) || null;
  const site_id = existing?.site_id || `dfs_${randomToken(12)}`;
  await col.updateOne(
    { site_id },
    {
      $set: {
        site_id,
        key_id: keyId,
        site_url: siteUrl,
        site_url_norm: norm,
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
  // One live connection per install: an older record for the same host AND
  // path (www or not, for example from an earlier key) is closed so it can no
  // longer sign requests. Another install on the same host is left alone.
  const bare = bareHost(host).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const others = await col.find(
    { host: { $regex: `^(www\\.)?${bare}$`, $options: "i" }, site_id: { $ne: site_id }, status: "connected" },
    { projection: { site_id: 1, site_url: 1, site_url_norm: 1 } }
  ).limit(200).toArray();
  const replaced = others.filter((d) => sameInstall(d, siteUrl)).map((d) => d.site_id);
  if (replaced.length) await revokeSites({ site_id: { $in: replaced } }, "replaced");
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
    // GOAL-08: what the plugin's content route takes (fields.json version, fields, on or off).
    content_changes: sanitizeContentMeta(m.content_changes),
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
  if (!Number.isFinite(tsNum)) return { error: "bad timestamp", status: 401 };
  if (Math.abs(Date.now() / 1000 - tsNum) > SIGNATURE_WINDOW_SEC) {
    // code "clock" + server_time (QA CONN-16): the plugin can show the offset and retry with the server's time.
    return { error: "The site's clock is more than 5 minutes off DoctorFizz's time. Correct the server time (or ask your host to), then try again.", status: 401, code: "clock", server_time: Math.floor(Date.now() / 1000) };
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

// ── Inventory retention (QA CONN-09) ───────────────────────────────────────
// After a sync completes, a site keeps that sync and the newest other one (the
// one before it, or one still arriving); older batches of THAT site are deleted.
export const INVENTORY_KEEP_SYNCS = 2;
// syncs: [{ sync_id, last }] (last = newest received_at of the sync). Pure.
export function inventorySyncsToDrop(syncs, currentSyncId, keep = INVENTORY_KEEP_SYNCS) {
  const others = syncs.filter((x) => x.sync_id !== currentSyncId)
    .sort((a, b) => new Date(b.last).getTime() - new Date(a.last).getTime());
  return others.slice(Math.max(0, keep - 1)).map((x) => x.sync_id);
}
export async function pruneInventory(siteId, currentSyncId, col = null) {
  const c = col || (await inventoryCol());
  if (!c || !siteId || !currentSyncId) return 0;
  const syncs = await c.aggregate([
    { $match: { site_id: siteId } },
    { $group: { _id: "$sync_id", last: { $max: "$received_at" } } },
  ]).toArray();
  const drop = inventorySyncsToDrop(syncs.map((x) => ({ sync_id: x._id, last: x.last })), currentSyncId);
  if (!drop.length) return 0;
  const r = await c.deleteMany({ site_id: siteId, sync_id: { $in: drop } });
  return r.deletedCount || 0;
}

// JSON body for a refused signed request: every /api/plugin/* route sends the
// code (revoked, expired, no_plugin, clock) and, for clock, the server time.
export function authErrorBody(v) {
  return { ok: false, error: v.error, code: v.code || null, ...(v.server_time != null ? { server_time: v.server_time } : {}) };
}

export async function touchSite(siteId, set = {}) {
  const col = await sitesCol();
  if (!col) return;
  await col.updateOne({ site_id: siteId }, { $set: { last_seen_at: new Date(), ...set } });
}
