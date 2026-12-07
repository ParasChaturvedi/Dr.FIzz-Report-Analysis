// src/lib/plugin/shortlistEdit.js
// Hand edits to the keyword shortlist and the AI prompt set.
//
// Keywords: the engine rebuilds the shortlist on every analysis, so edits are
// kept as per-site overrides (ve_shortlist_overrides) that the engine applies on
// top of each rebuild. Removed keywords stay out, added ones stay in.
// Prompts: the engine writes the prompt set once and keeps it, so an edit saves
// a new active version. Prompts kept from the old version reuse this week's
// answers (matched by prompt text), so nothing is paid for twice.
import { getCollection } from "@/lib/cache/mongo";

const clean = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);
const CAMPAIGNS = ["Citation Commercial", "Mentions", "Citation Information"];

export async function editKeywords(site, { remove = [], add = [] }, by) {
  const rm = [...new Set(remove.map((k) => clean(k, 120).toLowerCase()).filter(Boolean))];
  const ad = [...new Set(add.map((k) => clean(k, 120).toLowerCase()).filter((k) => k.length >= 2))];
  if (!rm.length && !ad.length) return { error: "Nothing to change." };
  if (ad.length > 50) return { error: "Add at most 50 keywords at a time." };

  const ov = await getCollection("ve_shortlist_overrides");
  const cur = (await ov.findOne({ site_id: site.site_id })) || { removed: [], added: [] };
  const removed = new Set(cur.removed || []);
  const added = new Set(cur.added || []);
  for (const k of rm) { removed.add(k); added.delete(k); }
  for (const k of ad) { added.add(k); removed.delete(k); }
  await ov.updateOne({ site_id: site.site_id },
    { $set: { removed: [...removed], added: [...added], updated_at: new Date(), updated_by: by } }, { upsert: true });

  // New shortlist version now, so the change shows at once.
  const sets = await getCollection("ve_keyword_sets");
  const last = await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } });
  const gsc = await (await getCollection("ve_gsc_snapshots")).findOne({ site_id: site.site_id, status: "ok" }, { sort: { created_at: -1 }, projection: { top_queries: 1 } });
  const gq = new Map((gsc?.top_queries || []).map((q) => [String(q.query).toLowerCase(), q]));
  let items = (last?.items || []).filter((i) => !removed.has(String(i.keyword).toLowerCase()));
  const have = new Set(items.map((i) => String(i.keyword).toLowerCase()));
  for (const k of added) {
    if (have.has(k)) continue;
    const q = gq.get(k);
    items.push({ keyword: k, source: "manual", position: q?.position ?? null, impressions: q?.impressions ?? null, clicks: q?.clicks ?? null, url: q?.page ?? null, score: null });
  }
  if (!items.length) return { error: "The shortlist cannot be empty." };
  const doc = { site_id: site.site_id, version: (last?.version || 0) + 1, created_at: new Date(), weights: last?.weights || null,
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
  const total = kept.length + fresh.length;
  if (total < 5) return { error: "Keep at least 5 prompts." };
  if (total > 60) return { error: "A prompt set can have at most 60 prompts." };

  const v = ((await sets.findOne({ site_id: site.site_id }, { sort: { version: -1 } }))?.version || 0) + 1;
  const t = new Date();
  let next = Math.max(0, ...current.map((p) => parseInt(String(p.code || "").replace(/\D/g, ""), 10) || 0));
  const docs = [
    ...kept.map(({ _id, ...p }) => ({ ...p, prompt_set_version: v, created_at: t })),
    ...fresh.map((p) => ({ ...p, site_id: site.site_id, prompt_set_version: v, code: `P${String(++next).padStart(2, "0")}`, created_at: t })),
  ];
  await sets.insertOne({ site_id: site.site_id, version: v, created_at: t, keyword_set_version: last.keyword_set_version ?? null,
    count: docs.length, status: "active", source: "manual", edited_by: by });
  await pc.insertMany(docs);
  await sets.updateMany({ site_id: site.site_id, version: { $lt: v }, status: "active" }, { $set: { status: "replaced", replaced_at: t } });
  return { ok: true, version: v, count: docs.length, added: fresh.length, removed: current.length - kept.length };
}
