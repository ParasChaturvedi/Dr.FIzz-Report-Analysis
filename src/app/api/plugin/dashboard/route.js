// POST /api/plugin/dashboard   (signed by the plugin)
// Everything the WordPress dashboard shows, for this site only.
// data.refresh: the data refresh allowance as the client sees it (refreshState
// with isAdmin false: allowance, can_refresh, next_allowed_at, blocked_reason,
// running, label; never costs). Press it with POST /api/plugin/refresh.
import { NextResponse } from "next/server";
import { authErrorBody, touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { keysCol } from "@/lib/plugin/apiKeys";
import { buildDashboard } from "@/lib/plugin/dashboard";
import { refreshState } from "@/lib/plugin/refreshPolicy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const kc = await keysCol();
  const key = kc && v.site.key_id ? await kc.findOne({ key_id: v.site.key_id }) : null;
  await touchSite(v.site.site_id);
  const { limits, ...data } = await buildDashboard(v.site, key); // cost figures are for the DoctorFizz admin only
  void limits;
  // Data refresh allowance, client view (REF-04): no cost figures. null when it could not be read.
  data.refresh = await refreshState(v.site, false).catch(() => null);
  return NextResponse.json({ ok: true, data }, { headers: { "cache-control": "no-store" } });
}
