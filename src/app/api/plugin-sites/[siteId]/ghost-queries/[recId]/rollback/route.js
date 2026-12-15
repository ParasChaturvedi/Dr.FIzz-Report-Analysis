// POST /api/plugin-sites/:siteId/ghost-queries/:recId/rollback   (logged-in owner or key admin)
// Body { change_id }. Link: exact restore by the plugin. Draft page: moved to trash (refused once published). 200 { ok }.
// Approval = the person pressing the button. Logged in ve_changes.
import { NextResponse } from "next/server";
import { ghostAccess, ghostRollback } from "@/lib/plugin/ghostQueries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const noStore = { "cache-control": "no-store" };

export async function POST(req, { params }) {
  const { siteId, recId } = await params;
  const a = await ghostAccess(req, siteId, { write: true });
  if (a.error) return NextResponse.json({ ok: false, error: a.error }, { status: a.status, headers: noStore });
  const b = await req.json().catch(() => ({}));
  void b;
  const r = await ghostRollback(a.site, recId, String(b.change_id || ""), { by: a.by });
  return NextResponse.json(r.body, { status: r.status, headers: noStore });
}
