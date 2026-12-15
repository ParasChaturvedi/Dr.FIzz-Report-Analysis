// POST /api/plugin/ghost-queries/action   (signed by the plugin)
// The WordPress owner pressed a button on the plugin's Ghost queries screen (capability checked by the plugin).
// Body { rec_id, action: "draft" | "link" | "dismiss" | "event", reason?, kind?, post_id?, url?, change_id?, event_id? }
//   draft    no draft text yet: 202 { ok, job_id }; text ready: 200 { ok, create: { rec_id, change_id, title, slug, content_html,
//            excerpt, post_status: "draft", post_type: "page" } } for the plugin to create as a DRAFT (it then sends event ghost_page_created)
//   link     200 { ok, change_id, change: { field: "internal_link", url, value: { anchor, url, rec_id } } } applied by the plugin
//            with its internal_link apply (exact rollback); 409 { reason: "not_live" } until the new page is published
//   dismiss  200 { ok }
//   event    a ghost_* change log event (same as POST /api/plugin/changes with kind ghost_*)
import { NextResponse } from "next/server";
import { authErrorBody, verifySignedRequest } from "@/lib/plugin/sites";
import { ghostDismiss, ghostDraft, ghostEvent, ghostLink } from "@/lib/plugin/ghostQueries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const b = v.body || {};
  const by = typeof b.by === "string" && b.by ? `wp:${b.by.slice(0, 120)}` : "wp:owner";
  let r;
  if (b.action === "draft") r = await ghostDraft(v.site, b.rec_id, { by, via: "plugin" });
  else if (b.action === "link") r = await ghostLink(v.site, b.rec_id, { by, via: "plugin" });
  else if (b.action === "dismiss") r = await ghostDismiss(v.site, b.rec_id, { by, reason: b.reason });
  else if (b.action === "event") r = await ghostEvent(v.site, { ...b, by });
  else r = { status: 400, body: { ok: false, error: "bad action" } };
  return NextResponse.json(r.body, { status: r.status, headers: noStore });
}
