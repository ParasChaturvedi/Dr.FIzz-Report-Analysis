// POST /api/plugin/disconnect   (signed by the plugin)
// The site owner disconnected from inside WordPress: revoke the credentials.
import { NextResponse } from "next/server";
import { revokeSites, verifySignedRequest } from "@/lib/plugin/sites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req, { allowExpired: true });
  if (v.error) return NextResponse.json({ ok: false, error: v.error, code: v.code || null }, { status: v.status });
  await revokeSites({ site_id: v.site.site_id }, v.body?.reason === "deactivated" ? "plugin_deactivated" : "plugin");
  return NextResponse.json({ ok: true });
}
