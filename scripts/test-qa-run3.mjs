// node --test scripts/test-qa-run3.mjs
// QA re-test run 3 fixes that have no other home: profile draft text (X-32) and
// rec action button names (C-09). No network, no database writes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { register } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = pathToFileURL(join(ROOT, "src") + "/").href;
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec.startsWith("@/")) {
      const u = new URL(spec.slice(2), ${JSON.stringify(SRC)}).href;
      return next(/\\.(m?js|json)$/.test(u) ? u : u + ".js", ctx);
    }
    if (/^\\.\\.?\\//.test(spec) && !/\\.(m?js|json)$/.test(spec)) return next(spec + ".js", ctx);
    return next(spec, ctx);
  }`));
process.env.MONGODB_DB = "drfizz_paritytest";

const { clean } = await import("../src/lib/plugin/businessProfile.js");

test("profile draft text has no space before punctuation (QA X-32)", () => {
  assert.equal(clean("Sites you edit   yourself ."), "Sites you edit yourself.");
  assert.equal(clean("SEO , GEO and more !"), "SEO, GEO and more!");
  assert.equal(clean("Version 1.5 release"), "Version 1.5 release");
});

test("rec action buttons name their recommendation (QA C-09)", () => {
  const src = readFileSync(join(ROOT, "src/app/components/admin/SitesPanel.js"), "utf8");
  for (const word of ["Approve", "Reject", "Not applicable"]) {
    assert.match(src, new RegExp(`aria-label=\\{\`${word}: \\$\\{recAriaName\\(r\\)\\}\`\\}>${word}</button>`));
  }
});
