// src/lib/plugin/pluginVersion.js
// WordPress plugin version check (CONN-18). LATEST is the version the app serves for download
// (public/downloads/doctorfizz-visibility.json, read only here: the release process owns that file).
// MIN_PLUGIN_VERSION is the oldest version DoctorFizz still supports: 0.4.0 is the first one that
// updates itself from that JSON, so anything older needs a manual update before the rest can follow.
// No "@/..." imports, so node --test can load this file.
import release from "../../../public/downloads/doctorfizz-visibility.json" with { type: "json" };

export const LATEST_PLUGIN_VERSION = String(release?.version || "") || null;
export const MIN_PLUGIN_VERSION = "0.4.0";

// "0.4.1" → [0, 4, 1]; null when it is not a plain dotted version.
export function parseVersion(v) {
  const m = String(v ?? "").trim().replace(/^v/i, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

// -1, 0, 1; null when either side is not a version.
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// What the dashboard says about the plugin on this website. current is the version the plugin reported
// (site.meta.plugin_version); null when it never reported one, so nothing is claimed about it.
export function pluginUpdate(current, { latest = LATEST_PLUGIN_VERSION, min = MIN_PLUGIN_VERSION } = {}) {
  const cur = parseVersion(current) ? String(current).trim() : null;
  const below = cur && min ? compareVersions(cur, min) : null;
  const behind = cur && latest ? compareVersions(cur, latest) : null;
  const update_required = below === -1;
  const update_available = behind === -1;
  return {
    current: cur, latest: latest || null, min: min || null,
    update_required, update_available,
    note: !cur ? "The plugin has not reported its version yet."
      : update_required ? `Plugin ${cur} is older than ${min}, the oldest version DoctorFizz supports. Update it in WordPress (Plugins, then Update now).`
      : update_available ? `Plugin ${latest} is available. WordPress offers the update on its Plugins screen.`
      : null,
  };
}
