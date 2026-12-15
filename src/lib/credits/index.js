// src/lib/credits/index.js
// App wiring for client credits (logic in core.js). Every paid route goes through withCredits (report tool, session
// user) or chargeSite (plugin, the website's linked user). Credits are checked BEFORE the internal Claude and
// DataForSEO caps, which stay as a platform guard. Shadow mode until CREDITS_ENFORCE=1.
import { NextResponse } from "next/server";
import { getCollection } from "@/lib/cache/mongo";
import { optionalUser } from "@/lib/auth/requireUser";
import { rankOf } from "@/lib/auth/adminUsers";
import { costUserForSite } from "@/lib/refresh/allowance";
import * as core from "@/lib/credits/core";

export const col = (name) => getCollection(name);
export { core };
const noStore = { "cache-control": "no-store" };

// Admins (role admin or key admin) run paid actions free unless CREDITS_CHARGE_ADMINS=1.
export const chargesUser = (user) => !!user && (rankOf(user) < 1 || process.env.CREDITS_CHARGE_ADMINS === "1");

// The client safe refusal body. status 402. No dollar amounts.
export function creditRefusal(r) {
  const notSet = r.code === "PRICE_NOT_SET";
  return NextResponse.json({ ok: false, error: notSet ? core.PRICE_NOT_SET : r.code === "UNCHECKED" ? core.UNCHECKED : core.OUT_OF_CREDITS,
    code: notSet ? "PRICE_NOT_SET" : r.code === "UNCHECKED" ? "CREDITS_UNCHECKED" : "OUT_OF_CREDITS", credits_needed: r.needed ?? null },
  { status: r.code === "UNCHECKED" ? 503 : 402, headers: noStore });
}

// Wrap a Next route handler. qty(body) → how many units (default 1). The hold is settled when the handler answers
// below 400 and released otherwise (or when it throws). Streams are settled when the response starts.
// settleQty(json) (optional): the units really used, read from the JSON answer (e.g. prompts run; 0 for a cached
// answer). The charge is the held credits scaled down to that, never up.
export function withCredits(action, handler, { qty = null, settleQty = null } = {}) {
  if (!core.actionOf(action)) throw new Error(`withCredits: unknown action ${action}`);
  return async function credited(req, ctx) {
    const f = await optionalUser(req).catch(() => null);
    const user = f?.user || null;
    // Paid actions need a session: an anonymous caller is refused before any paid call or hold.
    if (!user) return NextResponse.json({ ok: false, error: "Please log in first." }, { status: 401, headers: noStore });
    if (!chargesUser(user)) return handler(req, ctx);
    let n = 1;
    if (qty) { try { n = Math.max(1, Number(await qty(await req.clone().json().catch(() => ({})))) || 1); } catch { n = 1; } }
    const r = await core.reserve(col, { userId: user ? String(user._id) : null, action, qty: n, by: user?.email ? `app:${String(user.email).toLowerCase()}` : "app:anonymous" });
    if (!r.ok) return creditRefusal(r);
    let res;
    try { res = await handler(req, ctx); }
    catch (e) { await core.release(col, r.hold_id, { reason: `error: ${e?.message || e}` }).catch(() => {}); throw e; }
    if (r.hold_id) {
      if (res && typeof res.status === "number" && res.status < 400) {
        let credits = null;
        if (settleQty) {
          try { const used = Number(await settleQty(await res.clone().json())); if (Number.isFinite(used)) credits = Math.ceil((r.credits / n) * Math.max(0, Math.min(n, used))); } catch {}
        }
        await core.settle(col, r.hold_id, { credits }).catch(() => {});
      }
      else await core.release(col, r.hold_id, { reason: `status ${res?.status}` }).catch(() => {});
    }
    return res;
  };
}

// Plugin side: reserve for a website's linked user. isAdmin runs are free by default (CREDITS_CHARGE_ADMINS=1 charges).
export async function reserveForSite(site, action, { qty = 1, isAdmin = false, by = null, ttlMs = core.HOLD_TTL_MS } = {}) {
  if (isAdmin && process.env.CREDITS_CHARGE_ADMINS !== "1") return { ok: true, free: true, hold_id: null, credits: 0 };
  const u = await costUserForSite(col, site).catch(() => null);
  return core.reserve(col, { userId: u?.id || null, action, qty, siteId: site?.site_id || null, host: site?.host || null, by, ttlMs });
}

export async function balanceForSite(site) {
  const u = await costUserForSite(col, site).catch(() => null);
  return u?.id ? core.balance(col, u.id) : null;
}

// Client view: { balance, prices, enforcing } for a user id (never dollar amounts).
export async function clientCredits(userId) {
  const [b, prices] = await Promise.all([userId ? core.balance(col, userId) : null, core.clientPrices(col)]);
  return { enforcing: core.enforcing(), balance: b ? { available: b.available, allowance_left: b.allowance_left, topup_left: b.topup_left, held: b.held, month: b.month } : null,
    prices, out_of_credits: !!b && b.available <= 0, out_message: core.OUT_OF_CREDITS, not_set_message: core.PRICE_NOT_SET };
}
