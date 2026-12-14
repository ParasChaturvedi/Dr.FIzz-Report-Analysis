// src/app/api/report/cached/route.js
// Fast "is a fresh (≤30-day) report already cached for this exact request?" check.
// Lets Step 5 SHORT-CIRCUIT the whole collect→analyse→generate pipeline and show the
// saved report instantly — no DataForSEO, no Moz, no Claude, no slow request.
// Returns { found:true, id, reportType, data } on a hit, else { found:false }.
import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { getCached } from "@/lib/cache/mongo";
import { reportCacheType } from "@/lib/cache/report-key";
import { requireUser } from "@/lib/auth/requireUser";
import { stripReportCost } from "@/lib/cost/clientSafe";
import { withReportCost } from "@/lib/cost/reportScope";
// REF-05/06: signed in users only; never a cost in the payload; inside a refresh pull the saved report is older
// than the refresh, so the check misses and the pipeline pulls fresh data.

export const runtime = "nodejs";
export const maxDuration = 20;

function ensureHttpUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  return raw.includes("://") ? raw : `https://${raw}`;
}
function getDomain(url) {
  try { return new URL(ensureHttpUrl(url)).hostname.replace(/^www\./, ""); }
  catch { return String(url || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0]; }
}
function isPageUrl(url) {
  try { const u = new URL(ensureHttpUrl(url)); return !!(u.pathname && u.pathname !== "/" && u.pathname !== ""); }
  catch { return false; }
}

async function POST_handler(request) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  try {
    const body = await request.json().catch(() => ({}));
    const { url, businessData, competitorData, reportMode, keyword, countryCode = "in", negativeExclusions } = body || {};
    if (!url) return NextResponse.json({ found: false });
    const domain = getDomain(url);
    const reportType = isPageUrl(url) ? "page" : "website";
    const dataType = reportCacheType({ reportType, businessData, competitorData, reportMode, keyword, countryCode, negativeExclusions });
    const data = await getCached({ domain, dataType, ttlDays: 30 });
    if (data) {
      console.log(`[report/cached] HIT ${domain} (${dataType}) — serving saved report, pipeline skipped`);
      return NextResponse.json({ found: true, id: randomUUID(), reportType, data: stripReportCost(data) });
    }
    return NextResponse.json({ found: false });
  } catch (e) {
    console.warn("[report/cached] check failed (will run pipeline):", e?.message);
    return NextResponse.json({ found: false, error: e?.message });
  }
}

export const POST = withReportCost(POST_handler);
