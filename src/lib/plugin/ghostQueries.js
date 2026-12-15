// src/lib/plugin/ghostQueries.js
// Ghost queries (2026-12-15), database side: the list view and the owner actions shared by the app
// routes (/api/plugin-sites/:siteId/ghost-queries/...) and the plugin's signed channel
// (/api/plugin/ghost-queries/action, /api/plugin/dashboard data.ghost_queries, /api/plugin/changes ghost_* events).
// Every action is approved by a person pressing a button, logged in ve_changes, and reversible
// (draft page = trash, link = the plugin's exact internal_link rollback). Nothing is published here.
import { ObjectId } from "mongodb";
import { randomBytes } from "crypto";
import { getCollection } from "@/lib/cache/mongo";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { assertPublicHost, signRequest } from "@/lib/plugin/sites";
import { decryptJson } from "@/lib/tokenStore";
import { CONTENT_ROUTE, buildBody, contentGate, errorText } from "@/lib/plugin/contentChangesCore";
import { decisionUpdate } from "@/lib/plugin/recDecision";
import { GHOST_RULES, GHOST_EVENTS, buildGhostView, ghostActions, ghostEventSet, linkChange } from "@/lib/plugin/ghostQueriesCore";
import { col as creditCol, core as creditCore, reserveForSite } from "@/lib/credits/index";

const OPEN_JOBS = ["queued", "running"];
const PRIORITY_HIGH = 10;

async function googleProperty(siteId) {
  const c = await getCollection(VE.connections);
  const conn = c ? await c.findOne({ site_id: siteId, provider: "google", status: "connected" }, { sort: { updated_at: -1 }, projection: { gsc_property: 1 } }) : null;
  return conn?.gsc_property || null;
}

async function latestSnapshot(siteId) {
  const c = await veCol(VE.gsc);
  if (!c) return null;
  return c.findOne({ site_id: siteId, status: "ok" }, { sort: { created_at: -1 }, projection: { created_at: 1, window_days: 1, country: 1, ghost_rows: 1, ghost_meta: 1 } });
}

async function ghostRecs(siteId) {
  const c = await veCol(VE.recommendations);
  if (!c) return [];
  return c.find({ site_id: siteId, rule_id: { $in: GHOST_RULES } }, { sort: { created_at: -1 }, limit: 200 }).toArray();
}

// GET view. withContent: include the draft HTML (the plugin needs it to create the page locally).
export async function loadGhostView(site, { withContent = false, includeClosed = true } = {}) {
  const [property, snapshot, recs] = await Promise.all([googleProperty(site.site_id), latestSnapshot(site.site_id), ghostRecs(site.site_id)]);
  return buildGhostView({ recs, snapshot, property, withContent, includeClosed });
}

async function findRec(site, recId) {
  let _id;
  try { _id = new ObjectId(String(recId)); } catch { return null; }
  const c = await veCol(VE.recommendations);
  const rec = c ? await c.findOne({ _id, site_id: site.site_id, rule_id: { $in: GHOST_RULES } }) : null;
  return rec;
}

async function logChange(site, rec, doc) {
  const c = await veCol(VE.changes);
  if (!c) return;
  await c.insertOne({ site_id: site.site_id, kind: "ghost_query", recommendation_id: String(rec._id), query: rec.query || null, received_at: new Date(), at: new Date(), ...doc })
    .catch((e) => { if (e?.code !== 11000) throw e; });
}

// Signed call to the plugin's content route (same contract as /api/plugin-sites/:siteId/content-changes).
async function callPlugin(site, body) {
  let secret;
  try { secret = decryptJson(site.secret_enc).secret; } catch { return { error: "credential error", status: 500 }; }
  const base = String(site.site_url || "").replace(/\/+$/, "");
  let u;
  try { u = new URL(`${base}/wp-json${CONTENT_ROUTE}`); } catch { return { error: "bad site address", status: 400 }; }
  try { await assertPublicHost(u.host); } catch { return { error: "The website address does not resolve to a public server.", status: 409 }; }
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomBytes(16).toString("hex");
  const sig = signRequest(secret, { ts, nonce, method: "POST", path: CONTENT_ROUTE, body: raw });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 40000);
  try {
    const r = await fetch(u, { method: "POST", redirect: "manual", signal: ctl.signal, body: raw,
      headers: { "content-type": "application/json", "x-df-site": site.site_id, "x-df-timestamp": ts, "x-df-nonce": nonce, "x-df-signature": sig } });
    const data = await r.json().catch(() => null);
    if (r.ok && data?.ok) return { data };
    return { error: errorText(data?.code, data?.message), code: data?.code || null, status: r.status >= 400 ? r.status : 502 };
  } catch (e) {
    return { error: e?.name === "AbortError" ? "The website did not answer in time." : "Could not reach the website.", status: 504 };
  } finally { clearTimeout(timer); }
}

// (a) Draft page. No draft text yet: queue the engine job ghost_draft (202 {job_id}).
// Draft text ready and via "app": the plugin creates it as a WordPress DRAFT through the content route (field ghost_page).
// Draft text ready and via "plugin": the draft is returned so the plugin creates it locally (it reports ghost_page_created).
export async function ghostDraft(site, recId, { by, via = "app" } = {}) {
  const rec = await findRec(site, recId);
  if (!rec) return { status: 404, body: { ok: false, error: "Ghost query not found." } };
  const act = ghostActions(rec).draft;
  if (!act.allowed) return { status: 409, body: { ok: false, error: act.reason, reason: rec.ghost?.page?.post_id ? "draft_exists" : "not_allowed" } };
  const recs = await veCol(VE.recommendations);
  const now = new Date();
  const ready = rec.ghost?.status === "draft_ready" && rec.ghost?.page_change?.value?.content_html;
  if (!ready) {
    const jobs = await getCollection("ve_jobs");
    if (!jobs) return { status: 503, body: { ok: false, error: "DB unavailable" } };
    const open = await jobs.findOne({ type: "ghost_draft", site_id: site.site_id, status: { $in: OPEN_JOBS } }, { projection: { _id: 1, payload: 1 } });
    if (open && String(open.payload?.rec_id) !== String(rec._id)) return { status: 409, body: { ok: false, error: "Another draft is being written for this website. Try again in a few minutes.", reason: "busy" } };
    let jobId = open ? String(open._id) : null;
    if (!open) {
      // client credits: the draft (a Claude call on the engine) holds ghost_draft credits; the engine settles the
      // hold when the job finishes and gives it back when the job fails.
      const credit = await reserveForSite(site, "ghost_draft", { by: by || via, ttlMs: creditCore.HOLD_TTL_MS });
      if (!credit.ok) return { status: credit.code === "UNCHECKED" ? 503 : 402, body: { ok: false, error: credit.error, code: credit.code === "PRICE_NOT_SET" ? "PRICE_NOT_SET" : credit.code === "UNCHECKED" ? "CREDITS_UNCHECKED" : "OUT_OF_CREDITS" } };
      let r;
      try {
        r = await jobs.insertOne({ type: "ghost_draft", site_id: site.site_id, host: site.host || null, payload: { rec_id: String(rec._id), ...(credit.hold_id ? { credit_hold_id: credit.hold_id } : {}) },
          status: "queued", attempts: 0, lease_until: null, worker_id: null, heartbeat_at: null, progress: null, result: null, error: null,
          created_at: now, started_at: null, finished_at: null, requested_by: by || via, reason: "ghost_query", priority: PRIORITY_HIGH });
      } catch (e) { if (credit.hold_id) await creditCore.release(creditCol, credit.hold_id, { reason: "enqueue error" }); throw e; }
      jobId = String(r.insertedId);
      if (credit.hold_id) await creditCore.attachJob(creditCol, credit.hold_id, jobId);
    }
    await recs.updateOne({ _id: rec._id }, { $set: { "ghost.status": "draft_queued", "ghost.job_id": jobId, "ghost.draft_error": null, "ghost.updated_at": now } });
    await logChange(site, rec, { action: "ghost_draft_queued", by: by || via, job_id: jobId });
    return { status: 202, body: { ok: true, job_id: jobId } };
  }
  const change = rec.ghost.page_change;
  if (via === "plugin") {
    return { status: 200, body: { ok: true, create: { rec_id: String(rec._id), change_id: change.change_id, post_status: "draft", post_type: "page", ...change.value } } };
  }
  const gate = contentGate(site.meta, "ghost_page");
  if (!gate.ok) return { status: 409, body: { ok: false, error: gate.reason, gate: true } };
  const pv = await callPlugin(site, buildBody("preview", change));
  if (pv.error) return { status: pv.status || 502, body: { ok: false, error: pv.error, code: pv.code } };
  const r = await callPlugin(site, buildBody("apply", change, { expectHash: pv.data.before_hash, liveCheck: false }));
  if (r.error) return { status: r.status || 502, body: { ok: false, error: r.error, code: r.code } };
  const d = r.data;
  const set = ghostEventSet({ kind: "ghost_page_created", post_id: d.post_id, url: d.url, edit_url: d.edit_url }, rec, now);
  if (set) await recs.updateOne({ _id: rec._id }, { $set: set });
  await logChange(site, rec, { action: "applied", kind: "content", field: "ghost_page", change_id: change.change_id, post_id: d.post_id || null, url: d.url || null,
    after: d.after_hash || null, log_id: d.log_id ?? null, by: by || via, event: "ghost_page_created" });
  return { status: 200, body: { ok: true, change_id: change.change_id, post_id: d.post_id || null, url: d.url || null, post_status: "draft" } };
}

// (b) Internal link on the picked page, anchor = the search. Only to a live page.
export async function ghostLink(site, recId, { by, via = "app" } = {}) {
  const rec = await findRec(site, recId);
  if (!rec) return { status: 404, body: { ok: false, error: "Ghost query not found." } };
  const act = ghostActions(rec).link;
  if (!act.allowed) {
    const notLive = /Publish/.test(act.reason || "");
    return { status: 409, body: { ok: false, error: act.reason, reason: notLive ? "not_live" : "not_allowed" } };
  }
  const change = linkChange(rec);
  if (!change) return { status: 409, body: { ok: false, error: "The link target is not known yet.", reason: "not_live" } };
  if (via === "plugin") {
    // The plugin applies the change locally with its internal_link apply (exact rollback) and reports ghost_link.
    return { status: 200, body: { ok: true, change_id: change.change_id, change } };
  }
  const gate = contentGate(site.meta, "internal_link");
  if (!gate.ok) return { status: 409, body: { ok: false, error: gate.reason, gate: true } };
  const pv = await callPlugin(site, buildBody("preview", change));
  if (pv.error) return { status: pv.status || 502, body: { ok: false, error: pv.error, code: pv.code } };
  if (pv.data && pv.data.would_change === false) return { status: 409, body: { ok: false, error: "The link is already on the page.", reason: "no_change" } };
  const r = await callPlugin(site, buildBody("apply", change, { expectHash: pv.data.before_hash }));
  if (r.error) return { status: r.status || 502, body: { ok: false, error: r.error, code: r.code } };
  const d = r.data;
  const now = new Date();
  const recs = await veCol(VE.recommendations);
  await recs.updateOne({ _id: rec._id }, { $set: { "ghost.link": { change_id: change.change_id, url: change.url, value: change.value, post_id: d.post_id || null,
    applied_at: now, rolled_back_at: null, via: "app" }, "ghost.updated_at": now } });
  await logChange(site, rec, { action: "applied", kind: "content", field: "internal_link", change_id: change.change_id, post_id: d.post_id || null, url: d.url || change.url,
    before: d.before_hash || null, after: d.after_hash || null, value: change.value, log_id: d.log_id ?? null, by: by || via, event: "ghost_link" });
  return { status: 200, body: { ok: true, change_id: change.change_id } };
}

export async function ghostDismiss(site, recId, { by, reason } = {}) {
  const rec = await findRec(site, recId);
  if (!rec) return { status: 404, body: { ok: false, error: "Ghost query not found." } };
  const u = decisionUpdate({ decision: "rejected", reason, by, rec });
  if (u.error) return { status: 400, body: { ok: false, error: u.error } };
  const recs = await veCol(VE.recommendations);
  await recs.updateOne({ _id: rec._id, site_id: site.site_id }, { $set: { ...u.set, "ghost.dismissed_at": new Date() } });
  await logChange(site, rec, { action: "ghost_dismissed", by, reason: u.set.exception?.reason || null });
  return { status: 200, body: { ok: true } };
}

// Rollback of the link (exact restore by the plugin) or of the draft page (moved to trash by the plugin).
export async function ghostRollback(site, recId, changeId, { by } = {}) {
  const rec = await findRec(site, recId);
  if (!rec) return { status: 404, body: { ok: false, error: "Ghost query not found." } };
  const g = rec.ghost || {};
  const recs = await veCol(VE.recommendations);
  const now = new Date();
  let change = null, field = null;
  if (g.link?.change_id && g.link.change_id === changeId) { change = { change_id: changeId, field: "internal_link", url: g.link.url, post_id: g.link.post_id || null }; field = "internal_link"; }
  else if (g.page_change?.change_id && g.page_change.change_id === changeId && g.page?.post_id) {
    if (g.page.status === "publish") return { status: 409, body: { ok: false, error: "The page is published. Unpublish it in WordPress first, then undo.", reason: "published" } };
    change = { change_id: changeId, field: "ghost_page", post_id: g.page.post_id }; field = "ghost_page";
  }
  if (!change) return { status: 404, body: { ok: false, error: "There is no change with this id on this ghost query." } };
  const r = await callPlugin(site, buildBody("rollback", change));
  if (r.error) return { status: r.status || 502, body: { ok: false, error: r.error, code: r.code } };
  const set = field === "internal_link"
    ? ghostEventSet({ kind: "ghost_link_rolled_back" }, rec, now)
    : ghostEventSet({ kind: "ghost_page_trashed" }, rec, now);
  await recs.updateOne({ _id: rec._id }, { $set: set });
  await logChange(site, rec, { action: "rolled_back", kind: "content", field, change_id: changeId, post_id: r.data?.post_id || change.post_id || null, by,
    log_id: r.data?.log_id ?? null, event: field === "internal_link" ? "ghost_link_rolled_back" : "ghost_page_trashed" });
  return { status: 200, body: { ok: true } };
}

// A ghost_* event the plugin records ({kind, recommendation_id|rec_id, post_id, url, change_id, edit_url, event_id}).
export async function ghostEvent(site, b) {
  if (!GHOST_EVENTS.includes(b?.kind)) return { status: 400, body: { ok: false, error: "bad kind" } };
  const rec = await findRec(site, b.rec_id || b.recommendation_id);
  if (!rec) return { status: 404, body: { ok: false, error: "Ghost query not found." } };
  const eventId = typeof b.event_id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(b.event_id) ? b.event_id : null;
  const changes = await veCol(VE.changes);
  if (eventId && changes && await changes.findOne({ site_id: site.site_id, event_id: eventId }, { projection: { _id: 1 } })) return { status: 200, body: { ok: true, duplicate: true } };
  const set = ghostEventSet(b, rec, new Date());
  if (!set) return { status: 400, body: { ok: false, error: "The event is missing its page." } };
  const recs = await veCol(VE.recommendations);
  // A page published with a draft created elsewhere: keep the existing page id.
  await recs.updateOne({ _id: rec._id }, { $set: set });
  await logChange(site, rec, { action: "event", event: b.kind, post_id: Number(b.post_id) || null, url: typeof b.url === "string" ? b.url.slice(0, 500) : null,
    change_id: typeof b.change_id === "string" ? b.change_id.slice(0, 40) : null, by: typeof b.by === "string" ? b.by.slice(0, 120) : "plugin", ...(eventId ? { event_id: eventId } : {}),
    self_reported: b.kind === "ghost_inspect_clicked" });
  return { status: 200, body: { ok: true } };
}

// Session access for the app routes: { user, site } or { error, status }. write: the plugin must be live for actions.
export async function ghostAccess(req, siteId, { write = false } = {}) {
  const { getVisibleSite, sessionUser, siteLiveness } = await import("@/lib/plugin/access");
  const { keyState } = await import("@/lib/plugin/apiKeys");
  const { isOtherSite } = await import("@/lib/plugin/siteVerify");
  const user = await sessionUser(req);
  if (!user) return { error: "Please log in first.", status: 401 };
  const found = await getVisibleSite(user, siteId);
  if (!found) return { error: "Website not found.", status: 404 };
  const site = found.site;
  if (write) {
    if (isOtherSite(site)) return { error: "This website is not on WordPress, so DoctorFizz cannot create pages or links on it.", status: 409 };
    if (keyState(found.key) !== "active") return { error: "Access for this website has ended. Request a renewal first.", status: 409 };
    if (!siteLiveness(site).live) return { error: "The plugin on this website is not connected.", status: 409 };
  }
  return { user, site, by: `app:${String(user.email || "").toLowerCase()}` };
}
