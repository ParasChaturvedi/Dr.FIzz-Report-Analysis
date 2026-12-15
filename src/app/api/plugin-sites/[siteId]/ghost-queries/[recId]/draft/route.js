// POST /api/plugin-sites/:siteId/ghost-queries/:recId/draft   (logged-in owner or key admin)
// 202 { ok, job_id } when the draft is queued for writing; 200 { ok, change_id, post_id, url, post_status: "draft" } when the
// written draft is created in WordPress as a DRAFT; 409 when a draft already exists.
// Approval = the person pressing the button. Logged in ve_changes.
import { NextResponse } from "next/server";
import { ghostAccess, ghostDraft } from "@/lib/plugin/ghostQueries";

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
  const r = await ghostDraft(a.site, recId, { by: a.by, via: "app" });
  return NextResponse.json(r.body, { status: r.status, headers: noStore });
}
