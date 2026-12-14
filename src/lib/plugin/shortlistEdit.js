// src/lib/plugin/shortlistEdit.js
// Hand edits to the keyword shortlist and the AI prompt set.
//
// Keywords: the engine rebuilds the shortlist on every analysis, so edits are
// kept as per-site overrides (ve_shortlist_overrides) that the engine applies on
// top of each rebuild. Removed keywords stay out, added ones stay in.
// Prompts: the engine writes the prompt set once and keeps it, so an edit saves
// a new active version. Prompts kept from the old version reuse this month's
// answers (matched by prompt text), so nothing is paid for twice.
//
// Scoring weights: one versioned doc per save in ve_shortlist_weights; the
// engine reads the latest by version for the next analysis.
// In-place edits: a keyword rename is recorded in ve_shortlist_overrides.edits
// ({old lowercase: new keyword}) so the engine applies it on every rebuild; a
// prompt edit saves a new prompt set version that keeps the prompt's prompt_id.
import { createHash } from "crypto";
import { getCollection } from "@/lib/cache/mongo";
import { bareHost } from "@/lib/plugin/apiKeys";

const clean = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);
export const CAMPAIGNS = ["Citation Commercial", "Mentions", "Citation Information"];
export const MAX_KEYWORDS = 50;
export const MIN_PROMPTS = 30;
export const MAX_PROMPTS = 50;
export const DEFAULT_WEIGHTS = { relevance: 0.35, volume: 0.25, winnability: 0.25, intent: 0.15 };
const WEIGHT_KEYS = Object.keys(DEFAULT_WEIGHTS);

// Stable prompt id: "p_" + 10 hex chars of sha1(original prompt text, lowercased).
// Prompts written before ids existed get one from their current text.
export const promptIdFor = (text) => "p_" + createHash("sha1").update(String(text || "").toLowerCase()).digest("hex").slice(0, 10);
export const promptIdOf = (p) => p?.prompt_id || promptIdFor(p?.prompt);
// Normalised prompt text used to spot duplicates (same as unique_prompt in the engine).
const uniquePrompt = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}_\s]/gu, " ").replace(/\s+/g, " ").trim();

// Count rule for the prompt set: 30 to 50. A set already outside that range
// may still move toward it (add when short, remove when long).
function promptCountError(before, after) {
  if (after >= MIN_PROMPTS && after <= MAX_PROMPTS) return null;
  if (after < MIN_PROMPTS && after > before) return null;
  if (after > MAX_PROMPTS && after < before) return null;
  if (after === before) return null; // an in-place edit does not change the count
  return after < MIN_PROMPTS
    ? `A prompt set needs at least ${MIN_PROMPTS} prompts. This change would leave ${after}.`
    : `A prompt set can have at most ${MAX_PROMPTS} prompts. This change would make ${after}.`;
}

/* ---------------- scoring weights ---------------- */

export async function getWeights(siteId) {
  const c = await getCollection("ve_shortlist_weights");
  const doc = c ? await c.findOne({ site_id: siteId }, { sort: { version: -1 } }) : null;
  if (!doc) return { version: null, weights: { ...DEFAULT_WEIGHTS }, is_default: true, created_at: null, created_by: null };
  return { version: doc.version, weights: doc.weights, is_default: false, created_at: doc.created_at ? new Date(doc.created_at).toISOString() : null, created_by: doc.created_by || null };
}

export async function weightsHistory(siteId, limit = 20) {
  const c = await getCollection("ve_shortlist_weights");
  if (!c) return [];
  const rows = await c.find({ site_id: siteId }).sort({ version: -1 }).limit(limit).toArray();
  return rows.map((r) => ({ version: r.version, weights: r.weights, created_at: r.created_at ? new Date(r.created_at).toISOString() : null, created_by: r.created_by || null }));
}

export async function saveWeights(site, input, by) {
  const raw = {};
  for (const k of WEIGHT_KEYS) {
    const v = typeof input?.[k] === "string" && input[k].trim() !== "" ? Number(input[k]) : input?.[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return { error: "Each weight must be a number of 0 or more." };
    raw[k] = v;
  }
  const sum = WEIGHT_KEYS.reduce((a, k) => a + raw[k], 0);
  if (!(sum > 0)) return { error: "At least one weight must be above 0." };
  const weights = {};
  for (const k of WEIGHT_KEYS) weights[k] = Math.round((raw[k] / sum) * 10000) / 10000;
  // Rounding can leave the sum a hair off 1; put the remainder on the largest weight.
  const off = Math.round((1 - WEIGHT_KEYS.reduce((a, k) => a + weights[k], 0)) * 10000) / 10000;
  if (off) { const top = WEIGHT_KEYS.reduce((a, k) => (weights[k] > weights[a] ? k : a), WEIGHT_KEYS[0]); weights[top] = Math.round((weights[top] + off) * 10000) / 10000; }
  const c = await getCollection("ve_shortlist_weights");
  const last = await c.findOne({ site_id: site.site_id }, { sort: { version: -1 } });
  const doc = { site_id: site.site_id, version: (last?.version || 0) + 1, weights, created_at: new Date(), created_by: by };
  await c.insertOne(doc);
  return { ok: true, version: doc.version, weights };
}

// A keyword typed by hand: only Search Console numbers for this exact text are
// real, so volume, difficulty, intent and SERP features stay null until the
// next analysis measures them.
function manualItem(keyword, q, extra = {}) {
  return { keyword, source: "manual", location: null, position: q?.position ?? null, impressions: q?.impressions ?? null, clicks: q?.clicks ?? null,
    url: q?.page ?? null, volume: null, difficulty: null, intent: null, serp_features: null, score: null, score_parts: null,
    metrics_source: q ? "gsc_only" : "manual", ...extra };
}

export async function editKeywords(site, { remove = [], add = [] }, by) {
  const rm = [...new Set(remove.map((k) => clean(k, 120).toLowerCase()).filter(Boolean))];
  const ad = [...new Set(add.map((k) => clean(k, 120).toLowerCase()).filter((k) => k.length >= 2))];
  if (!rm.length && !ad.length) return { error: "Nothing to change." };
  if (ad.length > 50) return { error: "Add at most 50 keywords at a time." };

  // The shortlist holds at most 50 keywords. Check before saving any override.
  const sets = await getCollection("ve_keyword_sets");
  const last = await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } });
  if (ad.length) {
    const lastKeys = new Set((last?.items || []).map((i) => String(i.keyword).toLowerCase()));
    const after = new Set([...lastKeys].filter((k) => !rm.includes(k)));
    for (const k of ad) after.add(k);
    if (after.size > MAX_KEYWORDS) return { error: `The shortlist can have at most ${MAX_KEYWORDS} keywords. This change would make ${after.size}. Remove some first.` };
  }

  const ov = await getCollection("ve_shortlist_overrides");
  const cur = (await ov.findOne({ site_id: site.site_id })) || { removed: [], added: [] };
  const removed = new Set(cur.removed || []);
  const added = new Set(cur.added || []);
  for (const k of rm) { removed.add(k); added.delete(k); }
  for (const k of ad) { added.add(k); removed.delete(k); }
  await ov.updateOne({ site_id: site.site_id },
    { $set: { removed: [...removed], added: [...added], updated_at: new Date(), updated_by: by } }, { upsert: true });

  // New shortlist version now, so the change shows at once.
  const gsc = await (await getCollection("ve_gsc_snapshots")).findOne({ site_id: site.site_id, status: "ok" }, { sort: { created_at: -1 }, projection: { top_queries: 1 } });
  const gq = new Map((gsc?.top_queries || []).map((q) => [String(q.query).toLowerCase(), q]));
  let items = (last?.items || []).filter((i) => !removed.has(String(i.keyword).toLowerCase()));
  const have = new Set(items.map((i) => String(i.keyword).toLowerCase()));
  for (const k of added) {
    if (have.has(k)) continue;
    const q = gq.get(k);
    items.push(manualItem(k, q));
  }
  if (!items.length) return { error: "The shortlist cannot be empty." };
  const doc = { site_id: site.site_id, version: (last?.version || 0) + 1, created_at: new Date(), weights: last?.weights || null,
    weights_version: last?.weights_version ?? null, shortlist_note: last?.shortlist_note ?? null,
    locations: last?.locations || [], items, source: "manual", edited_by: by };
  await sets.insertOne(doc);
  return { ok: true, version: doc.version, count: items.length };
}

export async function editPrompts(site, { remove_ids = [], add = [] }, by) {
  const sets = await getCollection("ve_prompt_sets");
  const pc = await getCollection("ve_prompts");
  const last = await sets.findOne({ site_id: site.site_id, status: "active" }, { sort: { version: -1 } });
  if (!last) return { error: "There is no prompt set yet. It is written after the first analysis." };
  const current = await pc.find({ site_id: site.site_id, prompt_set_version: last.version }).sort({ code: 1 }).toArray();
  const rm = new Set(remove_ids.map(String));
  const kept = current.filter((p) => !rm.has(String(p._id)));
  const texts = new Set(kept.map((p) => p.prompt.toLowerCase()));
  const fresh = [];
  for (const a of add) {
    const prompt = clean(a?.prompt, 400);
    if (prompt.length < 10) return { error: "Each new prompt needs at least 10 characters." };
    if (texts.has(prompt.toLowerCase())) continue;
    texts.add(prompt.toLowerCase());
    fresh.push({ prompt, campaign: CAMPAIGNS.includes(a?.campaign) ? a.campaign : "Citation Information", source: "manual" });
  }
  if (!rm.size && !fresh.length) return { error: "Nothing to change." };
  const countErr = promptCountError(current.length, kept.length + fresh.length);
  if (countErr) return { error: countErr };

  const v = ((await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } }))?.version || 0) + 1;
  const t = new Date();
  let next = Math.max(0, ...current.map((p) => parseInt(String(p.code || "").replace(/\D/g, ""), 10) || 0));
  // An edited prompt keeps the id of its original text, so a new prompt with that
  // original text would get the same id; give it a distinct one instead.
  const usedIds = new Set(kept.map((p) => promptIdOf(p)));
  const freshId = (text) => { let id = promptIdFor(text); for (let n = 2; usedIds.has(id); n++) id = promptIdFor(`${text}#${n}`); usedIds.add(id); return id; };
  const docs = [
    ...kept.map(({ _id, ...p }) => ({ ...p, prompt_id: promptIdOf(p), prompt_set_version: v, created_at: t })),
    ...fresh.map((p) => ({ ...p, prompt_id: freshId(p.prompt), unique_prompt: uniquePrompt(p.prompt), site_id: site.site_id, prompt_set_version: v, code: `P${String(++next).padStart(2, "0")}`, created_at: t })),
  ];
  await sets.insertOne({ site_id: site.site_id, version: v, created_at: t, keyword_set_version: last.keyword_set_version ?? null,
    count: docs.length, status: "pending", source: "manual", edited_by: by });
  // QA ENG-18: the set is written as pending, then its prompts, then made active, so a crash never leaves an empty active set.
  await pc.insertMany(docs);
  await sets.updateOne({ site_id: site.site_id, version: v, status: "pending" }, { $set: { status: "active" } });
  await sets.updateMany({ site_id: site.site_id, version: { $lt: v }, status: "active" }, { $set: { status: "replaced", replaced_at: t } });
  return { ok: true, version: v, count: docs.length, added: fresh.length, removed: current.length - kept.length };
}

// Rename one keyword in place. The renamed row keeps its metrics only when the
// text is the same (a change of case or spacing); otherwise the old numbers
// belonged to other text, so they are cleared until the next analysis.
export async function editKeyword(site, { from, to }, by) {
  const oldKey = clean(from, 120).toLowerCase();
  const next = clean(to, 120).replace(/^\$+/, "").toLowerCase();
  if (!oldKey) return { error: "Choose the keyword to change." };
  if (next.length < 2) return { error: "The new keyword needs at least 2 characters." };
  if (next === oldKey) return { error: "Nothing to change." };
  const sets = await getCollection("ve_keyword_sets");
  const last = await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } });
  const items = last?.items || [];
  // Items repeat once per target location; the rename applies to every row of the keyword.
  const isOld = (i) => String(i.keyword).toLowerCase() === oldKey;
  if (!items.some(isOld)) return { error: "That keyword is not in the current shortlist." };
  if (items.some((i) => !isOld(i) && String(i.keyword).toLowerCase() === next)) return { error: `"${next}" is already in the shortlist.` };

  const gsc = await (await getCollection("ve_gsc_snapshots")).findOne({ site_id: site.site_id, status: "ok" }, { sort: { created_at: -1 }, projection: { top_queries: 1 } });
  const q = (gsc?.top_queries || []).find((x) => String(x.query).toLowerCase() === next) || null;
  const sameText = oldKey.replace(/\s+/g, " ").trim() === next;
  const main = (last?.locations || [])[0] ?? null;
  const renameRow = (old) => {
    const from = old.edited_from || old.renamed_from || old.keyword;
    if (sameText) return { ...old, keyword: next, edited_from: from };
    const row = { ...manualItem(next, q), source: old.source === "manual" ? "manual" : "edited", location: old.location ?? null, url: old.url ?? q?.page ?? null,
      edited_from: from, metrics_source: q ? "gsc_only" : "manual" };
    // Search Console ranks are measured for the main location only.
    if (row.location != null && main != null && row.location !== main) { row.position = null; row.impressions = null; row.clicks = null; }
    return row;
  };
  const newItems = items.map((i) => (isOld(i) ? renameRow(i) : i));

  // Record the rename so the engine applies it on every rebuild.
  const ov = await getCollection("ve_shortlist_overrides");
  const cur = (await ov.findOne({ site_id: site.site_id })) || {};
  const edits = { ...(cur.edits || {}) };
  const added = new Set(cur.added || []);
  const removed = new Set(cur.removed || []);
  if (added.has(oldKey)) { added.delete(oldKey); added.add(next); }
  else {
    // Keep chains flat: if A was renamed to the old text, A now maps to the new text.
    let chained = false;
    for (const [k, v] of Object.entries(edits)) if (String(v).toLowerCase() === oldKey) { edits[k] = next; chained = true; }
    if (!chained) edits[oldKey] = next;
    // Renaming back to the original text cancels the rename.
    for (const [k, v] of Object.entries(edits)) if (String(v).toLowerCase() === k) delete edits[k];
  }
  removed.delete(next);
  await ov.updateOne({ site_id: site.site_id },
    { $set: { edits, added: [...added], removed: [...removed], updated_at: new Date(), updated_by: by } }, { upsert: true });

  const doc = { site_id: site.site_id, version: (last?.version || 0) + 1, created_at: new Date(), weights: last?.weights || null,
    weights_version: last?.weights_version ?? null, shortlist_note: last?.shortlist_note ?? null,
    locations: last?.locations || [], items: newItems, source: "manual", edited_by: by };
  await sets.insertOne(doc);
  return { ok: true, version: doc.version, count: newItems.length, keyword: next, metrics_kept: sameText };
}

// Change one prompt in place: a new prompt set version where that prompt keeps
// its prompt_id, code and source_query; only the fields sent are changed.
export async function editPrompt(site, input, by) {
  const sets = await getCollection("ve_prompt_sets");
  const pc = await getCollection("ve_prompts");
  const last = await sets.findOne({ site_id: site.site_id, status: "active" }, { sort: { version: -1 } });
  if (!last) return { error: "There is no prompt set yet. It is written after the first analysis." };
  const current = await pc.find({ site_id: site.site_id, prompt_set_version: last.version }).sort({ code: 1 }).toArray();
  const pid = input?.prompt_id ? String(input.prompt_id) : null;
  const code = input?.code ? String(input.code).toUpperCase() : null;
  const target = current.find((p) => (pid && promptIdOf(p) === pid) || (!pid && code && String(p.code).toUpperCase() === code));
  if (!target) return { error: "That prompt is not in the current prompt set." };

  const change = {};
  if (input.prompt !== undefined) {
    const prompt = clean(input.prompt, 400);
    if (prompt.length < 10) return { error: "A prompt needs at least 10 characters." };
    if (current.some((p) => p !== target && String(p.prompt).toLowerCase() === prompt.toLowerCase())) return { error: "That prompt is already in the set." };
    if (prompt !== target.prompt) change.prompt = prompt;
  }
  if (input.campaign !== undefined) {
    if (!CAMPAIGNS.includes(input.campaign)) return { error: `Choose a campaign: ${CAMPAIGNS.join(", ")}.` };
    if (input.campaign !== target.campaign) change.campaign = input.campaign;
  }
  if (input.target_url !== undefined) {
    let url = null;
    const rawUrl = input.target_url == null ? "" : String(input.target_url).trim();
    if (rawUrl) {
      let u;
      try { u = new URL(rawUrl); } catch { return { error: "The target page must be a full URL, for example https://" + (site.host || "example.com") + "/page." }; }
      if (!/^https?:$/.test(u.protocol) || bareHost(u.hostname) !== bareHost(site.host)) return { error: `The target page must be on ${bareHost(site.host)}.` };
      url = u.toString();
    }
    if (url !== (target.target_url ?? null)) change.target_url = url;
  }
  // A target page typed by a person wins in the engine's target map (target.py) while that page is live.
  const handUrl = Object.prototype.hasOwnProperty.call(change, "target_url");
  if (!Object.keys(change).length) return { error: "Nothing to change." };
  const countErr = promptCountError(current.length, current.length);
  if (countErr) return { error: countErr };

  const v = ((await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } }))?.version || 0) + 1;
  const t = new Date();
  const docs = current.map(({ _id, ...p }) => {
    const base = { ...p, prompt_id: promptIdOf(p), prompt_set_version: v, created_at: t };
    if (String(_id) !== String(target._id)) return base;
    return { ...base, ...change, ...(handUrl ? { target_url_by: change.target_url ? "hand" : null } : {}), edited_at: t, edited_by: by, ...(change.prompt ? { edited_from: p.edited_from || p.prompt, unique_prompt: uniquePrompt(change.prompt) } : {}) };
  });
  await sets.insertOne({ site_id: site.site_id, version: v, created_at: t, keyword_set_version: last.keyword_set_version ?? null,
    count: docs.length, status: "pending", source: "manual", edited_by: by });
  // QA ENG-18: the set is written as pending, then its prompts, then made active, so a crash never leaves an empty active set.
  await pc.insertMany(docs);
  await sets.updateOne({ site_id: site.site_id, version: v, status: "pending" }, { $set: { status: "active" } });
  await sets.updateMany({ site_id: site.site_id, version: { $lt: v }, status: "active" }, { $set: { status: "replaced", replaced_at: t } });
  return { ok: true, version: v, count: docs.length, prompt_id: promptIdOf(target), code: target.code, changed: Object.keys(change) };
}
