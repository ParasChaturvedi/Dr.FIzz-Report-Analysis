// GET /api/plugin-sites/:siteId/plan  -> the plan to 100 and the analysis view of the newest weekly report
// (GOAL-11, GOAL-12): per score every failing check with its points, who fixes it and the score expected after it,
// the checks that did not run, and per part every check (pass, fail, did not run) with its evidence URLs.
// Same access as GET /api/plugin-sites/:siteId: linked account or key admin; an expired key or a site that is
// not live returns no data for a non-admin. Read only; every number is the engine's (src/lib/plugin/planView.js).
import { NextResponse } from "next/server";
import { getCollection } from "@/lib/cache/mongo";
import { getVisibleSite, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { isKeyAdmin, keyState } from "@/lib/plugin/apiKeys";
import { buildPlanView } from "@/lib/plugin/planView";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req, { params }) {
  const user = await sessionUser(req);
  if (!user) return NextResponse.json({ error: "Please log in first." }, { status: 401, headers: noStore });
  const { siteId } = await params;
  const found = await getVisibleSite(user, siteId);
  if (!found) return NextResponse.json({ error: "Website not found." }, { status: 404, headers: noStore });
  const admin = isKeyAdmin(user);
  if (!admin && keyState(found.key) !== "active") {
    return NextResponse.json({ error: "The plugin key for this website has expired." }, { status: 403, headers: noStore });
  }
  if (!admin && !siteLiveness(found.site).live) {
    return NextResponse.json({ error: "The plugin is not connected on this website." }, { status: 409, headers: noStore });
  }
  const c = await getCollection("ve_weekly_reports");
  if (!c) return NextResponse.json({ error: "The database is not available." }, { status: 503, headers: noStore });
  const w = await c.findOne({ site_id: found.site.site_id }, {
    sort: { week_start: -1 },
    projection: { week_start: 1, score_method: 1, ruleset_version: 1, plan_to_100: 1,
      ...Object.fromEntries(["seo", "geo"].flatMap((k) => ["score", "score_value", "score_status", "coverage", "score_partial_label", "checks"].map((f) => [`${k}_${f}`, 1]))) },
  });
  return NextResponse.json({ data: { site_id: found.site.site_id, host: found.site.host, ...buildPlanView(w) } }, { headers: noStore });
}
