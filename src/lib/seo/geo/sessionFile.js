// src/lib/seo/geo/sessionFile.js
// Encrypted local session files (.geo-sessions/<engine>.json) for the worker host.
// Plain relative imports only, so standalone scripts (geo-capture, geo-session-refresh)
// can use it without the "@/" alias hook.
import { encryptJson, decryptJson } from "../../tokenStore.js";

// Local .geo-sessions/<engine>.json files on the worker host. Written ENCRYPTED only
// ({ enc }), and never written when TOKEN_ENCRYPTION_KEY is missing. Reads accept the
// encrypted shape and a legacy plaintext Playwright storageState.
export function parseSessionFileText(text) {
  let obj = null;
  try { obj = JSON.parse(String(text || "")); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.enc === "string") { try { obj = decryptJson(obj.enc); } catch { return null; } }
  return obj && typeof obj === "object" && Array.isArray(obj.cookies) ? obj : null;
}
export async function readSessionFile(p) {
  try {
    const fs = await import("fs");
    if (!fs.existsSync(p)) return null;
    return parseSessionFileText(fs.readFileSync(p, "utf8"));
  } catch { return null; }
}
export async function writeSessionFile(p, storageState) {
  if (!storageState || typeof storageState !== "object") throw new Error("storageState must be an object");
  let payload;
  try { payload = { enc: encryptJson(storageState) }; }
  catch { throw new Error("TOKEN_ENCRYPTION_KEY is not set, so the session file was not written (sessions are never stored unencrypted)"); }
  const fs = await import("fs");
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  fs.renameSync(tmp, p);
  return true;
}
function _decState(payload) {
  if (payload?.enc) { try { return decryptJson(payload.enc); } catch { return null; } }
  return payload?.storageState || null;   // legacy plaintext fallback
}

