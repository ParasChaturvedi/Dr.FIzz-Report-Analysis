// POST /api/engine/bing-pull  { site_id }   header X-DFVE-Engine: <engine secret>
// The engine (VPS) runs the bing_pull job a person queued from the Sites page (B9-01) and asks this server
// for the Bing Webmaster pull of one site. Same auth as /api/engine/google-pull (the shared engine secret).
import { NextResponse } from "next/server";
import { engineSecretOk } from "@/lib/plugin/googleSite";
import { sitesCol } from "@/lib/plugin/sites";
import { getBingConn, pullBing } from "@/lib/plugin/bingSite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req) {
  if (!(await engineSecretOk(req.headers.get("x-dfve-engine")))) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const sc = await sitesCol();
  const site = sc ? await sc.findOne({ site_id: String(body.site_id || ""), status: "connected" }) : null;
  if (!site) return NextResponse.json({ error: "site not found" }, { status: 404 });
  const bconn = await getBingConn(site.site_id);
  if (!bconn) return NextResponse.json({ ok: true, result: {}, skipped: "Bing Webmaster is not connected." });
  try {
    return NextResponse.json({ ok: true, result: { bing: await pullBing(site, bconn) }, skipped: null });
  } catch (e) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 300) }, { status: 502 });
  }
}
