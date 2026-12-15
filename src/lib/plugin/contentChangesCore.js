// src/lib/plugin/contentChangesCore.js
// Pure helpers for content changes (GOAL-08, GOAL-15), no imports so node can test
// them directly. Contract: docs/content-changes-contract.md in the plugin repo
// (fields.json version 3, signed route doctorfizz/v1/content-changes).

export const FIELDS_VERSION = 3;
export const CONTENT_ROUTE = "/doctorfizz/v1/content-changes";
export const CONTENT_FIELDS = {
  answer_first: { label: "Answer-first intro", min_plugin: "0.7.0" },
  faq_block: { label: "FAQ block", min_plugin: "0.7.0" },
  evidence_block: { label: "Evidence block", min_plugin: "0.7.0" },
  internal_link: { label: "Internal link", min_plugin: "0.7.0" },
  image_alt: { label: "Image alt text", min_plugin: "0.7.0" },
  // Ghost queries (2026-12-15): a new page created as a WordPress DRAFT (never published by DoctorFizz).
  // value {title, slug, content_html, excerpt, rec_id}; rollback moves the draft to trash.
  ghost_page: { label: "New page (draft)", min_plugin: "0.9.0", new_post: true },
};

function ver(v) {
  const m = String(v || "").match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
function verGte(a, b) {
  const x = ver(a), y = ver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return true;
}

// Can this site take this content field? { ok, reason } (checklist 1 of the contract).
export function contentGate(meta, field) {
  const f = CONTENT_FIELDS[field];
  if (!f) return { ok: false, reason: "This change is not a content change the plugin writes." };
  const cc = meta?.content_changes;
  if (!cc) return { ok: false, reason: "The plugin on this website cannot write content changes yet. Update the DoctorFizz plugin, or apply it by hand." };
  if (cc.enabled === false) return { ok: false, reason: "Content changes are turned off on this website. Apply it by hand." };
  if (!(Number(cc.fields_version) >= FIELDS_VERSION)) return { ok: false, reason: "The plugin on this website needs an update before it can write this change." };
  if (Array.isArray(cc.fields) && !cc.fields.includes(field)) return { ok: false, reason: "The plugin on this website does not take this kind of change." };
  if (!verGte(meta?.plugin_version, f.min_plugin)) return { ok: false, reason: `This change needs plugin version ${f.min_plugin} or later.` };
  return { ok: true, reason: null };
}

// What the plugin reports in meta.content_changes, cleaned (sanitizeMeta keeps only this).
export function sanitizeContentMeta(cc) {
  if (!cc || typeof cc !== "object") return null;
  return {
    route: typeof cc.route === "string" ? cc.route.slice(0, 80) : null,
    fields_version: Number.isFinite(Number(cc.fields_version)) ? Number(cc.fields_version) : null,
    fields: Array.isArray(cc.fields) ? cc.fields.filter((f) => typeof f === "string" && CONTENT_FIELDS[f]).slice(0, 10) : [],
    enabled: cc.enabled !== false,
  };
}

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// The request body for one change (checklist 2, 3, 5, 6).
export function buildBody(action, change, { expectHash = null, liveCheck = true } = {}) {
  if (!["preview", "apply", "rollback", "status"].includes(action)) throw new Error("bad action");
  if (!change || !ID_RE.test(String(change.change_id || ""))) throw new Error("bad change id");
  if (!CONTENT_FIELDS[change.field]) throw new Error("bad field");
  const body = { action, fields_version: FIELDS_VERSION, recommendation_id: change.change_id, object_type: "post", field: change.field };
  if (change.post_id) body.post_id = Number(change.post_id);
  else if (change.url) body.url = String(change.url);
  else if (!CONTENT_FIELDS[change.field].new_post) throw new Error("no page");
  if (action === "preview" || action === "apply") body.value = change.value;
  if (action === "apply") {
    if (!/^[0-9a-f]{32,64}$/i.test(String(expectHash || ""))) throw new Error("Preview the change first: the approved page version is missing.");
    body.expect_hash = String(expectHash);
  }
  if (action === "apply" || action === "rollback") body.live_check = !!liveCheck;
  return body;
}

// Plugin error codes the owner can act on, in plain words.
const ERR = {
  dfve_content_changed: "The page was edited since this change was previewed. Preview it again and re-approve.",
  dfve_content_builder: "This page is built with Elementor. Add the change in Elementor by hand.",
  dfve_content_target: "The anchor text or image is not on the page any more. Apply it by hand or wait for the next analysis.",
  dfve_busy: "Another change to this page is being written. Try again in a minute.",
  dfve_disabled: "Content changes are turned off on this website.",
  dfve_fields_version: "The plugin on this website needs an update before it can write this change.",
  dfve_url_mismatch: "This looks like a staging copy of the website, so nothing was written.",
  dfve_edited: "The page was edited after the change, so nothing was rolled back. Undo it by hand.",
  dfve_order: "A newer change on this page is live. Roll that one back first.",
  dfve_history: "There is no live change with this id on the page.",
  dfve_post: "The page was not found or is not published.",
  dfve_clock: "The plugin and DoctorFizz clocks disagree. Try again.",
};
export function errorText(code, message) {
  return ERR[code] || (message ? String(message).replace(/\s*[–—]\s*/g, ", ").slice(0, 300) : "The plugin refused the change.");
}

// A small line diff for the approval screen: [{ op: "same"|"add"|"del", text }]. LCS on lines, capped.
export function lineDiff(before, after, maxLines = 400) {
  const a = String(before ?? "").split("\n").slice(0, maxLines);
  const b = String(after ?? "").split("\n").slice(0, maxLines);
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: "same", text: a[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ op: "del", text: a[i++] });
    else out.push({ op: "add", text: b[j++] });
  }
  while (i < n) out.push({ op: "del", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

// Only the changed lines with up to `ctx` lines around them, so a long page stays readable.
export function compactDiff(diff, ctx = 2) {
  const keep = new Set();
  diff.forEach((d, k) => { if (d.op !== "same") for (let x = k - ctx; x <= k + ctx; x++) keep.add(x); });
  const out = [];
  let gap = false;
  diff.forEach((d, k) => {
    if (keep.has(k)) { out.push(d); gap = false; } else if (!gap) { out.push({ op: "gap", text: "" }); gap = true; }
  });
  return out;
}

// GOAL-15: only a confirmed plugin live check feeds the provisional rescore (engine recheck.py reads
// ve_live_checks with status "done" and last.status "live").
export function liveCheckDoc({ siteId, url, field, recId, changeId, live, now = new Date() }) {
  if (!live || live.status !== "confirmed" || !url) return null;
  return {
    filter: { site_id: siteId, url, field, change_id: changeId },
    update: {
      $set: { site_id: siteId, url, field, change_id: changeId, recommendation_id: recId, status: "done", source: "plugin_content",
        last: { status: "live", at: now, http_code: live.http_code ?? null, editor: live.editor ?? null }, updated_at: now },
      $unset: { rechecked_at: "" },
      $setOnInsert: { created_at: now },
    },
  };
}

// Points the change unlocks: the engine's score_impact (newest weekly report) when present.
export function pointsText(rec) {
  const si = rec?.score_impact;
  if (!si) return null;
  if (si.moves_score === false) return si.reason ? `Does not change a score: ${si.reason}` : "Does not change a score.";
  const p = si.points_total ?? si.points_per_fix;
  if (p == null) return si.note || null;
  return `Unlocks about ${Math.round(p * 10) / 10} ${si.score ? String(si.score).toUpperCase() : ""} points${si.part ? ` (${String(si.part).replace(/_/g, " ")})` : ""} once the page passes the check.`.replace(/\s+/g, " ");
}
