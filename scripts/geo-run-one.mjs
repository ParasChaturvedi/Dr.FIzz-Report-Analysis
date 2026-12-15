// scripts/geo-run-one.mjs
// One prompt on one AI engine, on THIS host, for the Python Visibility Engine
// (engine/dfve/vps_runs.py). It reuses the report GEO worker's collector
// (src/lib/seo/geo/collector.js runGeoScan, live, local transport) and adds no browser
// logic of its own. It never reads or writes the report's Mongo collections or queue
// (the collector may READ a stored Gemini session when no local one exists).
//
//   echo '{"engine":"gemini","prompt":"best ...","location":{"country_iso":"IN"}}' | node scripts/geo-run-one.mjs
//   echo '{"op":"capabilities"}' | node scripts/geo-run-one.mjs
//
// Engine ids are the Visibility Engine's: google_aio, gemini, claude, chatgpt, perplexity.
// The engines this host may run come from the report worker's own allowlist
// GEO_WORKER_ENGINES (default aioverviews,gemini,claude). chatgpt and perplexity are
// Cloudflare-blocked on the datacenter IP, so they are offered only when they are in that
// list AND routed through the residential proxy (GEO_LOCAL_PROXY_SERVER and
// GEO_LOCAL_PROXY_ENGINES). Widening those two env values moves them here, no code change.
//
// The engine's browser is locked against the report worker (src/lib/seo/geo/engineLock.js):
// when the report worker holds it past lock_wait_ms the result is error_code "lock_busy".
//
// Output: ONE JSON line on stdout.
//   run:          {ok:true, engine, answer, citations[] (URLs), citation_details[] ({url,title,domain}),
//                  raw_html, parse_confidence, model, session_mode, proxy, private_mode, error, error_code}
//                 private_mode: temporary | incognito | logged_out | stateless (how the prompt was kept
//                 free of memory, history and personalization; see collector.js _ensurePrivate)
//                 error_code: null | lock_busy | unsupported | collector_error | timeout
//   no real answer on the page: {ok:false, engine, answer:"", citations:[], error, error_code}
//                 error_code: signup_wall | login_wall | challenge | parse_failed | incomplete_answer | engine_error
//                 | not_private (temporary/incognito mode could not be confirmed, so the prompt was not asked)
//                 (input may carry deadline_ms: the CLI stops itself, closing its Chrome, at that point)
//   cost (REF-06, every run result): usage (Anthropic usage object: input, output, cache write/read tokens,
//                 server_tool_use.web_search_requests) | null, model (the model that answered), request_id (the
//                 Anthropic message id) | null, proxy_bytes (bytes moved through the residential proxy for this
//                 prompt) | null. engine/dfve/vps_runs.py writes them to the cost ledger.
//   capabilities: {ok:true, engines:[...], excluded:{engine: reason}, proxy:bool}
//   bad input:    {ok:false, error}
import { register } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT); // .geo-sessions and the "@/" alias hook are relative to the repo root
register("./geo-worker-alias-hook.mjs", import.meta.url);

try {
  if (existsSync(".env.local")) {
    for (const line of readFileSync(".env.local", "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {}
// The collector launches headed Chrome; on the VPS the virtual display is xvfb99.service.
if (!process.env.DISPLAY && process.platform === "linux") process.env.DISPLAY = ":99";

const out = (o) => { process.stdout.write(JSON.stringify(o) + "\n"); };

// Visibility Engine id -> collector key.
const TO_COLLECTOR = { google_aio: "aioverviews", gemini: "gemini", claude: "claude", chatgpt: "chatgpt", perplexity: "perplexity" };
const FROM_COLLECTOR = Object.fromEntries(Object.entries(TO_COLLECTOR).map(([k, v]) => [v, k]));
const PROXY_ONLY = new Set(["chatgpt", "perplexity"]); // hard-blocked on the bare datacenter IP
// Extractor verdicts (src/lib/seo/geo/extractors.js) reported as ok:false with this error_code.
const EXTRACTION_CODES = new Set(["signup_wall", "login_wall", "challenge", "parse_failed", "incomplete_answer", "engine_error", "not_private"]);

function list(v, dflt) {
  const s = String(v ?? "").trim();
  return (s ? s : dflt).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

export function capabilities(env = process.env) {
  const allow = list(env.GEO_WORKER_ENGINES, "aioverviews,gemini,claude");
  const proxyServer = String(env.GEO_LOCAL_PROXY_SERVER || "").trim();
  const proxyEngines = new Set(list(env.GEO_LOCAL_PROXY_ENGINES, "chatgpt,perplexity,copilot"));
  const engines = [];
  const excluded = {};
  for (const [ve, ck] of Object.entries(TO_COLLECTOR)) {
    if (!allow.includes(ck)) { excluded[ve] = "not in GEO_WORKER_ENGINES"; continue; }
    if (PROXY_ONLY.has(ve) && !(proxyServer && proxyEngines.has(ck))) {
      excluded[ve] = "blocked on the datacenter IP: needs GEO_LOCAL_PROXY_SERVER with this engine in GEO_LOCAL_PROXY_ENGINES";
      continue;
    }
    engines.push(ve);
  }
  return { engines, excluded, proxy: Boolean(proxyServer) };
}

function sessionMode(ck, cfg) {
  if (cfg?.type === "api") return "api_logged_out"; // Anthropic API: stateless request, no account history
  if (existsSync(path.join(".geo-sessions", `profile-${ck}`))) return "browser_persistent_profile";
  if (existsSync(path.join(".geo-sessions", `${ck}.json`))) return "browser_logged_in";
  return cfg?.needsSession ? "browser_logged_in_stored_session" : "browser_logged_out";
}

// stdin may be a pipe (DFVE_VPS_RUN_CMD) or the systemd socket (dfve-geo-run@.service): read it as a
// stream, never readFileSync(0), which can fail with EAGAIN on a socket.
async function readStdin() {
  let s = "";
  for await (const c of process.stdin) { s += c; if (s.includes("\n")) break; }
  return s;
}

// Stop cleanly: process.exit runs Playwright's exit hook, which SIGKILLs every Chrome it launched (each in
// its own process group, so a kill of this process alone would leave them running), and engineLock's
// exit hook frees the engine lock.
let _done = false;
function finish(o, code = 0) {
  if (_done) return;
  _done = true;
  if (o) out(o);
  // stdout may be the systemd socket: exit once every line written so far is flushed (2s at most).
  const end = () => process.exit(code);
  setTimeout(end, 2000).unref();
  try { process.stdout.write("", end); } catch { end(); }
}

async function main() {
  let req;
  try { req = JSON.parse((await readStdin()) || "{}"); }
  catch { out({ ok: false, error: "stdin is not JSON" }); return 2; }
  // The caller's deadline for this whole call (lock wait included): stop before it kills us.
  const deadline = Number(req.deadline_ms) > 0 ? Number(req.deadline_ms) : 270000;
  setTimeout(() => finish({ ok: true, engine: String(req.engine || "").toLowerCase(), answer: "", citations: [],
    error: `timeout: no answer within ${Math.round(deadline / 1000)} seconds`, error_code: "timeout" }, 0), deadline).unref();

  const caps = capabilities();
  if (req.op === "capabilities") { out({ ok: true, ...caps }); return 0; }

  const engine = String(req.engine || "").toLowerCase();
  const prompt = String(req.prompt || "").trim();
  if (!engine || !prompt) { out({ ok: false, error: "engine and prompt are required" }); return 2; }
  if (!caps.engines.includes(engine)) {
    out({ ok: true, engine, answer: "", citations: [], error: `unsupported: ${engine} does not run on this host (${caps.excluded[engine] || "no collector adapter"})`, error_code: "unsupported" });
    return 0;
  }
  const ck = TO_COLLECTOR[engine];
  const loc = req.location || {};
  const country = String(loc.country_iso || "").trim().toLowerCase();
  // Ask the lock briefly: the Python side backs off and retries rather than parking a process.
  process.env.GEO_ENGINE_LOCK_WAIT_MS = String(Math.max(0, Number(req.lock_wait_ms ?? 30000)));
  process.env.GEO_ENGINE_LOCK_OWNER = "dfve-engine";
  // One query per call: the collector's own per-prompt hard timeout still applies.
  process.env.GEO_SCREENSHOT = "0";

  const { runGeoScan, ENGINES } = await import("../src/lib/seo/geo/collector.js");
  const { LOCK_BUSY } = await import("../src/lib/seo/geo/engineLock.js");
  const cfg = ENGINES[ck];
  const proxyServer = String(process.env.GEO_LOCAL_PROXY_SERVER || "").trim();
  const proxyEngines = new Set(list(process.env.GEO_LOCAL_PROXY_ENGINES, "chatgpt,perplexity,copilot"));
  const base = {
    ok: true, engine, collector_engine: ck, session_mode: sessionMode(ck, cfg),
    proxy: cfg?.type !== "api" && proxyServer && proxyEngines.has(ck) ? "residential" : "none",
    model: cfg?.type === "api" ? (process.env.GEO_CLAUDE_MODEL || process.env.CLAUDE_MODEL || "claude-sonnet-4-6") : null,
  };
  let scan;
  try {
    scan = await runGeoScan({
      mode: "live", transport: "local", brand: "brand",
      // "" = global: Google gets no gl and the proxy no country. regionLabel is left empty so the
      // prompt text sent is exactly the stored prompt.
      proxyCountry: country || "global", regionLabel: "",
      engineKeys: [ck], prompts: [{ id: "1", prompt }],
    });
  } catch (e) {
    out({ ...base, answer: "", citations: [], error: String(e?.message || e).slice(0, 500), error_code: "collector_error" });
    return 0;
  }
  const r = scan.responses[0] || scan.errors[0];
  if (!r) { out({ ...base, answer: "", citations: [], error: "the collector returned no result", error_code: "collector_error" }); return 0; }
  const err = r.error ? String(r.error).slice(0, 500) : null;
  // REF-06: what this run cost, for the engine's ledger. Never a key or a proxy credential.
  const cost = { usage: r.usage || null, model: r.model || base.model, request_id: r.request_id || null,
    proxy_bytes: Number.isFinite(Number(r.proxy_bytes)) && r.proxy_bytes != null ? Number(r.proxy_bytes) : null };
  // The page did not really show an answer (sign-up or login wall, security check, unparseable page,
  // answer cut off): ok:false with the extractor's code, never page text as an answer.
  if (err && EXTRACTION_CODES.has(r.error_code)) {
    out({ ...base, ...cost, ok: false, answer: "", citations: [], citation_details: [], error: err, error_code: r.error_code,
      private_mode: r.private_mode || null, timestamp: r.timestamp || new Date().toISOString() });
    return 0;
  }
  out({
    ...base,
    ...cost,
    answer: err ? "" : String(r.answerText || ""),
    citations: err ? [] : (Array.isArray(r.citations) ? r.citations.slice(0, 50) : []),
    citation_details: err ? [] : (Array.isArray(r.citation_details) ? r.citation_details.slice(0, 50) : []),
    raw_html: err ? "" : String(r.raw_html || "").slice(0, 20000),
    parse_confidence: r.parse_confidence ?? null,
    private_mode: r.private_mode || null,
    // Where the run was really asked from (country, locale, egress, in_market). No proxy credential is in it.
    geo_target: r.geo_target ? { country: r.geo_target.country || null, locale: r.geo_target.locale || null, egress: r.geo_target.egress || null,
      proxy_country: r.geo_target.proxy_country || null, host_country: r.geo_target.host_country || null, in_market: r.geo_target.in_market ?? null } : null,
    error: err,
    error_code: err ? (err.startsWith(LOCK_BUSY) ? "lock_busy" : "collector_error") : null,
    timestamp: r.timestamp || new Date().toISOString(),
  });
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on("SIGTERM", () => finish({ ok: true, answer: "", citations: [], error: "timeout: stopped by the caller (SIGTERM)", error_code: "timeout" }, 143));
  process.on("SIGHUP", () => finish(null, 129));
  const code = await main().catch((e) => { out({ ok: false, error: String(e?.message || e).slice(0, 500) }); return 1; });
  finish(null, code);
}

export { FROM_COLLECTOR };
