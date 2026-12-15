// POST /api/plugin-sites/actions  (logged-in user)
//   { action: "check",  website }        → what adding this website needs
//   { action: "link",   website, code }  → link with the 30 s code from WordPress
//   { action: "unlink", site_id }        → remove from this account (admin: any)
//   { action: "add_url", website }       → add a non-WordPress website by URL (spec decision 8): returns the
//                                          verification token and the meta tag, file and DNS TXT options
//   { action: "verify", site_id }        → check the meta tag, file and DNS TXT; verified sites get their first analysis
//   { action: "renew",  site_id }        → ask the admin to renew the key
//   { action: "decide", site_id, id, decision: "approved"|"rejected"|"not_applicable", reason? }
//                                        → approve, reject or mark not applicable a proposed recommendation
//                                          (linked account or admin; site live, key active). not_applicable needs a
//                                          reason; with a reason, rejected and not_applicable leave the scores (ENG-05)
//   { action: "analyze", site_id, location_name? } → queue a full analysis now (admin). For a client this is a
//                                        data refresh and follows the refresh allowance below.
//   { action: "refresh_state", site_id }  → refresh allowance, data date, next allowed refresh (admin: costs + history)
//   { action: "refresh", site_id }        → refresh the data now: admin always, client at most as often as the
//                                          allowance; refused whole when a monthly cost limit would be passed
//   { action: "refresh_allowance", site_id, allowance: "monthly"|"biweekly"|"weekly"|"daily" } → admin only
//   { action: "shortlist_edit", site_id, remove: [kw], add: [kw] }        → hand edits to the keyword shortlist
//   { action: "prompts_edit", site_id, remove_ids: [id], add: [{prompt, campaign}] } → new prompt set version
//   { action: "keyword_edit", site_id, from, to }                          → rename one shortlist keyword in place
//   { action: "prompt_edit", site_id, prompt_id | code, prompt?, campaign?, target_url? } → change one prompt in place
//   { action: "weights_get", site_id }                                     → latest scoring weights (or defaults) + history
//   { action: "weights_save", site_id, weights: {relevance, volume, winnability, intent} } → new weights version
//   { action: "profile_get", site_id }                                     → business profile (or a draft from the site) + history
//   { action: "profile_save", site_id, profile: {...} }                    → new business profile version
//   { action: "bing_connect", site_id, api_key } | { action: "bing_pull" | "bing_disconnect", site_id }
//                                        bing_pull and google_pull queue an engine job (B9-01): HTTP 202
//                                        { ok, queued: true, job_id, already }; poll job_status for the result
//   { action: "job_status", site_id, job_id } → one engine job of this website: { ok, job: {id, type, status, result, error, ...} }
//   { action: "feedback_auto", site_id, on: true|false } → admin only: Stage 07 auto feedback (ve_site_settings.auto_feedback)
//   { action: "auto_apply", site_id, on: true|false, max_per_run? } → owner or admin: AUTO-APPLY switch for the plugin
//                                        (ve_site_settings.auto_apply, default off; audit in ve_auto_apply_log)
//   { action: "bing_submit", site_id, urls: [url] }                       → submit URLs to Bing within the daily quota
//   { action: "csv_import", site_id, engine: "google"|"bing"|"google_ai"|"bing_ai", csv }
//                                        → Search Console or Bing export, Search Console generative AI
//                                          report, or Bing AI Performance (always a new snapshot)
//   { action: "clarity_connect", site_id, project_id, api_token } | { action: "clarity_pull" | "clarity_disconnect", site_id }
//                                        → Microsoft Clarity Data Export (token stored encrypted, never returned)
//   { action: "google_properties" | "google_select" | "google_pull" | "google_disconnect", site_id, ... }
//   { action: "gtm_list", site_id }      → Tag Manager accounts and containers (read only) + suggested container
//   { action: "gtm_select", site_id, account_id, container_id | null } → save (or clear) the container, then pull once
//   { action: "indexing_requested", site_id, ids: [id] }                  → mark Request Indexing rows as requested in Search Console
//   { action: "shortlist_suggestion", site_id, id, decision: "accept"|"dismiss", keywords?: [kw], prompt_ids?: [id] }
//                                        → accept (optionally only the picked keywords and prompts) or dismiss one
//                                          Stage 07 shortlist suggestion. Accepted ones are applied by the engine at
//                                          the start of next month, before that month's first AI run (paid data is monthly).
import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { checkWebsite, getVisibleSite, linkWebsite, requestRenewal, sessionUser, siteLiveness, unlinkSite } from "@/lib/plugin/access";
import { isKeyAdmin, keyState } from "@/lib/plugin/apiKeys";
import { VE, veCol } from "@/lib/plugin/dashboard";
import { setAutoApply } from "@/lib/plugin/autoApply";
import { getCollection } from "@/lib/cache/mongo";
import { logActivity } from "@/lib/auth/users";
import { ANALYZE_COUNTRIES, enqueuePull, jobStatus } from "@/lib/plugin/engineJobs";
import { connectBing, disconnectBing, getBingConn, importCsv, pullBing, submitBingUrls } from "@/lib/plugin/bingSite";
import { connectClarity, disconnectClarity, getClarityConn, pullClarity } from "@/lib/plugin/claritySite";
import { editKeyword, editKeywords, editPrompt, editPrompts, getWeights, saveWeights, weightsHistory } from "@/lib/plugin/shortlistEdit";
import { draftProfile, ensureProfileIndexes, getProfile, profileHistory, saveProfile } from "@/lib/plugin/businessProfile";
import { disconnectGoogle, getGoogleConn, guessGsc, listGoogleProperties, resubmitSitemaps, selectGoogleProperties, setGscWindow } from "@/lib/plugin/googleSite";
import { gtmState, guessContainer, listGtmContainers, pullGtm, selectGtmContainer } from "@/lib/plugin/gtmSite";
import { markRequested } from "@/lib/plugin/applyFollowup";
import { addSiteByUrl, isOtherSite, verifySite } from "@/lib/plugin/siteVerify";
import { DECIDABLE, DECISIONS, decisionUpdate } from "@/lib/plugin/recDecision";
import { ALLOWANCES, adminAnalyze, refreshState, requestRefresh, setRefreshAllowance } from "@/lib/plugin/refreshPolicy";
import { clientJob, clientRefresh, clientSkipped } from "@/lib/cost/clientSafe";
import { setAutoFeedback } from "@/lib/plugin/refreshCore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "cache-control": "no-store" };
const json = (d, status = 200) => NextResponse.json(d, { status, headers: noStore });

// Every website action goes to the admin activity log: who, what, which site, result.
// Secrets and file contents (Bing key, Clarity token, CSV) are never logged.
const LOGGED = { check: "checked a website", link: "linked a website", add_url: "added a website by URL", verify: "verified a website", unlink: "unlinked a website", renew: "asked for a key renewal",
  decide: "decided a recommendation", analyze: "started an analysis", shortlist_edit: "edited the keyword shortlist", profile_save: "saved the business profile", prompts_edit: "edited the prompt set",
  keyword_edit: "renamed a shortlist keyword", prompt_edit: "changed a prompt", weights_save: "saved the scoring weights",
  bing_connect: "connected Bing Webmaster", bing_pull: "queued a Bing data pull", bing_disconnect: "disconnected Bing", csv_import: "uploaded a CSV export", bing_submit: "submitted URLs to Bing",
  google_select: "chose Google properties", google_pull: "queued a Google data pull", google_disconnect: "disconnected Google", google_sitemaps: "resubmitted the sitemap", google_window: "set the Search Console window",
  indexing_requested: "marked URLs as requested for indexing", gtm_list: "listed Tag Manager containers", gtm_select: "chose the Tag Manager container",
  clarity_connect: "connected Microsoft Clarity", clarity_pull: "pulled Clarity data", clarity_disconnect: "disconnected Microsoft Clarity",
  shortlist_suggestion: "decided a shortlist suggestion", refresh: "asked for a data refresh", refresh_allowance: "set the data refresh allowance",
  feedback_auto: "set shortlist auto feedback", auto_apply: "set auto apply" };

export async function POST(req) {
  const user = await sessionUser(req);
  if (!user) return json({ error: "Please log in first." }, 401);
  const body = await req.json().catch(() => ({}));
  const res = await handle(req, user, body);
  const what = LOGGED[String(body.action || "")];
  if (what) {
    let err = null;
    if (res.status >= 400) { try { err = (await res.clone().json()).error; } catch {} }
    const target = body.website || (body.site_id ? await siteHost(body.site_id) : "");
    const extra = body.action === "decide" ? ` ${body.decision}` : body.action === "csv_import" ? ` (${body.engine})` : body.action === "bing_submit" ? ` (${Array.isArray(body.urls) ? body.urls.length : 0} URLs)` : body.action === "indexing_requested" ? ` (${Array.isArray(body.ids) ? body.ids.length : 0} URLs)` : body.action === "shortlist_edit" ? ` (+${(body.add || []).length} / -${(body.remove || []).length})` : body.action === "prompts_edit" ? ` (+${(body.add || []).length} / -${(body.remove_ids || []).length})`
      : body.action === "keyword_edit" ? ` ("${String(body.from || "").slice(0, 60)}" to "${String(body.to || "").slice(0, 60)}")`
      : body.action === "prompt_edit" ? ` (${String(body.prompt_id || body.code || "").slice(0, 20)})`
      : body.action === "shortlist_suggestion" ? ` ${body.decision === "accept" ? "accepted" : body.decision === "dismiss" ? "dismissed" : String(body.decision || "").slice(0, 20)}${body.decision === "accept" && (Array.isArray(body.keywords) || Array.isArray(body.prompt_ids)) ? ` (${Array.isArray(body.keywords) ? body.keywords.length : "all"} keywords, ${Array.isArray(body.prompt_ids) ? body.prompt_ids.length : "all"} prompts)` : ""}`
      : body.action === "refresh_allowance" ? ` (${String(body.allowance || "").slice(0, 20)})`
      : body.action === "auto_apply" ? ` (${body.on === true ? "on" : body.on === false ? "off" : "invalid"})`
      : body.action === "feedback_auto" ? ` (${body.on === true ? "on" : body.on === false ? "off" : "invalid"})`
      : body.action === "gtm_select" ? ` (${body.container_id ? `container ${String(body.container_id).slice(0, 20)}` : "cleared"})`
      : body.action === "weights_save" ? ` (${["relevance", "volume", "winnability", "intent"].map((k) => `${k} ${Number(body.weights?.[k])}`).join(", ")})` : "";
    await logActivity({ userId: user._id, email: user.email, type: "website", path: "/my-website",
      detail: `${what}${extra}${target ? ` ${target}` : ""}${err ? `, failed: ${err}` : ""}`.slice(0, 300),
      ua: req.headers.get("user-agent"), ip: (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || null });
  }
  return res;
}

// GTM container ids the latest DoctorFizz crawl found in the site's HTML (to suggest the container).
async function siteGtmIds(siteId) {
  try {
    const crawl = await (await getCollection("ve_crawls")).findOne({ site_id: siteId, status: "ok" }, { sort: { created_at: -1 }, projection: { _id: 1 } });
    return crawl ? await (await getCollection("ve_crawl_pages")).distinct("gtm_ids", { site_id: siteId, crawl_id: crawl._id }) : [];
  } catch { return []; }
}

async function siteHost(siteId) {
  try { return (await (await getCollection("plugin_sites")).findOne({ site_id: String(siteId) }, { projection: { host: 1 } }))?.host || ""; } catch { return ""; }
}

async function handle(req, user, body) {
  const action = String(body.action || "");

  if (action === "check") return json(await checkWebsite(user, body.website));
  if (action === "link") {
    const r = await linkWebsite(user, body.website, body.code);
    return r.ok ? json({ ok: true, site_id: r.site_id }) : json({ error: r.error, state: r.state || null }, r.status || 400);
  }
  if (action === "add_url") {
    const r = await addSiteByUrl(user, body.website);
    return r.ok ? json({ ok: true, site_id: r.site_id, already: !!r.already, verification: r.verification || null }) : json({ error: r.error, state: r.state || null }, r.status || 400);
  }
  if (action === "verify") {
    const r = await verifySite(user, String(body.site_id || ""));
    return r.ok ? json({ ok: true, site_id: r.site_id, method: r.method, checks: r.checks || [], job_id: r.job_id || null, already: !!r.already })
      : json({ error: r.error, state: r.state || null, checks: r.checks || [] }, r.status || 400);
  }
  if (action === "unlink") {
    const ok = await unlinkSite(user, String(body.site_id || ""));
    return ok ? json({ ok: true }) : json({ error: "Website not found." }, 404);
  }
  if (action === "renew") {
    const r = await requestRenewal(user, String(body.site_id || ""));
    return r.ok ? json({ ok: true, already: !!r.already }) : json({ error: r.error }, r.status || 400);
  }
  if (action === "decide") {
    const decision = String(body.decision || "");
    if (!DECISIONS.includes(decision)) return json({ error: "Choose approve, reject or not applicable." }, 400);
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (isOtherSite(found.site)) return json({ error: "This website is not on WordPress, so DoctorFizz cannot apply changes to it. Download the checklist CSV and make the changes on your website by hand." }, 409);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (!siteLiveness(found.site).live) return json({ error: "The plugin on this website is not connected." }, 409);
    let _id;
    try { _id = new ObjectId(String(body.id)); } catch { return json({ error: "Recommendation not found." }, 404); }
    const col = await veCol(VE.recommendations);
    const rec = await col.findOne({ _id, site_id: found.site.site_id, status: { $in: DECIDABLE } }, { projection: { evidence: 1, status: 1, rule_ids: 1, members: 1, apply: 1, post_id: 1, content_change: 1 } });
    const d = decisionUpdate({ decision, reason: body.reason, by: `app:${String(user.email || "").toLowerCase()}`, rec });
    if (d.error) return json({ error: d.error }, 400);
    if (!rec) return json({ error: "Recommendation not found or already decided." }, 404);
    const r = await col.updateOne({ _id, site_id: found.site.site_id, status: rec.status }, { $set: d.set });
    if (!r.matchedCount) return json({ error: "Recommendation not found or already decided." }, 404);
    return json({ ok: true });
  }
  if (action === "analyze") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (!siteLiveness(found.site).live) return json({ error: isOtherSite(found.site) ? "Verify this website first." : "The plugin on this website is not connected." }, 409);
    const loc = body.location_name ? String(body.location_name) : null;
    if (loc && !ANALYZE_COUNTRIES.includes(loc)) return json({ error: "Choose a country from the list." }, 400);
    // A client running the analysis is a data refresh: same allowance window and cost limits (server side).
    if (!isKeyAdmin(user)) {
      const r = await requestRefresh(found.site, { isAdmin: false, by: `app:${String(user.email || "").toLowerCase()}`, location_name: loc });
      return r.ok ? json({ ok: true, job_id: r.job_id, already: false, next_allowed_at: r.next_allowed_at })
        : json({ error: r.error, next_allowed_at: r.next_allowed_at || null, skipped: clientSkipped(r.skipped) }, r.status || 400);
    }
    // Admin run (REF-06): an admin_manual cost pull and a ve_refresh_audit record, then the job.
    const r = await adminAnalyze(found.site, { by: `app:${String(user.email || "").toLowerCase()}`, location_name: loc });
    return r.ok ? json({ ok: true, job_id: r.job_id, already: r.already }) : json({ error: r.error }, 503);
  }
  if (action === "job_status") {
    // getVisibleSite: a client only reaches jobs of the websites linked to their own account.
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const job = await jobStatus(found.site.site_id, body.job_id);
    // REF-06: a client never sees the job's cost figures, estimates or money notes.
    return job ? json({ ok: true, job: isKeyAdmin(user) ? job : clientJob(job) }) : json({ error: "Job not found." }, 404);
  }
  if (action === "feedback_auto") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (!isKeyAdmin(user)) return json({ error: "Only the DoctorFizz admin can switch auto feedback." }, 403);
    const r = await setAutoFeedback(veCol, { site: found.site, on: body.on, by: `app:${String(user.email || "").toLowerCase()}` });
    return r.ok ? json(r) : json({ error: r.error }, 400);
  }
  if (action === "auto_apply") {
    // getVisibleSite: the owner (linked account) or the DoctorFizz admin; anyone else gets 404.
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (isOtherSite(found.site)) return json({ error: "This website is not on WordPress, so there is no plugin to apply changes." }, 409);
    const r = await setAutoApply({ site: found.site, on: body.on, max: body.max_per_run ?? null, by: `app:${String(user.email || "").toLowerCase()}` });
    return r.ok ? json(r) : json({ error: r.error }, 400);
  }
  if (action === "refresh_state" || action === "refresh" || action === "refresh_allowance") {
    // getVisibleSite: a client only reaches the websites linked to their own account (404 otherwise).
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const admin = isKeyAdmin(user);
    const by = `app:${String(user.email || "").toLowerCase()}`;
    if (action === "refresh_state") {
      const st = await refreshState(found.site, admin);
      return json({ ok: true, refresh: admin ? st : clientRefresh(st) });
    }
    if (action === "refresh_allowance") {
      // REF-05: the per website override of the user's refresh permission. Admin only; "user" (or empty) clears it.
      if (!admin) return json({ error: "Only the DoctorFizz admin can change this." }, 403);
      const raw = body.allowance == null ? "user" : String(body.allowance);
      const allowance = raw === "" || raw === "user" ? null : raw;
      if (allowance && !ALLOWANCES.some((a) => a.key === allowance)) return json({ error: "Choose Use the user's setting, Monthly, Every 2 weeks, Weekly or Daily." }, 400);
      const r = await setRefreshAllowance(found.site, allowance, by);
      return r.ok ? json({ ...r, refresh: await refreshState(found.site, true) }) : json({ error: r.error }, 400);
    }
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (!siteLiveness(found.site).live) return json({ error: isOtherSite(found.site) ? "Verify this website first." : "The plugin on this website is not connected." }, 409);
    const r = await requestRefresh(found.site, { isAdmin: admin, by });
    // REF-05/06: a client gets no estimate and skipped parts by name only; the admin keeps both.
    return r.ok ? json({ ok: true, job_id: r.job_id, next_allowed_at: r.next_allowed_at, ...(admin ? { estimate: r.estimate } : {}) })
      : json({ error: r.error, next_allowed_at: r.next_allowed_at || null, skipped: admin ? r.skipped || [] : clientSkipped(r.skipped) }, r.status || 400);
  }
  if (action.startsWith("bing_") || action === "csv_import") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const sid = found.site.site_id;
    if (action === "bing_disconnect") return json(await disconnectBing(sid));
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    const by = `app:${String(user.email || "").toLowerCase()}`;
    if (action === "csv_import") {
      if (body.engine === "google" && (await getGoogleConn(sid))?.status === "connected") return json({ error: "Search Console is connected, so its data is pulled automatically every week. No upload needed." }, 409);
      if (body.engine === "bing" && (await getBingConn(sid))) return json({ error: "Bing Webmaster is connected, so its data is pulled automatically every week. No upload needed." }, 409);
      // The AI reports (google_ai, bing_ai) are not in either API, so they are uploaded even when connected.
      const r = await importCsv(found.site, { engine: String(body.engine || ""), csv: body.csv }, by);
      return r.ok ? json(r) : json({ error: r.error }, 400);
    }
    if (action === "bing_connect") {
      const r = await connectBing(found.site, body.api_key, by);
      if (r.error) return json({ error: r.error }, 400);
      return json({ ...r, pull: await pullBing(found.site, await getBingConn(sid)) });
    }
    if (action === "bing_pull") {
      const conn = await getBingConn(sid);
      if (!conn) return json({ error: "Connect Bing Webmaster first." }, 409);
      const r = await enqueuePull(found.site, "bing_pull", { by });
      return r.ok ? json({ ok: true, queued: true, job_id: r.job_id, already: r.already }, 202) : json({ error: r.error }, 503);
    }
    if (action === "bing_submit") {
      if (!(await getBingConn(sid))) return json({ error: "Connect Bing Webmaster first." }, 409);
      const urls = Array.isArray(body.urls) ? body.urls.slice(0, 100).map(String) : [];
      if (!urls.length) return json({ error: "Add at least one URL." }, 400);
      const r = await submitBingUrls(found.site, urls, { reason: "manual" });
      return r.ok ? json({ ok: true, ...r }) : json({ error: r.error }, 409);
    }
  }
  if (action === "shortlist_suggestion") {
    const decision = String(body.decision || "");
    if (!["accept", "dismiss"].includes(decision)) return json({ error: "Choose accept or dismiss." }, 400);
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    let _id;
    try { _id = new ObjectId(String(body.id)); } catch { return json({ error: "Suggestion not found." }, 404); }
    const col = await veCol(VE.shortlistSuggestions);
    const by = `app:${String(user.email || "").toLowerCase()}`;
    const sug = await col.findOne({ _id, site_id: found.site.site_id });
    if (!sug) return json({ error: "Suggestion not found." }, 404);
    if (decision === "dismiss") {
      // An accepted suggestion can still be dismissed until the engine applies it.
      const r = await col.updateOne({ _id, status: { $in: ["suggested", "accepted"] } }, { $set: { status: "dismissed", dismissed_at: new Date(), dismissed_by: by } });
      if (!r.matchedCount) return json({ error: `This suggestion is already ${sug.status}.` }, 409);
      return json({ ok: true, status: "dismissed" });
    }
    const pick = (arr, allowed, keyOf) => (Array.isArray(allowed) ? (() => { const set = new Set(allowed.slice(0, 200).map((x) => String(x).trim().toLowerCase())); return arr.filter((x) => set.has(String(keyOf(x) ?? "").trim().toLowerCase())); })() : arr);
    const addAll = Array.isArray(sug.add_keywords) ? sug.add_keywords : [];
    const dropAll = Array.isArray(sug.drop_prompts) ? sug.drop_prompts : [];
    const add = pick(addAll, body.keywords, (x) => x.keyword);
    const drop = pick(dropAll, body.prompt_ids, (x) => x.prompt_id);
    if (!add.length && !drop.length) return json({ error: "Pick at least one keyword or prompt to accept." }, 400);
    const r = await col.updateOne({ _id, status: "suggested" }, { $set: {
      status: "accepted", accepted_at: new Date(), accepted_by: by, add_keywords: add, drop_prompts: drop,
      // The full lists as suggested, kept so the record shows what was left out.
      suggested_add_keywords: addAll, suggested_drop_prompts: dropAll,
    } });
    if (!r.matchedCount) return json({ error: `This suggestion is already ${sug.status}.` }, 409);
    return json({ ok: true, status: "accepted", keywords: add.length, prompts: drop.length });
  }
  if (action === "indexing_requested") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const r = await markRequested(found.site.site_id, body.ids, `app:${String(user.email || "").toLowerCase()}`);
    return r.error ? json({ error: r.error }, 400) : json(r);
  }
  if (action.startsWith("clarity_")) {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const sid = found.site.site_id;
    if (action === "clarity_disconnect") return json(await disconnectClarity(sid));
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    if (action === "clarity_connect") {
      const r = await connectClarity(found.site, body.project_id, body.api_token, `app:${String(user.email || "").toLowerCase()}`);
      return r.error ? json({ error: r.error }, 400) : json(r);
    }
    if (action === "clarity_pull") {
      const conn = await getClarityConn(sid);
      if (!conn) return json({ error: "Connect Microsoft Clarity first." }, 409);
      return json({ ok: true, pull: await pullClarity(found.site, conn, "manual") });
    }
  }
  if (action === "profile_get" || action === "profile_save") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (action === "profile_get") {
      const profile = await getProfile(found.site.site_id);
      return json({ ok: true, profile: profile || (await draftProfile(found.site)), history: await profileHistory(found.site.site_id) });
    }
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    await ensureProfileIndexes();
    const r = await saveProfile(found.site, body.profile, `app:${String(user.email || "").toLowerCase()}`);
    return r.ok ? json(r) : json({ error: r.error }, 400);
  }
  if (action === "shortlist_edit" || action === "prompts_edit") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    const by = `app:${String(user.email || "").toLowerCase()}`;
    const arr = (x) => (Array.isArray(x) ? x.slice(0, 100) : []);
    const r = action === "shortlist_edit"
      ? await editKeywords(found.site, { remove: arr(body.remove), add: arr(body.add) }, by)
      : await editPrompts(found.site, { remove_ids: arr(body.remove_ids), add: arr(body.add) }, by);
    return r.ok ? json(r) : json({ error: r.error }, 400);
  }
  if (action === "keyword_edit" || action === "prompt_edit" || action === "weights_get" || action === "weights_save") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const sid = found.site.site_id;
    if (action === "weights_get") return json({ ok: true, ...(await getWeights(sid)), history: await weightsHistory(sid) });
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    const by = `app:${String(user.email || "").toLowerCase()}`;
    let r;
    if (action === "weights_save") {
      if (!body.weights || typeof body.weights !== "object") return json({ error: "Send the four weights." }, 400);
      r = await saveWeights(found.site, body.weights, by);
    } else if (action === "keyword_edit") {
      r = await editKeyword(found.site, { from: body.from, to: body.to }, by);
    } else {
      const input = { prompt_id: body.prompt_id, code: body.code };
      for (const k of ["prompt", "campaign", "target_url"]) if (Object.prototype.hasOwnProperty.call(body, k)) input[k] = body[k];
      r = await editPrompt(found.site, input, by);
    }
    return r.ok ? json(r) : json({ error: r.error }, 400);
  }
  if (action.startsWith("google_")) {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const sid = found.site.site_id;
    if (action === "google_disconnect") return json(await disconnectGoogle(sid));
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    const conn = await getGoogleConn(sid);
    if (!conn) return json({ error: "Connect Google first." }, 409);
    try {
      if (action === "google_properties") {
        const p = await listGoogleProperties(conn);
        return json({ ...p, suggested_gsc: guessGsc(p.gsc, found.site.host) });
      }
      if (action === "google_select") {
        const p = await listGoogleProperties(conn);
        const gsc = body.gsc_property ? String(body.gsc_property) : null;
        const ga4 = body.ga4_property ? String(body.ga4_property) : null;
        if (gsc && !(p.gsc || []).some((x) => x.id === gsc)) return json({ error: "That Search Console property is not in this Google account." }, 400);
        const ga = ga4 ? (p.ga4 || []).find((x) => x.id === ga4) : null;
        if (ga4 && !ga) return json({ error: "That GA4 property is not in this Google account." }, 400);
        const r = await selectGoogleProperties(sid, { gsc_property: gsc, ga4_property: ga4, ga4_name: ga?.name || null });
        if (r.error) return json({ error: r.error }, 400);
        // The pull itself runs as an engine job (row 125): 202 + job_id, the page follows job_status.
        const fresh = await getGoogleConn(sid);
        if (fresh?.status !== "connected") return json({ ok: true, queued: false, pull: null });
        const q = await enqueuePull(found.site, "google_pull", { by: `app:${String(user.email || "").toLowerCase()}` });
        return q.ok ? json({ ok: true, queued: true, job_id: q.job_id, already: q.already }, 202) : json({ ok: true, queued: false, pull: null, error: q.error });
      }
      if (action === "google_window") {
        const r = await setGscWindow(sid, body.days);
        return r.error ? json({ error: r.error }, 400) : json(r);
      }
      if (action === "google_sitemaps") {
        if (!conn.gsc_property) return json({ error: "Choose the Search Console property first." }, 409);
        const r = await resubmitSitemaps(found.site, conn, "manual");
        return r.error ? json({ error: r.error }, 409) : json({ ok: true, ...r });
      }
      if (action === "google_pull") {
        if (conn.status !== "connected") return json({ error: "Choose the Search Console and GA4 properties first." }, 409);
        // Search Console, GA4 and (with a chosen container) Tag Manager, pulled by the engine job (B9-01).
        const r = await enqueuePull(found.site, "google_pull", { by: `app:${String(user.email || "").toLowerCase()}` });
        return r.ok ? json({ ok: true, queued: true, job_id: r.job_id, already: r.already }, 202) : json({ error: r.error }, 503);
      }
    } catch (e) {
      return json({ error: `Google: ${String(e?.message || e).slice(0, 200)}` }, 502);
    }
  }
  if (action === "gtm_list" || action === "gtm_select") {
    const found = await getVisibleSite(user, String(body.site_id || ""));
    if (!found) return json({ error: "Website not found." }, 404);
    const sid = found.site.site_id;
    if (keyState(found.key) !== "active") return json({ error: "Access for this website has ended. Request a renewal first." }, 409);
    const conn = await getGoogleConn(sid);
    if (!conn) return json({ error: "Connect Google first." }, 409);
    if (gtmState(conn) === "needs_reconnect") return json({ error: "Connect Google again to add Tag Manager (read only).", state: "needs_reconnect" }, 409);
    try {
      if (action === "gtm_list") {
        const r = await listGtmContainers(conn);
        return json({ ok: true, ...r, selected: conn.gtm || null, suggested: guessContainer(r.accounts, await siteGtmIds(sid)) });
      }
      const r = await selectGtmContainer(conn, { account_id: body.account_id, container_id: body.container_id ? String(body.container_id) : null });
      if (r.error) return json({ error: r.error }, 400);
      if (r.cleared) return json({ ok: true, gtm: null });
      return json({ ok: true, gtm: r.gtm, pull: await pullGtm(found.site, await getGoogleConn(sid)) });
    } catch (e) {
      return json({ error: `Tag Manager: ${String(e?.message || e).slice(0, 200)}` }, 502);
    }
  }
  return json({ error: "Unsupported request." }, 400);
}
