// POST /api/plugin/recommendations/decide   (signed by the plugin)
// Body: { id, decision: "approved" | "rejected", by }
// Human approval from WordPress. Only proposed recommendations of this site.
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { verifySignedRequest } from "@/lib/plugin/sites";
import { VE, veCol } from "@/lib/plugin/dashboard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json({ ok: false, error: v.error, code: v.code || null }, { status: v.status });
  const { id, decision } = v.body || {};
  const by = String(v.body?.by || "").slice(0, 120);
  if (!["approved", "rejected"].includes(decision)) return NextResponse.json({ ok: false, error: "decision must be approved or rejected" }, { status: 400 });
  let _id;
  try { _id = new ObjectId(String(id)); } catch { return NextResponse.json({ ok: false, error: "bad id" }, { status: 400 }); }
  const col = await veCol(VE.recommendations);
  const r = await col.updateOne(
    { _id, site_id: v.site.site_id, status: "proposed" },
    { $set: { status: decision, decided_at: new Date(), decided_by: `wordpress:${by || "unknown"}` } }
  );
  if (!r.matchedCount) return NextResponse.json({ ok: false, error: "Recommendation not found or already decided." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
