// POST /api/admin/user-update  → admin-only: set a user's credits and/or role.
// Body: { userId, credits?, role? }.  (Credit gating itself is a later phase.)
// Older admin panel (AccountControl > Admin panel). It follows the same guards as
// the admin console (src/lib/auth/adminUsers.js): rank, no self demotion, the last
// admin stays, and it never grants or removes key admin.
import { NextResponse } from "next/server";
import { getSessionUser, readSessionCookie, usersCol } from "@/lib/auth/session";
import { logActivity, norm } from "@/lib/auth/users";
import { isKeyAdmin } from "@/lib/plugin/apiKeys";
import { guardTarget, roleKey, sameOrigin, userIdQuery } from "@/lib/auth/adminUsers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "This change must come from the DoctorFizz admin console." }, { status: 403 });
  const sid = readSessionCookie(req);
  const found = sid ? await getSessionUser(sid) : null;
  if (!found) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const me = found.user;
  if ((me.role || "user") !== "admin" && !isKeyAdmin(me)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  let body = {};
  try { body = await req.json(); } catch {}
  const { userId, credits, role } = body || {};
  if (!userId) return NextResponse.json({ error: "userId required" }, { status: 400 });

  const u = await usersCol();
  if (!u) return NextResponse.json({ error: "DB unavailable" }, { status: 503 });
  const q = userIdQuery(userId);
  const target = await u.findOne(q);
  if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });

  const set = { updatedAt: new Date() };
  const changes = [];
  if (credits != null && credits !== "" && !Number.isNaN(Number(credits))) { set.credits = Math.max(0, Math.floor(Number(credits))); changes.push(`credits ${set.credits}`); }
  // A key admin's account (any role field) is changed in the admin console only.
  if ((role === "user" || role === "admin") && roleKey(target) === "key_admin") return NextResponse.json({ error: "Change a key admin in the admin console." }, { status: 403 });
  if ((role === "user" || role === "admin") && role !== (target.role || "user")) {
    const g = await guardTarget(me, target, role === "user" ? "demote" : "edit");
    if (g) return NextResponse.json({ error: g }, { status: 403 });
    set.role = role; changes.push(`role ${role}`);
  }
  if (!changes.length) return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  const g = await guardTarget(me, target, "edit");
  if (g) return NextResponse.json({ error: g }, { status: 403 });

  try {
    await u.updateOne(q, { $set: set });
  } catch {
    return NextResponse.json({ error: "Update failed" }, { status: 500 });
  }

  await logActivity({
    userId: me._id,
    email: me.email,
    type: "admin",
    detail: `user_update: ${norm(target.email)}: ${changes.join(", ")}`,
    path: "/admin",
    ua: req.headers.get("user-agent"),
  });
  return NextResponse.json({ ok: true });
}
