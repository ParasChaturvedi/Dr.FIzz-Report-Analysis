// node --test scripts/test-claude-budget.mjs
// ENG-07: the Claude spend shown in the app. The global Claude limit (all websites together, app + engine) and the
// per website default match the engine (engine/dfve/config.py CLAUDE_GLOBAL_CAP_USD and DEFAULT_CLAUDE_CAP_USD env
// defaults, 8 and 3 since 2026-12-14; engine/dfve/budget.py GLOBAL "*" and SITE_DEFAULT "*site*"), and
// globalBudgetOf sums this month's ledger across every host against ve_cost_caps host "*".
// The database part runs only against drfizz_paritytest (MONGODB_URI from the environment or .env.local, never printed).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// budget.js imports "@/..." (the Next alias): map it to src/ for this test, and keep any database name away from production.
process.env.MONGODB_DB = "drfizz_paritytest";
delete process.env.CLAUDE_GLOBAL_CAP_USD; delete process.env.CLAUDE_SITE_CAP_USD; // the code defaults, not a local override
register(`data:text/javascript,${encodeURIComponent(`
const SRC = ${JSON.stringify(pathToFileURL(join(ROOT, "src")).href + "/")};
export async function resolve(spec, ctx, next) {
  if (spec.startsWith("@/")) { const base = SRC + spec.slice(2); for (const ext of ["", ".js"]) { try { return await next(base + ext, ctx); } catch {} } }
  return next(spec, ctx);
}`)}`);
const { CLAUDE_GLOBAL_CAP_USD, DEFAULT_CLAUDE_CAP_USD, GLOBAL_HOST, SITE_DEFAULT_HOST, globalBudgetOf } = await import("../src/lib/plugin/budget.js");

test("the global Claude limit and the per site default are the engine's own", () => {
  assert.equal(CLAUDE_GLOBAL_CAP_USD, 8);
  assert.equal(DEFAULT_CLAUDE_CAP_USD, 3);
  const cfg = readFileSync(join(ROOT, "engine/dfve/config.py"), "utf8");
  const g = cfg.match(/^CLAUDE_GLOBAL_CAP_USD = float\(os\.environ\.get\("DFVE_CLAUDE_GLOBAL_CAP_USD", "([0-9.]+)"\)\)/m);
  assert.ok(g, "CLAUDE_GLOBAL_CAP_USD in config.py");
  assert.equal(Number(g[1]), CLAUDE_GLOBAL_CAP_USD);
  const site = cfg.match(/^DEFAULT_CLAUDE_CAP_USD = float\(os\.environ\.get\("DFVE_CLAUDE_CAP_USD", "([0-9.]+)"\)\)/m);
  assert.ok(site, "DEFAULT_CLAUDE_CAP_USD in config.py");
  assert.equal(Number(site[1]), DEFAULT_CLAUDE_CAP_USD); // getBudget(host, "anthropic") falls back to it
  const bud = readFileSync(join(ROOT, "engine/dfve/budget.py"), "utf8");
  assert.match(bud, new RegExp(`^GLOBAL = "\\${GLOBAL_HOST}"`, "m"));
  assert.ok(bud.includes(`SITE_DEFAULT = "${SITE_DEFAULT_HOST}"`), "engine budget.py SITE_DEFAULT matches the app");
});

function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = join(ROOT, ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}
const URI = mongoUri();

test("database: this month's Claude spend of every website against the global limit", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db("drfizz_paritytest");
  assert.equal(db.databaseName, "drfizz_paritytest"); // never the production "drfizz"
  // Own collections so other tests and real data in the test database never mix in.
  const tag = `claude-budget-test-${Date.now()}`;
  const cc = db.collection(`${tag}-caps`), lc = db.collection(`${tag}-ledger`);
  const now = new Date();
  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 6));
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 20));
  try {
    const empty = await globalBudgetOf(cc, lc, "anthropic", now);
    assert.deepEqual([empty.cost_cap_usd, empty.is_default, empty.spent_usd, empty.capped, empty.host], [8, true, 0, false, "*"]);
    await lc.insertMany([
      { host: "a.example", provider: "anthropic", usd: 1.25, at: thisMonth },
      { host: "b.example", provider: "anthropic", usd: 2.5, at: thisMonth },
      { host: "b.example", provider: "dataforseo", usd: 9, at: thisMonth }, // another provider: not counted
      { host: "a.example", provider: "anthropic", usd: 50, at: lastMonth }, // last month: not counted
    ]);
    const b = await globalBudgetOf(cc, lc, "anthropic", now);
    assert.equal(b.spent_usd, 3.75);
    assert.equal(b.capped, false);
    // the admin's host "*" cap overrides the default
    await cc.insertOne({ host: "*", provider: "anthropic", cost_cap_usd: 3.5 });
    const capped = await globalBudgetOf(cc, lc, "anthropic", now);
    assert.deepEqual([capped.cost_cap_usd, capped.is_default, capped.capped], [3.5, false, true]);
    // a site cap doc is not the global one
    await cc.deleteMany({});
    await cc.insertOne({ host: "a.example", provider: "anthropic", cost_cap_usd: 1 });
    assert.equal((await globalBudgetOf(cc, lc, "anthropic", now)).cost_cap_usd, 8);
  } finally {
    await Promise.all([cc.drop().catch(() => {}), lc.drop().catch(() => {})]);
    await client.close();
  }
});
