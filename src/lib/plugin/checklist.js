// src/lib/plugin/checklist.js
// Checklist CSV of a site's open recommendations, for changes made by hand
// (non-WordPress sites, or WordPress pages the plugin cannot edit).
// UTF-8 with a byte order mark so Excel opens accents and symbols correctly.
import { VE, veCol } from "@/lib/plugin/dashboard";
import { promptIdOf } from "@/lib/plugin/shortlistEdit";

export const OPEN_STATUSES = ["proposed", "approved"];
export const CHECKLIST_HEADER = ["Priority", "URL", "Rule", "Problem", "Fix", "Suggested title", "Suggested meta description",
  "Suggested copy", "Copy type", "Query", "Prompt", "Competitor source", "Status"];
const COPY_TYPES = { answer_first: "Answer first intro", faq: "FAQ block", anchors: "Link anchors", evidence_block: "Evidence block",
  schema_jsonld: "Schema JSON-LD", llms_txt: "llms.txt" };

const cell = (v) => {
  let t = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  // Cells starting with = + - @ are read as formulas by spreadsheets.
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return `"${t.replace(/"/g, '""')}"`;
};

export function checklistRow(r, promptText = new Map()) {
  const kind = r.copy_kind || r.apply?.field || r.apply_field || null;
  const copy = typeof r.copy === "string" ? r.copy : r.copy != null ? JSON.stringify(r.copy) : "";
  const pid = r.prompt_id != null ? String(r.prompt_id) : null;
  return [
    r.priority != null ? `P${r.priority}` : "",
    r.url || "",
    r.rule_id || r.rule_family || r.family || "",
    r.problem || "",
    r.fix || "",
    kind === "seo_title" ? copy : "",
    kind === "seo_description" ? copy : "",
    kind === "seo_title" || kind === "seo_description" ? "" : copy,
    copy ? COPY_TYPES[kind] || kind || "" : "",
    r.query ?? r.evidence?.query ?? "",
    r.prompt ?? r.evidence?.prompt ?? (pid ? promptText.get(pid) || "" : ""),
    r.competitor_source ?? r.evidence?.competitor_source ?? "",
    r.status || "",
  ];
}

export function checklistCsv(recs, promptText) {
  const lines = [CHECKLIST_HEADER, ...recs.map((r) => checklistRow(r, promptText))].map((row) => row.map(cell).join(","));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

// Open recommendations of one site, highest priority first.
export async function openRecs(siteId) {
  const c = await veCol(VE.recommendations);
  if (!c) return null;
  const recs = await c.find({ site_id: siteId, status: { $in: OPEN_STATUSES } }).sort({ priority: 1, created_at: -1 }).limit(5000).toArray();
  // Prompt text for recs that only carry a prompt id (same lookup as the dashboard).
  const promptText = new Map();
  if (recs.some((r) => r.prompt_id != null && !r.prompt)) {
    const pc = await veCol(VE.prompts);
    const docs = pc ? await pc.find({ site_id: siteId }, { projection: { prompt_id: 1, prompt: 1 } }).sort({ created_at: -1 }).limit(5000).toArray() : [];
    for (const p of docs) {
      const id = String(promptIdOf(p));
      if (!promptText.has(id)) promptText.set(id, p.prompt);
      promptText.set(String(p._id), p.prompt);
    }
  }
  return { recs, promptText };
}
