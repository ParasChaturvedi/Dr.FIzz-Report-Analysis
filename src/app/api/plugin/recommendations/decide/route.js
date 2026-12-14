// POST /api/plugin/recommendations/decide   (signed by the plugin)
// Body: { id, decision: "approved" | "rejected" | "not_applicable", by, reason? }
// Human decision from WordPress. Only proposed recommendations of this site, and applied ones whose check
// still failed on the next crawl (applied_not_fixed, with new suggested text: QA G06).
// not_applicable needs a reason; a rejection with a reason is an accepted exception too
// (both leave the SEO and GEO scores until the evidence changes, see src/lib/plugin/recDecision.js).
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { authErrorBody, verifySignedRequest } from "@/lib/plugin/sites";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { DECIDABLE, decisionUpdate } from "@/lib/plugin/recDecision";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const { id, decision, reason } = v.body || {};
  const by = String(v.body?.by || "").slice(0, 120);
  let _id;
  try { _id = new ObjectId(String(id)); } catch { return NextResponse.json({ ok: false, error: "bad id" }, { status: 400 }); }
  const col = await veCol(VE.recommendations);
  const rec = await col.findOne({ _id, site_id: v.site.site_id, status: { $in: DECIDABLE } }, { projection: { evidence: 1, status: 1, rule_ids: 1, members: 1, apply: 1, post_id: 1, content_change: 1 } });
  const d = decisionUpdate({ decision, reason, by: `wordpress:${by || "unknown"}`, rec });
  if (d.error) return NextResponse.json({ ok: false, error: d.error }, { status: 400 });
  if (!rec) return NextResponse.json({ ok: false, error: "Recommendation not found or already decided." }, { status: 404 });
  const r = await col.updateOne({ _id, site_id: v.site.site_id, status: rec.status }, { $set: d.set });
  if (!r.matchedCount) return NextResponse.json({ ok: false, error: "Recommendation not found or already decided." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
