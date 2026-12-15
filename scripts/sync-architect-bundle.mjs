// Writes engine/dfve/skills/seo-geo-prompt-set-architect.bundle.md from the pinned app bundle, so the engine's
// prompt set uses the FULL skill (row 42). Run after the bundle changes; test-architect-bundle.mjs checks they match.
import fs from "fs";
const { PROMPT_SET_ARCHITECT_BUNDLE } = await import("../src/lib/seo/geo/promptSetArchitect.bundle.js");
fs.writeFileSync("engine/dfve/skills/seo-geo-prompt-set-architect.bundle.md", PROMPT_SET_ARCHITECT_BUNDLE);
console.log(`wrote ${PROMPT_SET_ARCHITECT_BUNDLE.length} chars`);
