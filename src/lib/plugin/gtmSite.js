// src/lib/plugin/gtmSite.js
// Google Tag Manager for one website, read only (scope tagmanager.readonly). It
// rides on the site's Google connection (ve_connections, provider "google"): the
// same encrypted refresh token, no new secret. The chosen container is stored on
// that connection as conn.gtm; the weekly pull (free, Tag Manager API v2) writes
// ve_gtm_snapshots, which the engine's gtm rule family reads.
//
// States (gtmState):
//   not_connected       Google is not connected for this site
//   needs_reconnect     Google was connected before Tag Manager was asked for (scope missing)
//   choose_container    Tag Manager allowed, no container chosen yet
//   connected           container chosen; pulled weekly with Search Console and GA4
//
// The Tag Manager API quota is small, so every call here is sequential and a pull
// makes at most 2 + MAX_WORKSPACES requests.
import { google } from "googleapis";
import { getCollection } from "@/lib/cache/mongo";
import { authFor, TAGMANAGER_SCOPE, gtmScopeEnabled } from "@/lib/plugin/googleSite";

const MAX_ACCOUNTS = 20;
const MAX_WORKSPACES = 3;
const MAX_TAGS = 300;
const connCol = () => getCollection("ve_connections");
const apiError = (e) => String(e?.errors?.[0]?.message || e?.response?.data?.error?.message || e?.message || "request failed").slice(0, 200);
const apiCode = (e) => Number(e?.code || e?.response?.status || 0);

export const canReadGtm = (conn) => String(conn?.scope || "").split(/\s+/).includes(TAGMANAGER_SCOPE);

export function gtmState(conn) {
  if (!conn) return "not_connected";
  if (!canReadGtm(conn)) return "needs_reconnect";
  return conn.gtm?.container_id ? "connected" : "choose_container";
}

const tm = (conn) => google.tagmanager({ version: "v2", auth: authFor(conn) });

// accounts.list + accounts.containers.list: every web container the Google account can read.
export async function listGtmContainers(conn) {
  if (!canReadGtm(conn)) return { accounts: [], errors: ["Tag Manager is not allowed on this Google connection yet. Connect Google again to add it."] };
  const api = tm(conn);
  const errors = [];
  const accounts = [];
  let list = [];
  try {
    list = (await api.accounts.list({})).data.account || [];
  } catch (e) {
    return { accounts: [], errors: [`Tag Manager accounts: ${apiError(e)}`] };
  }
  for (const a of list.slice(0, MAX_ACCOUNTS)) {
    try {
      const cs = (await api.accounts.containers.list({ parent: a.path || `accounts/${a.accountId}` })).data.container || [];
      accounts.push({
        account_id: a.accountId, name: a.name || null,
        containers: cs.map((c) => ({ container_id: c.containerId, public_id: c.publicId || null, name: c.name || null,
          usage_context: c.usageContext || [], domain_names: c.domainName || [] })),
      });
    } catch (e) {
      errors.push(`Containers of ${a.name || a.accountId}: ${apiError(e)}`);
    }
  }
  if (list.length > MAX_ACCOUNTS) errors.push(`Only the first ${MAX_ACCOUNTS} of ${list.length} Tag Manager accounts are listed.`);
  return { accounts, errors };
}

// The container whose GTM id is on the website, when exactly one listed container matches.
export function guessContainer(accounts, gtmIdsOnSite) {
  const ids = new Set(gtmIdsOnSite || []);
  const hits = (accounts || []).flatMap((a) => a.containers.filter((c) => ids.has(c.public_id)).map((c) => ({ account_id: a.account_id, ...c })));
  return hits.length === 1 ? hits[0] : null;
}

// Save the chosen container on the Google connection. container_id null clears it.
export async function selectGtmContainer(conn, { account_id, container_id }) {
  const c = await connCol();
  if (!container_id) {
    await c.updateOne({ _id: conn._id }, { $set: { gtm: null, updated_at: new Date() } });
    return { ok: true, cleared: true };
  }
  const { accounts, errors } = await listGtmContainers(conn);
  const acc = accounts.find((a) => a.account_id === String(account_id || ""));
  const cont = acc?.containers.find((x) => x.container_id === String(container_id));
  if (!cont) return { error: errors[0] || "That Tag Manager container is not in this Google account." };
  const gtm = { account_id: acc.account_id, account_name: acc.name, container_id: cont.container_id, public_id: cont.public_id,
    container_name: cont.name, usage_context: cont.usage_context, selected_at: new Date() };
  await c.updateOne({ _id: conn._id }, { $set: { gtm, updated_at: new Date() } });
  return { ok: true, gtm };
}

// ── version summary (pure, exported for tests) ──
const GA4_TYPES = { gaawc: "measurementId", googtag: "tagId", gaawe: "measurementIdOverride" };
const param = (list, key) => (list || []).find((p) => p.key === key)?.value ?? null;

// A "{{Name}}" reference to a constant variable resolves to its value; anything else stays unresolved.
function resolveRef(value, variables) {
  const m = /^\{\{(.+)\}\}$/.exec(String(value || "").trim());
  if (!m) return { value: value || null, ref: null };
  const v = (variables || []).find((x) => x.name === m[1]);
  if (v && v.type === "c") return { value: param(v.parameter, "value"), ref: value };
  return { value: null, ref: value };
}

// One tag: name, type, paused, firing trigger names, and for GA4 / Google tags the measurement ID.
export function summarizeTag(t, triggerNames, variables) {
  const out = { tag_id: t.tagId || null, name: t.name || null, type: t.type || null, paused: !!t.paused,
    firing_triggers: (t.firingTriggerId || []).map((id) => triggerNames[id] || builtInTrigger(id)) };
  const key = GA4_TYPES[t.type];
  if (key) {
    let raw = param(t.parameter, key);
    if (!raw && t.type === "gaawe") raw = param(t.parameter, "measurementId");
    const r = resolveRef(raw, variables);
    const id = r.value && /^(G|GT)-[A-Z0-9]+$/.test(String(r.value).trim()) ? String(r.value).trim() : null;
    out.measurement_id = id && id.startsWith("G-") ? id : null;
    out.google_tag_id = id;
    out.measurement_id_ref = id ? null : (r.ref || raw || null); // a variable that is not a constant (lookup table, etc.)
  }
  return out;
}
// GTM's built in All Pages trigger has a fixed id; other built in ids are shown as their id.
const BUILT_IN = { 2147479553: "All Pages" };
const builtInTrigger = (id) => BUILT_IN[id] || `trigger ${id}`;

const fpDate = (fp) => (/^\d{12,14}$/.test(String(fp || "")) ? new Date(Number(fp)) : null);

export function summarizeVersion(v) {
  const triggers = (v.trigger || []).map((t) => ({ trigger_id: t.triggerId, name: t.name || null, type: t.type || null }));
  const triggerNames = Object.fromEntries(triggers.map((t) => [t.trigger_id, t.name]));
  const tags = (v.tag || []).slice(0, MAX_TAGS).map((t) => summarizeTag(t, triggerNames, v.variable));
  const byType = {};
  for (const x of v.variable || []) byType[x.type || "unknown"] = (byType[x.type || "unknown"] || 0) + 1;
  const ga4 = tags.filter((t) => t.measurement_id && !t.paused).map((t) => t.measurement_id);
  return {
    live_version_id: v.containerVersionId || null, live_version_name: v.name || null,
    // The Tag Manager API has no publish time; the version fingerprint is when the version was saved.
    published_at: fpDate(v.fingerprint), published_at_source: fpDate(v.fingerprint) ? "version_fingerprint" : null,
    tags, tag_count: (v.tag || []).length, paused_count: tags.filter((t) => t.paused).length,
    triggers, trigger_count: triggers.length,
    variables: { count: (v.variable || []).length, by_type: byType, built_in: (v.builtInVariable || []).length },
    ga4_measurement_ids: [...new Set(ga4)],
  };
}

// Weekly pull (free). Inserts one ve_gtm_snapshots doc; never throws for an API error.
export async function pullGtm(site, conn) {
  if (!conn?.gtm?.container_id || !canReadGtm(conn)) return null;
  const g = conn.gtm;
  const parent = `accounts/${g.account_id}/containers/${g.container_id}`;
  const doc = { site_id: site.site_id, host: site.host, account_id: g.account_id, container_id: g.container_id, public_id: g.public_id,
    container_name: g.container_name || null, status: "ok", error: null, created_at: null };
  const api = tm(conn);
  try {
    const live = await api.accounts.containers.versions.live({ parent });
    Object.assign(doc, summarizeVersion(live.data || {}), { no_live_version: false });
  } catch (e) {
    if (apiCode(e) === 404) {
      // Never published: honest empty live version, not an error.
      Object.assign(doc, { live_version_id: null, live_version_name: null, published_at: null, published_at_source: null, tags: [], tag_count: 0,
        paused_count: 0, triggers: [], trigger_count: 0, variables: { count: 0, by_type: {}, built_in: 0 }, ga4_measurement_ids: [], no_live_version: true });
    } else {
      Object.assign(doc, { status: "error", error: `Tag Manager live version: ${apiError(e)}`.slice(0, 300) });
    }
  }
  if (doc.status === "ok") {
    try {
      const ws = (await api.accounts.containers.workspaces.list({ parent })).data.workspace || [];
      const out = [];
      for (const w of ws.slice(0, MAX_WORKSPACES)) {
        try {
          const st = (await api.accounts.containers.workspaces.getStatus({ path: w.path })).data || {};
          const changes = st.workspaceChange || [];
          out.push({ workspace_id: w.workspaceId, name: w.name || null, changes: changes.length, conflicts: (st.mergeConflict || []).length,
            changed: changes.slice(0, 20).map((c) => ({ status: c.changeStatus || null, kind: Object.keys(c).find((k) => k !== "changeStatus") || null,
              name: Object.values(c).find((x) => x && typeof x === "object")?.name || null })) });
        } catch (e) {
          out.push({ workspace_id: w.workspaceId, name: w.name || null, changes: null, conflicts: null, error: apiError(e) });
        }
      }
      const known = out.filter((w) => w.changes != null);
      Object.assign(doc, { workspaces: out, workspaces_total: ws.length, workspaces_error: null,
        // null when no workspace status could be read (never a made up 0)
        unpublished_changes: known.length ? known.reduce((n, w) => n + w.changes, 0) : null });
    } catch (e) {
      Object.assign(doc, { workspaces: null, workspaces_total: null, unpublished_changes: null, workspaces_error: `Tag Manager workspaces: ${apiError(e)}`.slice(0, 300) });
    }
  }
  doc.fetched_at = doc.created_at = new Date();
  await (await getCollection("ve_gtm_snapshots")).insertOne(doc);
  const summary = { status: doc.status, error: doc.error, tags: doc.tag_count ?? null, unpublished_changes: doc.unpublished_changes ?? null };
  await (await connCol()).updateOne({ _id: conn._id }, { $set: { "gtm.last_pull_at": doc.created_at, "gtm.last_pull": summary } });
  return summary;
}

// Dashboard shape (dashboard.js `gtm`). Never the token. snap = latest ve_gtm_snapshots doc or null.
export function gtmDashboard(conn, snap) {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  const state = gtmScopeEnabled() || canReadGtm(conn) ? gtmState(conn) : "unavailable";
  const g = conn?.gtm || null;
  return {
    state,
    container: g ? { account_id: g.account_id, account_name: g.account_name || null, container_id: g.container_id, public_id: g.public_id,
      container_name: g.container_name || null, selected_at: iso(g.selected_at), last_pull_at: iso(g.last_pull_at), last_pull: g.last_pull || null } : null,
    snapshot: snap && g && snap.container_id === g.container_id ? {
      status: snap.status, error: snap.error || null, fetched_at: iso(snap.fetched_at || snap.created_at), public_id: snap.public_id,
      live_version_id: snap.live_version_id ?? null, live_version_name: snap.live_version_name ?? null, no_live_version: !!snap.no_live_version,
      published_at: iso(snap.published_at), published_at_source: snap.published_at_source || null,
      tag_count: snap.tag_count ?? null, paused_count: snap.paused_count ?? null, trigger_count: snap.trigger_count ?? null,
      variables: snap.variables || null, ga4_measurement_ids: snap.ga4_measurement_ids || [],
      unpublished_changes: snap.unpublished_changes ?? null, workspaces: snap.workspaces || null, workspaces_error: snap.workspaces_error || null,
      tags: (snap.tags || []).slice(0, 100),
    } : null,
  };
}
