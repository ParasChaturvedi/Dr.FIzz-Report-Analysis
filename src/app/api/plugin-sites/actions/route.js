// POST /api/plugin-sites/actions  (logged-in user)
//   { action: "check",  website }        → what adding this website needs
//   { action: "link",   website, code }  → link with the 30 s code from WordPress
//   { action: "unlink", site_id }        → remove from this account (admin: any)
//   { action: "renew",  site_id }        → ask the admin to renew the key
//   { action: "decide", site_id, id, decision: "approved"|"rejected" }
//                                        → approve or reject a proposed recommendation
//                                          (linked account or admin; site live, key active)
//   { action: "analyze", site_id, location_name? } → queue a full analysis now
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { checkWebsite, getVisibleSite, linkWebsite, requestRenewal, sessionUser, siteLiveness, unlinkSite } from "@/lib/plugin/access";
import { keyState } from "@/lib/plugin/apiKeys";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { ANALYZE_COUNTRIES, enqueueAnalyze } from "@/lib/plugin/engineJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

export async function POST(req) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);
  const body = await req.json().catch(() => ({}));
  const action = String(body.action || "");

  if (action === "check") return json(await checkWebsite(user, body.website));
  if (action === "link") {
    const r = await linkWebsite(user, body.website, body.code);
    return r.ok ? json({ ok: true, site_id: r.site_id }) : json({ error: r.error, state: r.state || null }, r.status || 400);
  }
  if (action === "unlink") {
    const ok = await unlinkSite(user, String(body.site_id || ""));
    return ok ? json({ ok: true }) : json({ error: "Website not found." }, 404);
  }
  if (action === "renew") {
    const r = await requestRenewal(user, String(body.site_id || ""));
    return r.ok ? json({ ok: true, already: !!r.already }) : json({ error: r.error }, r.status || 400);
  }
  if (action === "decide") {
    const decision = String(body.decision || "");
    if (!["approved", "rejected"].includes(decision)) return json({ error: "Choose approve or reject." }, 400);
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (!siteLiveness(found.site).live) return json({ error: "The plugin on this website is not connected." }, 409);
    let _id;
    try { _id = new ObjectId(String(body.id)); } catch { return json({ error: "Recommendation not found." }, 404); }
    const col = await veCol(VE.recommendations);
    const r = await col.updateOne(
      { _id, site_id: found.site.site_id, status: "proposed" },
      { $set: { status: decision, decided_at: new Date(), decided_by: `app:${String(user.email || "").toLowerCase()}` } }
    );
    if (!r.matchedCount) return json({ error: "Recommendation not found or already decided." }, 404);
    return json({ ok: true });
  }
  if (action === "analyze") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (!siteLiveness(found.site).live) return json({ error: "The plugin on this website is not connected." }, 409);
    const loc = body.location_name ? String(body.location_name) : null;
    if (loc && !ANALYZE_COUNTRIES.includes(loc)) return json({ error: "Choose a country from the list." }, 400);
    const r = await enqueueAnalyze(found.site, { by: `app:${String(user.email || "").toLowerCase()}`, reason: "manual", location_name: loc });
    return r.ok ? json({ ok: true, job_id: r.job_id, already: r.already }) : json({ error: r.error }, 503);
  }
  return json({ error: "Unsupported request." }, 400);
}
