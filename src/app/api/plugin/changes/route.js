// POST /api/plugin/changes   (signed by the plugin)
// Records a change the plugin applied or rolled back on the site (before and
// after, URL, who, when). Feeds Measure annotations. Insert-only.
// Body: { action: "check" | "applied" | "rolled_back", recommendation_id, post_id, url, field, before, after, by, purge, indexnow }
// Edits a person made in the plugin's SEO suite come as { source: "seo_suite", suite_source, change_id, ... }
// with no recommendation: stored in the same log with the editing user, labelled with their source.
// "check" validates an apply before the plugin writes anything (nothing stored).
// Records carry event_id (unique per change) and event_at (when it happened on
// the site), so a record the plugin re-sends after a network failure is stored
// once, and a late record never moves a recommendation's status backwards.
import { NextResponse, after } from "next/server";
import { ObjectId } from "mongodb";
import { authErrorBody, verifySignedRequest } from "@/lib/plugin/sites";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { getBingConn, submitBingUrls } from "@/lib/plugin/bingSite";
import { afterChange } from "@/lib/plugin/applyFollowup";
import { fieldAllowed, valueText, sameApplied, STRUCTURED_FIELDS } from "@/lib/plugin/applyFields";
import { isSuiteRecord, validateSuiteRecord, suiteFields, LIVE_CHECK_FIELDS } from "@/lib/plugin/suiteChange";
import { GHOST_EVENTS } from "@/lib/plugin/ghostQueriesCore";
import { ghostEvent } from "@/lib/plugin/ghostQueries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// after() work (sitemap submit, one 15 s page fetch) runs inside this limit.
export const maxDuration = 60;

const s = (v, n) => (v == null ? null : String(v).slice(0, n));
// Values are compared normalised (applyFields.sameApplied): WordPress sanitises text.
// Same page: post IDs when both are known, else the URL path (host and
// trailing slash ignored, since the plugin reports its own permalink).
const pathOf = (u) => { try { return new URL(String(u)).pathname.replace(/\/+$/, "") || "/"; } catch { return null; } };
function samePage(rec, b) {
  if (rec.post_id && b.post_id) return Number(rec.post_id) === Number(b.post_id);
  const a = pathOf(rec.url), c = pathOf(b.url);
  return !!a && a === c;
}

let idxReady = false;

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const b = v.body || {};
  // Ghost query events (ghost_page_created, ghost_page_published, ghost_link, ghost_indexnow, ghost_inspect_clicked, ...).
  if (GHOST_EVENTS.includes(b.kind)) {
    const r = await ghostEvent(v.site, b);
    return NextResponse.json(r.body, { status: r.status });
  }
  if (!["check", "applied", "rolled_back"].includes(b.action)) return NextResponse.json({ ok: false, error: "bad action" }, { status: 400 });
  const suite = isSuiteRecord(b);
  const fa = suite ? validateSuiteRecord(b) : fieldAllowed(b.field, b.action, v.site.meta?.plugin_version || null);
  if (!fa.ok) return NextResponse.json({ ok: false, error: fa.error }, { status: fa.status });
  // A structured value (FAQ, evidence) is kept as its JSON text.
  if (STRUCTURED_FIELDS.includes(b.field) && b.after && typeof b.after === "object") b.after = JSON.stringify(b.after);
  b.after = valueText(b.after);
  b.before = valueText(b.before);
  let recId = null;
  try { recId = b.recommendation_id ? new ObjectId(String(b.recommendation_id)) : null; } catch { recId = null; }

  const recs = await veCol(VE.recommendations);
  const changesCol = await veCol(VE.changes);
  if (!idxReady) { idxReady = true; changesCol.createIndex({ site_id: 1, event_id: 1 }, { unique: true, partialFilterExpression: { event_id: { $type: "string" } } }).catch(() => {}); }
  const eventId = typeof b.event_id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(b.event_id) ? b.event_id : null;
  if (eventId && b.action !== "check") {
    const seen = await changesCol.findOne({ site_id: v.site.site_id, event_id: eventId }, { projection: { _id: 1 } });
    if (seen) return NextResponse.json({ ok: true, duplicate: true });
  }
  const nowS = Date.now() / 1000;
  const evS = Number(b.event_at);
  const eventAt = new Date(1000 * (Number.isFinite(evS) && evS > nowS - 30 * 86400 && evS < nowS + 300 ? evS : nowS));
  // An apply is only ever recorded against an approved recommendation, for
  // exactly the field and text that were approved (no free-form applies).
  const applying = !suite && (b.action === "applied" || b.action === "check");
  if (applying && !recId) return NextResponse.json({ ok: false, error: "Only approved recommendations can be applied." }, { status: 409 });
  let rec = null;
  if (recId) {
    rec = await recs.findOne({ _id: recId, site_id: v.site.site_id });
    if (!rec) return NextResponse.json({ ok: false, error: "Recommendation not found." }, { status: 404 });
    if (applying) {
      if (!samePage(rec, b)) return NextResponse.json({ ok: false, error: "This recommendation was approved for a different page." }, { status: 409 });
      if (b.action === "applied" && rec.status === "applied") {
        // A retried record for a change that is already stored: accept once.
        const prev = await (await veCol(VE.changes)).findOne({ site_id: v.site.site_id, recommendation_id: String(recId), action: "applied" }, { sort: { at: -1 } });
        if (prev && sameApplied(b.field, prev.after, b.after)) return NextResponse.json({ ok: true, duplicate: true });
      }
      // A late record of an apply that was rolled back afterwards: still log it (history), checks below still apply.
      const late = b.action === "applied" && rec.status_event_at && eventAt < new Date(rec.status_event_at);
      if (rec.status !== "approved" && !late) return NextResponse.json({ ok: false, error: "Only approved recommendations can be applied." }, { status: 409 });
      const approvedField = rec.apply?.field || null;
      const approvedText = rec.apply?.value ?? rec.copy ?? null;
      if (approvedField !== b.field || approvedText == null || !sameApplied(b.field, approvedText, b.after)) {
        return NextResponse.json({ ok: false, error: "The text being applied is not the approved text." }, { status: 409 });
      }
    }
  }
  if (b.action === "check") return NextResponse.json({ ok: true });
  const doc = {
    site_id: v.site.site_id,
    action: b.action,
    recommendation_id: recId ? String(recId) : null,
    post_id: Number(b.post_id) || null,
    url: s(b.url, 2048),
    field: b.field,
    before: s(b.before, 2000),
    after: s(b.after, STRUCTURED_FIELDS.includes(b.field) ? 60000 : 2000),
    by: `wordpress:${s(b.by, 120) || "unknown"}`,
    ...(suite ? suiteFields(b) : { source: "doctorfizz" }),
    note: s(b.note, 300),
    purge: s(b.purge, 200),
    indexnow: s(b.indexnow, 200),
    approved_by: rec?.decided_by || null,
    approved_at: rec?.decided_at || null,
    event_id: eventId,
    at: eventAt,
    received_at: new Date(),
  };
  try { await changesCol.insertOne(doc); } catch (e) {
    if (e?.code === 11000) return NextResponse.json({ ok: true, duplicate: true }); // same event raced in twice
    throw e;
  }
  if (recId) {
    // Only the newest event decides the status (records can arrive out of order).
    await recs.updateOne(
      { _id: recId, $or: [{ status_event_at: { $exists: false } }, { status_event_at: null }, { status_event_at: { $lte: eventAt } }] },
      { $set: { status: b.action === "applied" ? "applied" : "approved", [`${b.action}_at`]: eventAt, status_event_at: eventAt } }
    );
  }
  // The page changed: tell Bing (when connected) so it recrawls it. Runs after the
  // response is sent, so the plugin (8 to 20 s timeouts) never waits on Bing.
  // Logged in ve_bing_submissions with the change id. Never fails the change record.
  if (b.action === "applied" && doc.url) {
    const site = v.site, url = doc.url, changeId = doc._id ? String(doc._id) : null;
    after(async () => {
      try {
        if (await getBingConn(site.site_id)) await submitBingUrls(site, [url], { reason: "applied", change_id: changeId });
      } catch { /* Bing is optional */ }
    });
  }
  // Applied or rolled back: resubmit the sitemap to Google (at most once an hour,
  // batched), put the URL on the Request Indexing list, and check the public page
  // shows the new text (again at +10 min and +1 h, run by the engine worker).
  if (doc.url) {
    const site = v.site;
    // A suite edit of a field the public page check cannot read (robots, focus keyword, redirect) gets no live check.
    const liveCheck = !suite || LIVE_CHECK_FIELDS.includes(doc.field);
    after(async () => { try { await afterChange(site, doc, { liveCheck }); } catch { /* never fails the change record */ } });
  }
  return NextResponse.json({ ok: true });
}
