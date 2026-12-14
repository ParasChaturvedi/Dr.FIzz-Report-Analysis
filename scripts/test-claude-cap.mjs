// node --test scripts/test-claude-cap.mjs
// The one monthly Claude limit for the app (src/lib/cost/claudeCap.js), shared with the engine (engine/dfve/budget.py):
// worst case estimate, reserve before the call, refuse past the website or the global limit, record the real charge
// after, count refused ("capped") calls, admin limit changes with an audit row, prompt caching blocks, and the real
// claudeChat path refusing before any request is sent. No Claude call is made and nothing is paid.
// The database parts run only against drfizz_paritytest (MONGODB_URI from the environment or .env.local, never printed).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.env.MONGODB_DB = "drfizz_paritytest";
delete process.env.CLAUDE_GLOBAL_CAP_USD; delete process.env.CLAUDE_SITE_CAP_USD;

function mongoUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = join(ROOT, ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}
const URI = mongoUri();
if (URI) process.env.MONGODB_URI = URI;

const cap = await import("../src/lib/cost/claudeCap.js");
const { estimateClaudeUsd, actualClaudeUsd, reserveClaude, withClaudeBudget, claudeCapStatus, setClaudeCap, claudeLimits,
  isClaudeCapError, CAP_MESSAGE, UNCHECKED_MESSAGE, CLAUDE_GLOBAL_CAP_DEFAULT_USD, CLAUDE_SITE_CAP_DEFAULT_USD, GLOBAL_HOST, SITE_DEFAULT_HOST } = cap;

test("defaults match the engine (config.py env defaults, budget.py hosts)", () => {
  assert.equal(CLAUDE_GLOBAL_CAP_DEFAULT_USD, 8);
  assert.equal(CLAUDE_SITE_CAP_DEFAULT_USD, 3);
  const cfg = readFileSync(join(ROOT, "engine/dfve/config.py"), "utf8");
  assert.equal(Number(cfg.match(/DFVE_CLAUDE_GLOBAL_CAP_USD", "([0-9.]+)"/)[1]), CLAUDE_GLOBAL_CAP_DEFAULT_USD);
  assert.equal(Number(cfg.match(/DFVE_CLAUDE_CAP_USD", "([0-9.]+)"/)[1]), CLAUDE_SITE_CAP_DEFAULT_USD);
  const bud = readFileSync(join(ROOT, "engine/dfve/budget.py"), "utf8");
  assert.ok(bud.includes(`GLOBAL = "${GLOBAL_HOST}"`) && bud.includes(`SITE_DEFAULT = "${SITE_DEFAULT_HOST}"`));
  // the engine's hold rows and ledger rows are the collections this module reads
  assert.ok(bud.includes('HOLDS = "ve_budget_holds"') && bud.includes('col("ve_cost_ledger")'));
  assert.equal(cap.HOLDS, "ve_budget_holds");
  assert.equal(cap.LEDGER, "ve_cost_ledger");
});

test("worst case estimate: input chars / 3.5, cache write rate on cached blocks, max_tokens of output, web search", () => {
  // sonnet 4.6: $3 in, $15 out, $3.75 cache write per million tokens
  const msgs = [{ role: "user", content: "x".repeat(3500) }];
  const plain = estimateClaudeUsd("claude-sonnet-4-6", { messages: msgs, max_tokens: 1000 });
  const msgChars = JSON.stringify(msgs).length;
  assert.ok(Math.abs(plain - ((msgChars / 3.5) * 3 + 1000 * 15) / 1e6) < 2e-6);
  const withSys = estimateClaudeUsd("claude-sonnet-4-6", { messages: msgs, max_tokens: 1000, system: [{ type: "text", text: "s".repeat(7000), cache_control: { type: "ephemeral" } }] });
  assert.ok(Math.abs(withSys - plain - (2000 * 3.75) / 1e6) < 1e-6, "cached system priced at the cache write rate");
  const ws = estimateClaudeUsd("claude-sonnet-4-6", { messages: msgs, max_tokens: 1000, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }] });
  assert.ok(ws - plain > 0.03 - 1e-6, "3 web searches at $0.01 each");
  // an unknown model is never priced below the dearest card entry
  assert.ok(estimateClaudeUsd("claude-made-up-9", { messages: msgs, max_tokens: 1000 }) >= estimateClaudeUsd("claude-opus-4-8", { messages: msgs, max_tokens: 1000 }));
  // the architect call (opus 4.8, 16000 max tokens) is about $0.40 of output alone
  assert.ok(estimateClaudeUsd("claude-opus-4-8", { messages: msgs, max_tokens: 16000 }) >= 0.4);
});

test("actual charge: card price, unknown model at the dearest rate", () => {
  const u = { input_tokens: 1000, output_tokens: 1000 };
  assert.equal(actualClaudeUsd("claude-sonnet-4-6", u), 0.018);
  assert.ok(actualClaudeUsd("claude-made-up-9", u) >= actualClaudeUsd("claude-opus-4-8", u));
  assert.equal(actualClaudeUsd("claude-sonnet-4-6", null), 0);
});

test("no database: the call is refused (fail closed), never sent unchecked", async () => {
  await assert.rejects(reserveClaude({ host: "a.example", estimate: 0.01 }, {}), (e) => isClaudeCapError(e) && e.message === UNCHECKED_MESSAGE);
});

test("prompt caching blocks: stable prefix cached, per-request tail not, opt out for one-shot prompts", async () => {
  process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "test-not-used";
  const { systemBlocks } = await import("../src/lib/claude/client.js");
  assert.deepEqual(systemBlocks([{ text: "A" }, { text: "B" }]), [{ type: "text", text: "A\n\nB", cache_control: { type: "ephemeral" } }]);
  assert.deepEqual(systemBlocks([{ text: "A" }], false), [{ type: "text", text: "A" }]);
  assert.deepEqual(systemBlocks([{ text: "STABLE", cache: true }, { text: "tail", cache: false }]),
    [{ type: "text", text: "STABLE", cache_control: { type: "ephemeral" } }, { type: "text", text: "tail" }]);
  assert.equal(systemBlocks([]), null);
});

test("database: reserve, refuse, record, count, audit (own collections in drfizz_paritytest)", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(URI, { serverSelectionTimeoutMS: 15000 });
  await client.connect();
  const db = client.db("drfizz_paritytest");
  assert.equal(db.databaseName, "drfizz_paritytest"); // never the production "drfizz"
  const tag = `claude-cap-test-${Date.now()}`;
  const cols = { caps: db.collection(`${tag}-caps`), ledger: db.collection(`${tag}-ledger`), holds: db.collection(`${tag}-holds`), capped: db.collection(`${tag}-capped`), audit: db.collection(`${tag}-audit`) };
  const now = new Date();
  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 6));
  const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 20));
  try {
    // limits: defaults, then the admin docs
    let lim = await claudeLimits(cols, "a.example");
    assert.deepEqual([lim.global.cap, lim.global.is_default, lim.site.cap, lim.site.is_default], [8, true, 3, true]);

    // engine spend (another site, plus no host) and last month's spend
    await cols.ledger.insertMany([
      { host: "b.example", provider: "anthropic", usd: 2, at: thisMonth },
      { host: "", provider: "anthropic", usd: 1, at: thisMonth },          // engine call with no site context
      { host: "a.example", provider: "anthropic", usd: 2.5, at: thisMonth },
      { host: "a.example", provider: "dataforseo", usd: 9, at: thisMonth }, // another provider
      { host: "a.example", provider: "anthropic", usd: 50, at: lastMonth }, // last month
    ]);
    // a.example: 2.5 of 3 spent. 0.4 fits, then a second 0.4 held in flight blocks a third one
    const h1 = await reserveClaude({ host: "a.example", estimate: 0.4, part: "t1" }, cols);
    await assert.rejects(reserveClaude({ host: "a.example", estimate: 0.4, part: "t2" }, cols),
      (e) => isClaudeCapError(e) && e.limit === "site" && e.message === CAP_MESSAGE);
    assert.equal(await cols.holds.countDocuments({}), 1, "a refused reservation leaves no hold");
    await h1.cols.holds.deleteOne({ _id: h1.id });

    // global: 5.5 of 8 spent; a 3.0 estimate on a fresh site passes the site limit (3) but not the global
    await assert.rejects(reserveClaude({ host: "c.example", estimate: 2.99 }, cols), (e) => e.limit === "global");
    // engine holds count too (same ve_budget_holds shape the engine writes)
    await cols.holds.insertOne({ host: "b.example", provider: "anthropic", usd: 2.4, owner: "engine:x", at: now, expires_at: new Date(Date.now() + 60000) });
    await assert.rejects(reserveClaude({ host: "", estimate: 0.2 }, cols), (e) => e.limit === "global");
    await cols.holds.deleteMany({ owner: "engine:x" });

    // withClaudeBudget: the call runs, the real charge lands in the caps ledger, the hold is released
    let called = 0;
    const msg = await withClaudeBudget({ model: "claude-sonnet-4-6", params: { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, meta: { domain: "https://www.d.example/x", part: "unit" } },
      async () => { called++; return { model: "claude-sonnet-4-6", usage: { input_tokens: 1000, output_tokens: 1000 } }; }, cols);
    assert.equal(called, 1);
    assert.equal(msg.usage.output_tokens, 1000);
    const row = await cols.ledger.findOne({ host: "d.example" });
    assert.deepEqual([row.provider, row.usd, row.source], ["anthropic", 0.018, "app"]);
    assert.equal(await cols.holds.countDocuments({}), 0);

    // a refused call never runs fn
    await setClaudeCap("site_default", 0, "test@example.com", cols);
    await assert.rejects(withClaudeBudget({ model: "claude-sonnet-4-6", params: { messages: [], max_tokens: 100 }, meta: { domain: "e.example", part: "unit" } }, async () => { called++; return {}; }, cols),
      (e) => isClaudeCapError(e) && e.limit === "site");
    assert.equal(called, 1);
    // a website's own limit still overrides the default
    await cols.caps.insertOne({ host: "e.example", provider: "anthropic", cost_cap_usd: 1 });
    lim = await claudeLimits(cols, "e.example");
    assert.deepEqual([lim.site.cap, lim.site_default.cap, lim.site_default.is_default], [1, 0, false]);

    // admin: validation, the change, its audit row
    assert.ok((await setClaudeCap("global", -1, "x", cols)).error);
    assert.ok((await setClaudeCap("global", "", "x", cols)).error);
    assert.ok((await setClaudeCap("nope", 5, "x", cols)).error);
    const r = await setClaudeCap("global", 6.5, "test@example.com", cols);
    assert.deepEqual([r.ok, r.from, r.to], [true, 8, 6.5]);
    const a = await cols.audit.find({ which: "global" }).toArray();
    assert.deepEqual([a.length, a[0].from_usd, a[0].to_usd, a[0].from_default, a[0].by], [1, 8, 6.5, true, "test@example.com"]);
    assert.equal((await claudeLimits(cols, null)).global.cap, 6.5);

    // the admin view: spend, limits and the capped counts
    const st = await claudeCapStatus(cols);
    assert.equal(st.global.cap, 6.5);
    assert.equal(st.global.spent_usd, 5.518);
    assert.equal(st.capped.total, 4);
    const byLimit = Object.fromEntries(st.capped.by_limit.map((x) => [x.key, x.count]));
    assert.deepEqual(byLimit, { site: 2, global: 2 });
  } finally {
    await Promise.all(Object.values(cols).map((c) => c.drop().catch(() => {})));
    await client.close();
  }
});

test("database: the real claudeChat path is refused before any request is sent", { skip: !URI && "no MONGODB_URI" }, async () => {
  const { MongoClient } = await import("mongodb");
  const mc = new MongoClient(URI, { serverSelectionTimeoutMS: 15000 });
  await mc.connect();
  const db = mc.db("drfizz_paritytest");
  const host = `cap-path-${Date.now()}.example`;
  try {
    const siteDefaultDoc = await db.collection("ve_cost_caps").findOne({ host: SITE_DEFAULT_HOST, provider: "anthropic" });
    if (siteDefaultDoc) return; // a test site default is set in the test database: the env default below would not apply
    process.env.CLAUDE_SITE_CAP_USD = "0";
    process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key"; // never reached: the limit refuses first
    const { claudeChat, claudeChatStream } = await import("../src/lib/claude/client.js");
    for (const fn of [claudeChat, claudeChatStream]) {
      await assert.rejects(fn({ messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }], max_tokens: 100, meta: { domain: host, label: "cap-test" } }),
        (e) => isClaudeCapError(e) && e.message === CAP_MESSAGE);
    }
    const n = await db.collection("ve_claude_capped").countDocuments({ host });
    assert.equal(n, 2);
    assert.equal(await db.collection("ve_budget_holds").countDocuments({ host }), 0);
  } finally {
    delete process.env.CLAUDE_SITE_CAP_USD;
    await db.collection("ve_claude_capped").deleteMany({ host }).catch(() => {});
    await mc.close();
    const { getCollection } = await import("../src/lib/cache/mongo.js");
    const c = await getCollection("ve_claude_capped"); // close the module's own client so the test exits
    void c; globalThis.__drfizzMongoPromise?.then((x) => x.close()).catch(() => {});
  }
});
