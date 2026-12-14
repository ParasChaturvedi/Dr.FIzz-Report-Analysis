// GET  /api/admin/plugin-keys  → every API key + the sites connected with it
// POST /api/admin/plugin-keys
//   { action: "create", client_name, websites[], amount, unit, client_email }
//                                                         → returns the key ONCE
//   { action: "extend", key_id, amount, unit }            → longer access period
//   { action: "revoke", key_id }                          → key + all its sites revoked
//   { action: "disconnect_site", site_id }                → one site revoked
//   { action: "update", key_id, client_name?, client_email?, websites?, expires_at? }
//   { action: "delete", key_id }                          → sites closed, key removed
//   { action: "unlink_site", site_id }                    → account link removed
//   { action: "dismiss_renewal", id }
//   { action: "set_cap", host, cost_cap_usd }             → DataForSEO monthly cap for a website
// Key admin only (PLUGIN_KEY_ADMINS). Every change is written to the activity log (admin console > Activity).
import { NextResponse } from "next/server";
import { DURATION_UNITS, MAX_KEY_WEBSITES, bareHost, createApiKey, extendApiKey, keyHosts, keyState, keysCol, publicKey, requireKeyAdmin } from "@/lib/plugin/apiKeys";
import { hostOf, normalizeSiteUrl, publicSite, revokeSites, sitesCol } from "@/lib/plugin/sites";
import { renewalsCol } from "@/lib/plugin/access";
import { getBudgets, setCap } from "@/lib/plugin/budget";
import { logActivity } from "@/lib/auth/users";
import { sameOrigin } from "@/lib/auth/adminUsers";

const escapeRe = (x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hostQuery = (h) => ({ $regex: `^(www\\.)?${escapeRe(bareHost(h))}$`, $options: "i" });

// Parse the websites list from the admin form. { websites } | { error }.
function parseWebsites(list) {
  const websites = [];
  for (const r of Array.isArray(list) ? list : [list]) {
    let raw = String(r || "").trim();
    if (!raw) continue;
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    const url = normalizeSiteUrl(raw);
    const host = url && hostOf(url);
    if (!host || !host.includes(".")) return { error: `"${String(r).slice(0, 80)}" is not a website address, e.g. example.com.` };
    if (websites.some((w) => bareHost(w.host) === bareHost(host))) return { error: `${bareHost(host)} is listed twice.` };
    websites.push({ url, host });
  }
  if (!websites.length) return { error: "Enter at least one website, e.g. example.com." };
  if (websites.length > MAX_KEY_WEBSITES) return { error: `At most ${MAX_KEY_WEBSITES} websites per key.` };
  return { websites };
}

// One website may be approved on only one active key at a time, otherwise a
// second client's key could take over a site already linked to the first.
// { error } | null.
async function hostConflict(websites, exceptKeyId = null) {
  const kc = await keysCol();
  const keys = await kc.find(exceptKeyId ? { key_id: { $ne: exceptKeyId } } : {}).limit(5000).toArray();
  for (const k of keys) {
    if (keyState(k) !== "active") continue;
    const hosts = keyHosts(k).map(bareHost);
    const hit = websites.find((w) => hosts.includes(bareHost(w.host)));
    if (hit) return { error: `${bareHost(hit.host)} is already approved on the active key for ${k.client_name || k.prefix}. Remove it there (or revoke that key) first.` };
  }
  return null;
}

// Disconnect the plugin on these sites and unlink their accounts.
async function closeSites(filter, by) {
  const sc = await sitesCol();
  const n = await revokeSites(filter, by);
  await sc.updateMany(filter, { $unset: { linked_user_id: "", linked_email: "", linked_at: "" } });
  return n;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

export async function GET(req) {
  const a = await requireKeyAdmin(req);
  if (a.error) return json({ error: a.error }, a.status);
  const kc = await keysCol();
  const sc = await sitesCol();
  if (!kc || !sc) return json({ error: "DB unavailable" }, 503);
  const keys = await kc.find({}).sort({ created_at: -1 }).limit(1000).toArray();
  const sites = await sc.find({ key_id: { $in: keys.map((k) => k.key_id) } }).sort({ connected_at: -1 }).toArray();
  const budgets = await getBudgets(sites.map((s) => s.host));
  const byKey = {};
  for (const s of sites) (byKey[s.key_id] ||= []).push({ ...publicSite(s), budget: budgets.get(bareHost(s.host || "")) || null });
  const out = keys.map((k) => {
    const list = byKey[k.key_id] || [];
    return { ...publicKey(k), connected: list.some((s) => s.status === "connected"), sites: list };
  });
  const rc = await renewalsCol();
  const renewals = rc ? await rc.find({ status: "open" }).sort({ created_at: -1 }).limit(200).toArray() : [];
  return json({
    renewals: renewals.map(({ _id, ...r }) => ({ id: String(_id), ...r })),
    keys: out,
    totals: {
      keys: out.length,
      active_keys: out.filter((k) => k.state === "active").length,
      expired_keys: out.filter((k) => k.state === "expired").length,
      connected_sites: out.filter((k) => k.connected).length,
    },
  });
}

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "This change must come from the DoctorFizz admin console." }, { status: 403 });
  const a = await requireKeyAdmin(req);
  if (a.error) return json({ error: a.error }, a.status);
  const body = await req.json().catch(() => ({}));
  // Audit trail: who changed which key, also after the key itself is deleted.
  const log = (detail) => logActivity({ userId: a.user._id, email: a.user.email, type: "admin", detail: `plugin_key_${body.action}: ${detail}`.slice(0, 300), path: "/admin/plugin-keys", ua: req.headers.get("user-agent") });
  const keyName = async (id) => { const k = await (await keysCol()).findOne({ key_id: String(id) }, { projection: { client_name: 1, prefix: 1 } }); return k ? `${k.client_name || "key"} (${k.prefix})` : String(id); };

  if (body.action === "create") {
    const clientName = String(body.client_name || "").trim();
    const pw = parseWebsites(Array.isArray(body.websites) ? body.websites : [body.website]);
    if (pw.error) return json({ error: pw.error }, 400);
    const websites = pw.websites;
    if (!clientName) return json({ error: "Enter the client name." }, 400);
    const clash = await hostConflict(websites);
    if (clash) return json(clash, 409);
    if (!DURATION_UNITS.includes(body.unit)) return json({ error: "Choose days, months or years." }, 400);
    try {
      const { key, record } = await createApiKey({
        clientName, clientEmail: body.client_email, websites,
        amount: body.amount, unit: body.unit, createdBy: a.user.email,
      });
      await log(`${record.client_name || clientName} (${record.prefix}) for ${websites.map((w) => bareHost(w.host)).join(", ")}, ${body.amount} ${body.unit}`);
      return json({ ok: true, key, record });
    } catch (e) {
      return json({ error: e.message || "Could not create the key." }, 400);
    }
  }

  if (body.action === "extend" && body.key_id) {
    const cur = await (await keysCol()).findOne({ key_id: String(body.key_id) });
    if (cur && keyState(cur) === "expired") {
      const clash = await hostConflict(keyHosts(cur).map((h) => ({ host: h })), cur.key_id);
      if (clash) return json(clash, 409);
    }
    try {
      const expires = await extendApiKey(String(body.key_id), body.amount, body.unit, a.user.email);
      if (!expires) return json({ error: "Key not found or revoked." }, 404);
      const rc = await renewalsCol();
      if (rc) await rc.updateMany({ key_id: String(body.key_id), status: "open" }, { $set: { status: "done", done_at: new Date(), done_by: a.user.email } });
      await log(`${await keyName(body.key_id)} extended by ${body.amount} ${body.unit}, until ${new Date(expires).toISOString().slice(0, 10)}`);
      return json({ ok: true, expires_at: expires });
    } catch (e) {
      return json({ error: e.message || "Could not extend the key." }, 400);
    }
  }

  if (body.action === "revoke" && body.key_id) {
    const kc = await keysCol();
    const r = await kc.updateOne(
      { key_id: String(body.key_id), status: "active" },
      { $set: { status: "revoked", revoked_at: new Date(), revoked_by: a.user.email } }
    );
    if (!r.matchedCount) return json({ error: "Key not found or already revoked." }, 404);
    const sites = await closeSites({ key_id: String(body.key_id) }, "admin");
    await log(`${await keyName(body.key_id)} revoked, ${sites} website(s) disconnected`);
    return json({ ok: true, sites_disconnected: sites });
  }

  if (body.action === "disconnect_site" && body.site_id) {
    const n = await revokeSites({ site_id: String(body.site_id) }, "admin");
    if (!n) return json({ error: "Site not found or already disconnected." }, 404);
    const site = await (await sitesCol()).findOne({ site_id: String(body.site_id) }, { projection: { host: 1 } });
    await log(`${site?.host || body.site_id} disconnected`);
    return json({ ok: true });
  }

  // Edit a key: client name/email, approved websites, access end date.
  if (body.action === "update" && body.key_id) {
    const kc = await keysCol();
    const doc = await kc.findOne({ key_id: String(body.key_id) });
    if (!doc) return json({ error: "Key not found." }, 404);
    const set = {};
    if (body.client_name !== undefined) {
      const n = String(body.client_name || "").trim();
      if (!n) return json({ error: "Enter the client name." }, 400);
      set.client_name = n.slice(0, 120);
    }
    if (body.client_email !== undefined) set.client_email = String(body.client_email || "").trim().toLowerCase().slice(0, 200) || null;
    if (body.expires_at !== undefined) {
      const d = new Date(body.expires_at);
      if (isNaN(d.getTime())) return json({ error: "Choose a valid end date." }, 400);
      set.expires_at = d;
    }
    let removed = [];
    if (body.websites !== undefined) {
      const pw = parseWebsites(body.websites);
      if (pw.error) return json({ error: pw.error }, 400);
      const clash = await hostConflict(pw.websites, doc.key_id);
      if (clash) return json(clash, 409);
      const next = pw.websites.map((w) => ({ url: w.url, host: bareHost(w.host) }));
      const before = (Array.isArray(doc.websites) && doc.websites.length ? doc.websites : [{ url: doc.website, host: doc.host }]).map((w) => w.host);
      removed = before.filter((h) => !next.some((w) => w.host === h));
      set.websites = next;
      set.website = next[0].url;
      set.host = next[0].host;
    }
    if (body.reactivate === true && doc.status !== "active") set.status = "active"; // sites must reconnect with the key
    if (!Object.keys(set).length) return json({ error: "Nothing to change." }, 400);
    // Becoming active again (reactivated or a new end date) must not clash with another active key.
    if (keyState({ ...doc, ...set }) === "active" && keyState(doc) !== "active" && body.websites === undefined) {
      const clash = await hostConflict(keyHosts(doc).map((h) => ({ host: h })), doc.key_id);
      if (clash) return json(clash, 409);
    }
    set.updated_at = new Date();
    set.updated_by = a.user.email;
    await kc.updateOne({ key_id: doc.key_id }, set.status ? { $set: set, $unset: { revoked_at: "", revoked_by: "" } } : { $set: set });
    let disconnected = 0;
    for (const h of removed) disconnected += await closeSites({ key_id: doc.key_id, host: hostQuery(h) }, "admin");
    if (set.expires_at && set.expires_at > new Date()) {
      const rc = await renewalsCol();
      if (rc) await rc.updateMany({ key_id: doc.key_id, status: "open" }, { $set: { status: "done", done_at: new Date(), done_by: a.user.email } });
    }
    await log(`${set.client_name || doc.client_name || "key"} (${doc.prefix}): ${Object.keys(set).filter((k) => !["updated_at", "updated_by", "website", "host"].includes(k)).join(", ")} changed${removed.length ? `, removed ${removed.join(", ")}` : ""}${disconnected ? `, ${disconnected} website(s) disconnected` : ""}`);
    return json({ ok: true, removed, sites_disconnected: disconnected });
  }

  if (body.action === "set_cap") {
    const r = await setCap(String(body.host || ""), body.cost_cap_usd, a.user.email);
    if (r.ok) await log(`${String(body.host || "")} monthly DataForSEO limit set to ${body.cost_cap_usd} USD`);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
  }

  // Delete a key for good: its sites are disconnected and unlinked first.
  if (body.action === "delete" && body.key_id) {
    const kc = await keysCol();
    const id = String(body.key_id);
    const name = await keyName(id);
    const n = await closeSites({ key_id: id }, "admin");
    const r = await kc.deleteOne({ key_id: id });
    if (!r.deletedCount) return json({ error: "Key not found." }, 404);
    const rc = await renewalsCol();
    if (rc) await rc.updateMany({ key_id: id, status: "open" }, { $set: { status: "closed", done_at: new Date(), done_by: a.user.email } });
    await log(`${name} deleted, ${n} website(s) disconnected`);
    return json({ ok: true, sites_disconnected: n });
  }

  if (body.action === "unlink_site" && body.site_id) {
    const sc = await sitesCol();
    const r = await sc.updateOne(
      { site_id: String(body.site_id) },
      { $unset: { linked_user_id: "", linked_email: "", linked_at: "" }, $set: { unlinked_at: new Date(), unlinked_by: a.user.email } }
    );
    if (!r.matchedCount) return json({ error: "Site not found." }, 404);
    const site = await sc.findOne({ site_id: String(body.site_id) }, { projection: { host: 1 } });
    await log(`${site?.host || body.site_id} unlinked from its account`);
    return json({ ok: true });
  }

  if (body.action === "dismiss_renewal" && body.id) {
    const rc = await renewalsCol();
    const { ObjectId } = await import("mongodb");
    let oid; try { oid = new ObjectId(String(body.id)); } catch { return json({ error: "Bad request." }, 400); }
    await rc.updateOne({ _id: oid }, { $set: { status: "dismissed", done_at: new Date(), done_by: a.user.email } });
    await log(`renewal request ${String(body.id)} dismissed`);
    return json({ ok: true });
  }

  return json({ error: "Unsupported request." }, 400);
}
