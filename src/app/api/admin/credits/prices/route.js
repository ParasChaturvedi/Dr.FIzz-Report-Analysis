// GET  /api/admin/credits/prices   (admins) every paid action: credits (null = "Pricing not set", blocked), the live
//                                  average real cost (DataForSEO + Claude + Moz + proxy + VPS share) and a suggested price
// POST /api/admin/credits/prices   (KEY ADMIN, same origin) { action, credits }  credits: whole number, or null to block
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { rankOf, sameOrigin } from "@/lib/auth/adminUsers";
import { col, core } from "@/lib/credits/index";
import { priceTable } from "@/lib/credits/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

export async function GET(req) {
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  return json({ ok: true, usd_per_credit: core.USD_PER_CREDIT, margin: core.SUGGESTED_MARGIN, can_edit: rankOf(a.user) >= 2, prices: await priceTable(col) });
}

export async function POST(req) {
  if (!sameOrigin(req)) return json({ error: "This change must come from the DoctorFizz admin console." }, 403);
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  if (rankOf(a.user) < 2) return json({ error: "Only a key admin can change credit prices." }, 403);
  const body = await req.json().catch(() => ({}));
  const r = await core.setPrice(col, { action: String(body.action || ""), credits: body.credits ?? null, by: `app:${String(a.user.email || "").toLowerCase()}` });
  return r.error ? json(r, 400) : json(r);
}
