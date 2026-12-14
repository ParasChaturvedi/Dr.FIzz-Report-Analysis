// GET /api/plugin-sites/:siteId  → what the plugin sent for this website plus
// the Visibility Engine stage data (the same payload the WordPress dashboard
// shows). Linked account or key admin only (404 otherwise). When the key has
// expired a non-admin gets { expired: true } and a renewal option, no data.
// When the plugin is not live a non-admin gets { not_connected: true }.
// A website added by URL and not verified yet gets { unverified: true, verification }.
import { NextResponse } from "next/server";
import { getVisibleSite, renewalsCol, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { isKeyAdmin, keyState } from "@/lib/plugin/apiKeys";
import { buildDashboard } from "@/lib/plugin/dashboard";
import { refreshState } from "@/lib/plugin/refreshPolicy";
import { clientDashboard } from "@/lib/cost/clientSafe";
import { PENDING, isOtherSite, verificationInfo } from "@/lib/plugin/siteVerify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req, { params }) {
  const user = await sessionUser(req);
  if (!user) return NextResponse.json({ error: "Please log in first." }, { status: 401, headers: noStore });
  const { siteId } = await params;
  const found = await getVisibleSite(user, siteId, { includePending: true });
  if (!found) return NextResponse.json({ error: "Website not found." }, { status: 404, headers: noStore });
  // A website added by URL that is not verified yet: only the verification steps.
  if (isOtherSite(found.site) && found.site.status === PENDING) {
    return NextResponse.json({
      unverified: true, site_id: found.site.site_id, host: found.site.host, site_url: found.site.site_url,
      verification: verificationInfo(found.site),
    }, { headers: noStore });
  }
  const state = keyState(found.key);
  if (state !== "active" && !isKeyAdmin(user)) {
    const rc = await renewalsCol();
    const open = rc && found.key ? await rc.findOne({ key_id: found.key.key_id, status: "open" }) : null;
    return NextResponse.json({
      expired: true, key_state: state, host: found.site.host,
      expires_at: found.key?.expires_at || null, renewal_requested: !!open,
    }, { headers: noStore });
  }
  // The plugin was disconnected, deactivated or has gone silent: a linked
  // account sees the not-connected screen again, not stale data.
  const lv = siteLiveness(found.site);
  if (!lv.live && !isKeyAdmin(user)) {
    return NextResponse.json({
      not_connected: true, host: found.site.host, offline_reason: lv.offline_reason,
      last_seen_at: found.site.last_seen_at || null,
    }, { headers: noStore });
  }
  const admin = isKeyAdmin(user);
  const [{ limits, ...rest }, refresh] = await Promise.all([
    buildDashboard(found.site, found.key),
    // Refresh allowance and window for this person; costs and history only for the admin.
    refreshState(found.site, admin).catch(() => null),
  ]);
  // Cost figures, estimates and the refresh cadence are for the DoctorFizz admin only (REF-05/06).
  const data = admin ? { ...rest, limits, refresh } : clientDashboard({ ...rest, refresh });
  return NextResponse.json({ data: { ...data, status: found.site.status, ...lv, key_state: state } }, { headers: noStore });
}
