// POST /api/engine/google-pull  { site_id }   header X-DFVE-Engine: <engine secret>
// The engine (VPS) asks for the weekly Search Console + GA4 pull of one site.
// The pull runs here because this server holds the Google client secret.
import { NextResponse } from "next/server";
import { engineSecretOk, getGoogleConn, pullGoogle } from "@/lib/plugin/googleSite";
import { sitesCol } from "@/lib/plugin/sites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req) {
  if (!(await engineSecretOk(req.headers.get("x-dfve-engine")))) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const sc = await sitesCol();
  const site = sc ? await sc.findOne({ site_id: String(body.site_id || ""), status: "connected" }) : null;
  if (!site) return NextResponse.json({ error: "site not found" }, { status: 404 });
  const conn = await getGoogleConn(site.site_id);
  if (!conn || conn.status !== "connected") return NextResponse.json({ ok: true, skipped: "Google is not connected for this site." });
  try {
    return NextResponse.json({ ok: true, result: await pullGoogle(site, conn) });
  } catch (e) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 300) }, { status: 502 });
  }
}
