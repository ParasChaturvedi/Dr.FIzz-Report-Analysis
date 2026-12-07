// GET  /api/admin/plugin-keys  → every API key + the sites connected with it
// POST /api/admin/plugin-keys
//   { action: "create", client_name, website, amount, unit, client_email }
//                                                         → returns the key ONCE
//   { action: "extend", key_id, amount, unit }            → longer access period
//   { action: "revoke", key_id }                          → key + all its sites revoked
//   { action: "disconnect_site", site_id }                → one site revoked
// Key admin only (PLUGIN_KEY_ADMINS).
import { NextResponse } from "next/server";
import { DURATION_UNITS, createApiKey, extendApiKey, keysCol, publicKey, requireKeyAdmin } from "@/lib/plugin/apiKeys";
import { hostOf, normalizeSiteUrl, publicSite, revokeSites, sitesCol } from "@/lib/plugin/sites";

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
  const byKey = {};
  for (const s of sites) (byKey[s.key_id] ||= []).push(publicSite(s));
  const out = keys.map((k) => {
    const list = byKey[k.key_id] || [];
    return { ...publicKey(k), connected: list.some((s) => s.status === "connected"), sites: list };
  });
  return json({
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
  const a = await requireKeyAdmin(req);
  if (a.error) return json({ error: a.error }, a.status);
  const body = await req.json().catch(() => ({}));

  if (body.action === "create") {
    const clientName = String(body.client_name || "").trim();
    let raw = String(body.website || "").trim();
    if (raw && !/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    const website = normalizeSiteUrl(raw);
    const host = website && hostOf(website);
    if (!clientName) return json({ error: "Enter the client name." }, 400);
    if (!host || !host.includes(".")) return json({ error: "Enter the client's website, e.g. example.com." }, 400);
    if (!DURATION_UNITS.includes(body.unit)) return json({ error: "Choose days, months or years." }, 400);
    try {
      const { key, record } = await createApiKey({
        clientName, clientEmail: body.client_email, website, host,
        amount: body.amount, unit: body.unit, createdBy: a.user.email,
      });
      return json({ ok: true, key, record });
    } catch (e) {
      return json({ error: e.message || "Could not create the key." }, 400);
    }
  }

  if (body.action === "extend" && body.key_id) {
    try {
      const expires = await extendApiKey(String(body.key_id), body.amount, body.unit, a.user.email);
      if (!expires) return json({ error: "Key not found or revoked." }, 404);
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
    const sites = await revokeSites({ key_id: String(body.key_id) }, "admin");
    return json({ ok: true, sites_disconnected: sites });
  }

  if (body.action === "disconnect_site" && body.site_id) {
    const n = await revokeSites({ site_id: String(body.site_id) }, "admin");
    if (!n) return json({ error: "Site not found or already disconnected." }, 404);
    return json({ ok: true });
  }

  return json({ error: "Unsupported request." }, 400);
}
