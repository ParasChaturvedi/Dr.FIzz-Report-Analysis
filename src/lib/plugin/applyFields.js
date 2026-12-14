// src/lib/plugin/applyFields.js
// The fields a recommendation may be applied to from the plugin (1-click apply), with the oldest plugin
// version that can write each one (min_plugin in the plugin's lib/Changes/fields.json). Mirrors
// engine/dfve/rules.py APPLY_FIELDS. From plugin 0.7.0 the FAQ block ({ items: [{ question, answer }] })
// and the evidence block ({ claim_anchor, source_text, source_url }) are applied from a structured
// value the plugin checks strictly; schema and llms.txt stay copy to paste by hand.
// No "@/..." imports, so node --test can load this file.
import { compareVersions, parseVersion } from "./pluginVersion.js";

export const APPLY_FIELDS = Object.freeze({
  seo_title: "0.4.0",
  seo_description: "0.4.0",
  answer_first: "0.7.0",
  faq_block: "0.7.0",
  evidence_block: "0.7.0",
});

// Fields whose value is a JSON object, not one text.
export const STRUCTURED_FIELDS = Object.freeze(["faq_block", "evidence_block"]);

// WordPress sanitises text (tags, extra whitespace, a lone < becomes &lt;), so values are compared normalised.
const ENT = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&#039;": "'", "&#39;": "'", "&nbsp;": " " };
export const normText = (v) => String(v ?? "").replace(/<[a-z\/!][^>]*>/gi, "").replace(/&(lt|gt|amp|quot|nbsp|#0?39);/g, (m) => ENT[m] ?? m).replace(/\s+/g, " ").trim();

function parseObj(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) return v;
  if (typeof v !== "string") return null;
  try { const o = JSON.parse(v); return o && typeof o === "object" && !Array.isArray(o) ? o : null; } catch { return null; }
}

// Comparable key of an applied value: normalised text, or for a structured field the normalised parts
// (FAQ questions and answers in order; evidence claim, source name and source address). null when unreadable.
export function applyKey(field, v) {
  if (!STRUCTURED_FIELDS.includes(field)) return v == null ? null : normText(v);
  const o = parseObj(v);
  if (!o) return null;
  if (field === "faq_block") {
    if (!Array.isArray(o.items) || !o.items.length) return null;
    return JSON.stringify(o.items.map((x) => [normText(x?.question), normText(x?.answer)]));
  }
  if (!o.claim_anchor || !o.source_url) return null;
  return JSON.stringify([normText(o.claim_anchor), normText(o.source_text), String(o.source_url).trim()]);
}

// True when the value the plugin applies is the approved value.
export function sameApplied(field, approved, after) {
  const a = applyKey(field, approved);
  return a != null && a === applyKey(field, after);
}

// { ok: true } or { ok: false, status, error }. pluginVersion is site.meta.plugin_version (null when never reported).
// A version gate only applies to writing (check, applied); a rollback of any listed field is always accepted.
export function fieldAllowed(field, action, pluginVersion) {
  const min = Object.prototype.hasOwnProperty.call(APPLY_FIELDS, field) ? APPLY_FIELDS[field] : null;
  if (!min) return { ok: false, status: 400, error: "bad field" };
  if (action === "rolled_back" || min === "0.4.0") return { ok: true };
  if (!parseVersion(pluginVersion) || compareVersions(pluginVersion, min) < 0) {
    return { ok: false, status: 409, error: `This change needs plugin ${min} or newer. Update the plugin in WordPress, then apply it again.` };
  }
  return { ok: true };
}

// The text of an applied value: the plugin reports content inserts as { text } objects.
export function valueText(v) {
  if (v && typeof v === "object" && !Array.isArray(v) && typeof v.text === "string") return v.text;
  return v;
}
