// src/lib/cost/reportScope.js
// Report tool pulls (REF-05, REF-06). Every paid report route runs inside a cost scope, so each DataForSEO, Claude,
// Moz, PSI, ApyHub and RapidAPI call it makes is written to ve_cost_events under one pull of one user.
//
// Which pull a request belongs to:
//   1. the x-df-pull header, when it names an open report pull (< 3 hours) of the same user (or of nobody, when
//      the request has no session and the pull has no user);
//   2. else the newest open report pull (< 3 hours) of this user for the SAME website (the client sends x-df-host,
//      the website of the run, on every report call; the competitor routes forward it). Never a pull of another
//      website: two reports of one user never mix;
//   3. else a new pull. Trigger: first_pull when this user has no closed report pull for the host yet, else rerun
//      (D2: reruns with changed inputs are allowed and ledgered as "rerun").
// A request with no session is still recorded: user null, unauthenticated: true on the pull.
// A refresh pull (opened by POST /api/report/pull/start with refresh) makes the cache layer skip every paid cache
// entry older than the pull (D3: a refresh pulls all paid data again; only the GEO prompt set is reused).
import { getCollection } from "@/lib/cache/mongo";
import { getSessionUser, readSessionCookie } from "@/lib/auth/session";
import { rankOf } from "@/lib/auth/adminUsers";
import { withCostScope } from "@/lib/cost/context";
import { openPull } from "@/lib/cost/events";
import { OPEN_PULL_MS, PULLS, bareHost } from "@/lib/cost/schema";
import { stageOfRequest } from "@/lib/cost/stages";
import { canRefreshAt, effectiveCadence, latestAllowedDataDate, nextAllowedAt } from "@/lib/refresh/allowance";

export const REPORT_REFRESH_STATE = "report_refresh_state";
const HOST_FIELDS = ["targetDomain", "domain", "url", "website", "websiteUrl", "website_url", "site_url", "siteUrl", "host", "target", "clientDomain", "client_domain"];
const LOCK_MS = 60000;

function hostFromObject(o, depth = 0) {
  if (!o || typeof o !== "object" || depth > 2) return null;
  for (const k of HOST_FIELDS) if (typeof o[k] === "string" && o[k].trim()) return bareHost(o[k]);
  for (const k of ["businessData", "business", "data", "input"]) { const h = hostFromObject(o[k], depth + 1); if (h) return h; }
  return null;
}

export async function hostOfRequest(req) {
  const h = req.headers.get("x-df-host");
  if (h) return bareHost(h);
  try {
    const sp = new URL(req.url).searchParams;
    for (const k of HOST_FIELDS) if (sp.get(k)) return bareHost(sp.get(k));
  } catch {}
  if (req.method !== "GET" && /json/i.test(req.headers.get("content-type") || "")) {
    try { return hostFromObject(await req.clone().json()); } catch {}
  }
  return null;
}

export const scopeFromPull = (p) => ({
  pull_id: p._id, product: "report", trigger: p.trigger, user_id: p.user_id || null, user_email: p.user_email || null,
  site_id: null, host: p.host || null, report_id: p.report_id || null, refresh_id: null, job_id: null,
  refresh: !!p.refresh, fresh_since: p.refresh ? p.started_at : null, stage: null,
});

// A pull named by x-df-pull stays usable while it is open and active: started, or last charged, < 3 hours ago.
const activeSince = (p) => [p.started_at, p.last_event_at].filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;

async function hasClosedPull(pu, host, userId) {
  if (!host) return false;
  return !!(await pu.findOne({ product: "report", host, user_id: userId || null, status: "closed" }, { projection: { _id: 1 } }));
}

// Resolve (or open) the pull of this request. Returns a cost scope, or null when there is no database.
export async function resolveReportScope(req, { user = undefined } = {}) {
  const pu = await getCollection(PULLS);
  if (!pu) return null;
  let u = user;
  if (u === undefined) {
    const sid = readSessionCookie(req);
    u = sid ? (await getSessionUser(sid))?.user || null : null;
  }
  const userId = u ? String(u._id) : null;
  const since = new Date(Date.now() - OPEN_PULL_MS);
  const hdr = req.headers.get("x-df-pull");
  const host = await hostOfRequest(req);
  if (hdr) {
    const p = await pu.findOne({ _id: String(hdr), product: "report" });
    // Same user, and the same website when both are known: a refresh pull of one website must never make another
    // website's calls skip the paid cache (that would be a refresh without the permission check).
    const sameHost = !p?.host || !host || p.host === host;
    if (p && p.status === "open" && activeSince(p) >= since && (p.user_id || null) === userId && sameHost) return scopeFromPull(p);
  }
  // Fallback (no or stale header): this user's open pull of the same website only, never another website's.
  const q = { product: "report", status: "open", started_at: { $gte: since }, user_id: userId, host: host || null };
  const open = await pu.find(q).sort({ started_at: -1 }).limit(1).next();
  if (open) return scopeFromPull(open);
  const trigger = (await hasClosedPull(pu, host, userId)) ? "rerun" : "first_pull";
  const doc = await openPull({ product: "report", trigger, user: u ? { id: userId, email: u.email } : null, host,
    extra: u ? {} : { unauthenticated: true } });
  return scopeFromPull(doc);
}

// Wrap a route handler: (req, ctx) => Response. The handler runs inside the pull's cost scope.
export function withReportCost(handler) {
  return async function costScoped(req, ctx) {
    let scope = null;
    try {
      scope = await resolveReportScope(req);
      if (scope) scope = { ...scope, stage: stageOfRequest(req) }; // REF-06c
    } catch (e) { console.warn("[cost] report scope:", e?.message); }
    return scope ? withCostScope(scope, () => handler(req, ctx)) : handler(req, ctx);
  };
}

// Date of the report data for a host (D1): the start of the newest closed first pull, refresh or admin run that
// fetched paid data; else the newest paid cache entry for the host (reports from before the ledger).
export async function reportDataDate(host) {
  const h = bareHost(host);
  if (!h) return null;
  const pu = await getCollection(PULLS);
  const p = pu ? await pu.find({ product: "report", host: h, status: "closed", trigger: { $in: ["first_pull", "refresh", "admin_manual"] }, events: { $gt: 0 } })
    .sort({ started_at: -1 }).limit(1).next() : null;
  if (p?.started_at) return p.started_at;
  const dc = await getCollection("data_cache");
  const d = dc ? await dc.find({ domain: h, data_type: { $regex: "^(dataforseo:|crawl-|report:)" } }, { projection: { fetched_at: 1 } })
    .sort({ fetched_at: -1 }).limit(1).next() : null;
  return d?.fetched_at || null;
}

// What the client may see: can_refresh, next_allowed_at, data_date. Never the cadence or a cost.
export async function reportRefreshState(user, host, now = new Date()) {
  const dataDate = await reportDataDate(host);
  if (rankOf(user) >= 1) return { can_refresh: true, next_allowed_at: null, data_date: dataDate ? new Date(dataDate).toISOString() : null };
  const { cadence } = effectiveCadence({ user });
  const rc = await getCollection(REPORT_REFRESH_STATE);
  const st = rc ? await rc.findOne({ host: bareHost(host), user_id: String(user._id) }) : null;
  const last = [dataDate, st?.last_refresh_at].filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;
  const next = nextAllowedAt(last, cadence);
  return { can_refresh: canRefreshAt(last, cadence, now), next_allowed_at: next && next > now ? next.toISOString() : null,
    data_date: dataDate ? new Date(dataDate).toISOString() : null };
}

// Start a report pull. refresh: the person pressed "Refresh data". Returns { ok, pull_id, trigger, ... } or { status, error }.
export async function startReportPull({ user, host, refresh = false, now = new Date() }) {
  const h = bareHost(host);
  if (!h) return { status: 400, error: "Website missing." };
  const pu = await getCollection(PULLS);
  if (!pu) return { status: 503, error: "Database unavailable." };
  const userId = String(user._id);
  const admin = rankOf(user) >= 1;
  if (!refresh) {
    const trigger = (await hasClosedPull(pu, h, userId)) ? "rerun" : "first_pull";
    const doc = await openPull({ product: "report", trigger, user: { id: userId, email: user.email }, host: h, now });
    const st = await reportRefreshState(user, h, now);
    return { ok: true, pull_id: doc._id, trigger, ...st };
  }
  const rc = await getCollection(REPORT_REFRESH_STATE);
  if (!rc) return { status: 503, error: "Database unavailable." };
  try { await rc.createIndex({ host: 1, user_id: 1 }, { unique: true }); } catch {}
  const state = await reportRefreshState(user, h, now);
  if (!admin && !state.can_refresh) {
    return { status: 429, error: `Next refresh possible from ${formatDay(state.next_allowed_at)}.`, next_allowed_at: state.next_allowed_at, data_date: state.data_date };
  }
  // Atomic claim: two presses at once cannot both start a refresh. A client also needs the last refresh to be
  // older than the window.
  const { cadence } = effectiveCadence({ user });
  const conds = [{ $or: [{ lock_until: { $exists: false } }, { lock_until: null }, { lock_until: { $lte: now } }] }];
  if (!admin) conds.push({ $or: [{ last_refresh_at: { $exists: false } }, { last_refresh_at: null }, { last_refresh_at: { $lte: latestAllowedDataDate(now, cadence) } }] });
  try {
    await rc.findOneAndUpdate({ host: h, user_id: userId, $and: conds },
      { $set: { last_refresh_at: now, lock_until: new Date(now.getTime() + LOCK_MS), user_email: user.email || null }, $setOnInsert: { host: h, user_id: userId } },
      { upsert: true });
  } catch (e) {
    if (e?.code === 11000) return { status: 409, error: "A refresh was started a moment ago.", next_allowed_at: state.next_allowed_at, data_date: state.data_date };
    throw e;
  }
  const trigger = admin ? "admin_manual" : "refresh";
  const doc = await openPull({ product: "report", trigger, user: { id: userId, email: user.email }, host: h, refresh: true, now });
  await rc.updateOne({ host: h, user_id: userId }, { $set: { last_pull_id: doc._id, lock_until: null } });
  try {
    const audit = await getCollection("ve_refresh_audit");
    await audit?.insertOne({ site_id: null, host: h, product: "report", event: "report_refresh_started", at: now, by: `app:${String(user.email || "").toLowerCase()}`,
      role: admin ? "admin" : "client", user_id: userId, pull_id: doc._id, cadence });
  } catch {}
  const after = await reportRefreshState(user, h, now);
  return { ok: true, pull_id: doc._id, trigger, can_refresh: after.can_refresh, next_allowed_at: admin ? null : nextAllowedAt(now, cadence).toISOString(), data_date: after.data_date };
}

export function formatDay(iso) {
  if (!iso) return "soon";
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}
