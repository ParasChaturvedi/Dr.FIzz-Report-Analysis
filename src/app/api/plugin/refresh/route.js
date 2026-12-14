// POST /api/plugin/refresh   (signed by the plugin)  REF-04
// "Refresh data" pressed in WordPress. Same rules as the app: the client
// refresh allowance window, the monthly cost limits (refused whole) and one
// open job per website, all checked on the server by requestRefresh.
//
// Contract for the plugin:
//   Request:  signed like every /api/plugin/* call (X-DF-Site, X-DF-Timestamp,
//             X-DF-Nonce, X-DF-Signature over the raw body).
//             Body JSON: { by: "<WordPress user login or display name>" }
//             (recorded as "wordpress:<by>" in the refresh audit).
//   200       { ok: true, job_id, next_allowed_at }   queued; next_allowed_at is
//             ISO or null (null: no client window applies).
//   409       { ok: false, error, next_allowed_at, skipped }   a refresh or analysis is already running
//   429       { ok: false, error, next_allowed_at, skipped }   inside the allowance window (or a refresh started a moment ago)
//   402       { ok: false, error, next_allowed_at, skipped }   would pass a monthly cost limit; skipped lists the parts
//   503       { ok: false, error, ... }                        could not be queued, try later
//   401/403   { ok: false, error, code, server_time? }         signature refused (code revoked, expired, no_plugin, clock)
//   error is plain text to show the person as is: only the next refresh date, never the cadence, a cost or a limit
//   (REF-05). skipped lists part names ({key, label}) without amounts. The current state (can_refresh, next_allowed_at,
//   blocked_reason, running) comes with POST /api/plugin/dashboard as data.refresh.
import { NextResponse } from "next/server";
import { authErrorBody, touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { requestRefresh } from "@/lib/plugin/refreshPolicy";
import { clientSkipped } from "@/lib/cost/clientSafe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const noStore = { "cache-control": "no-store" };

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status, headers: noStore });
  const who = String(v.body?.by || "").replace(/[\r\n\t]/g, " ").trim().slice(0, 120) || "unknown";
  await touchSite(v.site.site_id);
  const r = await requestRefresh(v.site, { isAdmin: false, by: `wordpress:${who}` });
  if (r.ok) return NextResponse.json({ ok: true, job_id: r.job_id, next_allowed_at: r.next_allowed_at || null }, { headers: noStore });
  return NextResponse.json(
    { ok: false, error: r.error, next_allowed_at: r.next_allowed_at || null, skipped: clientSkipped(r.skipped) }, // names only, no amounts (REF-06)
    { status: r.status || 400, headers: noStore },
  );
}
