// GET /api/plugin-sites/report-pdf?site_id=...  (logged-in user)
// Recommendations + weekly report as a PDF (spec 5.13). Same access rules as
// GET /api/plugin-sites/:siteId: linked account or key admin; a non-admin needs
// an active key and a connected plugin. Built from the same dashboard payload,
// so the PDF never shows anything the My Website page does not. Cost figures
// (limits) are left out for everyone.
import { NextResponse } from "next/server";
import { getVisibleSite, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { isKeyAdmin, keyState } from "@/lib/plugin/apiKeys";
import { buildDashboard } from "@/lib/plugin/dashboard";
import { buildReportPdf } from "@/lib/plugin/reportPdf";
import { logActivity } from "@/lib/auth/users";
import { clientDashboard } from "@/lib/cost/clientSafe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const noStore = { "cache-control": "no-store" };
const json = (d, status) => NextResponse.json(d, { status, headers: noStore });

export async function GET(req) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);
  const siteId = new URL(req.url).searchParams.get("site_id") || "";
  const found = await getVisibleSite(user, siteId);
  if (!found) return json({ error: "Website not found." }, 404);
  const admin = isKeyAdmin(user);
  if (keyState(found.key) !== "active" && !admin) return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
  if (!siteLiveness(found.site).live && !admin) return json({ error: "The plugin on this website is not connected." }, 409);

  let pdf;
  try {
    // REF-05/06: the PDF is a client deliverable for everyone: the client view (no job cost, estimate or money note).
    pdf = buildReportPdf(clientDashboard(await buildDashboard(found.site, found.key)));
  } catch (e) {
    console.error("[report-pdf]", e?.message || e);
    return json({ error: "Could not build the PDF. Try again in a minute." }, 500);
  }
  const host = String(found.site.host || "website").replace(/[^a-z0-9.-]/gi, "_");
  try {
    await logActivity({ userId: user._id, email: user.email, type: "website", path: "/my-website",
      detail: `downloaded the PDF report ${found.site.host || ""}`.slice(0, 300),
      ua: req.headers.get("user-agent"), ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null });
  } catch {}
  return new NextResponse(pdf, { status: 200, headers: { ...noStore, "content-type": "application/pdf",
    "content-disposition": `attachment; filename="doctorfizz-report-${host}-${new Date().toISOString().slice(0, 10)}.pdf"` } });
}
