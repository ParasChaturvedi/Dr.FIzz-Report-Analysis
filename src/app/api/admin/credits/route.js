// GET  /api/admin/credits            (admins) every account: balance, open holds, monthly allowance; enforcing flag
// POST /api/admin/credits            (admins, same origin) { user_id, op: "allowance", monthly } | { user_id, op: "topup", credits, note? }
// Every grant is an insert only ve_credit_ledger row. Clients never see these numbers as dollars.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { guardTarget, sameOrigin, userIdQuery } from "@/lib/auth/adminUsers";
import { usersCol } from "@/lib/auth/session";
import { logActivity } from "@/lib/auth/users";
import { col, core } from "@/lib/credits/index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

export async function GET(req) {
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const uc = await usersCol();
  if (!uc) return json({ error: "Database unavailable." }, 503);
  const users = await uc.find({}, { projection: { email: 1, name: 1, role: 1, disabled: 1 } }).sort({ email: 1 }).limit(1000).toArray();
  const accounts = [];
  for (const u of users) {
    const b = await core.balance(col, String(u._id));
    accounts.push({ user_id: String(u._id), email: u.email, name: u.name || null, role: u.role || "user", disabled: !!u.disabled, ...b });
  }
  return json({ ok: true, enforcing: core.enforcing(), accounts });
}

export async function POST(req) {
  if (!sameOrigin(req)) return json({ error: "This change must come from the DoctorFizz admin console." }, 403);
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const body = await req.json().catch(() => ({}));
  const uc = await usersCol();
  if (!uc) return json({ error: "Database unavailable." }, 503);
  const u = await uc.findOne(userIdQuery(body.user_id));
  if (!u) return json({ error: "User not found." }, 404);
  const g = await guardTarget(a.user, u, "edit");
  if (g) return json({ error: g }, 403);
  const by = `app:${String(a.user.email || "").toLowerCase()}`;
  const userId = String(u._id);
  let r;
  if (body.op === "allowance") r = await core.setAllowance(col, { userId, monthly: body.monthly, by });
  else if (body.op === "topup") r = await core.grantTopup(col, { userId, credits: body.credits, by, note: body.note });
  else return json({ error: "Choose allowance or top up." }, 400);
  if (r.error) return json(r, 400);
  await logActivity({ userId: a.user._id, email: a.user.email, type: "admin", detail: `credits ${body.op}: ${u.email}: ${body.op === "topup" ? `+${r.credits}` : `${r.previous} to ${r.monthly} a month`}`, path: "/admin", ua: req.headers.get("user-agent") });
  return json({ ...r, balance: await core.balance(col, userId) });
}
