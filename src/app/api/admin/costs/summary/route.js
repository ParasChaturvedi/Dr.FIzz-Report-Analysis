// GET /api/admin/costs/summary?month=YYYY-MM (IST)&user_id=&site_id=&host=&product=&trigger=   (admins only, REF-06)
//   → { ok, month, total_usd, unknown_cost_events, pulls, by_product[], by_user[], by_site[] }
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { monthSummary } from "@/lib/cost/adminLedger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const r = await monthSummary(new URL(req.url).searchParams);
  if (!r) return NextResponse.json({ error: "Database unavailable." }, { status: 503, headers: noStore });
  return NextResponse.json({ ok: true, ...r }, { headers: noStore });
}
