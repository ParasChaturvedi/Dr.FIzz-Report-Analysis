// src/lib/auth/adminUsers.js
// Admin console account and website operations (owner requirement 2026-12-10:
// an admin has full create, read, update and delete in the admin console,
// including changing a user's login email). The routes stay thin; every rule
// lives here so /api/admin/console and the older /api/admin/user-update
// enforce the same guards.
//
// Ranks: user 0, admin 1, key admin 2 (role admin plus plugin key powers).
// Guards:
//   - an admin cannot change an account that outranks them (only a key admin
//     changes a key admin's account)
//   - only a key admin grants or removes key admin
//   - nobody deletes, disables or demotes their own account here
//   - the last active admin cannot be deleted, disabled or demoted
//   - a key admin granted by the server settings (PLUGIN_KEY_ADMINS) cannot be
//     removed from the console
import { randomBytes } from "crypto";
import { ObjectId } from "mongodb";
import { usersCol, sessionsCol } from "@/lib/auth/session";
import { logActivity, norm, serverPrivileged } from "@/lib/auth/users";
import { emailProblem } from "@/lib/auth/password";
import { sendMail, mailConfigured } from "@/lib/auth/mailer";
import { isKeyAdmin, keyHosts, keysCol } from "@/lib/plugin/apiKeys";
import { getCollection } from "@/lib/cache/mongo";
import { reportOpens } from "@/lib/auth/reportWindow";

export const PENDING_SITE = "pending_verification"; // same value as siteVerify.js PENDING
const RESET_LINK_HOURS = 24;
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oid = (id) => { try { return new ObjectId(String(id)); } catch { return null; } };
export const userIdQuery = (id) => { const o = oid(id); return o ? { _id: o } : { _id: String(id) }; };
const idsOf = (u) => [String(u._id), u._id];
const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });
// Invisible and control characters (zero width, bidi marks, BOM) make two addresses look the same.
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/;
export const adminEmailProblem = (email) => (HIDDEN_CHARS.test(String(email || "")) ? "This email contains hidden characters. Type it again." : emailProblem(email));
// An address the server settings list as key admin (PLUGIN_KEY_ADMINS or the built in default).
export const keyAdminAddress = (email) => isKeyAdmin({ email: norm(email) });

// CSRF: a cookie authenticated change must come from this app's own pages. Browsers send Origin on every
// POST; a request without it is not from a browser page and carries no ambient cookie risk.
export function sameOrigin(req) {
  const o = req.headers.get("origin");
  if (!o) return true;
  let host;
  try { host = new URL(o).host.toLowerCase(); } catch { return false; }
  const allowed = new Set([req.headers.get("x-forwarded-host"), req.headers.get("host")].filter(Boolean).map((h) => String(h).split(",")[0].trim().toLowerCase()));
  try { allowed.add(new URL(req.url).host.toLowerCase()); } catch {}
  try { if (process.env.APP_URL) allowed.add(new URL(process.env.APP_URL).host.toLowerCase()); } catch {}
  return allowed.has(host);
}

// The console flag counts for rank even while the account is disabled: otherwise a plain admin could
// enable a disabled key admin (or set its password) and so reach key admin power.
export const rankOf = (u) => (!u ? 0 : isKeyAdmin(u) || u.plugin_key_admin === true ? 2 : (u.role || "user") === "admin" ? 1 : 0);
export const roleKey = (u) => (rankOf(u) === 2 ? "key_admin" : rankOf(u) === 1 ? "admin" : "user");
export const rankLabel = (r) => (r === 2 ? "key admin" : r === 1 ? "admin" : "user");
// Key admin through the server settings, not through the console flag: the console cannot take it away.
export const keyAdminByServer = (u) => isKeyAdmin(u) && u?.plugin_key_admin !== true;

// Active admins (role admin or key admin, not disabled), optionally leaving one account out.
export async function activeAdminCount(exceptId = null) {
  const uc = await usersCol();
  if (!uc) return 0;
  const all = await uc.find({ disabled: { $ne: true } }, { projection: { email: 1, role: 1, plugin_key_admin: 1, disabled: 1 } }).toArray();
  return all.filter((u) => rankOf(u) > 0 && (exceptId == null || String(u._id) !== String(exceptId))).length;
}

// Rank and self rules for one action on one account. action: edit | demote | disable | delete | email | password | sessions.
// Returns an error message or null.
export async function guardTarget(me, target, action) {
  const self = String(target._id) === String(me._id);
  if (rankOf(target) > rankOf(me)) return `Only a ${rankLabel(rankOf(target))} can change the account of a ${rankLabel(rankOf(target))}.`;
  if (self && action === "delete") return "You cannot delete your own account.";
  if (self && action === "disable") return "You cannot disable your own account.";
  if (self && action === "demote") return "You cannot remove your own admin role.";
  if (["delete", "disable", "demote"].includes(action) && rankOf(target) > 0 && !target.disabled) {
    if ((await activeAdminCount(target._id)) === 0) return "This is the last admin account. Make another account admin first.";
  }
  return null;
}

// The access rules of the plugin (access.js, Paras 2026-12-07) for an admin move:
// one account holds the websites of ONE key only, at most as many as that key approves.
export async function linkRuleProblem(target, sitesToAdd) {
  const sc = await getCollection("plugin_sites");
  const kc = await keysCol();
  if (!sc || !kc) return "Database unavailable.";
  const tid = String(target._id);
  if (sitesToAdd.some((s) => s.status === PENDING_SITE)) return "A website still waiting for ownership verification cannot be moved. Its owner must verify it first.";
  const theirs = await sc.find({ linked_user_id: tid }, { projection: { site_id: 1, key_id: 1 } }).toArray();
  const adding = sitesToAdd.filter((s) => s.linked_user_id !== tid && !theirs.some((t) => t.site_id === s.site_id));
  const all = [...theirs, ...adding];
  const keyIds = [...new Set(all.map((s) => s.key_id).filter(Boolean))];
  if (keyIds.length > 1) return `${target.email} would hold websites from more than one plugin key. One account can only hold the websites of one key (one client, one account).`;
  if (keyIds.length === 1) {
    const key = await kc.findOne({ key_id: keyIds[0] });
    const limit = key ? keyHosts(key).length : 0;
    const used = all.filter((s) => s.key_id === keyIds[0]).length;
    if (key && used > limit) return `The plugin key ${key.client_name || key.prefix || ""} allows ${limit} website${limit === 1 ? "" : "s"} for one account. This change would give ${target.email} ${used}.`;
  }
  return null;
}

// Sign-in facts the console shows before an email change or a password link.
export function signInFacts(u) {
  return {
    password: typeof u.passwordHash === "string" && u.passwordHash.length > 0,
    google_linked: !!u.googleId,
    key_admin_by_server: keyAdminByServer(u),
  };
}

const notice = async (notify, mail) => {
  if (!notify) return "off";
  if (!mailConfigured()) return "not_configured";
  const r = await sendMail(mail);
  return r.sent ? "sent" : r.reason === "not_configured" ? "not_configured" : "failed";
};

// Change the login email of an account. Every stored copy that points at this
// account follows (websites, websites waiting for verification, open renewal
// requests, the client email on its plugin key when it was the old address);
// unused password reset links die; the account's other sessions end. Google
// sign in keeps working through the linked Google account id (users.js).
export async function changeUserEmail({ me, meSessionId = null, id, email, notify = false, ua = null }) {
  const uc = await usersCol();
  if (!uc) return fail(503, "Database unavailable.");
  const u = await uc.findOne(userIdQuery(id));
  if (!u) return fail(404, "User not found.");
  const problem = adminEmailProblem(email);
  if (problem) return fail(400, problem);
  const next = norm(email);
  const old = norm(u.email);
  if (next === old) return fail(400, "That is already the login email of this account.");
  const g = await guardTarget(me, u, "email");
  if (g) return fail(403, g);
  // An address in PLUGIN_KEY_ADMINS makes its account a key admin: only a key admin may hand that out.
  if (keyAdminAddress(next) && !isKeyAdmin(me)) return fail(403, "This address is a key admin address in the server settings. Only a key admin can give it to an account.");
  const clash = await uc.findOne({ email: { $regex: `^${escapeRe(next)}$`, $options: "i" }, _id: { $ne: u._id } }, { projection: { _id: 1 } });
  if (clash) return fail(409, "Another account already uses this email.");

  const now = new Date();
  const set = { email: next, updatedAt: now, email_changed_at: now };
  // A key admin through the server settings is listed there by the OLD address: keep the power on the account itself.
  if (keyAdminByServer(u)) set.plugin_key_admin = true;
  try {
    await uc.updateOne({ _id: u._id }, { $set: set, $push: { previous_emails: { email: old, changed_at: now, changed_by: norm(me.email) } } });
  } catch (e) {
    if (String(e?.code) === "11000") return fail(409, "Another account already uses this email.");
    throw e;
  }
  const uid = String(u._id);
  const sc = await getCollection("plugin_sites");
  const rc = await getCollection("plugin_renewal_requests");
  const kc = await keysCol();
  const pr = await getCollection("password_resets");
  const sites = sc ? await sc.updateMany({ linked_user_id: uid }, { $set: { linked_email: next } }) : null;
  const pending = sc ? await sc.updateMany({ pending_user_id: uid }, { $set: { pending_email: next } }) : null;
  const renewals = rc ? await rc.updateMany({ user_id: uid, status: "open" }, { $set: { email: next } }) : null;
  let keys = null;
  if (sc && kc) {
    const keyIds = (await sc.distinct("key_id", { linked_user_id: uid })).filter(Boolean);
    if (keyIds.length) keys = await kc.updateMany({ key_id: { $in: keyIds }, client_email: old }, { $set: { client_email: next, updated_at: now, updated_by: norm(me.email) } });
  }
  const resets = pr ? await pr.deleteMany({ userId: uid, used: { $ne: true } }) : null;
  const self = String(u._id) === String(me._id);
  const sq = { userId: { $in: idsOf(u) }, ...(self && meSessionId ? { _id: { $ne: meSessionId } } : {}) };
  const ended = await (await sessionsCol())?.deleteMany(sq);

  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `user_email: login email of ${old} changed to ${next}`, path: "/admin", ua });
  await logActivity({ userId: uid, email: next, type: "account", detail: `Login email changed from ${old} to ${next} by ${norm(me.email)}`, path: "/admin", ua });

  const sent = await notice(notify, {
    to: [old, next],
    subject: "Your DoctorFizz login email was changed",
    text: `Hello,\n\nThe login email of your DoctorFizz account was changed from ${old} to ${next} by a DoctorFizz admin.\nFrom now on sign in with ${next}.${u.googleId ? " Google sign in keeps working with the Google account already linked to it." : ""}\n\nIf you did not ask for this, reply to this email or contact your DoctorFizz admin.\n`,
  });
  return {
    ok: true, old, email: next, sessions_ended: ended?.deletedCount || 0, notice: sent,
    updated: { websites: sites?.modifiedCount || 0, pending_websites: pending?.modifiedCount || 0, renewal_requests: renewals?.modifiedCount || 0, key_contacts: keys?.modifiedCount || 0, reset_links_cancelled: resets?.deletedCount || 0 },
    sign_in: signInFacts({ ...u, ...set }),
  };
}

// A one-time link to set a new password (24 hours). Works for accounts that never had a password
// (created here or Google only), which the public forgot password form refuses.
export async function createPasswordLink({ me, id, origin, notify = false, ua = null }) {
  const uc = await usersCol();
  const pr = await getCollection("password_resets");
  if (!uc || !pr) return fail(503, "Database unavailable.");
  const u = await uc.findOne(userIdQuery(id));
  if (!u) return fail(404, "User not found.");
  const g = await guardTarget(me, u, "password");
  if (g) return fail(403, g);
  await pr.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {});
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + RESET_LINK_HOURS * 3600000);
  await pr.insertOne({ token, userId: String(u._id), email: norm(u.email), createdAt: new Date(), expiresAt, used: false, created_by: norm(me.email), source: "admin" });
  const link = `${String(origin || "").replace(/\/$/, "")}/?reset=${token}`;
  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `user_password_link: set password link created for ${norm(u.email)}`, path: "/admin", ua });
  const sent = await notice(notify, {
    to: [norm(u.email)],
    subject: "Set your DoctorFizz password",
    text: `Hello,\n\nA DoctorFizz admin created a link for you to set a new password:\n${link}\n\nThe link works once and ends in ${RESET_LINK_HOURS} hours.\n`,
  });
  return { ok: true, link, expires_at: expiresAt, email: norm(u.email), notice: sent };
}

// End every session of an account (yours: every session except this one).
export async function endSessions({ me, meSessionId = null, id, ua = null }) {
  const uc = await usersCol();
  if (!uc) return fail(503, "Database unavailable.");
  const u = await uc.findOne(userIdQuery(id));
  if (!u) return fail(404, "User not found.");
  const g = await guardTarget(me, u, "sessions");
  if (g) return fail(403, g);
  const self = String(u._id) === String(me._id);
  const r = await (await sessionsCol())?.deleteMany({ userId: { $in: idsOf(u) }, ...(self && meSessionId ? { _id: { $ne: meSessionId } } : {}) });
  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `user_sessions_end: ${r?.deletedCount || 0} session(s) of ${norm(u.email)} ended`, path: "/admin", ua });
  return { ok: true, ended: r?.deletedCount || 0 };
}

// Delete an account. Its websites either move to another account (reassign_email,
// plugin access rules apply) or stay in the Websites tab marked "not linked".
// Websites it added by URL and never verified are closed. Open renewal requests
// close, reset links die, the activity log stays. Reports are not tied to an account.
// dryRun returns the plan without changing anything.
export async function deleteUser({ me, id, reassignEmail = "", dryRun = false, ua = null }) {
  const uc = await usersCol();
  const sc = await getCollection("plugin_sites");
  const rc = await getCollection("plugin_renewal_requests");
  if (!uc || !sc) return fail(503, "Database unavailable.");
  const u = await uc.findOne(userIdQuery(id));
  if (!u) return fail(404, "User not found.");
  const g = await guardTarget(me, u, "delete");
  if (g) return fail(403, g);
  // Deleting it would free an address that the server settings make admin or key admin, and anyone could sign up with it.
  if (serverPrivileged(u.email)) return fail(409, `${norm(u.email)} gets admin power from the server settings (ADMIN_EMAILS or PLUGIN_KEY_ADMINS). Remove it there first, then delete the account.`);
  const uid = String(u._id);
  const sites = await sc.find({ linked_user_id: uid }, { projection: { site_id: 1, host: 1, key_id: 1, status: 1, linked_user_id: 1 } }).toArray();
  const pending = await sc.find({ pending_user_id: uid, status: PENDING_SITE }, { projection: { site_id: 1, host: 1 } }).toArray();
  const renewals = rc ? await rc.countDocuments({ user_id: uid, status: "open" }) : 0;
  const sessions = (await (await sessionsCol())?.countDocuments({ userId: { $in: idsOf(u) } })) || 0;
  let target = null;
  if (String(reassignEmail || "").trim()) {
    target = await uc.findOne({ email: norm(reassignEmail) });
    if (!target) return fail(404, "No account with that email. Create it first, or keep the websites unlinked.");
    if (String(target._id) === uid) return fail(400, "Choose a different account to receive the websites.");
    if (target.disabled) return fail(400, `${target.email} is disabled. Enable it first, or choose another account.`);
    const p = await linkRuleProblem(target, sites);
    if (p) return fail(409, p);
  }
  const plan = {
    email: norm(u.email), websites: sites.map((s) => s.host), pending_websites: pending.map((s) => s.host),
    renewal_requests: renewals, sessions, reassign_to: target ? norm(target.email) : null,
  };
  if (dryRun) return { ok: true, dry_run: true, plan };

  const now = new Date();
  await (await sessionsCol())?.deleteMany({ userId: { $in: idsOf(u) } });
  let moved = 0, unlinked = 0;
  if (target) {
    moved = (await sc.updateMany({ linked_user_id: uid }, { $set: { linked_user_id: String(target._id), linked_email: norm(target.email), linked_at: now, linked_by: norm(me.email) } })).modifiedCount;
  } else {
    unlinked = (await sc.updateMany({ linked_user_id: uid }, { $unset: { linked_user_id: "", linked_email: "", linked_at: "" }, $set: { unlinked_at: now, unlinked_by: norm(me.email) } })).modifiedCount;
  }
  const closed = (await sc.updateMany({ pending_user_id: uid, status: PENDING_SITE },
    { $set: { status: "revoked", revoked_at: now, revoked_by: "owner_deleted", verified: false }, $unset: { pending_user_id: "", pending_email: "" } })).modifiedCount;
  // Unverified records of other states only drop the pointer to the deleted account.
  await sc.updateMany({ pending_user_id: uid }, { $unset: { pending_user_id: "", pending_email: "" } });
  const rClosed = rc ? (await rc.updateMany({ user_id: uid, status: "open" }, { $set: { status: "closed", done_at: now, done_by: norm(me.email) } })).modifiedCount : 0;
  await (await getCollection("password_resets"))?.deleteMany({ userId: uid });
  await uc.deleteOne({ _id: u._id });
  const what = target ? `${moved} website(s) moved to ${norm(target.email)}` : `${unlinked} website(s) kept unlinked`;
  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `user_delete: ${norm(u.email)} deleted, ${what}, ${closed} unverified website(s) closed, ${rClosed} renewal request(s) closed`, path: "/admin", ua });
  return { ok: true, unlinked, moved, reassigned_to: target ? norm(target.email) : null, pending_closed: closed, renewals_closed: rClosed };
}

// Delete a website record for good. Only once its connection is stopped. Its Google and Bing
// connections (stored credentials) go with it; its history (weekly reports, recommendations,
// jobs) stays in the database and is counted so nothing disappears unseen.
export async function deleteSite({ me, siteId, dryRun = false, ua = null }) {
  const sc = await getCollection("plugin_sites");
  if (!sc) return fail(503, "Database unavailable.");
  const site = await sc.findOne({ site_id: String(siteId || "") });
  if (!site) return fail(404, "Website not found.");
  if (site.status === "connected") return fail(409, "Disconnect the website first, then delete it.");
  const count = async (name, q) => { const c = await getCollection(name); return c ? c.countDocuments(q) : 0; };
  const sid = site.site_id;
  const [connections, weekly, recs, jobs] = await Promise.all([
    count("ve_connections", { site_id: sid }), count("ve_weekly_reports", { site_id: sid }),
    count("ve_recommendations", { site_id: sid }), count("ve_jobs", { site_id: sid }),
  ]);
  const plan = { host: site.host, linked_email: site.linked_email || null, connections, kept: { weekly_reports: weekly, recommendations: recs, jobs } };
  if (dryRun) return { ok: true, dry_run: true, plan };
  await (await getCollection("ve_connections"))?.deleteMany({ site_id: sid });
  await (await getCollection("plugin_link_locks"))?.deleteOne({ _id: sid });
  await (await getCollection("plugin_link_used"))?.deleteMany({ site_id: sid });
  await sc.deleteOne({ _id: site._id });
  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `site_delete: ${site.host} (${sid}) deleted with ${connections} connection(s); history kept: ${weekly} weekly report(s), ${recs} recommendation(s), ${jobs} job(s)`, path: "/admin", ua });
  return { ok: true, ...plan };
}

// Generated SEO reports (data_cache, data_type "report-by-id"). They carry no account, so they
// can be listed and deleted but not reassigned.
const REPORT_ID = /^[A-Za-z0-9-]{6,80}$/;
export async function listReports(q = "") {
  const dc = await getCollection("data_cache");
  if (!dc) return null;
  const match = { data_type: "report-by-id" };
  const s = String(q || "").trim().toLowerCase();
  if (s) { const r = { $regex: escapeRe(s), $options: "i" }; match.$or = [{ domain: r }, { for_client_domain: r }]; }
  const rows = await dc.aggregate([
    { $match: match },
    { $project: { domain: 1, for_client_domain: 1, fetched_at: 1, rt: "$payload.reportType" } },
    { $sort: { fetched_at: -1 } },
    { $group: { _id: "$domain", client: { $first: "$for_client_domain" }, type: { $first: "$rt" }, at: { $first: "$fetched_at" }, first: { $last: "$fetched_at" }, copies: { $sum: 1 } } },
    { $sort: { at: -1 } },
    { $limit: 300 },
  ], { maxTimeMS: 20000, allowDiskUse: true }).toArray();
  return rows.map((r) => ({ id: r._id, client_domain: r.client || null, type: r.type || null, saved_at: r.at || null, first_saved_at: r.first || null, copies: r.copies, opens: reportOpens(r.at) }));
}

export async function deleteReport({ me, id, ua = null }) {
  const rid = String(id || "").trim().toLowerCase();
  if (!REPORT_ID.test(rid)) return fail(400, "Unknown report.");
  const dc = await getCollection("data_cache");
  if (!dc) return fail(503, "Database unavailable.");
  const one = await dc.findOne({ domain: rid, data_type: "report-by-id" }, { projection: { for_client_domain: 1 } });
  if (!one) return fail(404, "Report not found.");
  const r = await dc.deleteMany({ domain: rid, data_type: "report-by-id" });
  await logActivity({ userId: me._id, email: me.email, type: "admin", detail: `report_delete: report ${rid} for ${one.for_client_domain || "unknown website"} deleted (${r.deletedCount} saved copies)`, path: "/admin", ua });
  return { ok: true, deleted: r.deletedCount };
}
