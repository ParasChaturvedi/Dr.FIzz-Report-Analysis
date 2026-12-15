// The engine's prompt-set bundle is byte-identical to the app's pinned seo-geo-prompt-set-architect bundle.
import fs from "fs"; import assert from "assert";
const { PROMPT_SET_ARCHITECT_BUNDLE } = await import("../src/lib/seo/geo/promptSetArchitect.bundle.js");
const eng = fs.readFileSync("engine/dfve/skills/seo-geo-prompt-set-architect.bundle.md", "utf8");
assert.strictEqual(eng, PROMPT_SET_ARCHITECT_BUNDLE, "engine bundle out of date: run node scripts/sync-architect-bundle.mjs");
assert.ok(eng.length > 40000 && eng.includes("===== FILE: SKILL.md ====="), "full bundle, not a summary");
const py = fs.readFileSync("engine/dfve/shortlist.py", "utf8");
assert.ok(/seo-geo-prompt-set-architect\.bundle\.md/.test(py) && /cache_control/.test(py), "shortlist loads the bundle as a cached system prompt");
console.log("test-architect-bundle: 3 passed, 0 failed");
