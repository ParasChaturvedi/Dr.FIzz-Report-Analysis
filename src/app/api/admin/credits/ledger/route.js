// GET /api/admin/credits/ledger?user_id=&limit=&before=&format=csv   (admins) the insert only credit ledger, read only
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { col, core } from "@/lib/credits/index";
import { ledgerCsv } from "@/lib/credits/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const sp = new URL(req.url).searchParams;
  const rows = await core.ledgerFor(col, { userId: sp.get("user_id") || null, limit: Number(sp.get("limit")) || 200, before: sp.get("before") || null });
  if (sp.get("format") === "csv") {
    return new NextResponse(ledgerCsv(rows), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="credit-ledger.csv"`, "cache-control": "no-store" } });
  }
  return NextResponse.json({ ok: true, rows: rows.map(({ _id, ...r }) => ({ id: String(_id), ...r })) }, { headers: { "cache-control": "no-store" } });
}
