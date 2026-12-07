// POST /api/plugin/heartbeat   (signed by the plugin)
// The plugin reports its environment on connect and once a day.
import { NextResponse } from "next/server";
import { sanitizeMeta, touchSite, verifySignedRequest } from "@/lib/plugin/sites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json({ ok: false, error: v.error, code: v.code || null }, { status: v.status });
  await touchSite(v.site.site_id, { meta: sanitizeMeta(v.body.meta || {}) });
  return NextResponse.json({ ok: true, site_id: v.site.site_id, server_time: Math.floor(Date.now() / 1000), expires_at: v.key?.expires_at || null });
}
