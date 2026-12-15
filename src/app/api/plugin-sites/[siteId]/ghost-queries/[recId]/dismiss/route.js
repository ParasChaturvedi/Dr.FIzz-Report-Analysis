// POST /api/plugin-sites/:siteId/ghost-queries/:recId/dismiss   (logged-in owner or key admin)
// Body { reason? }. 200 { ok }.
// Approval = the person pressing the button. Logged in ve_changes.
import { NextResponse } from "next/server";
import { ghostAccess, ghostDismiss } from "@/lib/plugin/ghostQueries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const noStore = { "cache-control": "no-store" };

export async function POST(req, { params }) {
  const { siteId, recId } = await params;
  const a = await ghostAccess(req, siteId, { write: false });
  if (a.error) return NextResponse.json({ ok: false, error: a.error }, { status: a.status, headers: noStore });
  const b = await req.json().catch(() => ({}));
  void b;
  const r = await ghostDismiss(a.site, recId, { by: a.by, reason: b.reason });
  return NextResponse.json(r.body, { status: r.status, headers: noStore });
}
