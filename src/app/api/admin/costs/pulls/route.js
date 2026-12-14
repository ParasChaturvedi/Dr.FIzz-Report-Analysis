// GET /api/admin/costs/pulls   (DoctorFizz admins only, REF-06)
//   ?user_id=&site_id=&host=&product=plugin|report&trigger=&month=YYYY-MM (IST)&page=&limit=
//     → { ok, pulls: [{ id, at_ist, user_email, host, product, trigger, total_usd, unknown_cost_events, ... }], total }
//   ?id=<pull id>  → { ok, pull, parts: [{ part, label, usd, unknown, inexact, events: [...] }] }
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { listPulls, pullDetail } from "@/lib/cost/adminLedger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const sp = new URL(req.url).searchParams;
  if (sp.get("id")) {
    const d = await pullDetail(sp.get("id"));
    if (!d) return NextResponse.json({ error: "Database unavailable." }, { status: 503, headers: noStore });
    if (!d.pull) return NextResponse.json({ error: "Pull not found." }, { status: 404, headers: noStore });
    return NextResponse.json({ ok: true, ...d }, { headers: noStore });
  }
  const r = await listPulls(sp);
  if (!r) return NextResponse.json({ error: "Database unavailable." }, { status: 503, headers: noStore });
  return NextResponse.json({ ok: true, ...r }, { headers: noStore });
}
