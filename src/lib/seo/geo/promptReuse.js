// src/lib/seo/geo/promptReuse.js
// REF-05 / D3: a report refresh pulls every paid source again, except the GEO prompt set, which is reused. When a
// refresh re-runs onboarding step 5 for the same website, the stored set is returned instead of authoring a new one
// with Claude, so the refresh asks the AI engines the same questions.
import { getGeoProjectByDomain, getGeoPrompts, getLatestRun } from "./model/geoStore.js";
import { currentScope } from "../../cost/context.js";
import { bareHost } from "../../cost/schema.js";

const toClient = (p) => ({
  prompt_id:     p.prompt_id,
  prompt_text:   p.prompt_text || p.prompt || "",
  cluster:       p.cluster || "GEO",
  intent:        p.intent || "informational",
  priority:      Number(p.priority) || 999,
  quality_score: Number(p.quality_score) || 0,
});

// D3: inside a refresh pull of this website, return the project's stored prompt set instead of authoring a new one.
// The approved prompts stay approved, so the refresh asks the AI engines the same questions. Null when this is not
// a refresh of this website or nothing is stored (then the set is authored as usual).
export async function reuseStoredSet(domain, scope = currentScope()) {
  if (!scope?.refresh || !domain || bareHost(scope.host) !== bareHost(domain)) return null;
  const project = await getGeoProjectByDomain(domain);
  if (!project?.project_id) return null;
  const stored = (await getGeoPrompts(project.project_id)).map((p) => ({ ...toClient(p), status: p.status || null })).filter((p) => p.prompt_id && p.prompt_text);
  if (!stored.length) return null;
  const run = await getLatestRun(project.project_id);
  return { ok: true, project_id: project.project_id, run_id: run?.run_id || null, prompts: stored.map(({ status, ...p }) => p),
    approved_prompt_ids: stored.filter((p) => p.status === "approved").map((p) => p.prompt_id), reused: true };
}

