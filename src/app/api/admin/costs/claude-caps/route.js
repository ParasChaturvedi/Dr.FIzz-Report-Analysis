// GET  /api/admin/costs/claude-caps   (admins only)
//   → { ok, month, global: { cap, is_default, spent_usd, held_usd, capped }, site_default: { cap, is_default },
//       env_defaults, capped: { total, by_limit[], by_part[], by_host[], last_at } }
// POST /api/admin/costs/claude-caps   { which: "global" | "site_default", cost_cap_usd }
//   → { ok, from, to }   The monthly Claude limits shared by the app and the engine (src/lib/cost/claudeCap.js,
//   engine/dfve/budget.py). Every change is written to ve_cost_cap_audit and the admin activity log.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { logActivity } from "@/lib/auth/users";
import { claudeCapStatus, setClaudeCap } from "@/lib/cost/claudeCap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const LABEL = { global: "global monthly Claude limit (all websites, app and engine)", site_default: "default monthly Claude limit per website" };

export async function GET(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const r = await claudeCapStatus().catch(() => null);
  if (!r) return NextResponse.json({ error: "Database unavailable." }, { status: 503, headers: noStore });
  return NextResponse.json({ ok: true, ...r }, { headers: noStore });
}

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const body = await req.json().catch(() => ({}));
  const which = String(body.which || "");
  const r = await setClaudeCap(which, body.cost_cap_usd, a.user?.email || null);
  if (r.error) return NextResponse.json({ error: r.error }, { status: 400, headers: noStore });
  await logActivity({ userId: a.user?._id, email: a.user?.email, type: "admin", path: "/admin/costs",
    detail: `claude_cap: ${LABEL[which]} changed from $${r.from} to $${r.to}`.slice(0, 300), ua: req.headers.get("user-agent") });
  return NextResponse.json({ ok: true, from: r.from, to: r.to }, { headers: noStore });
}
