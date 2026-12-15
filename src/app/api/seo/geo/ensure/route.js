// src/app/api/seo/geo/ensure/route.js
// ─────────────────────────────────────────────────────────────────────────────
// GEO AUTO-COLLECTION TRIGGER (idempotent). The report calls this for its domain so
// GEO collection starts AUTOMATICALLY — no manual step, no "planned" dead-end. Vercel
// only QUEUES (never runs the browser); the worker collects.
//
//   POST /api/seo/geo/ensure   body: { domain, source? }
//   → { ok, status, run_id, project_id, prompts?, engines?, note? }
//
// COST-SAFE (idempotency = the cost guard): if a run is already queued/running, or a
// completed run exists within the 30-day cache window, it returns that — it does NOT
// re-queue. Only a missing or >30-day-stale collection generates + queues a fresh run.
// So a domain costs at most one collection per 30 days, no matter how many report views.
// Prompts are authored by the seo-geo-prompt-set-architect skill (one Claude call per fresh
// collection, cached 30 days by the same idempotency guard). No GEO data is faked.
// ─────────────────────────────────────────────────────────────────────────────
import { generateGeoPromptsForProject } from "@/lib/seo/geo/promptService";
import { createGeoRun, getGeoProjectByDomain, getLatestRun, getGeoPrompts, setPromptsStatus, updateGeoRun } from "@/lib/seo/geo/model/geoStore";
import { currentScope } from "@/lib/cost/context";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull
import { withLogin } from "@/lib/auth/requireUser";

export const runtime = "nodejs";
// 300s: generating the prompt set now runs the seo-geo-prompt-set-architect skill via
// Claude (a large pinned-bundle call), so the generation step needs Vercel Pro headroom.
export const maxDuration = 300;

const REFRESH_DAYS = Number(process.env.GEO_CACHE_REFRESH_DAYS || 30);
const cleanDomain = (s) => String(s || "").trim().replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/.*$/, "").toLowerCase();

// REF-06: the queued run carries who and which pull it is for, so the VPS worker can ledger its spend against it.
function costStamp() {
  const s = currentScope();
  return s?.pull_id ? { pull_id: s.pull_id, cost_user_id: s.user_id || null, cost_user_email: s.user_email || null, cost_trigger: s.trigger || null, cost_product: "report" } : {};
}

async function POST_handler(req) {
  let body = {};
  try { body = await req.json(); } catch { return Response.json({ ok: false, error: "invalid JSON body" }, { status: 400 }); }
  const domain = cleanDomain(body.domain || body.source?.domain);
  if (!domain) return Response.json({ ok: false, error: "domain required" }, { status: 400 });

  try {
    // ── idempotency + 30-day cache (the cost guard) ──
    const project = await getGeoProjectByDomain(domain);
    if (project) {
      const run = await getLatestRun(project.project_id);
      if (run) {
        if (["queued", "running", "collecting", "parsing", "scoring"].includes(run.status)) {
          return Response.json({ ok: true, status: run.status, run_id: run.run_id, project_id: project.project_id, note: "collection already in progress" });
        }
        if (["completed", "partial"].includes(run.status)) {
          const ageDays = (Date.now() - new Date(run.completed_at || run.created_at).getTime()) / 86400000;
          // REF-05 / D3: a refresh asks the AI engines again with the SAME approved prompt set (only the prompt
          // set is reused), as a new queued run.
          const scope = currentScope();
          const doneAt = new Date(run.completed_at || run.created_at);
          if (scope?.refresh && scope.fresh_since && doneAt < new Date(scope.fresh_since)) {
            const approved = await getGeoPrompts(project.project_id, { status: "approved" });
            if (approved.length) {
              const fresh = await createGeoRun({ geo_project_id: project.project_id, status: "queued", run_name: `Refresh ${new Date().toISOString().slice(0, 10)}`,
                engines: run.engines || run.selected_engines || [], prompt_count: approved.length, geo_plan_mode: run.geo_plan_mode,
                config: { selected_engines: run.selected_engines || run.engines || [], run_mode: run.run_mode, prompt_limit: run.prompt_limit, force_refresh: true, cache_reuse_enabled: false } });
              if (fresh) {
                await updateGeoRun(fresh.run_id, { queued_at: new Date().toISOString(), approved_prompt_count: approved.length, ...costStamp() });
                return Response.json({ ok: true, status: "queued", run_id: fresh.run_id, project_id: project.project_id, prompts: approved.length, note: "refresh queued with the same prompts" });
              }
            }
          }
          if (ageDays < REFRESH_DAYS) {
            return Response.json({ ok: true, status: "complete", run_id: run.run_id, project_id: project.project_id, cached: true, age_days: Math.round(ageDays), note: `cached result (${Math.round(ageDays)}d old, refreshes after ${REFRESH_DAYS}d)` });
          }
          // else: stale → fall through to a fresh collection
        }
        if (run.status === "session_required") {
          return Response.json({ ok: true, status: "session_required", run_id: run.run_id, project_id: project.project_id, note: "engines need login sessions" });
        }
        // ONBOARDING SELECTION — the new step-5 "GEO Prompts" already generated the set and the user
        // approved a subset, leaving a DRAFT run whose APPROVED prompts are the only ones to scan.
        // Queue THAT run directly; do NOT regenerate + approve-all (which would discard the selection).
        if (run.status === "draft") {
          const approved = await getGeoPrompts(project.project_id, { status: "approved" });
          if (approved.length) {
            await updateGeoRun(run.run_id, { status: "queued", queued_at: new Date().toISOString(), approved_prompt_count: approved.length, stopped_by_user: false, ...costStamp() });
            return Response.json({ ok: true, status: "queued", run_id: run.run_id, project_id: project.project_id, prompts: approved.length, note: "queued your selected prompts" });
          }
        }
      }
    }

    // ── generate (token-free) + auto-approve + queue a fresh run ──
    const source = body.source && typeof body.source === "object" ? { ...body.source, domain } : { domain };
    const planMode = (Array.isArray(source.keywords) && source.keywords.length) || (Array.isArray(source.competitors) && source.competitors.length) ? "full" : "quick";
    const gen = await generateGeoPromptsForProject({
      projectId: project?.project_id, source,
      runMode: body.runMode || process.env.GEO_RUN_MODE || "standard",   // GEO_RUN_MODE=full → 150-250 prompts
      geoPlanMode: planMode,
      useClaude: true,           // run the seo-geo-prompt-set-architect skill (Claude) to author the set
      regenerate: true,          // fresh prompt set for this collection
    });
    if (!gen.ok) return Response.json({ ok: false, error: gen.error || "could not generate prompts" }, { status: 503 });

    await setPromptsStatus(gen.project_id, [], "approved");   // auto-approve all
    await updateGeoRun(gen.run_id, { status: "queued", queued_at: new Date().toISOString(), approved_prompt_count: gen.generated, stopped_by_user: false, ...costStamp() });

    return Response.json({ ok: true, status: "queued", run_id: gen.run_id, project_id: gen.project_id, prompts: gen.generated, engines: gen.selected_engines, message: "GEO collection queued — the worker will collect real AI-engine answers." });
  } catch (e) {
    return Response.json({ ok: false, error: String(e?.message || e).slice(0, 200) }, { status: 500 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withLogin(withReportCost(POST_handler));