// GET /api/cron/credits-sweep   (Vercel cron, Authorization: Bearer CRON_SECRET) releases credit holds past expiry
// (a job or request that never reported back), so a stuck hold never keeps a client's credits.
import { NextResponse } from "next/server";
import { col, core } from "@/lib/credits/index";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "Not allowed." }, { status: 401 });
  const released = await core.sweep(col);
  return NextResponse.json({ ok: true, released }, { headers: { "cache-control": "no-store" } });
}
