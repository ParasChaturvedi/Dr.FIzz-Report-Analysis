// src/lib/plugin/applyFields.js
// The fields a recommendation may be applied to from the plugin (1-click apply), with the oldest plugin
// version that can write each one (min_plugin in the plugin's lib/Changes/fields.json). Mirrors
// engine/dfve/rules.py APPLY_FIELDS. Only fields whose value is plain text are listed: the plugin's
// apply sends one text value, so JSON valued fields (FAQ block, evidence block, schema, llms.txt) are
// copy to paste by hand, not 1-click applies.
// No "@/..." imports, so node --test can load this file.
import { compareVersions, parseVersion } from "./pluginVersion.js";

export const APPLY_FIELDS = Object.freeze({
  seo_title: "0.4.0",
  seo_description: "0.4.0",
  answer_first: "0.7.0",
});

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
