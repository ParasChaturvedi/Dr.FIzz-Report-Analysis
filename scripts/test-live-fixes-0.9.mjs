// node --test scripts/test-live-fixes-0.9.mjs
// Live re-test 0.9 fixes: GSC keywords dates are YYYY-MM-DD with honest error copy; no en/em dashes in the
// flagged UI copy (InfoPanel trust score, ads cost badge, admin table placeholders).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { gscDateRange, gscErrorCopy } from "../src/lib/google/gscDates.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => readFileSync(join(ROOT, p), "utf8");

test("analytics-endpoints: GSC range is YYYY-MM-DD, N days back", () => {
  const r = gscDateRange(28, new Date("2026-12-15T20:00:00Z"));
  assert.deepEqual(r, { startDate: "2026-11-17", endDate: "2026-12-15" });
  assert.deepEqual(gscDateRange(1, new Date("2026-03-01T00:30:00Z")), { startDate: "2026-02-28", endDate: "2026-03-01" });
  assert.equal(gscDateRange(NaN, new Date("2026-12-15T00:00:00Z")).startDate, "2026-11-17");
  for (const v of Object.values(gscDateRange(90))) assert.match(v, /^\d{4}-\d{2}-\d{2}$/);
  const route = src("src/app/api/gsc/keywords/route.js");
  assert.doesNotMatch(route, /daysAgo|endDate: "today"/);
  assert.match(route, /gscDateRange\(days\)/);
  assert.doesNotMatch(route, /err\?\.message \|\|/);
});

test("analytics-endpoints: Google errors map to honest copy, raw text never forwarded", () => {
  const raw = new Error("'28daysAgo' is not a valid date string. Please use YYYY-MM-DD format.");
  raw.code = 400;
  const c = gscErrorCopy(raw);
  assert.equal(c.status, 502);
  assert.doesNotMatch(c.error, /daysAgo|YYYY/);
  assert.equal(gscErrorCopy({ code: 401 }).status, 401);
  assert.equal(gscErrorCopy({ code: 403 }).status, 403);
  assert.equal(gscErrorCopy({ message: "Quota exceeded" }).status, 429);
  for (const e of [{ code: 401 }, { code: 403 }, { code: 429 }, {}]) assert.doesNotMatch(gscErrorCopy(e).error, /[–—]/);
});

test("ui-copy-dashes: flagged strings use words, admin placeholders are n/a", () => {
  const info = src("src/app/components/InfoPanel.js");
  assert.match(info, /trust score \(0 to 100\)/);
  assert.match(info, /\$2 to 5 for ads/);
  const admin = src("src/app/components/admin/AdminPanel.js");
  assert.doesNotMatch(admin, /[–—]/);
  assert.match(admin, /return "n\/a";/);
});
