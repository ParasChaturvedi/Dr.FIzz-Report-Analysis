// src/lib/seo/geo/worker.js
// ─────────────────────────────────────────────────────────────────────────────
// GEO WORKER (Phase 3) — executes a queued GEO run end-to-end, REUSING the existing
// browser automation (collector.js) and the Phase-3 abstractions:
//
//   claim/queued run → resolve execution provider (cost-guarded) → preflight engine
//   adapters → load APPROVED prompts → for each READY engine: runGeoScan() (REUSED) →
//   parseAnswer → saveRunResult (raw+parsed, versioned) → save errors/retries →
//   computeGeoMetrics() over REAL results → persist engine/overall metrics → mark
//   completed / partial / failed / session_required.
//
// Cost protection (#7): NO Browserless call unless the provider is configured AND the
// engine is "ready"; residential proxy only for localized markets; screenshots on-error
// only; concurrency + retry limits from the run; stop-run honoured between engines.
// NOTHING fabricates GEO data — blocked engines log session_required / not_configured.
// ─────────────────────────────────────────────────────────────────────────────
import { runGeoScan, ENGINES } from "./collector.js";
import { parseAnswer } from "./geoParser.js";
import { computeGeoMetrics } from "./geoScoring.js";
import { loadGeoSessions } from "./sessions.js";
import { resolveExecutionProvider, applyExecutionEnv } from "./executionProvider.js";
import { getEngineAdapters, runnableEngines, blockedEngines, statusToErrorType } from "./engineAdapters.js";
import { generateGeoStorytelling } from "./geoStorytelling.js";
import {
  getGeoProject, getGeoPrompts, getGeoRun, updateGeoRun,
  saveRunResult, saveEngineMetrics, saveOverallMetrics, saveStorytelling, claimNextGeoJob, logGeoError,
} from "./model/geoStore.js";
import { withCostScope } from "../../cost/context.js";
import { EVENTS, bareHost, systemPullId } from "../../cost/schema.js";
import { getCollection } from "../../cache/mongo.js";

// citation breakdown from the parsed results (feeds the storytelling + report detail).
function citationAnalysisFromParsed(parsed = []) {
  const agg = {}; let brand = 0, comp = 0, third = 0;
  for (const r of parsed) for (const c of (r.citations || [])) {
    if (c.is_brand_domain) brand++; else if (c.is_competitor_domain) comp++; else third++;
    const d = c.cited_domain; if (!d) continue;
    agg[d] = agg[d] || { domain: d, count: 0, type: c.is_brand_domain ? "brand" : c.is_competitor_domain ? "competitor" : "third_party" };
    agg[d].count++;
  }
  return { total: brand + comp + third, brand, competitor: comp, third_party: third, top_source_domains: Object.values(agg).sort((a, b) => b.count - a.count).slice(0, 10) };
}

const ENGINE_KEY_BY_NAME = Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [String(v.name || "").toLowerCase(), k]));
const nowIso = () => new Date().toISOString();

// REF-06: the cost scope of one geo_run. /api/seo/geo/ensure stamps the report pull on the run (pull_id,
// cost_user_id, cost_user_email, cost_trigger, cost_product); the Claude engine's token usage and the proxy bytes of
// this run are written to the ledger under it, stage geo_scan. A run with no stamp (queued before REF-06, or by an
// admin tool) is recorded under the day's system pull of the website, never dropped.
export function geoRunScope(run = {}, project = null) {
  const host = bareHost(project?.brand_domain || run.target_domain || run.domain || "");
  const stamped = typeof run.pull_id === "string" && run.pull_id;
  return {
    pull_id: stamped ? run.pull_id : systemPullId(host),
    product: run.cost_product === "plugin" ? "plugin" : "report",
    trigger: stamped ? (run.cost_trigger || "first_pull") : "system",
    user_id: run.cost_user_id || null, user_email: run.cost_user_email || null,
    site_id: null, host, report_id: null, refresh_id: null, job_id: run.run_id || null,
    refresh: false, fresh_since: null, stage: "geo_scan",
  };
}

// The run's real cost, summed from its ledger events: null when nothing priced was recorded (unknown, never a guess).
export async function ledgerCostForRun(pullId, runId) {
  try {
    const ev = await getCollection(EVENTS);
    if (!ev || !pullId || !runId) return null;
    const [r] = await ev.aggregate([
      { $match: { pull_id: pullId, job_id: runId } },
      { $group: { _id: null, usd: { $sum: { $ifNull: ["$real_cost_usd", 0] } }, priced: { $sum: { $cond: [{ $eq: ["$real_cost_usd", null] }, 0, 1] } } } },
    ]).toArray();
    return r && r.priced > 0 ? Math.round(r.usd * 1e6) / 1e6 : null;
  } catch { return null; }
}

/**
 * Execute ONE GEO run end-to-end. Returns { ok, runId, saved, failed, status, provider, metrics }.
 * @param {object} run    the geo_runs doc (from claimNextGeoJob or fetched)
 * @param {object} opts   { transport? ("local"|"browserless"), mode? ("live"|"mock"), engineKeys?, onProgress? }
 */
export async function runGeoJob(run, opts = {}) {
  let project = null;
  try { project = await getGeoProject(run.geo_project_id); } catch {}
  return withCostScope(geoRunScope(run, project), () => _runGeoJob(run, opts, project));
}

async function _runGeoJob(run, opts = {}, preloaded = null) {
  const runId = run.run_id;
  const projectId = run.geo_project_id;
  const project = preloaded || await getGeoProject(projectId);
  if (!project) { await updateGeoRun(runId, { status: "failed", error: "project not found", completed_at: nowIso() }); return { ok: false, error: "project not found" }; }

  // APPROVED prompts only (#2 / item 2). The queue endpoint enforces approval; the worker
  // is strict too — but in mock mode it falls back to all so the pipeline stays testable.
  let prompts = await getGeoPrompts(projectId, { status: "approved" });
  if (!prompts.length && opts.mode === "mock") prompts = await getGeoPrompts(projectId);
  if (run.prompt_limit) prompts = prompts.slice(0, run.prompt_limit);
  if (!prompts.length) { await updateGeoRun(runId, { status: "failed", error: "no approved prompts to run", completed_at: nowIso() }); return { ok: false, error: "no approved prompts" }; }

  // brand fallback: EXISTING projects may have an empty brand_name (created before the
  // normalizeSource fix). Derive one from the domain so runGeoScan never throws "`brand`
  // is required" and fails the whole scan. New projects get a proper brand_name at creation.
  const brand = project.brand_name || run.target_brand || (project.brand_domain ? project.brand_domain.split(".")[0].replace(/[-_]+/g, " ").trim() : "") || "the brand";
  const brandDomain = project.brand_domain || "";
  const competitors = (project.competitors || []).map((c) => (typeof c === "string" ? { name: c, domain: "" } : { name: c.name || c.brand || "", domain: c.domain || "" })).filter((c) => c.name || c.domain);
  const competitorDomains = competitors.map((c) => c.domain).filter(Boolean);
  let selectedEngines = opts.engineKeys || run.selected_engines || run.engines || ["aioverviews", "perplexity", "claude"];
  const mode = opts.mode || "live";

  // ── Transport: LOCAL only (VPS) — Browserless removed ──────────────────────
  // Every engine runs on the worker host's OWN Chrome (captured .geo-sessions profiles)
  // or the Anthropic API (Claude). No Browserless, no hosted browsers.
  //
  // OPS ALLOWLIST (GEO_WORKER_ENGINES): on the bare VPS datacenter IP the 3 consumer apps
  // ChatGPT/Perplexity/Copilot are hard-blocked (Cloudflare "verify you are human" /
  // Microsoft account step-up), so the worker is limited to the reliable set
  // aioverviews,gemini,claude. To restore all 6, configure a residential India proxy
  // (GEO_LOCAL_PROXY_SERVER in collector.js) and widen GEO_WORKER_ENGINES.
  const _allow = String(process.env.GEO_WORKER_ENGINES || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (_allow.length) selectedEngines = selectedEngines.filter((e) => _allow.includes(e));

  const sessions = mode === "mock" ? {} : await loadGeoSessions().catch(() => ({}));
  const scanPrompts = prompts.map((p) => ({ id: p.prompt_id, prompt: p.prompt_text || p.prompt, brand }));
  const ctx = { brand, brandDomain, competitors };

  const parsed = [];
  const perEngine = {};
  const allBlocked = [];
  let saved = 0, failed = 0, stopped = false, readyCount = 0, providerLabel = "";

  await updateGeoRun(runId, { status: "running", started_at: run.started_at || nowIso(), execution_provider: "local-playwright" });

  // Run ONE transport pass over a subset of engines (mutates the shared accumulators).
  async function runEnginePass(engineKeys, override) {
    if (!engineKeys.length) return;
    const provider = mode === "mock"
      ? { provider: "mock", transport: "local", residentialProxy: false, proxyCountry: "", enabled: true, reason: "mock pipeline (no browser)" }
      : resolveExecutionProvider(run, { override });
    providerLabel = provider.provider;
    const adapters = await getEngineAdapters({ provider });
    const ready = mode === "mock" ? engineKeys : runnableEngines(adapters, engineKeys);
    const blocked = mode === "mock" ? [] : blockedEngines(adapters, engineKeys);

    // log blocked engines honestly — NO browser call, NO fake result (#5/#9)
    for (const b of blocked) {
      allBlocked.push(b);
      await logGeoError({ geo_project_id: projectId, geo_run_id: runId, engine: b.engine, error_type: statusToErrorType(b.status), message: `${b.name}: ${b.status} — ${b.reason}` });
    }
    if (!ready.length) return;
    readyCount += ready.length;

    // ── apply cost-guarded env (proxy/concurrency/retry/screenshot) then collect ──
    const restore = mode === "mock" ? () => {} : applyExecutionEnv(provider, run);
    try {
      for (const engine of ready) {
        if (stopped) break;
        // stop-run support (#7) — check between engines
        try { const cur = await getGeoRun(runId); if (cur?.stopped_by_user) { stopped = true; break; } } catch {}
        let scan;
        try {
          scan = await runGeoScan({
            mode, transport: provider.transport,
            brand, clientDomain: brandDomain,
            competitors: competitors.map((c) => c.name), competitorDomains,
            location: project.country || "", proxyCountry: provider.proxyCountry || (String(project.country || "in").slice(0, 2).toLowerCase()),
            engineKeys: [engine], sessions, prompts: scanPrompts,
          });
        } catch (e) {
          await logGeoError({ geo_project_id: projectId, geo_run_id: runId, engine, error_type: /timeout/i.test(String(e?.message)) ? "timeout" : "other", message: String(e?.message || e).slice(0, 400) });
          failed += scanPrompts.length;
          continue;
        }
        for (const resp of (scan.responses || [])) {
          const result = parseAnswer(resp, ctx);
          await saveRunResult({ runId, projectId, result });
          parsed.push(result);
          saved++; perEngine[engine] = (perEngine[engine] || 0) + 1;
          opts.onProgress?.({ saved, failed, engine });
        }
        for (const err of (scan.errors || [])) {
          const ek = ENGINE_KEY_BY_NAME[String(err.engine || "").toLowerCase()] || engine;
          const msg = String(err.error || "");
          await logGeoError({ geo_project_id: projectId, geo_run_id: runId, prompt_id: err.promptId || null, engine: ek, error_type: /session|login|storageState/i.test(msg) ? "session_expired" : (/timeout/i.test(msg) ? "timeout" : "other"), message: msg.slice(0, 400) });
          failed++;
        }
        await updateGeoRun(runId, { completed_count: saved, failed_count: failed, per_engine_progress: perEngine });
      }
    } finally { try { restore(); } catch {} }
  }

  // Single LOCAL pass over all selected engines. Browserless removed — every transport
  // (local / hybrid / browserless / unset) resolves to the worker host's own Chrome.
  await runEnginePass(selectedEngines, "local-playwright");

  // nothing runnable across all passes → honest session_required / failed, ZERO cost
  if (readyCount === 0) {
    const anySession = allBlocked.some((b) => b.status === "session_required");
    const status = anySession ? "session_required" : "failed";
    await updateGeoRun(runId, { status, completed_at: nowIso(), error: allBlocked.map((b) => `${b.name}:${b.status}`).join("; ") || "no runnable engines", blocked_engines: allBlocked.map((b) => ({ engine: b.engine, status: b.status, reason: b.reason })) });
    return { ok: false, status, provider: providerLabel || "disabled", ready: 0, blocked: allBlocked.length };
  }

  // ── score from the REAL parsed results (empty → zeros; never invented) ──
  const metrics = computeGeoMetrics(parsed, ctx);
  await saveEngineMetrics(runId, metrics.engines.map((e) => ({ engine: e, ...metrics.by_engine[e] })));
  await saveOverallMetrics(runId, { ...metrics.overall, share_of_voice: metrics.share_of_voice, engines: metrics.engines });

  // ── Claude storytelling FROM the real collected data (only when there are results) ──
  if (saved > 0) {
    try {
      const sections = await generateGeoStorytelling({ brand, competitors, metrics, parsed, citationAnalysis: citationAnalysisFromParsed(parsed), domain: brandDomain });
      if (sections.length) await saveStorytelling(runId, projectId, sections);
    } catch (e) { try { console.warn("[geo-worker] storytelling:", e?.message); } catch {} }
  }

  const status = stopped ? "partial" : (saved > 0 ? ((failed > 0 || allBlocked.length) ? "partial" : "completed") : "failed");
  // Internal only: the sum of this run's ledger events (null when no priced event), never a per engine estimate.
  const scope = geoRunScope(run, project);
  const actualCost = await ledgerCostForRun(scope.pull_id, runId);
  await updateGeoRun(runId, {
    status, completed_at: nowIso(),
    completed_count: saved, failed_count: failed, valid_result_count: saved, error_count: failed,
    per_engine_progress: perEngine, actual_cost_usd: actualCost,
    geo_score: metrics.overall.geo_score, overall_sov: metrics.overall.sov,
    blocked_engines: allBlocked.map((b) => ({ engine: b.engine, status: b.status, reason: b.reason })),
    stopped_by_user: stopped || run.stopped_by_user || false,
  });
  return { ok: saved > 0, runId, saved, failed, status, provider: providerLabel || "mixed", ready: readyCount, blocked: allBlocked.length, metrics };
}

/**
 * Standalone worker loop for the dedicated host: atomically claim the next queued run
 * and execute it, forever (or once). Vercel only creates "queued" runs.
 */
export async function runWorkerLoop({ transport, mode, pollMs = 5000, once = false } = {}) {
  // eslint-disable-next-line no-constant-condition
  while (true) {
    let run = null;
    try { run = await claimNextGeoJob(); } catch (e) { console.error("[geo-worker] claim error:", e?.message); }
    if (run) {
      console.log(`[geo-worker] claimed run ${run.run_id} (${(run.selected_engines || run.engines || []).join(",")})`);
      try {
        const r = await runGeoJob(run, { transport, mode });
        console.log(`[geo-worker] run ${run.run_id} → ${r.status} (${r.saved || 0} saved, ${r.failed || 0} failed, provider=${r.provider}, blocked=${r.blocked || 0})`);
      } catch (e) {
        console.error(`[geo-worker] run ${run.run_id} failed:`, e?.message);
        try { await updateGeoRun(run.run_id, { status: "failed", error: String(e?.message || e).slice(0, 400), completed_at: nowIso() }); } catch {}
      }
    }
    if (once) return;
    await new Promise((r) => setTimeout(r, run ? 250 : pollMs));
  }
}

export default runGeoJob;
