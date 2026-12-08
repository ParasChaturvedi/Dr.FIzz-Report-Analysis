// POST /api/engine/clarity-pull  { site_id }   header X-DFVE-Engine: <engine secret>
// The engine (VPS) asks for the daily Microsoft Clarity pull of one site (free API,
// at most 2 calls per project per day). The pull runs here because the Clarity
// token is stored encrypted with this app's key.
import { NextResponse } from "next/server";
import { engineSecretOk } from "@/lib/plugin/googleSite";
import { sitesCol } from "@/lib/plugin/sites";
import { getClarityConn, pullClarity } from "@/lib/plugin/claritySite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  if (!(await engineSecretOk(req.headers.get("x-dfve-engine")))) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const sc = await sitesCol();
  const site = sc ? await sc.findOne({ site_id: String(body.site_id || ""), status: "connected" }) : null;
  if (!site) return NextResponse.json({ error: "site not found" }, { status: 404 });
  const conn = await getClarityConn(site.site_id);
  if (!conn) return NextResponse.json({ ok: true, result: null, skipped: "Microsoft Clarity is not connected." });
  try {
    return NextResponse.json({ ok: true, result: await pullClarity(site, conn, "daily"), skipped: null });
  } catch (e) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 300) }, { status: 502 });
  }
}
