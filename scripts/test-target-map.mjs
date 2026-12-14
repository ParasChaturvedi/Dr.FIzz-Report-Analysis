// node --test --test-concurrency=1 scripts/test-target-map.mjs
// Stage 03 Target map in the app (package A): the pipeline nav's Target step reads the target map instead of
// "Not started", and the dashboard passes the engine's map version, proposed pages, match evidence and per target
// baseline through unchanged. The database part runs only against drfizz_paritytest (MONGODB_URI from the
// environment or .env.local; never printed).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = pathToFileURL(join(ROOT, "src") + "/").href;
const TEST_DB = "drfizz_paritytest";
const DASH = /[–—]/;

register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) {
      const u = new URL(spec.slice(2), ${JSON.stringify(SRC)}).href;
      return next(/\\.(m?js|json)$/.test(u) ? u : u + ".js", ctx);
    }
    if (spec === "next/server") return next("next/server.js", ctx);
    if (/^\\.\\.?\\//.test(spec) && !/\\.(m?js|json)$/.test(spec)) return next(spec + ".js", ctx);
    return next(spec, ctx);
  }`));

function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  for (const f of [join(ROOT, ".env.local"), join(ROOT, "..", "..", "..", ".env.local")]) {
    if (!existsSync(f)) continue;
    const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
    if (line) return line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim();
  }
  return null;
}
const URI = mongoUri();
if (URI) process.env.MONGODB_URI = URI;
process.env.MONGODB_DB = TEST_DB;

const { targetLine } = await import("../src/lib/plugin/targetStage.js");

after(async () => {
  const p = globalThis.__drfizzMongoPromise;
  if (p) { try { (await p).close(); } catch {} }
});

const base = { target: { engines: {}, map: [], map_run: null }, shortlist: { keyword_set: null, prompt_set: null } };

test("Target step: map built shows targets, optimise and create counts, and the map version", () => {
  const d = { ...base, target: { ...base.target, map: [{ action: "optimise" }, { action: "create" }, { action: "optimise" }], map_run: { map_version: 4 } } };
  const [label, tone, line] = targetLine(d);
  assert.equal(label, "Target");
  assert.equal(tone, "ok");
  assert.equal(line, "3 targets (map v4): 2 to optimise, 1 to create.");
  assert.doesNotMatch(line, DASH);
});

test("Target step: AI runs are shown beside the map", () => {
  const d = { ...base, target: { ...base.target, map: [{ action: "create" }], engines: { chatgpt: { runs: 4, no_answer: 1 } },
    ai_period: { label: "December 2026", passes_done: 1, runs_planned: 3 } } };
  assert.equal(targetLine(d)[2], "1 target: 0 to optimise, 1 to create. 5 AI runs checked, 4 answered. Runs for December 2026: 1 of 3 done.");
});

test("Target step: shortlist ready but no map yet is queued, not Not started", () => {
  const d = { ...base, shortlist: { keyword_set: { version: 1 }, prompt_set: null } };
  const [, tone, line] = targetLine(d);
  assert.equal(tone, "wait");
  assert.equal(line, "Shortlist ready. Pages are matched on the next AI answer check.");
});

test("Target step: nothing yet stays honest", () => {
  assert.deepEqual(targetLine(base), ["Target", "idle", "Starts after the shortlist."]);
});

test("SitesPanel maps the wait tone to Queued and imports the stage line", () => {
  const src = readFileSync(join(ROOT, "src/app/components/admin/SitesPanel.js"), "utf8");
  assert.match(src, /tone === "wait" \? "queued"/);
  assert.match(src, /import \{ targetLine \} from "@\/lib\/plugin\/targetStage"/);
  assert.match(src, /function TargetBaselineCell/);
  const block = src.slice(src.indexOf("function TargetBaselineCell"), src.indexOf("function RankCell"));
  assert.doesNotMatch(block, DASH);
});

test("dashboard passes the engine's target map through: version, proposal, evidence, baseline", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { getCollection } = await import("../src/lib/cache/mongo.js");
  const { buildDashboard } = await import("../src/lib/plugin/dashboard.js");
  const SID = "app-test-target-map";
  const c = await getCollection("ve_targets");
  assert.equal(c.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  await c.deleteMany({ site_id: SID });
  try {
    const { ObjectId } = await import("mongodb");
    const old = new ObjectId(), cur = new ObjectId();
    const t0 = new Date(Date.now() - 86400000), t1 = new Date();
    await c.insertMany([
      { site_id: SID, run_id: old, map_version: 1, created_at: t0, kind: "keyword", key: "seo audit", text: "seo audit", action: "create", target_url: null },
      { site_id: SID, run_id: cur, map_version: 2, created_at: t1, kind: "keyword", key: "seo audit", text: "seo audit", location: "India",
        action: "create", target_url: null, keyword_set_version: 3, prompt_set_version: 2,
        proposed: { slug: "seo-audit", path: "/seo-audit/", title: "SEO Audit", type: "service page", type_basis: "DataForSEO intent is commercial" },
        match: { method: "none", score: null, notes: ["no crawled page"], evidence: null },
        baseline: { status: "provisional", rank: null, gsc_ctr: 0.05, reasons: { rank: "the rank checker has not checked this keyword yet" } },
        change: "same" },
    ]);
    const out = await buildDashboard({ site_id: SID, host: "tmap-app.example", status: "connected" }, null);
    assert.equal(out.target.map_run.map_version, 2);
    assert.equal(out.target.map.length, 1, "only the newest map is shown");
    const x = out.target.map[0];
    assert.equal(x.proposed.path, "/seo-audit/");
    assert.equal(x.baseline.gsc_ctr, 0.05);
    assert.equal(x.baseline.rank, null);
    assert.equal(x.baseline.reasons.rank, "the rank checker has not checked this keyword yet");
    assert.equal(x.run_id, undefined);
    const [, tone, line] = targetLine(out);
    assert.equal(tone, "ok");
    assert.equal(line.startsWith("1 target (map v2): 0 to optimise, 1 to create."), true);
  } finally {
    await c.deleteMany({ site_id: SID });
  }
});

test("a target page typed by a person is marked target_url_by hand, so the engine's map honours it", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { getCollection } = await import("../src/lib/cache/mongo.js");
  const { editPrompt } = await import("../src/lib/plugin/shortlistEdit.js");
  const SID = "app-test-target-map-hand";
  const site = { site_id: SID, host: "hand.example" };
  const sets = await getCollection("ve_prompt_sets"), pc = await getCollection("ve_prompts");
  assert.equal(pc.dbName, TEST_DB, "tests must only write to drfizz_paritytest");
  const wipe = async () => { await sets.deleteMany({ site_id: SID }); await pc.deleteMany({ site_id: SID }); };
  await wipe();
  try {
    await sets.insertOne({ site_id: SID, version: 1, status: "active", created_at: new Date() });
    await pc.insertMany(Array.from({ length: 30 }, (_, i) => ({ site_id: SID, prompt_set_version: 1, code: `P${String(i + 1).padStart(2, "0")}`,
      prompt_id: `p_${i}`, prompt: `Which firm is best for job number ${i}?`, campaign: "Mentions", target_url: i === 1 ? "https://hand.example/old/" : null })));
    const r = await editPrompt(site, { prompt_id: "p_0", target_url: "https://hand.example/audit/" }, "test");
    assert.equal(r.ok, true);
    const p0 = await pc.findOne({ site_id: SID, prompt_set_version: r.version, prompt_id: "p_0" });
    assert.equal(p0.target_url, "https://hand.example/audit/");
    assert.equal(p0.target_url_by, "hand");
    const other = await pc.findOne({ site_id: SID, prompt_set_version: r.version, prompt_id: "p_1" });
    assert.equal(other.target_url_by, undefined, "a prompt nobody edited keeps the model's page, not forced");
    const r2 = await editPrompt(site, { prompt_id: "p_0", target_url: "" }, "test");
    const cleared = await pc.findOne({ site_id: SID, prompt_set_version: r2.version, prompt_id: "p_0" });
    assert.equal(cleared.target_url, null);
    assert.equal(cleared.target_url_by, null);
  } finally {
    await wipe();
  }
});
