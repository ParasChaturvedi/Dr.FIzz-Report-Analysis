// POST /api/report/pull/start   { host, refresh?: boolean }   (signed in users)
// Opens the cost pull of a report run (REF-06) and, with refresh, checks the refresh permission (REF-05):
//   200 { ok, pull_id, trigger, can_refresh, next_allowed_at, data_date }
//   429 { error, next_allowed_at, data_date }   refresh not allowed yet ("Next refresh possible from <date>")
//   409 { error }                               a refresh was started a moment ago
// The client sends x-df-pull: <pull_id> on the following report calls. Never returns the cadence or a cost.
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { startReportPull } from "@/lib/cost/reportScope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "This request must come from the DoctorFizz app." }, { status: 403, headers: noStore });
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  const body = await req.json().catch(() => ({}));
  const r = await startReportPull({ user: auth.user, host: body.host || body.domain || body.url, refresh: body.refresh === true });
  if (r.ok) {
    const { ok, pull_id, trigger, can_refresh, next_allowed_at, data_date } = r;
    return NextResponse.json({ ok, pull_id, trigger, can_refresh, next_allowed_at, data_date }, { headers: noStore });
  }
  return NextResponse.json({ error: r.error, next_allowed_at: r.next_allowed_at || null, data_date: r.data_date || null }, { status: r.status || 400, headers: noStore });
}
