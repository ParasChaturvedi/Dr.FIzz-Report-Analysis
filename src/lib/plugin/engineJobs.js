// src/lib/plugin/engineJobs.js
// The app only queues engine work (PDF p.6); the Python engine on the VPS claims
// and runs it (engine/dfve/jobs.py). Same job shape on both sides.
import { ObjectId } from "mongodb";
import { getCollection } from "@/lib/cache/mongo";

const jobsCol = () => getCollection("ve_jobs");
const OPEN = ["queued", "running"];

// Countries DataForSEO can target from the app's picker (location_name values).
export const ANALYZE_COUNTRIES = [
  "India", "United States", "United Kingdom", "Canada", "Australia", "United Arab Emirates",
  "Singapore", "Ireland", "New Zealand", "South Africa", "Germany", "France", "Netherlands", "Spain", "Italy",
];

// Queue an analysis unless one is already queued or running for the site.
// payload: extra job payload fields, e.g. a data refresh ({ refresh: true, reuse_prompt_set: true, ... }, refreshCore.js).
export async function enqueueAnalyze(site, { by = "app", reason = "manual", location_name = null, payload = null } = {}) {
  const c = await jobsCol();
  if (!c || !site?.site_id) return { error: "DB unavailable" };
  const open = await c.findOne({ type: "analyze", site_id: site.site_id, status: { $in: OPEN } });
  if (open) return { ok: true, job_id: String(open._id), already: true };
  const now = new Date();
  const doc = {
    type: "analyze", site_id: site.site_id, host: site.host || null,
    payload: { ...(payload && typeof payload === "object" ? payload : {}), ...(location_name ? { location_name } : {}) },
    status: "queued", attempts: 0, lease_until: null, worker_id: null, heartbeat_at: null,
    progress: null, result: null, error: null, created_at: now, started_at: null, finished_at: null,
    requested_by: by, reason,
  };
  const r = await c.insertOne(doc);
  return { ok: true, job_id: String(r.insertedId), already: false };
}

// Latest analysis job for the dashboard (what is running, what happened last).
export async function latestAnalyze(siteId) {
  const c = await jobsCol();
  if (!c) return null;
  const j = await c.findOne({ type: "analyze", site_id: siteId }, { sort: { created_at: -1 } });
  if (!j) return null;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return {
    id: String(j._id), status: j.status, reason: j.reason || null, attempts: j.attempts || 0,
    progress: j.progress ? { step: j.progress.step, detail: j.progress.detail || "", at: iso(j.progress.at) } : null,
    error: j.error || null, result: j.result || null, location_name: j.payload?.location_name || null,
    refresh: j.payload?.refresh === true, refresh_role: j.payload?.refresh_role || null,
    created_at: iso(j.created_at), started_at: iso(j.started_at), finished_at: iso(j.finished_at),
  };
}

// Search Console + GA4 (+ Tag Manager) and Bing Webmaster pulls run as engine jobs (B9-01): the button
// queues one and the page polls job_status. The engine worker calls back into /api/engine/google-pull or
// /api/engine/bing-pull (this server holds the Google client secret). One open pull job per site and kind.
export const PULL_JOB_TYPES = ["google_pull", "bing_pull"];
const PRIORITY_HIGH = 10; // engine/dfve/jobs.py PRIORITY_HIGH: a person is waiting for it

export async function enqueuePull(site, type, { by = "app" } = {}) {
  if (!PULL_JOB_TYPES.includes(type)) return { error: "Unknown pull." };
  const c = await jobsCol();
  if (!c || !site?.site_id) return { error: "DB unavailable" };
  const open = await c.findOne({ type, site_id: site.site_id, status: { $in: OPEN } }, { projection: { _id: 1 } });
  if (open) return { ok: true, job_id: String(open._id), already: true };
  const now = new Date();
  const r = await c.insertOne({
    type, site_id: site.site_id, host: site.host || null, payload: {},
    status: "queued", attempts: 0, lease_until: null, worker_id: null, heartbeat_at: null,
    progress: null, result: null, error: null, created_at: now, started_at: null, finished_at: null,
    requested_by: by, reason: "manual", priority: PRIORITY_HIGH,
  });
  return { ok: true, job_id: String(r.insertedId), already: false };
}

// One job of this site, for the page that polls it. null when the id is not this site's job.
export async function jobStatus(siteId, jobId) {
  const c = await jobsCol();
  if (!c || !siteId) return null;
  let _id;
  try { _id = new ObjectId(String(jobId)); } catch { return null; }
  const j = await c.findOne({ _id, site_id: siteId }, { projection: { type: 1, status: 1, result: 1, error: 1, attempts: 1, created_at: 1, started_at: 1, finished_at: 1, progress: 1 } });
  if (!j) return null;
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return { id: String(j._id), type: j.type, status: j.status, result: j.result || null, error: j.error || null, attempts: j.attempts || 0,
    progress: j.progress ? { step: j.progress.step || null, detail: j.progress.detail || "" } : null,
    created_at: iso(j.created_at), started_at: iso(j.started_at), finished_at: iso(j.finished_at) };
}
