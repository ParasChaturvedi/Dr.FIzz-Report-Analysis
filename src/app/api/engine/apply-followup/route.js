// POST /api/engine/apply-followup   header X-DFVE-Engine: <engine secret>
// The engine worker calls this when something is due after an applied change:
// a live check of the public page (+10 min, +1 h) or a batched sitemap resubmit
// whose hour is up. Free calls only (the site's own page, Search Console API).
import { NextResponse } from "next/server";
import { engineSecretOk } from "@/lib/plugin/googleSite";
import { processDue } from "@/lib/plugin/applyFollowup";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  if (!(await engineSecretOk(req.headers.get("x-dfve-engine")))) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, result: await processDue({ budgetMs: 30000 }) });
  } catch (e) {
    return NextResponse.json({ error: String(e?.message || e).slice(0, 300) }, { status: 502 });
  }
}
