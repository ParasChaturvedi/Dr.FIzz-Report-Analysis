// scripts/dfve-ui-collect.mjs
// Bridge between the Python Visibility Engine (engine/dfve/ui_check.py) and the EXISTING
// GEO browser collector (src/lib/seo/geo/collector.js runGeoScan, transport local).
// It writes no data and adds no browser logic: it only runs the collector in live mode
// for the requested engines and prompts and prints the raw results as one JSON line.
//
//   echo '{"engines":["copilot"],"prompts":[{"id":"P01","prompt":"..."}],"brand":"acme","country":"in"}' \
//     | node scripts/dfve-ui-collect.mjs
//
// Output: {"ok":true,"collector":"drfizz-geo-collector","engines":{<key>:{session_mode,proxy}},
//          "results":[{engine_key,prompt_id,prompt,answer,citations,raw_html,parse_confidence,timestamp,error}]}
// Only engines the collector drives in a real web UI are accepted: chatgpt, gemini,
// perplexity, copilot. The collector runs Claude through the Anthropic API, so a Claude
// web UI request gets an error per prompt instead of an API answer passed off as UI.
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

const UI_ENGINES = new Set(["chatgpt", "gemini", "perplexity", "copilot"]);
const out = (o) => { process.stdout.write(JSON.stringify(o) + "\n"); };

let req;
try { req = JSON.parse(readFileSync(0, "utf8") || "{}"); }
catch { out({ ok: false, error: "stdin is not JSON" }); process.exit(2); }

const engines = [...new Set((req.engines || []).map((e) => String(e).toLowerCase()))];
const prompts = (req.prompts || []).filter((p) => p && p.prompt).map((p) => ({ id: String(p.id ?? ""), prompt: String(p.prompt) }));
if (!engines.length || !prompts.length) { out({ ok: false, error: "engines and prompts are required" }); process.exit(2); }

const { runGeoScan, ENGINES } = await import("../src/lib/seo/geo/collector.js");

// Session mode as the collector will really use it (same order as collector._runLocal),
// read BEFORE the run because a first run creates the profile folder.
const proxyServer = String(process.env.GEO_LOCAL_PROXY_SERVER || "").trim();
const proxyEngines = new Set(String(process.env.GEO_LOCAL_PROXY_ENGINES || "chatgpt,perplexity,copilot").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
const engineInfo = {};
for (const ek of engines) {
  const cfg = ENGINES[ek];
  if (!UI_ENGINES.has(ek) || !cfg) { engineInfo[ek] = { session_mode: null, proxy: null }; continue; }
  const profile = existsSync(path.join(".geo-sessions", `profile-${ek}`));
  const state = existsSync(path.join(".geo-sessions", `${ek}.json`));
  let session_mode = "browser_logged_out";
  if (profile) session_mode = "browser_persistent_profile";
  else if (state) session_mode = "browser_logged_in";
  else if (cfg?.needsSession) session_mode = "browser_logged_in_stored_session";
  engineInfo[ek] = { session_mode, proxy: proxyServer && proxyEngines.has(ek) ? "residential" : "none" };
}

const results = [];
const nameToKey = Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [v.name, k]));
const run = engines.filter((e) => UI_ENGINES.has(e) && ENGINES[e]);
for (const ek of engines.filter((e) => !run.includes(e))) {
  for (const p of prompts) results.push({ engine_key: ek, prompt_id: p.id, prompt: p.prompt, error: `unsupported: the collector has no ${ek} web UI adapter` });
}
if (run.length) {
  try {
    const scan = await runGeoScan({
      mode: "live", transport: "local", brand: String(req.brand || "brand"),
      proxyCountry: String(req.country || "in"), regionLabel: String(req.region || ""),
      engineKeys: run, prompts,
    });
    for (const r of [...scan.responses, ...scan.errors]) {
      results.push({
        engine_key: nameToKey[r.engine] || String(r.engine || "").toLowerCase(),
        prompt_id: r.promptId ?? null, prompt: r.prompt,
        answer: r.error ? "" : String(r.answerText || ""),
        citations: Array.isArray(r.citations) ? r.citations : [],
        raw_html: r.error ? "" : String(r.raw_html || ""),
        parse_confidence: r.parse_confidence ?? null,
        timestamp: r.timestamp || new Date().toISOString(),
        error: r.error ? String(r.error).slice(0, 500) : null,
      });
    }
  } catch (e) {
    for (const ek of run) for (const p of prompts) results.push({ engine_key: ek, prompt_id: p.id, prompt: p.prompt, error: String(e?.message || e).slice(0, 500) });
  }
}
out({ ok: true, collector: "drfizz-geo-collector", engines: engineInfo, results });
process.exit(0);
