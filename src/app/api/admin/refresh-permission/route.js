// POST /api/admin/refresh-permission   { user_id, cadence: "daily"|"weekly"|"biweekly"|"monthly" }   (admins only)
// REF-05: how often this user may refresh paid data, for all their websites (a website override in the Sites page
// wins). Writes users.refresh_permission, a ve_refresh_audit "permission_changed" record and the activity log.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { guardTarget, sameOrigin, userIdQuery } from "@/lib/auth/adminUsers";
import { usersCol } from "@/lib/auth/session";
import { logActivity } from "@/lib/auth/users";
import { getCollection } from "@/lib/cache/mongo";
import { CADENCES, DEFAULT_CADENCE, cadenceOf, isCadence } from "@/lib/refresh/allowance";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

export async function POST(req) {
  if (!sameOrigin(req)) return json({ error: "This change must come from the DoctorFizz admin console." }, 403);
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const body = await req.json().catch(() => ({}));
  const cadence = String(body.cadence || "");
  if (!isCadence(cadence)) return json({ error: `Choose ${CADENCES.map((c) => c.label).join(", ")}.` }, 400);
  const uc = await usersCol();
  if (!uc) return json({ error: "Database unavailable." }, 503);
  const u = await uc.findOne(userIdQuery(body.user_id || body.id));
  if (!u) return json({ error: "User not found." }, 404);
  const g = await guardTarget(a.user, u, "edit");
  if (g) return json({ error: g }, 403);
  const from = isCadence(u.refresh_permission?.cadence) ? u.refresh_permission.cadence : DEFAULT_CADENCE;
  if (from === cadence && u.refresh_permission?.cadence) return json({ ok: true, cadence, unchanged: true });
  const now = new Date();
  const by = String(a.user.email || "").toLowerCase();
  await uc.updateOne({ _id: u._id }, { $set: { refresh_permission: { cadence, set_by: by, set_at: now }, updatedAt: now } });
  try {
    const audit = await getCollection("ve_refresh_audit");
    await audit?.insertOne({ site_id: null, host: null, event: "permission_changed", user_id: String(u._id), user_email: u.email, at: now, by: `app:${by}`, role: "admin", from, to: cadence });
  } catch {}
  await logActivity({ userId: a.user._id, email: a.user.email, type: "admin", detail: `refresh_permission: ${u.email}: ${cadenceOf(from).label} to ${cadenceOf(cadence).label}`, path: "/admin", ua: req.headers.get("user-agent") });
  return json({ ok: true, cadence, previous: from });
}
