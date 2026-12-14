// GET /api/admin/costs/export?month=&user_id=&site_id=&host=&product=&trigger=   (admins only, REF-06)
// CSV, one row per paid call: pull_id, date time IST, product, trigger, user, host, part, provider, endpoint,
// units, cost (or "unknown"), source of the number, exact.
import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/requireUser";
import { sameOrigin } from "@/lib/auth/adminUsers";
import { csvRows } from "@/lib/cost/adminLedger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Admins only." }, { status: 403 });
  const a = await requireAdmin(req);
  if (a.error) return a.error;
  const sp = new URL(req.url).searchParams;
  const it = csvRows(sp);
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async pull(ctrl) {
      try {
        const { value, done } = await it.next();
        if (done) ctrl.close(); else ctrl.enqueue(enc.encode(value));
      } catch (e) { ctrl.error(e); }
    },
  });
  const name = `doctorfizz-costs-${(sp.get("month") || "all").replace(/[^0-9a-z-]/gi, "")}.csv`;
  return new Response(stream, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" } });
}
