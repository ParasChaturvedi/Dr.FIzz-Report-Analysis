// GET /api/plugin-sites/checklist?site_id=...  (logged-in user)
// Checklist CSV of the site's open recommendations (proposed and approved):
// URL, rule, problem, fix, suggested title, meta description and copy,
// priority, query, prompt and competitor source. UTF-8 with BOM for Excel.
// Same access rules as the My Website page: linked account or key admin; a
// non-admin needs an active key and a live (or verified) site. Free, no paid calls.
import { NextResponse } from "next/server";
import { getVisibleSite, isPendingSite, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { isKeyAdmin, keyState } from "@/lib/plugin/apiKeys";
import { checklistCsv, openRecs } from "@/lib/plugin/checklist";
import { logActivity } from "@/lib/auth/users";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status) => NextResponse.json(d, { status, headers: noStore });

export async function GET(req) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);
  const siteId = new URL(req.url).searchParams.get("site_id") || "";
  // A website added by URL and not verified yet is found here too, so the answer can say what to do (QA X-30).
  const found = await getVisibleSite(user, siteId, { includePending: true });
  if (!found) return json({ error: "Website not found." }, 404);
  if (isPendingSite(found.site)) return json({ error: "Verify this website first. The checklist is ready once the website is verified." }, 409);
  const admin = isKeyAdmin(user);
  if (keyState(found.key) !== "active" && !admin) return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
  if (!siteLiveness(found.site).live && !admin) return json({ error: "This website is not connected or not verified yet." }, 409);

  const open = await openRecs(found.site.site_id);
  if (!open) return json({ error: "DoctorFizz is busy. Try again in a minute." }, 503);
  const csv = checklistCsv(open.recs, open.promptText);
  const host = String(found.site.host || "website").replace(/[^a-z0-9.-]/gi, "_");
  const day = new Date().toISOString().slice(0, 10);
  try {
    await logActivity({ userId: user._id, email: user.email, type: "website", path: "/my-website",
      detail: `downloaded the checklist CSV (${open.recs.length} open recommendations) ${found.site.host || ""}`.slice(0, 300),
      ua: req.headers.get("user-agent"), ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null });
  } catch { /* logging never blocks the download */ }
  return new NextResponse(csv, {
    status: 200,
    headers: { ...noStore, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="doctorfizz-checklist-${host}-${day}.csv"` },
  });
}
