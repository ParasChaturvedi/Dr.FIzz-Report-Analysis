// POST /api/plugin/dashboard   (signed by the plugin)
// Everything the WordPress dashboard shows, for this site only.
// data.refresh: the data refresh state as the client sees it (can_refresh,
// next_allowed_at, blocked_reason, running, label, data_from; never the cadence
// or a cost). Press it with POST /api/plugin/refresh.
import { NextResponse } from "next/server";
import { authErrorBody, touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { keysCol } from "@/lib/plugin/apiKeys";
import { buildDashboard } from "@/lib/plugin/dashboard";
import { refreshState } from "@/lib/plugin/refreshPolicy";
import { costUserForSite } from "@/lib/refresh/allowance";
import { clientCredits, col as creditCol } from "@/lib/credits/index";
import { clientDashboard } from "@/lib/cost/clientSafe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const kc = await keysCol();
  const key = kc && v.site.key_id ? await kc.findOne({ key_id: v.site.key_id }) : null;
  await touchSite(v.site.site_id);
  // REF-05/06: the client view only. No cost limits, no job cost or estimate, no money notes, no refresh cadence:
  // data.refresh is { data_from, label, can_refresh, next_allowed_at, next_auto_at, blocked_reason, running }.
  const data = clientDashboard(await buildDashboard(v.site, key));
  data.refresh = clientDashboard({ refresh: await refreshState(v.site, false).catch(() => null) }).refresh;
  // client credits (2026-12-15): balance and per action credits for the chip and "Uses N credits" labels (no dollars)
  try { const u = await costUserForSite(creditCol, v.site); data.credits = await clientCredits(u?.id || null); } catch { data.credits = null; }
  return NextResponse.json({ ok: true, data }, { headers: { "cache-control": "no-store" } });
}
