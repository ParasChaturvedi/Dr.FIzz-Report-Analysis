// POST /api/plugin/auto-apply   (signed by the plugin; the plugin pulls on WP cron, no inbound port)
// AUTO-APPLY (owner approval 2026-12-15). Contract:
//   { action: "pull" } → { ok, enabled, killed, switched_on, max_per_run, items: [{ rec_id, index, change_id, field,
//       post_id, url, value, expect_hash, creates_draft, approved_by, approved_at, body }], note? }
//     body is the exact doctorfizz/v1/content-changes apply body (expect_hash = the page version the owner previewed).
//     Off for the site (default) or paused for every site (DF_AUTO_APPLY_KILL=1): enabled false, items [].
//     At most max_per_run items (default 5, cap 20). Served items are not served again for 15 minutes.
//   { action: "report", results: [{ rec_id, index, change_id, outcome: "applied"|"already_applied"|"refused"|"failed",
//       code?, message?, post_id?, url?, before_hash?, after_hash?, result?, log_id?, live_check?, purge?, indexnow?,
//       event_id?, event_at? }] } (at most 50) → { ok, results: [{ ok, rec_id, index, state, reason?, error? }] }
//     refused: shown to the owner with the plugin's message (for a missing writer, Writers::resolve_error text) and
//     not tried again until the change is previewed again. failed with dfve_busy, dfve_clock, network or timeout
//     is tried again after 30 minutes. Every attempt is written to ve_auto_apply_log.
import { NextResponse } from "next/server";
import { authErrorBody, touchSite, verifySignedRequest } from "@/lib/plugin/sites";
import { pullAutoApply, reportAutoApply } from "@/lib/plugin/autoApply";
import { isOtherSite } from "@/lib/plugin/siteVerify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status, headers: noStore });
  if (isOtherSite(v.site)) return NextResponse.json({ ok: false, error: "no plugin" }, { status: 409, headers: noStore });
  const b = v.body || {};
  if (b.action === "pull") {
    await touchSite(v.site.site_id);
    return NextResponse.json(await pullAutoApply(v.site), { headers: noStore });
  }
  if (b.action === "report") {
    const r = await reportAutoApply(v.site, b.results);
    return NextResponse.json(r.body, { status: r.status, headers: noStore });
  }
  return NextResponse.json({ ok: false, error: "bad action" }, { status: 400, headers: noStore });
}
