// POST /api/plugin/disconnect   (signed by the plugin)
// The site owner disconnected from inside WordPress: revoke the credentials.
import { NextResponse } from "next/server";
import { revokeSites, verifySignedRequest } from "@/lib/plugin/sites";
import { logActivity } from "@/lib/auth/users";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req, { allowExpired: true });
  if (v.error) return NextResponse.json({ ok: false, error: v.error, code: v.code || null }, { status: v.status });
  const why = v.body?.reason === "deactivated" ? "plugin_deactivated" : "plugin";
  await revokeSites({ site_id: v.site.site_id }, why);
  await logActivity({ userId: v.site.linked_user_id || null, email: v.site.linked_email || null, type: "plugin", path: "/plugin/disconnect",
    detail: `${v.site.host} ${why === "plugin_deactivated" ? "deactivated the plugin" : "disconnected the plugin"} in WordPress` });
  return NextResponse.json({ ok: true });
}
