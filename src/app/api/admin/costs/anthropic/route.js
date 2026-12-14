// GET /api/admin/costs/anthropic?months=3   (admins only, REF-06b)
//   → { ok, configured, months: [{ month (UTC), billed_usd, ledger_usd, difference_usd, difference_pct, models[] }], cached }
//   → { ok: true, configured: false } when ANTHROPIC_ADMIN_KEY is not set
// Anthropic billed (Admin Usage and Cost API cost_report) vs the ledger's Claude total. The admin key never leaves
// the server and is never part of a response or a log line. Cached 1 hour.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { anthropicReconciliation } from "@/lib/cost/anthropicRecon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const months = Number(new URL(req.url).searchParams.get("months") || 3);
  const r = await anthropicReconciliation({ monthsBack: months });
  if (r.configured === false) return NextResponse.json({ ok: true, configured: false }, { headers: noStore });
  if (!r.ok) return NextResponse.json({ ok: false, configured: true, error: r.error }, { status: 502, headers: noStore });
  return NextResponse.json({ ok: true, ...r }, { headers: noStore });
}
