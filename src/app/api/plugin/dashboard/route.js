// POST /api/plugin/dashboard   (signed by the plugin)
// Everything the WordPress dashboard shows, for this site only.
import { NextResponse } from "next/server";
import { touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { keysCol } from "@/lib/plugin/apiKeys";
import { buildDashboard } from "@/lib/plugin/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json({ ok: false, error: v.error, code: v.code || null }, { status: v.status });
  const kc = await keysCol();
  const key = kc && v.site.key_id ? await kc.findOne({ key_id: v.site.key_id }) : null;
  await touchSite(v.site.site_id);
  const { limits, ...data } = await buildDashboard(v.site, key); // cost figures are for the DoctorFizz admin only
  void limits;
  return NextResponse.json({ ok: true, data }, { headers: { "cache-control": "no-store" } });
}
