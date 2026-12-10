// POST /api/engine/google-pull  { site_id, only? }   header X-DFVE-Engine: <engine secret>
// The engine (VPS) asks for the weekly Search Console + GA4 (+ Tag Manager, Bing Webmaster) pull of one site.
// The pull runs here because this server holds the Google client secret.
// only: "google" = Search Console, GA4 and Tag Manager without Bing (the google_pull job a person queued, B9-01;
// the bing_pull job calls /api/engine/bing-pull).
import { NextResponse } from "next/server";
import { engineSecretOk, getGoogleConn, gtmScopeEnabled, pullGoogle } from "@/lib/plugin/googleSite";
import { sitesCol } from "@/lib/plugin/sites";
import { getBingConn, pullBing } from "@/lib/plugin/bingSite";
import { gtmState, pullGtm } from "@/lib/plugin/gtmSite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req) {
  if (!(await engineSecretOk(req.headers.get("x-dfve-engine")))) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const sc = await sitesCol();
  const site = sc ? await sc.findOne({ site_id: String(body.site_id || ""), status: "connected" }) : null;
  if (!site) return NextResponse.json({ error: "site not found" }, { status: 404 });
  const onlyGoogle = body.only === "google";
  const conn = await getGoogleConn(site.site_id);
  const bconn = onlyGoogle ? null : await getBingConn(site.site_id);
  const result = {};
  const skipped = [];
  try {
    if (conn?.status === "connected") Object.assign(result, await pullGoogle(site, conn)); else skipped.push("Google is not connected for this site.");
    // Tag Manager (read only, free): only with a chosen container; needs no Search Console or GA4 property.
    if (conn && gtmState(conn) === "connected") {
      try { result.gtm = await pullGtm(site, conn); } catch (e) { result.gtm = { status: "error", error: String(e?.message || e).slice(0, 200) }; }
    } else if (conn) skipped.push(gtmState(conn) !== "needs_reconnect" ? "No Tag Manager container chosen."
      : gtmScopeEnabled() ? "Tag Manager needs Google to be connected again." : "Tag Manager reading is not switched on.");
    if (bconn) result.bing = await pullBing(site, bconn); else if (!onlyGoogle) skipped.push("Bing Webmaster is not connected.");
    return NextResponse.json({ ok: true, result, skipped: skipped.join(" ") || null });
  } catch (e) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 300) }, { status: 502 });
  }
}
