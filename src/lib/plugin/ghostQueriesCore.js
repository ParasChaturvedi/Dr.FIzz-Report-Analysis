// src/lib/plugin/ghostQueriesCore.js
// Ghost queries (2026-12-15): searches Google already shows the site for past page 2, where the
// page Google picked is not about the search. The engine finds them (engine/dfve/families/ghost_query.py,
// rules ghost_query.new_page and ghost_query.link_existing); this module only shapes what it stored.
// Pure (no database, no aliases) so scripts/test-ghost-queries.mjs runs it directly.
// Contract: docs/visibility-engine/GHOST-QUERY-DESIGN.md section 4.

export const GHOST_RULES = ["ghost_query.new_page", "ghost_query.link_existing"];
export const GHOST_MIN_ROWS = 50;
export const GHOST_ROWS = { minPosition: 10, minImpressions: 5, cap: 20000 };
export const INSPECT_NOTE = "Google has no public API to request indexing for normal pages. Open URL Inspection in Search Console and press Request indexing.";
export const STATES = ["ok", "not_connected", "needs_pull", "too_little_data"];

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Raw query x page rows kept on the Search Console snapshot (googleSite.js pullGoogle): every row whose
// query has an impression weighted position above minPosition and at least minImpressions in total.
// Sorted by query impressions, then query, then row impressions; capped at cap rows. No extra API call.
export function ghostRows(rows, queries, { window_days = null, country = null, minPosition = GHOST_ROWS.minPosition, minImpressions = GHOST_ROWS.minImpressions, cap = GHOST_ROWS.cap } = {}) {
  const keep = new Map();
  for (const q of queries || []) if (q.position != null && q.position > minPosition && q.impressions >= minImpressions) keep.set(q.query, q.impressions);
  const kept = (rows || []).filter((r) => keep.has(r.query))
    .sort((a, b) => keep.get(b.query) - keep.get(a.query) || cmpStr(a.query, b.query) || b.impressions - a.impressions || cmpStr(a.page, b.page))
    .map((r) => ({ query: r.query, page: r.page, clicks: r.clicks, impressions: r.impressions, position: Math.round(r.position * 10) / 10 }));
  const cut = kept.length > cap;
  return {
    ghost_rows: cut ? kept.slice(0, cap) : kept,
    ghost_meta: { window_days, country: country || null, rows_total: (rows || []).length, rows_kept: Math.min(kept.length, cap), min_position: minPosition, min_impressions: minImpressions,
      cut_reason: cut ? `Kept the ${cap} rows of the queries with the most impressions out of ${kept.length}.` : null },
  };
}

// Search Console URL Inspection deep link (the owner presses Request indexing there).
export function inspectUrl(property, url) {
  if (!property || !url) return null;
  return `https://search.google.com/search-console/inspect?resource_id=${encodeURIComponent(property)}&id=${encodeURIComponent(url)}`;
}

// The state of the whole list: a Google connection with a property, a snapshot with ghost_rows, enough rows.
export function ghostState({ property, snapshot }) {
  if (!property && !snapshot) return { state: "not_connected", note: "Search Console is not connected, so ghost queries cannot be found. Connect Google on the Sites page." };
  if (!snapshot) return { state: "needs_pull", note: "No Search Console data yet. Pull Search Console to look for ghost queries." };
  if (!Array.isArray(snapshot.ghost_rows)) return { state: "needs_pull", note: "Needs a fresh Search Console pull. The last pull was made before ghost queries were collected." };
  if (snapshot.ghost_rows.length < GHOST_MIN_ROWS) return { state: "too_little_data", note: "Not enough Search Console data yet. Ghost queries appear once Google shows the site for more searches past page 1." };
  return { state: "ok", note: null };
}

const DONE = ["resolved", "fixed", "closed"];
const DISMISSED = ["rejected", "not_applicable", "dismissed"];

// Where one ghost rec stands, from the rec status and the ghost sub document the actions and plugin events write.
export function ghostStatus(rec) {
  const g = rec?.ghost || {};
  if (DISMISSED.includes(rec?.status)) return "dismissed";
  if (DONE.includes(rec?.status)) return "resolved";
  if (g.indexed_at) return "indexed";
  if (g.link?.applied_at && !g.link?.rolled_back_at) return "linked";
  if (g.page?.post_id && g.page?.status === "publish") return "published";
  if (g.page?.post_id && !g.page?.trashed_at) return "draft_created";
  if (g.status === "draft_ready") return "draft_ready";
  if (g.status === "draft_failed") return "draft_failed";
  if (g.status === "draft_queued") return "draft_queued";
  return "open";
}

// What the owner may press now, with the reason when not.
export function ghostActions(rec, { property = null } = {}) {
  const m = rec?.evidence?.metrics || {};
  const g = rec?.ghost || {};
  const st = ghostStatus(rec);
  const kind = m.kind || (rec?.rule_id === "ghost_query.link_existing" ? "link_existing" : "new_page");
  const closed = st === "dismissed" || st === "resolved";
  const pageLive = g.page?.status === "publish" && !!g.page?.url;
  const draft = closed ? { allowed: false, reason: "This search is closed." }
    : kind !== "new_page" ? { allowed: false, reason: "A page already covers this search. Add a link to it instead." }
    : g.page?.post_id && !g.page?.trashed_at ? { allowed: false, reason: "A draft page already exists in WordPress." }
    : st === "draft_queued" ? { allowed: false, reason: "The draft is being written." }
    : { allowed: true, reason: null };
  const linked = g.link?.applied_at && !g.link?.rolled_back_at;
  const link = closed ? { allowed: false, reason: "This search is closed." }
    : linked ? { allowed: false, reason: "The link is already on the page Google picked." }
    : kind === "link_existing" ? { allowed: true, reason: null }
    : pageLive ? { allowed: true, reason: null }
    : { allowed: false, reason: "Publish the new page in WordPress first. The link is added only to a live page." };
  const target = kind === "link_existing" ? m.best_page : g.page?.url;
  const index = closed ? { allowed: false, reason: "This search is closed.", inspect_url: null }
    : kind === "new_page" && !pageLive ? { allowed: false, reason: "Publish the new page first.", inspect_url: null }
    : { allowed: true, reason: INSPECT_NOTE, inspect_url: inspectUrl(property, target) };
  return { draft, link, index };
}

// One list item (contract section 4). Client safe: no cost, no internal notes.
export function ghostItem(rec, opts = {}) {
  const m = rec?.evidence?.metrics || {};
  const g = rec?.ghost || {};
  const kind = m.kind || (rec?.rule_id === "ghost_query.link_existing" ? "link_existing" : "new_page");
  return {
    rec_id: String(rec._id), kind, status: ghostStatus(rec),
    query: m.query || rec.query || null, impressions: m.impressions ?? null, clicks: m.clicks ?? null, position: m.position ?? null, ctr: m.ctr ?? null,
    picked_page: m.picked_page || rec.url || null, picked_title: m.picked_title || null, mismatch_reason: m.mismatch_reason || null,
    best_page: m.best_page || null,
    cluster: Array.isArray(m.cluster) ? m.cluster.slice(0, 10) : [],
    proposed: m.proposed || null, opportunity: m.opportunity ?? null, confidence: m.confidence || null, priority: rec.priority ?? null,
    problem: rec.problem || null, fix: rec.fix || null,
    actions: ghostActions(rec, opts),
    draft: g.draft ? { title: g.draft.title, slug: g.draft.slug, excerpt: g.draft.excerpt || null, words: g.draft.words ?? null, written_at: iso(g.draft.written_at),
      ...(opts.withContent ? { content_html: g.draft.content_html } : {}) } : null,
    draft_error: g.draft_error || null,
    page: { post_id: g.page?.post_id ?? null, url: g.page?.url || null, status: g.page?.trashed_at ? "trash" : g.page?.status || null, edit_url: g.page?.edit_url || null },
    link: g.link ? { change_id: g.link.change_id, url: g.link.url, applied_at: iso(g.link.applied_at), rolled_back_at: iso(g.link.rolled_back_at) } : null,
    indexing: { indexnow_at: iso(g.indexnow_at), inspect_clicked_at: iso(g.inspect_clicked_at), self_reported: true },
    measure: { baseline: g.measure?.baseline || { position: m.position ?? null, impressions: m.impressions ?? null, clicks: m.clicks ?? null, page: m.picked_page || null },
      latest: g.measure?.latest || null, picked_now: g.measure?.latest?.picked_page || null, started_at: iso(g.measure?.started_at), ended_at: iso(g.measure?.ended_at) },
    window_days: m.window_days ?? null, country: m.country ?? null,
  };
}

const STATUS_ORDER = { open: 0, draft_queued: 1, draft_ready: 1, draft_failed: 1, draft_created: 2, published: 3, linked: 4, indexed: 5, resolved: 8, dismissed: 9 };

// The whole list: { ok, state, note, window_days, country, snapshot_at, items }.
export function buildGhostView({ recs = [], snapshot = null, property = null, withContent = false, includeClosed = true } = {}) {
  const st = ghostState({ property, snapshot });
  const items = st.state === "not_connected" ? [] : recs
    .filter((r) => GHOST_RULES.includes(r.rule_id))
    .map((r) => ghostItem(r, { property, withContent }))
    .filter((x) => includeClosed || !["resolved", "dismissed"].includes(x.status))
    .sort((a, b) => (STATUS_ORDER[a.status] ?? 5) - (STATUS_ORDER[b.status] ?? 5) || (b.opportunity ?? 0) - (a.opportunity ?? 0) || (b.impressions ?? 0) - (a.impressions ?? 0) || cmpStr(a.query || "", b.query || ""));
  const country = snapshot?.ghost_meta?.country ?? snapshot?.country ?? null;
  let note = st.note;
  if (st.state === "ok" && !items.length) note = "No ghost queries found. Every search Google shows the site for past page 2 lands on a page about it.";
  return { ok: true, state: st.state, note, window_days: snapshot?.ghost_meta?.window_days ?? snapshot?.window_days ?? null,
    country: country && typeof country === "object" ? country.code || country.name || null : country,
    snapshot_at: iso(snapshot?.created_at), items };
}

// The internal link change for the picked page (field internal_link, the existing apply with exact rollback).
export function linkChange(rec) {
  const m = rec?.evidence?.metrics || {};
  const g = rec?.ghost || {};
  const kind = m.kind || (rec?.rule_id === "ghost_query.link_existing" ? "link_existing" : "new_page");
  const href = kind === "link_existing" ? m.best_page : g.page?.url;
  const anchor = m.proposed?.anchor || m.query || rec?.query;
  if (!href || !anchor || !m.picked_page) return null;
  return { change_id: `gq${String(rec._id).slice(-12)}l`, field: "internal_link", url: m.picked_page, value: { anchor, url: href, rec_id: String(rec._id) } };
}

// Plugin change log events that move a ghost rec ({kind, rec_id, post_id, url, status?}), as a Mongo $set.
export const GHOST_EVENTS = ["ghost_page_created", "ghost_page_published", "ghost_page_trashed", "ghost_link", "ghost_link_rolled_back", "ghost_indexnow", "ghost_inspect_clicked"];
export function ghostEventSet(ev, rec, now = new Date()) {
  if (!ev || !GHOST_EVENTS.includes(ev.kind)) return null;
  const post = Number.isFinite(Number(ev.post_id)) && Number(ev.post_id) > 0 ? Number(ev.post_id) : null;
  const url = typeof ev.url === "string" && /^https?:\/\//i.test(ev.url) ? ev.url.slice(0, 500) : null;
  const m = rec?.evidence?.metrics || {};
  switch (ev.kind) {
    case "ghost_page_created":
      if (!post) return null;
      return { "ghost.page": { post_id: post, url, status: "draft", created_at: now, edit_url: typeof ev.edit_url === "string" ? ev.edit_url.slice(0, 500) : null }, "ghost.status": "draft_created", "ghost.updated_at": now };
    case "ghost_page_published":
      if (!post || !url) return null;
      return { "ghost.page.post_id": post, "ghost.page.url": url, "ghost.page.status": "publish", "ghost.page.published_at": now, "ghost.updated_at": now,
        // Measure starts on publish: baseline = the numbers the rec was raised on.
        "ghost.measure": { started_at: now, baseline: { position: m.position ?? null, impressions: m.impressions ?? null, clicks: m.clicks ?? null, page: m.picked_page || null, window_days: m.window_days ?? null }, latest: null } };
    case "ghost_page_trashed":
      return { "ghost.page.status": "trash", "ghost.page.trashed_at": now, "ghost.status": null, "ghost.updated_at": now };
    case "ghost_link":
      return { "ghost.link": { change_id: typeof ev.change_id === "string" ? ev.change_id.slice(0, 40) : null, url: m.picked_page || null, applied_at: now, rolled_back_at: null, via: "plugin" }, "ghost.updated_at": now };
    case "ghost_link_rolled_back":
      return { "ghost.link.rolled_back_at": now, "ghost.updated_at": now };
    case "ghost_indexnow":
      return { "ghost.indexnow_at": now, "ghost.updated_at": now };
    case "ghost_inspect_clicked":
      return { "ghost.inspect_clicked_at": now, "ghost.indexed_at": now, "ghost.updated_at": now };
    default:
      return null;
  }
}
