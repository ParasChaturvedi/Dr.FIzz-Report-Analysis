// src/lib/credits/plugin.js
// One paid plugin call (Content AI, Trends): verify the signature, hold the credits for the website's user, run the
// paid work inside the website's cost scope (so the real spend lands in the admin cost ledger and the Claude limit
// applies), then settle on success or release on failure. Answers are client safe: credits only, never dollars.
import { NextResponse } from "next/server";
import { authErrorBody, touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { withCostScope } from "@/lib/cost/context";
import { systemPullId } from "@/lib/cost/schema";
import { isClaudeCapError } from "@/lib/cost/claudeCap";
import { costUserForSite } from "@/lib/refresh/allowance";
import { balanceForSite, col, core, reserveForSite } from "@/lib/credits/index";

const noStore = { "cache-control": "no-store" };
export const pj = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

async function creditState(site) {
  const b = await balanceForSite(site).catch(() => null);
  return b ? { available: b.available } : null;
}

// run(site, body, { charge }) → { data } | { error, status? } | { data, free: true } (free: nothing paid, e.g. a cache hit)
// When `lazy` is true, run gets charge() and must call it before any paid request (so a cache hit costs nothing).
export async function paidPluginCall(req, action, run, { lazy = false } = {}) {
  const v = await verifySignedRequest(req);
  if (v.error) return pj(authErrorBody(v), v.status);
  const site = v.site;
  await touchSite(site.site_id);
  const body = v.body && typeof v.body === "object" ? v.body : {};
  let hold = null;
  const charge = async () => {
    if (hold) return hold;
    hold = await reserveForSite(site, action, { by: `wordpress:${String(body.by || "editor").slice(0, 80)}`, ttlMs: core.ROUTE_HOLD_TTL_MS });
    return hold;
  };
  if (!lazy) { const h = await charge(); if (!h.ok) return refusal(h, site); }
  const u = await costUserForSite(col, site).catch(() => null);
  const scope = { pull_id: systemPullId(site.host), product: "plugin", trigger: "system", user_id: u?.id || null, user_email: u?.email || null, site_id: site.site_id, host: site.host };
  let out;
  try { out = await withCostScope(scope, () => run(site, body, { charge, refuse: (h) => refusal(h, site) })); }
  catch (e) {
    if (hold?.hold_id) await core.release(col, hold.hold_id, { reason: `error: ${e?.message || e}` });
    if (isClaudeCapError(e)) return pj({ ok: false, error: "AI writing is paused for now. Try again later.", code: "AI_PAUSED" }, 503);
    return pj({ ok: false, error: "Something went wrong. Try again." }, 500);
  }
  if (out instanceof Response) { if (hold?.hold_id) await core.release(col, hold.hold_id, { reason: "refused" }); return out; }
  if (out?.error) {
    if (hold?.hold_id) await core.release(col, hold.hold_id, { reason: out.error });
    return pj({ ok: false, error: out.error, credits: await creditState(site) }, out.status || 502);
  }
  if (hold?.hold_id) await core.settle(col, hold.hold_id);
  return pj({ ok: true, ...out.data, credits_used: hold?.credits || 0, credits: await creditState(site) });
}

function refusal(h, site) {
  const notSet = h.code === "PRICE_NOT_SET";
  return creditState(site).then((c) => pj({ ok: false, code: notSet ? "PRICE_NOT_SET" : h.code === "UNCHECKED" ? "CREDITS_UNCHECKED" : "OUT_OF_CREDITS",
    error: notSet ? core.PRICE_NOT_SET : h.code === "UNCHECKED" ? core.UNCHECKED : core.OUT_OF_CREDITS, credits_needed: h.needed ?? null, credits: c },
  h.code === "UNCHECKED" ? 503 : 402));
}
