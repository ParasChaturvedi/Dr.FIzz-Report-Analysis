// src/lib/plugin/access.js
// Links connected WordPress sites to DoctorFizz accounts and decides who may
// see what.
//
// Linking is proven by the WEBSITE, not by email: the user enters the website
// in DoctorFizz and types the 6 digit "account link code" shown on that site's
// WordPress > DoctorFizz screen. The code is derived from the site's HMAC
// secret (known only to that WordPress server and DoctorFizz) and changes
// every 30 seconds, like an authenticator app. The current, previous and next
// code are accepted (typing delay, clock drift), each code works once, and
// 5 wrong tries per account (10 per website) lock linking for 10 minutes.
//
// Rules (Paras, 2026-12-07):
//   one website  → at most one account
//   one account  → only the websites of ONE key (one client = one account),
//                  at most as many as the admin approved on that key
//   key admin    → sees every site, can unlink anything
//   expired key  → the account sees a renewal request, not the data
import { createHmac, timingSafeEqual } from "crypto";
import { getSessionUser, readSessionCookie } from "@/lib/auth/session";
import { getCollection } from "@/lib/cache/mongo";
import { decryptJson } from "@/lib/tokenStore";
import { bareHost, isKeyAdmin, keyHosts, keysCol, keyState } from "@/lib/plugin/apiKeys";
import { hostOf, normalizeSiteUrl, sitesCol } from "@/lib/plugin/sites";
import { isOtherSite, PENDING, platformOf } from "@/lib/plugin/siteVerify";

export const LINK_STEP_SECONDS = 30;
const MAX_TRIES = 5;        // wrong codes per account per LOCK_MINUTES
const MAX_SITE_TRIES = 10;  // wrong codes per website (all accounts) per LOCK_MINUTES
const LOCK_MINUTES = 10;

const attemptsCol = () => getCollection("plugin_link_attempts");
const usedCol = () => getCollection("plugin_link_used");
export const renewalsCol = () => getCollection("plugin_renewal_requests");

let _ready = false;
// The unique index is what makes codes single-use, so _ready depends on it
// alone; the other indexes are best effort (an older TTL value on an existing
// index must not block linking).
async function ensureIndexes() {
  if (_ready) return;
  const a = await attemptsCol();
  const u = await usedCol();
  const r = await renewalsCol();
  if (!a || !u) return;
  const tryIdx = async (col, spec, opts) => { try { await col.createIndex(spec, opts); } catch { /* exists with other options */ } };
  try {
    await u.createIndex({ site_id: 1, step: 1 }, { unique: true });
    _ready = true;
  } catch {
    const idx = await u.indexes().catch(() => []);
    _ready = idx.some((x) => x.unique && x.key?.site_id === 1 && x.key?.step === 1);
  }
  await tryIdx(u, { at: 1 }, { expireAfterSeconds: 300 });
  await tryIdx(a, { at: 1 }, { expireAfterSeconds: LOCK_MINUTES * 60 });
  await tryIdx(a, { user_id: 1, at: -1 });
  await tryIdx(a, { site_id: 1, at: -1 });
  if (r) await tryIdx(r, { key_id: 1, status: 1 });
}

const norm = (s) => String(s || "").trim().toLowerCase();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hostQuery = (host) => ({ $regex: `^(www\\.)?${escapeRe(bareHost(host))}$`, $options: "i" });

// Same derivation as the plugin (class-dfve-dashboard.php link_code()).
export function linkCode(secret, step) {
  const hex = createHmac("sha256", secret).update(`dfve-link:${step}`).digest("hex");
  return String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
}
export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / LINK_STEP_SECONDS);

export async function sessionUser(req) {
  const found = await getSessionUser(readSessionCookie(req));
  return found?.user || null;
}
const uid = (user) => String(user?._id || "");

// Whether the plugin on this site is really there. A site counts as live only
// while it is connected AND has checked in recently: the plugin checks in at
// least daily, so silence for STALE_DAYS means it was most likely removed
// without being disconnected (deleted by FTP, host restore, site down).
export const STALE_DAYS = 3;
export function siteLiveness(s) {
  if (!s) return { live: false, offline_reason: "not_found" };
  // Non-WordPress sites have no plugin to check in: verified ownership is what makes them live.
  if (isOtherSite(s)) {
    if (s.status === PENDING) return { live: false, offline_reason: "unverified" };
    if (s.status !== "connected" || !s.verified) return { live: false, offline_reason: "disconnected" };
    return { live: true, offline_reason: null };
  }
  if (s.status !== "connected") {
    return { live: false, offline_reason: s.revoked_by === "plugin_deactivated" ? "deactivated" : s.revoked_by === "replaced" ? "replaced" : "disconnected" };
  }
  const seen = s.last_seen_at ? new Date(s.last_seen_at).getTime() : 0;
  if (!seen || Date.now() - seen > STALE_DAYS * 86400000) return { live: false, offline_reason: "silent" };
  return { live: true, offline_reason: null };
}

function siteSummary(s, k, user) {
  return {
    site_id: s.site_id,
    host: s.host,
    site_url: s.site_url,
    status: s.status,
    platform: platformOf(s),
    verified: isOtherSite(s) ? !!s.verified : null,
    verify_method: s.verify_method || null,
    ...siteLiveness(s),
    // Still connected but the access period ended: the account must reach the
    // renewal screen, not the install popup (heartbeats stop while expired).
    needs_renewal: s.status === "connected" && !!k && keyState(k) !== "active",
    connected_at: s.connected_at || null,
    last_seen_at: s.last_seen_at || null,
    pages: s.last_inventory?.items ?? null,
    last_sync_at: s.last_inventory?.completed_at || null,
    client_name: k?.client_name || null,
    key_id: k?.key_id || null,
    key_prefix: k?.prefix || null,
    key_state: k ? keyState(k) : "unknown",
    expires_at: k?.expires_at || null,
    linked: !!s.linked_user_id,
    linked_to_you: (!!s.linked_user_id && s.linked_user_id === uid(user)) || (s.status === PENDING && s.pending_user_id === uid(user)),
    linked_email: isKeyAdmin(user) ? s.linked_email || null : undefined,
    linked_at: s.linked_at || null,
    meta: s.meta || {},
  };
}

// Sites this user may open: admin → all, others → the ones linked to them.
export async function listVisibleSites(user) {
  const sc = await sitesCol();
  const kc = await keysCol();
  if (!sc || !kc) return null;
  // A non-WordPress site waiting for verification is visible to the account that added it.
  const q = isKeyAdmin(user) ? {} : { $or: [{ linked_user_id: uid(user) }, { pending_user_id: uid(user), status: PENDING }] };
  const sites = await sc.find(q).sort({ connected_at: -1 }).limit(2000).toArray();
  const keys = await kc.find({ key_id: { $in: [...new Set(sites.map((s) => s.key_id).filter(Boolean))] } }).toArray();
  const byId = new Map(keys.map((k) => [k.key_id, k]));
  const rc = await renewalsCol();
  const open = rc ? await rc.find({ key_id: { $in: keys.map((k) => k.key_id) }, status: "open" }).toArray() : [];
  const renewalByKey = new Set(open.map((r) => r.key_id));
  return sites.map((s) => ({ ...siteSummary(s, byId.get(s.key_id), user), renewal_requested: renewalByKey.has(s.key_id) }));
}

// One site the user may open. { site, key } | null.
// A website added by URL and not verified yet is only returned with
// includePending (its page shows the verification steps); every other action
// (Google, Bing, Clarity, keywords, prompts, reports) treats it as not found.
export async function getVisibleSite(user, siteId, { includePending = false } = {}) {
  if (!siteId || typeof siteId !== "string") return null;
  const sc = await sitesCol();
  const kc = await keysCol();
  if (!sc || !kc) return null;
  const site = await sc.findOne({ site_id: siteId });
  if (!site) return null;
  if (site.status === PENDING && !includePending) return null;
  const pendingMine = site.status === PENDING && site.pending_user_id === uid(user);
  if (!isKeyAdmin(user) && site.linked_user_id !== uid(user) && !pendingMine) return null;
  const key = site.key_id ? await kc.findOne({ key_id: site.key_id }) : null;
  return { site, key };
}

// The key this account is bound to (via sites already linked to it), if any.
async function accountKeyId(user) {
  const sc = await sitesCol();
  const s = sc ? await sc.findOne({ linked_user_id: uid(user) }, { sort: { linked_at: 1 } }) : null;
  return s?.key_id || null;
}

// What happens if this user adds `website`. Never reveals other accounts.
export async function checkWebsite(user, website) {
  let raw = String(website || "").trim();
  if (raw && !/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  const url = normalizeSiteUrl(raw);
  const host = url && hostOf(url);
  if (!host || !host.includes(".")) return { state: "invalid", message: "Enter your website address, e.g. example.com." };
  const bare = bareHost(host);
  const sc = await sitesCol();
  const kc = await keysCol();
  if (!sc || !kc) return { state: "error", message: "DoctorFizz is busy. Try again in a minute." };

  const site = await sc.findOne({ host: hostQuery(bare), status: "connected" }, { sort: { connected_at: -1 } });
  if (!site) {
    // Approved on some key but plugin not connected yet, or not approved at all.
    const approved = await kc.findOne({ status: "active", $or: [{ host: bare }, { "websites.host": bare }] });
    return {
      state: "not_connected",
      host: bare,
      site_url: url,
      approved: !!approved,
      message: approved
        ? `The DoctorFizz plugin is not connected on ${bare} yet. Install it, then paste the API key your DoctorFizz admin gave you.`
        : `The DoctorFizz plugin is not connected on ${bare}. Install it and ask your DoctorFizz admin for an API key for this website.`,
    };
  }
  if (site.linked_user_id === uid(user)) return { state: "linked_you", host: bare, site_id: site.site_id };
  if (site.linked_user_id) return { state: "linked_other", host: bare, message: `${bare} is already linked to another DoctorFizz account. Ask your DoctorFizz admin if this is wrong.` };

  const key = await kc.findOne({ key_id: site.key_id });
  const st = keyState(key);
  if (st !== "active") return { state: "key_" + st, host: bare, message: `The API key for ${bare} is ${st}. Ask your DoctorFizz admin to renew it.` };

  const mine = await accountKeyId(user);
  if (mine && mine !== site.key_id) {
    return { state: "other_client", host: bare, message: `${bare} belongs to a different DoctorFizz plan than the websites already on your account. Ask your DoctorFizz admin.` };
  }
  const otherOwner = await sc.findOne({ key_id: site.key_id, linked_user_id: { $nin: [null, uid(user)], $exists: true } });
  if (otherOwner) {
    return { state: "other_client", host: bare, message: `${bare} is part of a plan already linked to another DoctorFizz account. Ask your DoctorFizz admin.` };
  }
  const limit = keyHosts(key).length;
  const used = await sc.countDocuments({ key_id: site.key_id, linked_user_id: uid(user) });
  if (used >= limit) return { state: "limit", host: bare, message: `Your plan allows ${limit} website${limit === 1 ? "" : "s"}, and all are linked.` };

  return { state: "code_needed", host: bare, site_id: site.site_id, message: `Open WordPress on ${bare}, go to DoctorFizz, and type the 6 digit account link code shown there. It changes every 30 seconds.` };
}

export async function linkWebsite(user, website, code) {
  await ensureIndexes();
  const a = await attemptsCol();
  // Single-use codes rely on the unique index: never link without it.
  if (!a || !_ready) return { ok: false, status: 503, error: "DoctorFizz is busy. Try again in a minute." };
  const since = new Date(Date.now() - LOCK_MINUTES * 60000);
  const tries = await a.countDocuments({ user_id: uid(user), at: { $gte: since } });
  if (tries >= MAX_TRIES) return { ok: false, status: 429, error: `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes.` };

  const check = await checkWebsite(user, website);
  if (check.state === "linked_you") return { ok: true, site_id: check.site_id, already: true };
  if (check.state !== "code_needed") return { ok: false, status: 409, error: check.message || "This website cannot be linked.", state: check.state };

  const clean = String(code || "").replace(/\D/g, "");
  if (clean.length !== 6) return { ok: false, status: 400, error: "Enter the 6 digit code from WordPress." };

  // Reserve the attempt first, then count: parallel requests cannot all slip
  // under the cap. Limits apply per account AND per website, so many accounts
  // cannot take turns guessing one site's code.
  const attempt = await a.insertOne({ user_id: uid(user), site_id: check.site_id, at: new Date() });
  const [userTries, siteTries] = await Promise.all([
    a.countDocuments({ user_id: uid(user), at: { $gte: since } }),
    a.countDocuments({ site_id: check.site_id, at: { $gte: since } }),
  ]);
  if (userTries > MAX_TRIES || siteTries > MAX_SITE_TRIES) {
    await a.deleteOne({ _id: attempt.insertedId }); // a refused try is not a guess
    return { ok: false, status: 429, error: siteTries > MAX_SITE_TRIES ? `Too many wrong codes for this website. Try again in ${LOCK_MINUTES} minutes.` : `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes.` };
  }

  const sc = await sitesCol();
  const site = await sc.findOne({ site_id: check.site_id });
  let secret;
  try { secret = decryptJson(site.secret_enc).secret; } catch { return { ok: false, status: 500, error: "Site credential error. Reconnect the plugin." }; }

  const now = currentStep();
  let matched = null;
  // Current, previous and next step: a WordPress clock a few seconds off
  // still works near a 30 second boundary.
  for (const step of [now, now - 1, now + 1]) {
    const want = Buffer.from(linkCode(secret, step));
    const got = Buffer.from(clean);
    if (want.length === got.length && timingSafeEqual(want, got)) { matched = step; break; }
  }
  if (matched == null) {
    const left = MAX_TRIES - userTries;
    return { ok: false, status: 400, error: left > 0 ? `That code is not right or has expired. ${left} tr${left === 1 ? "y" : "ies"} left.` : `Too many wrong codes. Try again in ${LOCK_MINUTES} minutes.` };
  }
  try {
    await a.deleteOne({ _id: attempt.insertedId }); // a right code is not a wrong try
    await (await usedCol()).insertOne({ site_id: site.site_id, step: matched, at: new Date() });
  } catch {
    return { ok: false, status: 400, error: "That code was already used. Wait for the next one." };
  }
  // Atomic: only link if still unlinked (two accounts racing for one site).
  const r = await sc.updateOne(
    { site_id: site.site_id, status: "connected", $or: [{ linked_user_id: null }, { linked_user_id: { $exists: false } }] },
    { $set: { linked_user_id: uid(user), linked_email: norm(user.email), linked_at: new Date() } }
  );
  if (!r.modifiedCount) return { ok: false, status: 409, error: "This website was just linked to another account." };
  await a.deleteMany({ $or: [{ user_id: uid(user) }, { _id: attempt.insertedId }] });
  return { ok: true, site_id: site.site_id };
}

// The linked user or the key admin can unlink. Returns true when unlinked.
export async function unlinkSite(user, siteId) {
  const sc = await sitesCol();
  if (!sc) return false;
  const q = isKeyAdmin(user) ? { site_id: siteId } : { site_id: siteId, $or: [{ linked_user_id: uid(user) }, { pending_user_id: uid(user), status: PENDING }] };
  const doc = await sc.findOne(q, { projection: { platform: 1, cms: 1 } });
  if (!doc) return false;
  // A non-WordPress site exists only through its verified owner: removing it
  // closes the record, so engine jobs stop and adding it again needs a new check.
  const closeOther = isOtherSite(doc)
    ? { status: "revoked", revoked_at: new Date(), revoked_by: "unlinked", verified: false }
    : {};
  const r = await sc.updateOne(q, {
    $unset: { linked_user_id: "", linked_email: "", linked_at: "", ...(isOtherSite(doc) ? { pending_user_id: "", pending_email: "" } : {}) },
    $set: { unlinked_at: new Date(), unlinked_by: norm(user.email), ...closeOther },
  });
  return r.matchedCount > 0;
}

export async function requestRenewal(user, siteId) {
  await ensureIndexes();
  const found = await getVisibleSite(user, siteId);
  if (!found?.key) return { ok: false, status: 404, error: "Website not found." };
  const rc = await renewalsCol();
  if (!rc) return { ok: false, status: 503, error: "DoctorFizz is busy. Try again in a minute." };
  const open = await rc.findOne({ key_id: found.key.key_id, status: "open" });
  if (open) return { ok: true, already: true };
  await rc.insertOne({
    key_id: found.key.key_id, site_id: siteId, host: found.site.host,
    user_id: uid(user), email: norm(user.email), name: user.name || null,
    status: "open", created_at: new Date(),
  });
  return { ok: true };
}
