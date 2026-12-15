// src/lib/plugin/siteVerify.js
// Non-WordPress websites (spec decision 8: same web app, no plugin).
//
// A logged-in user adds a website by URL. DoctorFizz creates a plugin_sites
// record with platform "other" and a verification token, then the user proves
// the site is theirs in one of three ways:
//   1. meta tag on the home page:  <meta name="doctorfizz-verification" content="TOKEN">
//   2. file:  https://host/doctorfizz-verify-TOKEN.txt containing TOKEN
//   3. DNS TXT record on the domain:  doctorfizz-verification=TOKEN
// Only a verified site is linked to the account and gets engine jobs.
//
// Plans and limits are the same as for plugin sites: the website must be on an
// active DoctorFizz API key (the client's plan), one account holds the websites
// of one key, and the number of websites is capped by the key.
//
// Record (plugin_sites, same site_id scheme as plugin sites):
//   { site_id, key_id, site_url, host, cms: "other", platform: "other",
//     status: "pending_verification" | "connected" | "revoked",
//     verified: bool, verify_token, verify_token_created_at, pending_user_id,
//     pending_email, verified_at, verify_method: "meta"|"file"|"dns",
//     last_verify: { at, ok, checks: [{ method, ok, detail }] },
//     linked_user_id, linked_email, linked_at, meta: {}, created_at, updated_at }
// Plugin sites carry no platform field (or "wordpress").
import { randomBytes } from "crypto";
import { resolveTxt as dnsResolveTxt } from "dns/promises";
import { bareHost, keyHosts, keysCol, keyState } from "@/lib/plugin/apiKeys";
import { assertPublicHost, ensurePluginIndexes, hostOf, normalizeSiteUrl, sitesCol, verifyErr } from "@/lib/plugin/sites";
import { enqueueFirstPull } from "@/lib/plugin/refreshPolicy";

export const PLATFORM_OTHER = "other";
export const PENDING = "pending_verification";
export const META_NAME = "doctorfizz-verification";
export const TOKEN_RE = /^dfv_[A-Za-z0-9_-]{24}$/;
const VERIFY_COOLDOWN_MS = 10000;
const MAX_HTML_BYTES = 1024 * 1024;

export const platformOf = (site) => (site?.platform === PLATFORM_OTHER || site?.cms === PLATFORM_OTHER ? PLATFORM_OTHER : "wordpress");
export const isOtherSite = (site) => platformOf(site) === PLATFORM_OTHER;
export const newVerifyToken = () => `dfv_${randomBytes(18).toString("base64url")}`; // 24 chars after the prefix

const uid = (user) => String(user?._id || "");
const norm = (s) => String(s || "").trim().toLowerCase();
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hostQuery = (host) => ({ $regex: `^(www\\.)?${escapeRe(bareHost(host))}$`, $options: "i" });

// What the user has to put on the site. Same token for all three methods.
export function verificationInfo(site) {
  const token = site?.verify_token || "";
  const origin = (() => { try { return new URL(site.site_url).origin; } catch { return `https://${site?.host || ""}`; } })();
  return {
    token,
    meta_tag: `<meta name="${META_NAME}" content="${token}">`,
    home_url: site?.site_url || origin,
    file_url: `${origin}/doctorfizz-verify-${token}.txt`,
    file_name: `doctorfizz-verify-${token}.txt`,
    file_content: token,
    dns_name: bareHost(site?.host || ""),
    dns_type: "TXT",
    dns_value: `${META_NAME}=${token}`,
    last_verify: site?.last_verify ? { ...site.last_verify, at: site.last_verify.at ? new Date(site.last_verify.at).toISOString() : null } : null,
  };
}

// ── pure checks (unit tested) ──────────────────────────────────────────────

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : null;
};

// True when the HTML has <meta name="doctorfizz-verification" content="TOKEN">
// in its <head> (any attribute order, any quotes, any case of the name).
// Only the head counts, and comments are ignored, so text that visitors can
// post into the page body (comments, reviews) cannot verify the site.
export function htmlHasMetaToken(html, token) {
  if (!token || typeof html !== "string") return false;
  const src = html.replace(/<!--[\s\S]*?-->/g, "");
  const end = src.search(/<\/head\s*>|<body\b/i);
  const head = end >= 0 ? src.slice(0, end) : src;
  const tags = head.match(/<meta\b[^>]*>/gi) || [];
  return tags.some((t) => norm(attr(t, "name")) === META_NAME && attr(t, "content") === token);
}

// The file must hold exactly the token (surrounding whitespace allowed): a
// "not found" page that echoes the requested path does not count.
export function fileHasToken(text, token) {
  return !!token && typeof text === "string" && text.replace(/^\uFEFF/, "").trim() === token;
}

// resolveTxt returns one array of chunks per record; chunks are joined.
export function txtHasToken(records, token) {
  if (!token || !Array.isArray(records)) return false;
  const want = `${META_NAME}=${token}`;
  return records.some((r) => (Array.isArray(r) ? r.join("") : String(r)).trim() === want);
}

// ── network ────────────────────────────────────────────────────────────────

// GET a URL on the site's own domain. Redirects are followed by hand (at most
// 4) and only within the same domain (http to https, www or not), each hop
// checked against private addresses.
async function readCapped(r, max = MAX_HTML_BYTES) {
  const reader = r.body?.getReader?.();
  if (!reader) return Buffer.from(await r.arrayBuffer()).subarray(0, max).toString("utf8");
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
    size += value.byteLength;
    if (size >= max) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(parts).subarray(0, max).toString("utf8");
}

async function fetchOnHost(url, bare, fetchImpl = fetch) {
  let cur = url;
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(cur);
    if (!/^https?:$/.test(u.protocol)) return { error: `redirected to a ${u.protocol} address` };
    if (bareHost(u.host) !== bare) return { error: `redirected to another domain (${u.host})` };
    await assertPublicHost(u.host);
    const r = await fetchImpl(cur, {
      method: "GET", redirect: "manual", cache: "no-store",
      headers: { accept: "text/html,text/plain,*/*", "user-agent": "DoctorFizz-Verify/1.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { cur = new URL(r.headers.get("location"), cur).toString(); continue; }
    if (r.status !== 200) return { error: `HTTP ${r.status}` };
    return { text: await readCapped(r) };
  }
  return { error: "too many redirects" };
}

// Honest words for a failed check (QA X-25): system errors such as "getaddrinfo EBUSY" are never shown raw.
const errText = (e) => {
  if (e?.name === "TimeoutError") return "timed out";
  if (e?.code || e?.cause?.code || /getaddrinfo|ECONN|EAI_/i.test(String(e?.message || ""))) return verifyErr(e).error;
  return String(e?.message || e || "failed").slice(0, 160);
};

// Try all three methods. Returns { ok, method, checks: [{ method, ok, detail }] }.
export async function runVerificationChecks(site, { fetchImpl = fetch, resolveTxt = dnsResolveTxt } = {}) {
  const token = site.verify_token;
  const bare = bareHost(site.host);
  const checks = [];
  const homeUrls = [...new Set([site.site_url, `https://${bare}`, `https://www.${bare}`].filter(Boolean))];

  let metaOk = false, metaDetail = "";
  for (const u of homeUrls) {
    try {
      const r = await fetchOnHost(u, bare, fetchImpl);
      if (r.error) { metaDetail = `${u}: ${r.error}`; continue; }
      if (htmlHasMetaToken(r.text, token)) { metaOk = true; metaDetail = `found on ${u}`; break; }
      metaDetail = `${u}: the meta tag was not found in the page HTML`;
    } catch (e) { metaDetail = `${u}: ${errText(e)}`; }
  }
  checks.push({ method: "meta", ok: metaOk, detail: metaDetail });
  if (metaOk) return { ok: true, method: "meta", checks };

  const info = verificationInfo(site);
  let fileOk = false, fileDetail = "";
  for (const origin of [...new Set([new URL(info.file_url).origin, `https://${bare}`, `https://www.${bare}`])]) {
    const u = `${origin}/${info.file_name}`;
    try {
      const r = await fetchOnHost(u, bare, fetchImpl);
      if (r.error) { fileDetail = `${u}: ${r.error}`; continue; }
      if (fileHasToken(r.text, token)) { fileOk = true; fileDetail = `found at ${u}`; break; }
      fileDetail = `${u}: the file does not contain the token`;
    } catch (e) { fileDetail = `${u}: ${errText(e)}`; }
  }
  checks.push({ method: "file", ok: fileOk, detail: fileDetail });
  if (fileOk) return { ok: true, method: "file", checks };

  let dnsOk = false, dnsDetail = "";
  for (const name of [...new Set([bare, site.host].filter(Boolean))]) {
    try {
      const recs = await resolveTxt(name.replace(/:\d+$/, ""));
      if (txtHasToken(recs, token)) { dnsOk = true; dnsDetail = `TXT record found on ${name}`; break; }
      dnsDetail = `${name}: no matching TXT record (DNS changes can take up to a few hours)`;
    } catch (e) { dnsDetail = `${name}: ${e?.code === "ENODATA" || e?.code === "ENOTFOUND" ? "no TXT records" : errText(e)}`; }
  }
  checks.push({ method: "dns", ok: dnsOk, detail: dnsDetail });
  return dnsOk ? { ok: true, method: "dns", checks } : { ok: false, method: null, checks };
}

// ── plan and limits ────────────────────────────────────────────────────────

// The key this account is bound to (via sites already linked to it), if any.
async function accountKeyId(sc, user) {
  const s = await sc.findOne({ linked_user_id: uid(user) }, { sort: { linked_at: 1 } });
  return s?.key_id || null;
}

// May this user add (or verify) a non-WordPress website on this host?
// Returns { state: "ok", key } or { state, message, site_id? }.
export async function planForHost(user, host, { exceptSiteId = null } = {}) {
  const bare = bareHost(host);
  const sc = await sitesCol();
  const kc = await keysCol();
  if (!sc || !kc) return { state: "error", message: "DoctorFizz is busy. Try again in a minute." };

  const live = await sc.findOne({ host: hostQuery(bare), status: "connected", ...(exceptSiteId ? { site_id: { $ne: exceptSiteId } } : {}) }, { sort: { connected_at: -1 } });
  if (live) {
    if (live.linked_user_id === uid(user)) return { state: "linked_you", site_id: live.site_id, message: `${bare} is already on your account.` };
    if (live.linked_user_id) return { state: "linked_other", message: `${bare} is already linked to another DoctorFizz account. Ask your DoctorFizz admin if this is wrong.` };
    if (!isOtherSite(live)) return { state: "use_plugin", message: `The DoctorFizz WordPress plugin is connected on ${bare}. Enter the website above and link it with the 6 digit code from WordPress.` };
  }

  const mine = await accountKeyId(sc, user);
  const approves = (k) => keyHosts(k).map(bareHost).includes(bare);
  let candidates;
  if (mine) {
    const k = await kc.findOne({ key_id: mine });
    if (!k || !approves(k)) return { state: "not_on_plan", message: `${bare} is not on your DoctorFizz plan. Ask your DoctorFizz admin to add it to your API key.` };
    candidates = [k];
  } else {
    candidates = await kc.find({ status: "active", $or: [{ host: bare }, { "websites.host": bare }] }).limit(20).toArray();
    if (!candidates.length) return { state: "not_on_plan", message: `${bare} is not on a DoctorFizz plan yet. Ask your DoctorFizz admin for an API key for this website.` };
  }
  let lastRefusal = null;
  for (const key of candidates) {
    const st = keyState(key);
    if (st !== "active") { lastRefusal = { state: `key_${st}`, message: `The DoctorFizz plan for ${bare} is ${st}. Ask your DoctorFizz admin to renew it.` }; continue; }
    const otherOwner = await sc.findOne({ key_id: key.key_id, linked_user_id: { $nin: [null, uid(user)], $exists: true } }, { projection: { _id: 1 } });
    if (otherOwner) { lastRefusal = { state: "other_client", message: `${bare} is part of a plan already linked to another DoctorFizz account. Ask your DoctorFizz admin.` }; continue; }
    // Same cap as plugin sites: websites linked to this account on this key,
    // plus its own unverified ones, not counting this website itself.
    const limit = keyHosts(key).length;
    const used = await sc.countDocuments({
      key_id: key.key_id, host: { $not: new RegExp(`^(www\\.)?${escapeRe(bare)}$`, "i") },
      $or: [{ linked_user_id: uid(user) }, { pending_user_id: uid(user), status: PENDING }],
    });
    if (used >= limit) { lastRefusal = { state: "limit", message: `Your plan allows ${limit} website${limit === 1 ? "" : "s"}, and all are on your account.` }; continue; }
    return { state: "ok", key };
  }
  return lastRefusal || { state: "not_on_plan", message: `${bare} is not on a DoctorFizz plan yet.` };
}

// ── add by URL ─────────────────────────────────────────────────────────────

export function parseWebsite(website) {
  let raw = String(website || "").trim();
  if (raw && !/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  const url = normalizeSiteUrl(raw);
  const host = url && hostOf(url);
  if (!host || !host.includes(".") || /^\d+\.\d+\.\d+\.\d+(:\d+)?$/.test(host)) return null;
  // The home page of the domain: paths are dropped (one record per domain).
  return { url: `${new URL(url).protocol}//${host}`, host };
}

// Create (or reuse) the pending record for this user and host.
// Returns { ok, site_id, verification } or { ok: false, status, error, state }.
export async function addSiteByUrl(user, website) {
  const p = parseWebsite(website);
  if (!p) return { ok: false, status: 400, state: "invalid", error: "Enter your website address, e.g. example.com." };
  const plan = await planForHost(user, p.host);
  if (plan.state === "linked_you") return { ok: true, already: true, site_id: plan.site_id };
  if (plan.state !== "ok") return { ok: false, status: 409, state: plan.state, error: plan.message };
  await ensurePluginIndexes();
  const sc = await sitesCol();
  const now = new Date();
  // Reuse this user's pending record, or a closed non-WordPress record of the
  // same plan and domain (keeps its history and site_id).
  const existing = await sc.findOne({ pending_user_id: uid(user), status: PENDING, host: hostQuery(p.host) })
    || await sc.findOne({ key_id: plan.key.key_id, host: hostQuery(p.host), platform: PLATFORM_OTHER, status: { $nin: ["connected", PENDING] } }, { sort: { verified_at: -1, created_at: -1 } }); // the one that held the data first
  const site_id = existing?.site_id || `dfs_${randomBytes(12).toString("base64url")}`;
  const keepToken = existing?.status === PENDING && existing.pending_user_id === uid(user) && TOKEN_RE.test(existing.verify_token || "");
  const token = keepToken ? existing.verify_token : newVerifyToken();
  await sc.updateOne(
    { site_id },
    {
      $set: {
        site_id, key_id: plan.key.key_id, site_url: p.url, host: p.host, cms: PLATFORM_OTHER, platform: PLATFORM_OTHER,
        status: PENDING, verified: false, verify_token: token,
        ...(keepToken ? {} : { verify_token_created_at: now }),
        pending_user_id: uid(user), pending_email: norm(user.email), updated_at: now, added_by: norm(user.email),
      },
      $unset: { revoked_at: "", revoked_by: "", verified_at: "", verify_method: "", linked_user_id: "", linked_email: "", linked_at: "", secret_enc: "" },
      $setOnInsert: { created_at: now, meta: {} },
    },
    { upsert: true }
  );
  const site = await sc.findOne({ site_id });
  return { ok: true, site_id, verification: verificationInfo(site) };
}

// ── verify ─────────────────────────────────────────────────────────────────

// Check the three methods for this user's pending site. On success the site is
// linked to the account, marked connected and its first analysis is queued.
export async function verifySite(user, siteId, deps = {}) {
  const sc = await sitesCol();
  if (!sc) return { ok: false, status: 503, error: "DoctorFizz is busy. Try again in a minute." };
  const site = await sc.findOne({ site_id: String(siteId || "") });
  if (!site || !isOtherSite(site)) return { ok: false, status: 404, error: "Website not found." };
  if (site.status === "connected" && site.verified && site.linked_user_id === uid(user)) return { ok: true, already: true, site_id: site.site_id, method: site.verify_method || null };
  if (site.status !== PENDING || site.pending_user_id !== uid(user)) return { ok: false, status: 404, error: "Website not found." };
  // Claim the check atomically, so parallel clicks cannot run several at once.
  const started = new Date();
  const claim = await sc.updateOne(
    { site_id: site.site_id, status: PENDING, pending_user_id: uid(user),
      $or: [{ verify_started_at: { $exists: false } }, { verify_started_at: null }, { verify_started_at: { $lt: new Date(started.getTime() - VERIFY_COOLDOWN_MS) } }] },
    { $set: { verify_started_at: started } }
  );
  if (!claim.modifiedCount) return { ok: false, status: 429, error: "Checked a moment ago. Wait a few seconds and try again." };

  const plan = await planForHost(user, site.host, { exceptSiteId: site.site_id });
  if (plan.state !== "ok") return { ok: false, status: 409, state: plan.state, error: plan.message };

  let res;
  try { res = await runVerificationChecks(site, deps); }
  catch (e) { res = { ok: false, method: null, checks: [{ method: "all", ok: false, detail: errText(e) }] }; }
  const now = new Date();
  const lastVerify = { at: now, ok: res.ok, method: res.method, checks: res.checks };
  if (!res.ok) {
    await sc.updateOne({ site_id: site.site_id }, { $set: { last_verify: lastVerify, updated_at: now } });
    return { ok: false, status: 400, error: "None of the three checks found the token yet. Add one of them to your website and check again.", checks: res.checks };
  }
  const r = await sc.updateOne(
    { site_id: site.site_id, status: PENDING, pending_user_id: uid(user) },
    {
      $set: {
        status: "connected", verified: true, verified_at: now, verify_method: res.method, last_verify: lastVerify,
        key_id: plan.key.key_id, connected_at: now, updated_at: now,
        linked_user_id: uid(user), linked_email: norm(user.email), linked_at: now,
      },
      $unset: { pending_user_id: "", pending_email: "" },
    }
  );
  if (!r.modifiedCount) return { ok: false, status: 409, error: "This website changed while it was being checked. Reload and try again." };
  // Two accounts verifying the same domain at the same moment: the earlier
  // connected record wins and this one goes back to waiting.
  const rival = await sc.findOne({ host: hostQuery(site.host), status: "connected", site_id: { $ne: site.site_id }, linked_user_id: { $ne: uid(user) },
    $or: [{ connected_at: { $lt: now } }, { connected_at: now, site_id: { $lt: site.site_id } }, { connected_at: { $exists: false } }, { connected_at: null }] });
  if (rival) {
    await sc.updateOne({ site_id: site.site_id }, {
      $set: { status: PENDING, verified: false, pending_user_id: uid(user), pending_email: norm(user.email), updated_at: new Date() },
      $unset: { verified_at: "", verify_method: "", connected_at: "", linked_user_id: "", linked_email: "", linked_at: "" },
    });
    return { ok: false, status: 409, state: "linked_other", error: `${bareHost(site.host)} is already linked to another DoctorFizz account. Ask your DoctorFizz admin if this is wrong.` };
  }
  // Other accounts' unverified records for the same domain are closed.
  await sc.updateMany(
    { host: hostQuery(site.host), status: PENDING, site_id: { $ne: site.site_id } },
    { $set: { status: "revoked", revoked_at: now, revoked_by: "verified_by_another_account" }, $unset: { pending_user_id: "", pending_email: "" } }
  );
  const verified = await sc.findOne({ site_id: site.site_id });
  const job = await enqueueFirstPull(verified, { by: `app:${norm(user.email)}`, reason: "first" }) /* REF-06: first_pull cost pull */.catch(() => ({ error: "could not queue" }));
  return { ok: true, site_id: site.site_id, method: res.method, checks: res.checks, job_id: job?.job_id || null };
}
