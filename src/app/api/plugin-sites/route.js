// GET /api/plugin-sites  → the connected WordPress sites this user may see
// (key admin: all; client: sites whose key carries their account email).
import { NextResponse } from "next/server";
import { listVisibleSites, sessionUser } from "@/lib/plugin/access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function GET(req) {
  const user = await sessionUser(req);
  if (!user) return NextResponse.json({ error: "Please log in first." }, { status: 401, headers: noStore });
  const sites = await listVisibleSites(user);
  if (!sites) return NextResponse.json({ error: "DB unavailable" }, { status: 503, headers: noStore });
  return NextResponse.json({ sites }, { headers: noStore });
}
