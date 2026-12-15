// GET /api/credits   (logged in) the client's own balance and the credits each paid action uses.
// Client safe: credits only, never a dollar amount, a cap or a cost. Admins see their own account the same way.
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/requireUser";
import { chargesUser, clientCredits } from "@/lib/credits/index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const f = await requireUser(req);
  if (f.error) return f.error;
  const d = await clientCredits(String(f.user._id));
  return NextResponse.json({ ok: true, ...d, charged: chargesUser(f.user) }, { headers: { "cache-control": "no-store" } });
}
