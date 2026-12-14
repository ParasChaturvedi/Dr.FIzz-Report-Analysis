// POST /api/plugin/connect/key   (server-to-server, called by the plugin)
// Body: { api_key, site, verify_code, meta }
// Connects a WordPress site with an admin-issued API key. The key must be
// active, inside its access period and issued for this website, and the plugin
// must prove it runs on that site (verify callback) before site_id + secret are
// issued (returned only here).
// A failed ownership callback answers 422 { ok: false, error, code, help }: code
// says why (redirect, rest_blocked, timeout, dns, http_status, code_mismatch,
// private, network) and help is the text to show the person connecting.
import { NextResponse } from "next/server";
import { bareHost, findKey, keyHosts, keyState, markKeyUsed } from "@/lib/plugin/apiKeys";
import { hostOf, issueSiteCredentials, normalizeSiteUrl, VERIFY_HELP, verifyPluginHoldsCode } from "@/lib/plugin/sites";
import { enqueueFirstPull } from "@/lib/plugin/refreshPolicy";
import { logActivity } from "@/lib/auth/users";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const fail = (error, status = 400, extra = {}) => NextResponse.json({ ok: false, error, ...extra }, { status, headers: { "cache-control": "no-store" } });

export async function POST(req) {
  const body = await req.json().catch(() => ({}));
  const apiKey = String(body.api_key || "").trim();
  const code = String(body.verify_code || "");
  const siteUrl = normalizeSiteUrl(body.site);
  if (!apiKey || !siteUrl) return fail("An API key and the site address are required.");
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(code)) return fail("Bad verify code. Update the plugin and try again.");

  const key = await findKey(apiKey);
  const state = keyState(key);
  if (state === "unknown") return fail("This API key is not valid. Ask your DoctorFizz admin for a key.", 401);
  if (state === "revoked") return fail("This API key has been revoked. Ask your DoctorFizz admin for a new key.", 401);
  if (state === "expired") {
    const d = new Date(key.expires_at).toISOString().slice(0, 10);
    return fail(`This API key's access ended on ${d}. Ask your DoctorFizz admin to extend it.`, 403);
  }

  const host = hostOf(siteUrl);
  const approved = keyHosts(key);
  if (!approved.includes(bareHost(host))) {
    return fail(`This API key is not approved for ${bareHost(host)} (approved: ${approved.join(", ")}). Ask your DoctorFizz admin to add this website.`, 403);
  }

  const verified = await verifyPluginHoldsCode(siteUrl, code);
  if (!verified.ok) {
    // code: redirect | rest_blocked | timeout | dns | http_status | code_mismatch | private | network (QA CONN-13).
    const help = VERIFY_HELP[verified.code] || VERIFY_HELP.network;
    return fail(`DoctorFizz could not confirm the plugin on ${host} (${verified.error}). ${help}`, 422, { code: verified.code || "network", help });
  }

  const { site_id, secret } = await issueSiteCredentials({ keyId: key.key_id, siteUrl, meta: body.meta || {} });
  await markKeyUsed(key.key_id);
  // First full analysis starts on its own (the engine also catches any site it missed). It waits for the
  // plugin's page list (inventory) first, so its recs get a post id and 1-click apply (QA CONN-06): while
  // none has arrived the engine queues it again 10 minutes later, at most 6 times (engine/dfve/analyze.py).
  try { await enqueueFirstPull({ site_id, host: bareHost(host) }, { by: "plugin_connect", reason: "first", payload: { wait_for_inventory: true } }); } catch {} // REF-06: first_pull cost pull
  await logActivity({ userId: null, email: null, type: "plugin", path: "/plugin/connect", ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null,
    detail: `${bareHost(host)} connected the plugin (key ${key.prefix}, client ${key.client_name || "unnamed"}, WordPress ${body.meta?.wp_version || "?"}, plugin ${body.meta?.plugin_version || "?"})`.slice(0, 300) });
  return NextResponse.json(
    { ok: true, site_id, secret, site_url: siteUrl, key_prefix: key.prefix, expires_at: key.expires_at },
    { headers: { "cache-control": "no-store" } }
  );
}
