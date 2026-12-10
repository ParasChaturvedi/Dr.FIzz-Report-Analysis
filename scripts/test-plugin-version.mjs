// node --test scripts/test-plugin-version.mjs
// CONN-18: latest plugin version from the served release JSON, the minimum supported version, and the
// update_required / update_available flags the Sites page shows as a badge.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { LATEST_PLUGIN_VERSION, MIN_PLUGIN_VERSION, compareVersions, parseVersion, pluginUpdate } from "../src/lib/plugin/pluginVersion.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DASH = /[–—]/;

test("LATEST is the version the app serves for download", () => {
  const json = JSON.parse(readFileSync(join(ROOT, "public/downloads/doctorfizz-visibility.json"), "utf8"));
  assert.equal(LATEST_PLUGIN_VERSION, json.version);
  assert.ok(parseVersion(MIN_PLUGIN_VERSION));
  assert.ok(compareVersions(MIN_PLUGIN_VERSION, LATEST_PLUGIN_VERSION) <= 0, "the minimum is never above the latest");
});

test("version compare", () => {
  assert.deepEqual(parseVersion("0.4.1"), [0, 4, 1]);
  assert.deepEqual(parseVersion("v1.2"), [1, 2, 0]);
  assert.deepEqual(parseVersion("0.5.0-beta"), [0, 5, 0]);
  assert.equal(parseVersion("?"), null);
  assert.equal(parseVersion(null), null);
  assert.equal(compareVersions("0.4.1", "0.4.10"), -1);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0", "1.0.0"), 0);
  assert.equal(compareVersions("x", "1.0.0"), null);
});

test("update flags", () => {
  const o = { latest: "0.4.1", min: "0.4.0" };
  const old = pluginUpdate("0.3.9", o);
  assert.deepEqual([old.update_required, old.update_available], [true, true]);
  assert.match(old.note, /older than 0\.4\.0/);
  const behind = pluginUpdate("0.4.0", o);
  assert.deepEqual([behind.update_required, behind.update_available], [false, true]);
  const cur = pluginUpdate("0.4.1", o);
  assert.deepEqual([cur.update_required, cur.update_available, cur.note], [false, false, null]);
  // a build newer than the served release (a staging install) is not asked to downgrade
  assert.equal(pluginUpdate("0.5.0", o).update_available, false);
  // never reported: nothing is claimed
  const none = pluginUpdate(null, o);
  assert.deepEqual([none.current, none.update_required, none.update_available], [null, false, false]);
  assert.match(none.note, /not reported/);
  assert.equal(pluginUpdate("?", o).current, null);
  // defaults come from the release file and MIN_PLUGIN_VERSION
  assert.equal(pluginUpdate("0.0.1").latest, LATEST_PLUGIN_VERSION);
  assert.equal(pluginUpdate("0.0.1").min, MIN_PLUGIN_VERSION);
  for (const v of ["0.3.0", "0.4.0", null]) assert.ok(!DASH.test(pluginUpdate(v, o).note || ""));
});
