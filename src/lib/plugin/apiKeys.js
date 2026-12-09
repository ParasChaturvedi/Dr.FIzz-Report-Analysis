// src/lib/plugin/apiKeys.js
// ─────────────────────────────────────────────────────────────────────────────
// DoctorFizz plugin API keys.
//
// Only a key admin can create keys. The admin gives a key to a client, the
// client pastes it into the WordPress plugin, and the plugin can connect only
// when the key matches an active key here.
//
// Key admins: emails in PLUGIN_KEY_ADMINS (comma-separated). When that env is
// not set, the default is Paras's account, stored only as a sha256 of the
// lowercased email so no personal address sits in the repo.
//
// Storage: the full key is shown ONCE at creation. We keep only sha256(key) and
// a short display prefix, so a database leak does not leak usable keys.
//
// Each key is issued for ONE client website and an access period (days, months
// or years, like a subscription). It connects only that website and stops
// working when the period ends; the admin can extend it.
//
// Collection (new): plugin_api_keys
//   { key_id, key_hash, prefix, client_name, client_email, website, host,
//     duration: { amount, unit }, starts_at, expires_at, status, created_by,
//     created_at, revoked_at, last_used_at }
// Sites connected with a key carry key_id on their plugin_sites record.
// ─────────────────────────────────────────────────────────────────────────────
import { createHash, randomBytes } from "crypto";
import { getCollection } from "@/lib/cache/mongo";
import { getSessionUser, readSessionCookie } from "@/lib/auth/session";

export const keysCol = () => getCollection("plugin_api_keys");

const norm = (e) => String(e || "").trim().toLowerCase();
const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

export const KEY_RE = /^dfk_[A-Za-z0-9_-]{43}$/;

const DEFAULT_KEY_ADMIN_HASHES = ["51df9b229ae0af25bf51bc37bef20db6f310468f75ea7cd391e9a9967ea0cca6"];

export function isKeyAdmin(user) {
  const email = norm(user?.email);
  if (!email) return false;
  if (user?.plugin_key_admin === true && !user?.disabled) return true; // appointed in the admin console
  const raw = process.env.PLUGIN_KEY_ADMINS;
  if (raw) return raw.split(",").map(norm).filter(Boolean).includes(email);
  return DEFAULT_KEY_ADMIN_HASHES.includes(sha256(email));
}

// Session check for the admin key routes. Returns { user } or { error, status }.
export async function requireKeyAdmin(req) {
  const found = await getSessionUser(readSessionCookie(req));
  if (!found) return { error: "Please log in first.", status: 401 };
  if (!isKeyAdmin(found.user)) return { error: "Only the DoctorFizz key admin can manage API keys.", status: 403 };
  return { user: found.user };
}

let _ready = false;
async function ensureKeyIndexes() {
  if (_ready) return;
  try {
    const c = await keysCol();
    if (c) {
      await c.createIndex({ key_id: 1 }, { unique: true });
      await c.createIndex({ key_hash: 1 }, { unique: true });
      _ready = true;
    }
  } catch { /* best effort */ }
}

export const DURATION_UNITS = ["days", "months", "years"];

// Add an access period to a date (calendar months/years, not 30/365 days).
export function addDuration(from, amount, unit) {
  const n = parseInt(amount, 10);
  if (!Number.isInteger(n) || n < 1 || !DURATION_UNITS.includes(unit)) return null;
  const max = { days: 3650, months: 120, years: 10 }[unit];
  if (n > max) return null;
  const d = new Date(from);
  if (unit === "days") d.setUTCDate(d.getUTCDate() + n);
  if (unit === "months") d.setUTCMonth(d.getUTCMonth() + n);
  if (unit === "years") d.setUTCFullYear(d.getUTCFullYear() + n);
  return d;
}

// example.com and www.example.com are the same website for a key.
export const bareHost = (h) => String(h || "").toLowerCase().replace(/^www\./, "");

export function keyState(doc, now = new Date()) {
  if (!doc) return "unknown";
  if (doc.status !== "active") return "revoked";
  if (doc.expires_at && new Date(doc.expires_at) <= now) return "expired";
  return "active";
}

// Approved websites of a key. Keys made before multi-site support carry one
// website/host pair; newer keys carry websites[] (website/host = the first).
export function keyWebsites(doc) {
  if (!doc) return [];
  if (Array.isArray(doc.websites) && doc.websites.length) return doc.websites;
  return doc.host ? [{ url: doc.website, host: doc.host }] : [];
}
export const keyHosts = (doc) => keyWebsites(doc).map((w) => w.host);
export const MAX_KEY_WEBSITES = 25;

export async function createApiKey({ clientName, clientEmail, websites, amount, unit, createdBy }) {
  await ensureKeyIndexes();
  const col = await keysCol();
  if (!col) throw new Error("DB unavailable");
  const now = new Date();
  const expires = addDuration(now, amount, unit);
  if (!expires) throw new Error("Choose a valid access period.");
  const key = `dfk_${randomBytes(32).toString("base64url")}`; // 43 chars after the prefix
  const doc = {
    key_id: `key_${randomBytes(9).toString("base64url")}`,
    key_hash: sha256(key),
    prefix: key.slice(0, 12),
    client_name: String(clientName || "").trim().slice(0, 120),
    client_email: norm(clientEmail).slice(0, 200) || null,
    websites: websites.map((w) => ({ url: w.url, host: bareHost(w.host) })),
    website: websites[0].url,
    host: bareHost(websites[0].host),
    duration: { amount: parseInt(amount, 10), unit },
    starts_at: now,
    expires_at: expires,
    status: "active",
    created_by: norm(createdBy),
    created_at: now,
    last_used_at: null,
  };
  await col.insertOne(doc);
  return { key, record: publicKey(doc) };
}

// Extend a key's access period from its current end (or from now if it has
// already expired).
export async function extendApiKey(keyId, amount, unit, by) {
  const col = await keysCol();
  if (!col) throw new Error("DB unavailable");
  const doc = await col.findOne({ key_id: keyId, status: "active" });
  if (!doc) return null;
  const now = new Date();
  const base = doc.expires_at && new Date(doc.expires_at) > now ? new Date(doc.expires_at) : now;
  const expires = addDuration(base, amount, unit);
  if (!expires) throw new Error("Choose a valid access period.");
  await col.updateOne(
    { key_id: keyId },
    { $set: { expires_at: expires }, $push: { extensions: { amount: parseInt(amount, 10), unit, by: norm(by), at: now, new_expires_at: expires } } }
  );
  return expires;
}

// Find a key by its plaintext value (any state). null when unknown.
export async function findKey(key) {
  if (!KEY_RE.test(String(key || ""))) return null;
  const col = await keysCol();
  if (!col) return null;
  return col.findOne({ key_hash: sha256(key) });
}

export async function markKeyUsed(keyId) {
  const col = await keysCol();
  if (col) await col.updateOne({ key_id: keyId }, { $set: { last_used_at: new Date() } });
}

export function publicKey(doc) {
  if (!doc) return null;
  return {
    key_id: doc.key_id,
    prefix: doc.prefix,
    client_name: doc.client_name,
    client_email: doc.client_email || null,
    website: doc.website,
    host: doc.host,
    websites: keyWebsites(doc),
    duration: doc.duration || null,
    starts_at: doc.starts_at || doc.created_at,
    expires_at: doc.expires_at || null,
    status: doc.status,
    state: keyState(doc),
    created_by: doc.created_by,
    created_at: doc.created_at,
    revoked_at: doc.revoked_at || null,
    last_used_at: doc.last_used_at || null,
  };
}
