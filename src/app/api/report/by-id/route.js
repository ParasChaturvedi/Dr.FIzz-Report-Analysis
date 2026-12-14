// GET /api/report/by-id?id=<uuid>
// Durable report read: fetches a generated report by its UUID from the 30-day MongoDB store
// (written by generate-analysis under dataType "report-by-id"). This makes /report/{id} survive a
// refresh, a new browser tab, or a shared link — the report page falls back here when the per-tab
// sessionStorage copy is missing. Returns { id, reportType, data } or 404.
import { getCached } from "@/lib/cache/mongo";
import { requireUser } from "@/lib/auth/requireUser";
import { stripReportCost } from "@/lib/cost/clientSafe";
import { REPORT_OPEN_DAYS } from "@/lib/auth/reportWindow";
// REF-06: signed in users only, and never a cost (older stored reports carry metrics.cost: stripped at read time).

export const runtime = "nodejs";
export const maxDuration = 20;

export async function GET(req) {
  const auth = await requireUser(req);
  if (auth.error) return auth.error;
  try {
    const id = new URL(req.url).searchParams.get("id");
    if (!id) return Response.json({ error: "id required" }, { status: 400 });
    const rec = await getCached({ domain: id, dataType: "report-by-id", ttlDays: REPORT_OPEN_DAYS });
    if (rec && rec.data) {
      return Response.json({ id: rec.id || id, reportType: rec.reportType, data: stripReportCost(rec.data) });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } catch (e) {
    return Response.json({ error: String(e?.message || e).slice(0, 200) }, { status: 500 });
  }
}
