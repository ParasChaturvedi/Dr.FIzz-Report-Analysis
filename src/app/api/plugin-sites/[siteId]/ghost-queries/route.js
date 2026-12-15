// GET /api/plugin-sites/:siteId/ghost-queries   (logged-in owner or key admin)
// Ghost queries: searches Google shows the site for past page 2 where the page it picked is not about
// the search (engine family ghost_query). Contract: docs/visibility-engine/GHOST-QUERY-DESIGN.md section 4.
// 200 { ok, state: ok|not_connected|needs_pull|too_little_data, note, window_days, country, snapshot_at, items[] }
import { NextResponse } from "next/server";
import { ghostAccess, loadGhostView } from "@/lib/plugin/ghostQueries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req, { params }) {
  const { siteId } = await params;
  const a = await ghostAccess(req, siteId);
  if (a.error) return NextResponse.json({ ok: false, error: a.error }, { status: a.status, headers: noStore });
  const view = await loadGhostView(a.site);
  return NextResponse.json(view, { headers: noStore });
}
