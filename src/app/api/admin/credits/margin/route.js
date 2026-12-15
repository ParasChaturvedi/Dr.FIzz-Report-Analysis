// GET /api/admin/credits/margin?month=YYYY-MM   (admins) credits charged vs the five part real cost per user
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { col } from "@/lib/credits/index";
import { marginView } from "@/lib/credits/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const m = new URL(req.url).searchParams.get("month");
  const month = /^\d{4}-\d{2}$/.test(m || "") ? m : undefined;
  return NextResponse.json({ ok: true, ...(await marginView(col, { month })) }, { headers: { "cache-control": "no-store" } });
}
