// /api/admin/console  (DoctorFizz admin only)
// GET  ?section=overview|users|user|sites|activity|reports [&id=&q=&type=&days=&limit=&before=]
// POST { op, ... }   create / update / delete (owner requirement 2026-12-10: full CRUD for admins):
//   user_create { email, name?, role?, credits? }   account with no password: Google sign in, or a set password link (user_password_link)
//   user_update { id, name?, role?, credits?, disabled? }
//   user_email  { id, email, notify? }               change the login email (references follow, other sessions end)
//   user_password_link { id, notify? }               one-time link to set a password, 24 hours
//   user_sessions_end  { id }                        sign the account out everywhere
//   user_delete { id, reassign_email?, dry_run? }    removes the account and its sessions; its websites move to
//                                                    reassign_email or stay unlinked (activity kept)
//   site_link   { site_id, email }                   links the website to that account (plugin access rules apply)
//   site_unlink { site_id }
//   site_disconnect { site_id }                      stops the plugin connection (data kept; the site can connect again)
//   site_delete { site_id, dry_run? }                deletes a disconnected website record (history kept and counted)
//   report_delete { id }                             deletes a saved SEO report
//   activity_delete { ids: [] } | { before: ISO date }
// Guards (src/lib/auth/adminUsers.js): rank (only a key admin changes a key admin), no self delete, disable or
// demote, the last admin stays, only a key admin grants or removes key admin.
// Every change is itself written to the activity log.
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getSessionUser, readSessionCookie, usersCol, sessionsCol, activityCol } from "@/lib/auth/session";
import { DEFAULT_CREDITS, logActivity, norm, publicUser } from "@/lib/auth/users";
import { isKeyAdmin, keysCol, keyState } from "@/lib/plugin/apiKeys";
import { getCollection } from "@/lib/cache/mongo";
import { getBudgets } from "@/lib/plugin/budget";
import { revokeSites } from "@/lib/plugin/sites";
import { mailConfigured } from "@/lib/auth/mailer";
import { costPerUser } from "@/lib/cost/adminLedger";
import { DEFAULT_CADENCE, isCadence } from "@/lib/refresh/allowance";
import {
  changeUserEmail, createPasswordLink, deleteReport, deleteSite, deleteUser, endSessions, guardTarget,
  adminEmailProblem, keyAdminAddress, keyAdminByServer, linkRuleProblem, listReports, rankOf, roleKey, sameOrigin, signInFacts,
} from "@/lib/auth/adminUsers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });
const oid = (id) => { try { return new ObjectId(String(id)); } catch { return null; } };
const LIVE_MS = 26 * 3600 * 1000; // a plugin that has not called in for a day counts as offline

async function admin(req) {
  const sid = readSessionCookie(req);
  const found = sid ? await getSessionUser(sid) : null;
  if (!found) return { error: json({ error: "Please log in first." }, 401) };
  const u = found.user;
  if ((u.role || "user") !== "admin" && !isKeyAdmin(u)) return { error: json({ error: "Admins only." }, 403) };
  return { user: u, sid };
}
const origin = (req) => String(process.env.APP_URL || "").trim().replace(/\/$/, "") || new URL(req.url).origin;
const out = (r) => (r.ok ? json(r) : json({ error: r.error }, r.status || 400));

const userIdQuery = (id) => { const o = oid(id); return o ? { _id: o } : { _id: String(id) }; };
// REF-05: the user's refresh permission (admin only, never in publicUser). REF-06: real spend from the cost ledger.
const permOf = (u) => ({ cadence: isCadence(u.refresh_permission?.cadence) ? u.refresh_permission.cadence : DEFAULT_CADENCE,
  set: isCadence(u.refresh_permission?.cadence), set_by: u.refresh_permission?.set_by || null, set_at: u.refresh_permission?.set_at || null });

async function siteRows(filter = {}) {
  const sites = await (await getCollection("plugin_sites")).find(filter).sort({ created_at: -1 }).limit(2000).toArray();
  if (!sites.length) return [];
  const ids = sites.map((s) => s.site_id);
  const [keys, conns, weeks, jobs, recs] = await Promise.all([
    (await keysCol()).find({ key_id: { $in: sites.map((s) => s.key_id).filter(Boolean) } }).toArray(),
    (await getCollection("ve_connections")).find({ site_id: { $in: ids }, status: "connected" }, { projection: { site_id: 1, provider: 1, google_email: 1, gsc_property: 1, ga4_property: 1, bing_site_url: 1, last_pull_at: 1 } }).toArray(),
    (await getCollection("ve_weekly_reports")).aggregate([{ $match: { site_id: { $in: ids } } }, { $sort: { week_start: -1 } }, { $group: { _id: "$site_id", seo: { $first: "$seo_score" }, geo: { $first: "$geo_score" }, week: { $first: "$week_start" },
      // Honest score state (ADMIN-CONSOLE-SCORE-MARKER): a partial score is not a score, and reports without
      // score_method used the old outcome method, so the console marks both instead of showing a bare number.
      method: { $first: "$score_method" }, seo_status: { $first: "$seo_score_status" }, geo_status: { $first: "$geo_score_status" },
      seo_value: { $first: "$seo_score_value" }, geo_value: { $first: "$geo_score_value" },
      seo_partial_label: { $first: "$seo_score_partial_label" }, geo_partial_label: { $first: "$geo_score_partial_label" },
      provisional: { $first: "$provisional" } } }]).toArray(),
    (await getCollection("ve_jobs")).aggregate([{ $match: { site_id: { $in: ids } } }, { $sort: { created_at: -1 } }, { $group: { _id: "$site_id", type: { $first: "$type" }, status: { $first: "$status" }, at: { $first: "$created_at" }, error: { $first: "$error" } } }]).toArray().catch(() => []),
    (await getCollection("ve_recommendations")).aggregate([{ $match: { site_id: { $in: ids } } }, { $group: { _id: { s: "$site_id", st: "$status" }, n: { $sum: 1 } } }]).toArray(),
  ]);
  const budgets = await getBudgets(sites.map((s) => s.host)).catch(() => ({}));
  const byKey = Object.fromEntries(keys.map((k) => [k.key_id, k]));
  const now = Date.now();
  return sites.map((s) => {
    const k = byKey[s.key_id];
    const rc = {};
    for (const r of recs) if (r._id.s === s.site_id) rc[r._id.st] = r.n;
    const w = weeks.find((x) => x._id === s.site_id);
    const j = jobs.find((x) => x._id === s.site_id);
    const g = conns.find((c) => c.site_id === s.site_id && c.provider === "google");
    const b = conns.find((c) => c.site_id === s.site_id && c.provider === "bing");
    const bud = budgets?.get?.(String(s.host || "").toLowerCase().replace(/^www\./, "")) || null;
    return {
      site_id: s.site_id, host: s.host, site_url: s.site_url, cms: s.cms || "wordpress", status: s.status,
      // Websites added by URL have no plugin: verified ownership makes them live.
      live: s.platform === "other" ? s.status === "connected" && !!s.verified : s.status === "connected" && s.last_seen_at && now - new Date(s.last_seen_at).getTime() < LIVE_MS,
      platform: s.platform === "other" ? "other" : "wordpress", verify_method: s.verify_method || null,
      created_at: s.created_at || null, connected_at: s.connected_at || null, last_seen_at: s.last_seen_at || null,
      plugin_version: s.meta?.plugin_version || null, wp_version: s.meta?.wp_version || null, site_name: s.meta?.site_name || null,
      linked_email: s.linked_email || null, linked_user_id: s.linked_user_id || null, linked_at: s.linked_at || null,
      unlinked_at: s.unlinked_at || null, unlinked_by: s.unlinked_by || null,
      pages: s.last_inventory?.items ?? null, pages_synced_at: s.last_inventory?.completed_at || null,
      key: k ? { key_id: k.key_id, prefix: k.prefix, client_name: k.client_name, client_email: k.client_email, state: keyState(k), expires_at: k.expires_at } : null,
      google: g ? { email: g.google_email || null, gsc: g.gsc_property || null, ga4: g.ga4_property || null, last_pull_at: g.last_pull_at || null } : null,
      bing: b ? { site_url: b.bing_site_url || null, last_pull_at: b.last_pull_at || null } : null,
      scores: w ? {
        seo: w.seo ?? null, geo: w.geo ?? null, week: w.week, method: w.method || null,
        seo_status: w.seo_status || null, geo_status: w.geo_status || null,
        seo_value: w.seo_value ?? null, geo_value: w.geo_value ?? null,
        seo_partial_label: w.seo_partial_label || null, geo_partial_label: w.geo_partial_label || null,
        // Provisional (recheck.py): seo/geo are the published scores; a partial one keeps its worked out value as *_value.
        provisional: w.provisional?.provisional ? {
          label: w.provisional.label || null, seo: w.provisional.seo_score ?? null, geo: w.provisional.geo_score ?? null,
          seo_status: w.provisional.seo_score_status || null, geo_status: w.provisional.geo_score_status || null,
          seo_value: w.provisional.seo_score_value ?? null, geo_value: w.provisional.geo_score_value ?? null,
        } : null,
      } : null,
      last_job: j ? { type: j.type, status: j.status, at: j.at, error: j.error || null } : null,
      recommendations: rc,
      cost: bud ? { spent_usd: bud.spent_usd ?? null, cap_usd: bud.cost_cap_usd ?? null, total_usd: bud.total_spent_usd ?? null } : null,
    };
  });
}

export async function GET(req) {
  const a = await admin(req);
  if (a.error) return a.error;
  const sp = new URL(req.url).searchParams;
  const section = sp.get("section") || "overview";
  const uc = await usersCol();
  const ac = await activityCol();
  if (!uc || !ac) return json({ error: "Database unavailable." }, 503);

  if (section === "overview") {
    const day = new Date(Date.now() - 86400000), week = new Date(Date.now() - 7 * 86400000);
    const [users, admins, newWeek, active1, active7, events7, sites] = await Promise.all([
      uc.countDocuments({}),
      uc.find({}, { projection: { email: 1, role: 1, plugin_key_admin: 1, disabled: 1 } }).toArray().then((all) => all.filter((u) => u.role === "admin" || isKeyAdmin(u)).length),
      uc.countDocuments({ createdAt: { $gte: week } }),
      ac.distinct("userId", { at: { $gte: day }, userId: { $ne: null } }), ac.distinct("userId", { at: { $gte: week }, userId: { $ne: null } }),
      ac.countDocuments({ at: { $gte: week } }), siteRows(),
    ]);
    const recent = await ac.find({}).sort({ at: -1 }).limit(25).toArray();
    return json({
      ok: true,
      stats: {
        users, admins, new_users_7d: newWeek, active_today: active1.length, active_7d: active7.length, events_7d: events7,
        sites: sites.length, sites_live: sites.filter((s) => s.live).length, sites_linked: sites.filter((s) => s.linked_email).length,
        google_connected: sites.filter((s) => s.google).length, bing_connected: sites.filter((s) => s.bing).length,
        spent_usd_month: Math.round(sites.reduce((n, s) => n + (s.cost?.spent_usd || 0), 0) * 100) / 100,
      },
      recent: recent.map(act),
    });
  }

  if (section === "users") {
    const q = (sp.get("q") || "").trim();
    const filter = q ? { $or: [{ email: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } }, { name: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } }] } : {};
    const users = await uc.find(filter, { projection: { passwordHash: 0, passwordSalt: 0 } }).sort({ createdAt: -1 }).limit(1000).toArray();
    const counts = Object.fromEntries((await ac.aggregate([{ $group: { _id: "$userId", n: { $sum: 1 }, last: { $max: "$at" } } }]).toArray()).map((r) => [String(r._id), r]));
    const sites = await (await getCollection("plugin_sites")).find({ linked_user_id: { $ne: null } }, { projection: { linked_user_id: 1, host: 1 } }).toArray();
    const costs = await costPerUser(users.map((u) => String(u._id))).catch(() => ({}));
    return json({ ok: true, me: String(a.user._id), me_key_admin: isKeyAdmin(a.user), users: users.map((u) => ({
      refresh_permission: permOf(u), cost: costs[String(u._id)] || { month_usd: 0, all_usd: 0, month_unknown: 0, all_unknown: 0, pulls: 0 },
      ...publicUser(u), key_admin: rankOf(u) === 2, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, disabled: !!u.disabled, created_by: u.created_by || null,
      events: counts[String(u._id)]?.n || 0, last_active: counts[String(u._id)]?.last || null,
      sites: sites.filter((s) => s.linked_user_id === String(u._id)).map((s) => s.host),
    })) });
  }

  if (section === "user") {
    const full = await uc.findOne(userIdQuery(sp.get("id")), { projection: { passwordSalt: 0 } });
    if (!full) return json({ error: "User not found." }, 404);
    const facts = signInFacts(full); // only whether a password exists, never the hash
    const { passwordHash: _h, ...u } = full;
    const [activity, sessions, sites] = await Promise.all([
      ac.find({ userId: String(u._id) }).sort({ at: -1 }).limit(500).toArray(),
      (await sessionsCol())?.find({ userId: { $in: [String(u._id), u._id] } }, { projection: { _id: 0, createdAt: 1, expiresAt: 1, ua: 1, ip: 1, lastSeenAt: 1 } }).sort({ createdAt: -1 }).limit(20).toArray() ?? [],
      siteRows({ linked_user_id: String(u._id) }),
    ]);
    return json({
      ok: true, is_me: String(u._id) === String(a.user._id),
      user: { ...publicUser(u), createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, disabled: !!u.disabled, sign_in: facts,
        refresh_permission: permOf(u), cost: (await costPerUser([String(u._id)]).catch(() => ({})))[String(u._id)] || { month_usd: 0, all_usd: 0, month_unknown: 0, all_unknown: 0, pulls: 0 },
        email_changed_at: u.email_changed_at || null, previous_emails: (u.previous_emails || []).slice(-5) },
      // What the signed in admin may do here (the server checks again on every change).
      can: { manage: rankOf(u) <= rankOf(a.user), key_admin: isKeyAdmin(a.user) },
      mail_configured: mailConfigured(),
      activity: activity.map(act), sessions, sites,
    });
  }

  if (section === "sites") return json({ ok: true, sites: await siteRows() });

  if (section === "reports") {
    const reports = await listReports(sp.get("q") || "").catch(() => null);
    if (!reports) return json({ error: "Reports could not be read. Try again in a minute." }, 503);
    return json({ ok: true, reports });
  }

  if (section === "activity") {
    const f = {};
    if (sp.get("userId")) f.userId = sp.get("userId");
    if (sp.get("type")) f.type = sp.get("type");
    if (sp.get("q")) { const r = { $regex: sp.get("q").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" }; f.$or = [{ email: r }, { detail: r }, { path: r }]; }
    const days = Number(sp.get("days") || 0);
    if (days > 0) f.at = { $gte: new Date(Date.now() - days * 86400000) };
    if (sp.get("before")) f.at = { ...(f.at || {}), $lt: new Date(sp.get("before")) };
    const limit = Math.min(500, Math.max(20, Number(sp.get("limit") || 200)));
    const [rows, types, total] = await Promise.all([ac.find(f).sort({ at: -1 }).limit(limit).toArray(), ac.distinct("type"), ac.countDocuments(f)]);
    return json({ ok: true, activity: rows.map(act), types, total });
  }
  return json({ error: "Unknown section." }, 400);
}

const act = (x) => ({ id: String(x._id), userId: x.userId, email: x.email, type: x.type, detail: x.detail, path: x.path, ua: x.ua || null, ip: x.ip || null, at: x.at });

export async function POST(req) {
  if (!sameOrigin(req)) return json({ error: "This change must come from the DoctorFizz admin console." }, 403);
  const a = await admin(req);
  if (a.error) return a.error;
  const me = a.user;
  const body = await req.json().catch(() => ({}));
  const op = String(body.op || "");
  const uc = await usersCol();
  const sc = await getCollection("plugin_sites");
  if (!uc || !sc) return json({ error: "Database unavailable." }, 503);
  const log = (detail) => logActivity({ userId: me._id, email: me.email, type: "admin", detail: `${op}: ${detail}`.slice(0, 300), path: "/admin", ua: req.headers.get("user-agent") });

  const ua = req.headers.get("user-agent");

  if (op === "user_create") {
    const email = norm(body.email);
    if (adminEmailProblem(email)) return json({ error: adminEmailProblem(email) }, 400);
    // An address in PLUGIN_KEY_ADMINS makes the new account a key admin: only a key admin may create it.
    if (keyAdminAddress(email) && !isKeyAdmin(me)) return json({ error: "This address is a key admin address in the server settings. Only a key admin can create it." }, 403);
    if (await uc.findOne({ email: { $regex: `^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } })) return json({ error: "An account with this email already exists." }, 409);
    const wantKeyAdmin = body.role === "key_admin";
    if (wantKeyAdmin && !isKeyAdmin(me)) return json({ error: "Only a key admin can appoint another key admin." }, 403);
    const role = body.role === "admin" || wantKeyAdmin ? "admin" : "user";
    const blank = body.credits == null || String(body.credits).trim() === ""; // empty field = the default, not 0
    const credits = !blank && Number.isFinite(Number(body.credits)) ? Math.max(0, Math.floor(Number(body.credits))) : DEFAULT_CREDITS;
    const now = new Date();
    const doc = { email, name: String(body.name || "").trim().slice(0, 80) || email.split("@")[0], passwordSalt: null, passwordHash: null, provider: "admin",
      googleId: null, avatar: null, role, plugin_key_admin: wantKeyAdmin, credits, newsletter: false, createdAt: now, updatedAt: now, lastLoginAt: null, created_by: norm(me.email) };
    let r;
    try { r = await uc.insertOne(doc); } catch (e) {
      if (String(e?.code) === "11000") return json({ error: "An account with this email already exists." }, 409);
      throw e;
    }
    await log(`${email} (${wantKeyAdmin ? "key admin" : role}, ${credits} credits)`);
    return json({ ok: true, id: String(r.insertedId) });
  }

  if (op === "user_update") {
    const q = userIdQuery(body.id);
    const u = await uc.findOne(q);
    if (!u) return json({ error: "User not found." }, 404);
    const self = String(u._id) === String(me._id);
    const set = { updatedAt: new Date() };
    const changes = [];
    const deny = async (action) => guardTarget(me, u, action);
    if (body.name != null) {
      const name = String(body.name).trim().slice(0, 80) || u.name;
      if (name !== u.name) { set.name = name; changes.push(`name ${name}`); }
    }
    if (body.role === "user" || body.role === "admin" || body.role === "key_admin") {
      const cur = roleKey(u);
      if (body.role !== cur) {
        const wantKeyAdmin = body.role === "key_admin";
        // Key admin = admin who can also create, extend and revoke plugin API keys.
        // Only an existing key admin may grant or take it away.
        if ((wantKeyAdmin || cur === "key_admin") && !isKeyAdmin(me)) return json({ error: "Only a key admin can appoint or remove a key admin." }, 403);
        if (self && cur === "key_admin") return json({ error: "You cannot remove your own key admin access." }, 400);
        if (cur === "key_admin" && keyAdminByServer(u)) return json({ error: "This account is a key admin through the server settings (PLUGIN_KEY_ADMINS). Change it there." }, 400);
        const g = await deny(body.role === "user" ? "demote" : "edit");
        if (g) return json({ error: g }, 403);
        set.role = wantKeyAdmin ? "admin" : body.role;
        set.plugin_key_admin = wantKeyAdmin;
        changes.push(`role ${wantKeyAdmin ? "key admin" : body.role} (was ${cur.replace("_", " ")})`);
      }
    }
    if (body.credits != null && body.credits !== "") {
      if (!Number.isFinite(Number(body.credits))) return json({ error: "Credits must be a number." }, 400);
      const credits = Math.max(0, Math.floor(Number(body.credits)));
      if (credits !== u.credits) { set.credits = credits; changes.push(`credits ${credits}`); }
    }
    if (body.disabled != null && !!body.disabled !== !!u.disabled) {
      const g = await deny(body.disabled ? "disable" : "edit");
      if (g) return json({ error: g }, self ? 400 : 403);
      set.disabled = !!body.disabled; changes.push(body.disabled ? "disabled" : "enabled");
    }
    if (changes.length === 0) return json({ error: "Nothing to change." }, 400);
    const g = await deny("edit");
    if (g) return json({ error: g }, 403);
    await uc.updateOne(q, { $set: set });
    if (set.disabled) await (await sessionsCol())?.deleteMany({ userId: { $in: [String(u._id), u._id] } });
    await log(`${u.email}: ${changes.join(", ")}`);
    return json({ ok: true });
  }

  if (op === "user_email") return out(await changeUserEmail({ me, meSessionId: a.sid, id: body.id, email: body.email, notify: !!body.notify, ua }));
  if (op === "user_password_link") return out(await createPasswordLink({ me, id: body.id, origin: origin(req), notify: !!body.notify, ua }));
  if (op === "user_sessions_end") return out(await endSessions({ me, meSessionId: a.sid, id: body.id, ua }));
  if (op === "user_delete") return out(await deleteUser({ me, id: body.id, reassignEmail: body.reassign_email || "", dryRun: !!body.dry_run, ua }));
  if (op === "site_delete") return out(await deleteSite({ me, siteId: body.site_id, dryRun: !!body.dry_run, ua }));
  if (op === "report_delete") return out(await deleteReport({ me, id: body.id, ua }));

  if (op === "site_link" || op === "site_unlink" || op === "site_disconnect") {
    const site = await sc.findOne({ site_id: String(body.site_id || "") });
    if (!site) return json({ error: "Website not found." }, 404);
    if (op === "site_link") {
      const u = await uc.findOne({ email: norm(body.email) });
      if (!u) return json({ error: "No account with that email. Create the user first." }, 404);
      if (u.disabled) return json({ error: `${u.email} is disabled. Enable it first.` }, 400);
      if (site.linked_user_id === String(u._id)) return json({ error: `${site.host} is already linked to ${u.email}.` }, 400);
      const p = await linkRuleProblem(u, [site]);
      if (p) return json({ error: p }, 409);
      await sc.updateOne({ _id: site._id }, { $set: { linked_user_id: String(u._id), linked_email: norm(u.email), linked_at: new Date(), linked_by: norm(me.email) } });
      await log(`${site.host} linked to ${u.email}${site.linked_email ? ` (was ${site.linked_email})` : ""}`);
      return json({ ok: true });
    }
    if (op === "site_unlink") {
      await sc.updateOne({ _id: site._id }, { $unset: { linked_user_id: "", linked_email: "", linked_at: "" }, $set: { unlinked_at: new Date(), unlinked_by: norm(me.email) } });
      await log(`${site.host} unlinked from ${site.linked_email || "nobody"}`);
      return json({ ok: true });
    }
    // Same meaning as "Disconnect" in the Plugin API keys panel: revoked, signing secret removed. The plugin
    // connects again with a valid key; the website's data stays.
    if (site.status !== "connected") return json({ error: `${site.host} is not connected.` }, 400);
    await revokeSites({ site_id: site.site_id }, "admin");
    await sc.updateOne({ _id: site._id }, { $set: { disconnected_at: new Date(), disconnected_by: `admin:${norm(me.email)}` } });
    await log(`${site.host} plugin connection stopped`);
    return json({ ok: true });
  }

  if (op === "activity_delete") {
    const ac = await activityCol();
    let r;
    if (Array.isArray(body.ids) && body.ids.length) r = await ac.deleteMany({ _id: { $in: body.ids.slice(0, 1000).map(oid).filter(Boolean) } });
    else if (body.before) r = await ac.deleteMany({ at: { $lt: new Date(body.before) } });
    else return json({ error: "Choose entries to delete." }, 400);
    await log(`${r.deletedCount} activity entries deleted`);
    return json({ ok: true, deleted: r.deletedCount });
  }
  return json({ error: "Unknown operation." }, 400);
}
