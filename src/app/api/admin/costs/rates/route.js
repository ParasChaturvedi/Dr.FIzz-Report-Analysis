// GET  /api/admin/costs/rates   (admins) VPS per month, Moz per row, proxy per GB (null = unknown, never invented)
// POST /api/admin/costs/rates   (KEY ADMIN, same origin) { key, value }  value null clears it; audited
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { rankOf, sameOrigin } from "@/lib/auth/adminUsers";
import { getCollection } from "@/lib/cache/mongo";
import { RATE_KEYS, getRates, setRate } from "@/lib/cost/rates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });
const col = (n) => getCollection(n);

export async function GET(req) {
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  return json({ ok: true, can_edit: rankOf(a.user) >= 2, keys: RATE_KEYS, rates: await getRates(col) });
}

export async function POST(req) {
  if (!sameOrigin(req)) return json({ error: "This change must come from the DoctorFizz admin console." }, 403);
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  if (rankOf(a.user) < 2) return json({ error: "Only a key admin can change cost rates." }, 403);
  const body = await req.json().catch(() => ({}));
  const r = await setRate(col, { key: String(body.key || ""), value: body.value ?? null, by: `app:${String(a.user.email || "").toLowerCase()}` });
  return r.error ? json(r, 400) : json(r);
}
