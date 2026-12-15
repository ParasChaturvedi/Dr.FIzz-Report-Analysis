// node --test scripts/test-route-auth.mjs
// Security sweep 2026-12-15: paid and project routes answer 401 without a session, before any handler work.
// geo-prompts-unauthenticated-cost-leak + paid-ai-routes-unauthenticated. No DB, no network, no paid call.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = pathToFileURL(join(ROOT, "src") + "/").href;
const src = (p) => readFileSync(join(ROOT, p), "utf8");
delete process.env.MONGODB_URI;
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
const { NextRequest } = await import("next/server.js");
const anon = (path) => new NextRequest(`https://app.example${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ keyword: "x" }) });

test("withLogin: no session answers 401 and never runs the handler", async () => {
  const { withLogin } = await import("../src/lib/auth/requireUser.js");
  let ran = false;
  const res = await withLogin(async () => { ran = true; return Response.json({ ok: true }); })(anon("/api/seo/geo/prompts?projectId=x"));
  assert.equal(res.status, 401);
  assert.equal(ran, false);
  assert.equal((await res.json()).ok, false);
});

test("withCredits: an anonymous caller is refused with 401 before any hold or handler", async () => {
  const { withCredits } = await import("../src/lib/credits/index.js");
  let ran = false;
  const res = await withCredits("content_generate", async () => { ran = true; return Response.json({ ok: true }); })(anon("/api/content/generate"));
  assert.equal(res.status, 401);
  assert.equal(ran, false);
  assert.doesNotMatch(src("src/lib/credits/index.js"), /if \(user && !chargesUser\(user\)\)/);
});

const LOGIN = ["seo/geo/ensure", "seo/geo/project", "seo/geo/prompts", "seo/geo/prompts/approve", "seo/geo/prompts/generate",
  "seo/geo/prompts/onboard", "seo/geo/prompts/regenerate", "seo/geo/report", "seo/geo/runs/queue", "seo", "seo/competitor-audit",
  "seo/website-crawl", "seo/keyword-gap", "seo/onpage-audit", "seo/info-stats", "report/generate"];
const CREDITED = ["content/generate", "content/meta", "ai/analyze", "plagiarism", "content/suggest", "report/generate-analysis",
  "competitors/suggest", "onboarding/bootstrap", "keywords/suggest", "keywords/page-suggest", "seo/gmb", "seo/strategic-plan",
  "seo/validate-inputs", "seo/business-taxonomy", "seo/geo-scan"];

test("every geo and paid report route exports only login-wrapped handlers", () => {
  for (const r of LOGIN) {
    const s = src(`src/app/api/${r}/route.js`);
    assert.doesNotMatch(s, /^export async function (GET|POST|PUT|PATCH|DELETE)\(/m, r);
    const exp = s.match(/^export const (GET|POST|PUT|PATCH|DELETE) = .*$/gm) || [];
    assert.ok(exp.length > 0, r);
    for (const e of exp) assert.match(e, /= withLogin\(/, `${r}: ${e}`);
  }
  for (const r of CREDITED) assert.match(src(`src/app/api/${r}/route.js`), /^export const POST = (withReportCost\()?withCredits\(/m, r);
});

test("geo prompt preview: the USD estimate is stripped for non-admins", () => {
  const s = src("src/app/api/seo/geo/prompts/route.js");
  assert.match(s, /rankOf\(f\?\.user\) < 1/);
  assert.match(s, /estimated_cost_usd, estimated_cost_level, \.\.\.rest/);
});
