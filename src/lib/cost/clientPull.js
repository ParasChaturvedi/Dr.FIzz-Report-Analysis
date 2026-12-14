// src/lib/cost/clientPull.js
// Browser side of the report pull (REF-06): each report run carries its own pull id from POST /api/report/pull/start,
// sent as x-df-pull (with x-df-host, the website of the run) on every report API call, so the server never has to
// guess which run a call belongs to and two websites never mix. No cost, no cadence: only the pull id.
//
// The pull is kept in sessionStorage (this tab) as { id, host, at, used }. ReportRefreshButton stores a refresh pull
// in the same key; starting the run for that website then reuses it.
export const PULL_KEY = "drfizz:pull";
export const PULL_IDLE_MS = 3 * 3600 * 1000; // same as the server's OPEN_PULL_MS
const REPORT_API = /^\/api\/(seo|report|keywords|competitors|onboarding)(\/|$)/;
const NO_HEADER = /^\/api\/report\/(pull|refresh-state)\b/;

export const bareHost = (h) => String(h || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].split("?")[0].replace(/:\d+$/, "").replace(/^www\./, "") || null;

function store() {
  try { return typeof window !== "undefined" ? window.sessionStorage : null; } catch { return null; }
}

// The stored pull of this website, when it is still usable; else null.
export function readPull(host, now = Date.now()) {
  const s = store();
  const h = bareHost(host);
  if (!s || !h) return null;
  try {
    const p = JSON.parse(s.getItem(PULL_KEY) || "null");
    if (!p?.id || bareHost(p.host) !== h) return null;
    if (now - Number(p.used || p.at || 0) > PULL_IDLE_MS) return null;
    return p;
  } catch { return null; }
}

export function savePull(p) {
  const s = store();
  if (!s || !p?.id) return;
  try { s.setItem(PULL_KEY, JSON.stringify({ id: p.id, host: bareHost(p.host), at: p.at || Date.now(), used: Date.now(), ...(p.refresh ? { refresh: true } : {}) })); } catch {}
}

export function clearPull(id = null) {
  const s = store();
  if (!s) return;
  try {
    const p = JSON.parse(s.getItem(PULL_KEY) || "null");
    if (!id || p?.id === id) s.removeItem(PULL_KEY);
  } catch { try { s.removeItem(PULL_KEY); } catch {} }
}

function touch(p) {
  const s = store();
  if (!s || !p) return;
  try { s.setItem(PULL_KEY, JSON.stringify({ ...p, used: Date.now() })); } catch {}
}

// A pull being started: report calls of the same website made meanwhile wait for it (no call runs without its id).
let pending = null;

// The pull of this website's run: the stored one when still usable (a refresh pull included), else a new one from
// the server. Returns the pull id, or null (not signed in, offline): the server then groups by website itself.
export async function ensureReportPull(host, { fetchImpl } = {}) {
  const h = bareHost(host);
  if (!h) return null;
  const have = readPull(h);
  if (have) { touch(have); return have.id; }
  if (pending?.host === h) return pending.promise;
  clearPull();
  const promise = startPull(h, fetchImpl);
  pending = { host: h, promise };
  try { return await promise; } finally { if (pending?.promise === promise) pending = null; }
}

async function startPull(h, fetchImpl) {
  try {
    const f = fetchImpl || (typeof window !== "undefined" ? window.fetch.bind(window) : fetch);
    const r = await f("/api/report/pull/start", { method: "POST", headers: { "content-type": "application/json", "x-df-host": h }, body: JSON.stringify({ host: h }) });
    if (!r.ok) return null;
    const d = await r.json().catch(() => ({}));
    if (!d?.pull_id) return null;
    savePull({ id: d.pull_id, host: h, at: Date.now() });
    return d.pull_id;
  } catch { return null; }
}

// The website of the run in progress (written by onboarding step 1).
export function currentSite() {
  try { return bareHost(JSON.parse(window.localStorage.getItem("websiteData") || "{}")?.site || ""); } catch { return null; }
}

// Headers a report API call should carry, or null. Pure apart from storage reads; used by the fetch hook.
export function pullHeadersFor(url, { site = currentSite(), origin = typeof window !== "undefined" ? window.location.origin : "", ignorePull = false } = {}) {
  let u;
  try { u = new URL(url, origin || "http://localhost"); } catch { return null; }
  if (origin && u.origin !== origin) return null;
  if (!REPORT_API.test(u.pathname) || NO_HEADER.test(u.pathname)) return null;
  if (ignorePull) return { pull: null, headers: {} };
  const p = site ? readPull(site) : null;
  if (!p) return null;
  return { pull: p, headers: { "x-df-pull": p.id, "x-df-host": bareHost(p.host) } };
}

// Add x-df-pull / x-df-host to every same origin report API call of this tab. Installed once.
export function installPullHeaders() {
  if (typeof window === "undefined" || window.__dfPullFetch) return;
  const orig = window.fetch.bind(window);
  window.__dfPullFetch = true;
  window.fetch = function dfPullFetch(input, init) {
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      const site = currentSite();
      if (url && pending && pending.host === site && pullHeadersFor(url, { site, origin: window.location.origin, ignorePull: true })) {
        return pending.promise.catch(() => null).then(() => window.fetch(input, init));
      }
      const add = url ? pullHeadersFor(url, { site }) : null;
      if (add) {
        const headers = new Headers(init?.headers || (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
        for (const [k, v] of Object.entries(add.headers)) if (!headers.has(k)) headers.set(k, v);
        touch(add.pull);
        return orig(input, { ...(init || {}), headers });
      }
    } catch { /* never block a request over the pull header */ }
    return orig(input, init);
  };
}
