// GET /api/report/refresh-state?host=<domain>   (signed in users)
// What the report view shows next to its "Refresh data" button (REF-05): { can_refresh, next_allowed_at, data_date }.
// Never the cadence, never a cost.
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/requireUser";
import { reportRefreshState } from "@/lib/cost/reportScope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req) {
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  const host = new URL(req.url).searchParams.get("host") || "";
  if (!host) return NextResponse.json({ error: "Website missing." }, { status: 400, headers: noStore });
  const st = await reportRefreshState(auth.user, host);
  return NextResponse.json({ can_refresh: st.can_refresh, next_allowed_at: st.next_allowed_at, data_date: st.data_date }, { headers: noStore });
}
