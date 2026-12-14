// node --test scripts/test-qa-fixes-2026-12-14.mjs
// QA 2026-12-14 fixes: F-01 key admins reach /api/admin/overview and /api/admin/costs, F-08 saved reports older
// than the read window are flagged (and the not found copy is honest, no dashes), F-09 /report/preview is dev only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { REPORT_OPEN_DAYS, reportOpens } from "../src/lib/auth/reportWindow.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => readFileSync(join(ROOT, p), "utf8");

test("F-01: overview and costs accept a key admin like the console does", () => {
  for (const p of ["src/app/api/admin/overview/route.js", "src/app/api/admin/costs/route.js"]) {
    const s = src(p);
    assert.match(s, /import \{ isKeyAdmin \} from "@\/lib\/plugin\/apiKeys"/, p);
    assert.match(s, /!== "admin" && !isKeyAdmin\(found\.user\)\) return NextResponse\.json\(\{ error: "Forbidden" \}/, p);
  }
});

test("F-08: report read window and admin list flag agree", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  assert.equal(REPORT_OPEN_DAYS, 30);
  assert.equal(reportOpens("2026-10-26T08:37:59Z", now), false); // the QA report
  assert.equal(reportOpens("2026-12-01T00:00:00Z", now), true);
  assert.equal(reportOpens(null, now), false);
  assert.match(src("src/app/api/report/by-id/route.js"), /ttlDays: REPORT_OPEN_DAYS/);
  assert.match(src("src/lib/auth/adminUsers.js"), /opens: reportOpens\(r\.at\)/);
  assert.match(src("src/app/components/admin/AdminConsole.js"), /r\.opens === false/);
  const rc = src("src/app/report/[id]/ReportClient.js");
  const block = rc.slice(rc.indexOf("Report Not Found"), rc.indexOf("Back to Dashboard"));
  assert.doesNotMatch(block, /[–—]/);
  assert.doesNotMatch(block, /session-based/);
});

test("F-09: /report/preview is a 404 in production", () => {
  const p = "src/app/report/preview/layout.js";
  assert.ok(existsSync(join(ROOT, p)));
  const s = src(p);
  assert.match(s, /notFound\(\)/);
  assert.match(s, /NODE_ENV !== "production"/);
});
