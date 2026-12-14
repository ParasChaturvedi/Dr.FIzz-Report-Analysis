// POST /api/plugin-sites/:siteId/content-changes   (logged-in owner or key admin)
// GOAL-08 and GOAL-15: the approval screen for content changes and the QA loop.
// Body: { rec_id, action: "preview" | "apply" | "rollback" | "status", index? }
//   preview   asks the plugin for the before and after content of each change on the rec (nothing written),
//             stores before_hash per change as the approved page version, returns a line diff.
//   apply     only for an approved rec; sends each change with expect_hash = the previewed hash. The plugin
//             writes it, purges the cache and checks the live page. A confirmed live check is written to
//             ve_live_checks so the engine re-checks the changed URL and publishes a provisional score.
//   rollback  newest change first; the rec goes back to approved.
//   status    asks the plugin where each change stands (after a timeout).
// Contract: docs/content-changes-contract.md in the plugin repo. Every write is logged in ve_changes.
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { randomBytes } from "crypto";
import { getVisibleSite, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { keyState } from "@/lib/plugin/apiKeys";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { AF } from "@/lib/plugin/applyFollowup";
import { assertPublicHost, signRequest } from "@/lib/plugin/sites";
import { decryptJson } from "@/lib/tokenStore";
import { isOtherSite } from "@/lib/plugin/siteVerify";
import { CONTENT_ROUTE, buildBody, compactDiff, contentGate, errorText, lineDiff, liveCheckDoc } from "@/lib/plugin/contentChangesCore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const noStore = { "cache-control": "no-store" };
const json = (b, status = 200) => NextResponse.json(b, { status, headers: noStore });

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
    return { error: errorText(data?.code, data?.message), code: data?.code || null, status: r.status >= 400 ? r.status : 502, extra: data?.data || null };
  } catch (e) {
    return { error: e?.name === "AbortError" ? "The website did not answer in time. Check the status before trying again." : "Could not reach the website.", status: 504 };
  } finally { clearTimeout(timer); }
}

export async function POST(req, { params }) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);
  const { siteId } = await params;
  const found = await getVisibleSite(user, siteId);
  if (!found) return json({ error: "Website not found." }, 404);
  const site = found.site;
  if (isOtherSite(site)) return json({ error: "This website is not on WordPress, so DoctorFizz cannot write content changes to it." }, 409);
  if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
  if (!siteLiveness(site).live) return json({ error: "The plugin on this website is not connected." }, 409);
  const b = await req.json().catch(() => ({}));
  const action = String(b.action || "");
  if (!["preview", "apply", "rollback", "status"].includes(action)) return json({ error: "bad action" }, 400);
  let _id;
  try { _id = new ObjectId(String(b.rec_id)); } catch { return json({ error: "Recommendation not found." }, 404); }
  const recs = await veCol(VE.recommendations);
  const rec = await recs.findOne({ _id, site_id: site.site_id });
  if (!rec) return json({ error: "Recommendation not found." }, 404);
  const cc = rec.content_change;
  if (!cc || cc.status !== "ready" || !Array.isArray(cc.changes) || !cc.changes.length) {
    return json({ error: cc?.reason || "This recommendation has no content change the plugin can write." }, 409);
  }
  const idx = b.index == null ? cc.changes.map((_, i) => i) : [Number(b.index)].filter((i) => Number.isInteger(i) && i >= 0 && i < cc.changes.length);
  if (!idx.length) return json({ error: "bad index" }, 400);
  for (const i of idx) {
    const g = contentGate(site.meta, cc.changes[i].field);
    if (!g.ok) return json({ error: g.reason, gate: true }, 409);
  }
  const by = `app:${String(user.email || "").toLowerCase()}`;
  const now = new Date();

  if (action === "preview") {
    if (!["proposed", "approved", "applied_not_fixed"].includes(rec.status)) return json({ error: "Only open recommendations can be previewed." }, 409);
    const out = [];
    const set = {};
    for (const i of idx) {
      const r = await callPlugin(site, buildBody("preview", cc.changes[i]));
      if (r.error) { out.push({ index: i, error: r.error, code: r.code }); continue; }
      const d = r.data;
      set[`content_change.changes.${i}.preview`] = { before_hash: d.before_hash, after_hash: d.after_hash, would_change: !!d.would_change, editor: d.editor || null, at: now, by };
      out.push({ index: i, field: cc.changes[i].field, url: d.url || cc.changes[i].url, would_change: !!d.would_change, editor: d.editor || null,
        content_omitted: !!d.content_omitted, before: d.before ?? null, after: d.after ?? null,
        diff: d.content_omitted || d.before_content == null ? null : compactDiff(lineDiff(d.before_content, d.after_content)) });
    }
    if (Object.keys(set).length) await recs.updateOne({ _id, site_id: site.site_id }, { $set: set });
    return json({ ok: true, previews: out });
  }

  const changesCol = await veCol(VE.changes);
  if (action === "apply") {
    if (rec.status !== "approved") return json({ error: "Approve the recommendation first, after checking the before and after." }, 409);
    const results = [];
    for (const i of idx) {
      const ch = cc.changes[i];
      const hash = ch.preview?.before_hash;
      let body;
      try { body = buildBody("apply", ch, { expectHash: hash }); } catch (e) { results.push({ index: i, error: e.message }); continue; }
      const r = await callPlugin(site, body);
      if (r.error) {
        if (r.code === "dfve_content_changed") await recs.updateOne({ _id }, { $unset: { [`content_change.changes.${i}.preview`]: "" } });
        results.push({ index: i, error: r.error, code: r.code });
        continue;
      }
      const d = r.data;
      const live = d.live_check || null;
      await changesCol.insertOne({ site_id: site.site_id, action: "applied", kind: "content", recommendation_id: String(_id), change_id: ch.change_id,
        post_id: d.post_id || ch.post_id || null, url: d.url || ch.url, field: ch.field, before: d.before_hash || null, after: d.after_hash || null,
        value: ch.value, log_id: d.log_id ?? null, result: d.result, by, approved_by: rec.decided_by || null, approved_at: rec.decided_at || null,
        purge: d.purge || null, indexnow: d.indexnow || null, live_check: live, event_id: d.event_id || null,
        at: d.event_at ? new Date(d.event_at * 1000) : now, received_at: now }).catch((e) => { if (e?.code !== 11000) throw e; });
      const lc = liveCheckDoc({ siteId: site.site_id, url: d.url || ch.url, field: ch.field, recId: String(_id), changeId: ch.change_id, live, now });
      if (lc) await (await veCol(AF.live)).updateOne(lc.filter, lc.update, { upsert: true });
      await recs.updateOne({ _id }, { $set: { [`content_change.changes.${i}.applied`]: { at: now, result: d.result, live_check: live?.status || null, live_reason: live?.reason || null, log_id: d.log_id ?? null } }, $unset: { [`content_change.changes.${i}.rolled_back_at`]: "" } });
      results.push({ index: i, result: d.result, live_check: live?.status || null, live_reason: live?.reason || null });
    }
    const fresh = await recs.findOne({ _id }, { projection: { content_change: 1 } });
    const all = (fresh?.content_change?.changes || []).every((c) => c.applied && !c.rolled_back_at);
    if (all) await recs.updateOne({ _id, status: "approved" }, { $set: { status: "applied", applied_at: now, status_event_at: now } });
    return json({ ok: results.every((x) => !x.error), results,
      provisional: results.some((x) => x.live_check === "confirmed") ? "The changed page is re-checked and a provisional score is published, labelled provisional, until the next weekly crawl." : null });
  }

  if (action === "rollback") {
    const results = [];
    for (const i of [...idx].reverse()) {
      const ch = cc.changes[i];
      const r = await callPlugin(site, buildBody("rollback", ch));
      if (r.error) { results.push({ index: i, error: r.error, code: r.code }); continue; }
      const d = r.data;
      await changesCol.insertOne({ site_id: site.site_id, action: "rolled_back", kind: "content", recommendation_id: String(_id), change_id: ch.change_id,
        post_id: d.post_id || ch.post_id || null, url: d.url || ch.url, field: ch.field, before: d.before_hash || null, after: d.after_hash || null,
        log_id: d.log_id ?? null, by, live_check: d.live_check || null, event_id: d.event_id || null,
        at: d.event_at ? new Date(d.event_at * 1000) : now, received_at: now }).catch((e) => { if (e?.code !== 11000) throw e; });
      await (await veCol(AF.live)).deleteMany({ site_id: site.site_id, change_id: ch.change_id, rechecked_at: { $exists: false } });
      await recs.updateOne({ _id }, { $set: { [`content_change.changes.${i}.rolled_back_at`]: now }, $unset: { [`content_change.changes.${i}.applied`]: "" } });
      results.push({ index: i, result: d.result, live_check: d.live_check?.status || null });
    }
    if (results.some((x) => !x.error) && rec.status === "applied") await recs.updateOne({ _id, status: "applied" }, { $set: { status: "approved", rolled_back_at: now, status_event_at: now } });
    return json({ ok: results.every((x) => !x.error), results });
  }

  const results = [];
  for (const i of idx) {
    const r = await callPlugin(site, buildBody("status", cc.changes[i]));
    results.push(r.error ? { index: i, error: r.error, code: r.code } : { index: i, state: r.data.state, log_id: r.data.log_id ?? null });
  }
  return json({ ok: true, results });
}
