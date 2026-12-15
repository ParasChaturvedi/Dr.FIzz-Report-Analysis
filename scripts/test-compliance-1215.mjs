// Compliance 2026-12-15 closes: Google pull after choosing properties is an engine job (202 + job_id), never run on
// the request; the Save button follows the job.
import fs from "fs"; import assert from "assert";
const r = fs.readFileSync("src/app/api/plugin-sites/actions/route.js", "utf8");
const sel = r.slice(r.indexOf('action === "google_select"'), r.indexOf('action === "google_window"'));
assert.ok(/enqueuePull\(found\.site, "google_pull"/.test(sel) && /, 202\)/.test(sel), "google_select queues a job and answers 202");
assert.ok(!/pullGoogle\(/.test(r), "no Google pull runs inside the app actions route");
const ui = fs.readFileSync("src/app/components/admin/SitesPanel.js", "utf8");
assert.ok(/action: "google_select"[^\n]*pull\.start\(async \(\) => r, \{\}, jobText\)/.test(ui), "Save and pull follows the job");
console.log("test-compliance-1215: 3 passed, 0 failed");
