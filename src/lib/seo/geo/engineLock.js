// src/lib/seo/geo/engineLock.js
// ─────────────────────────────────────────────────────────────────────────────
// One browser engine at a time on this host.
//
// The report GEO worker (scripts/geo-worker.mjs) and the Visibility Engine's one-prompt
// CLI (scripts/geo-run-one.mjs) both drive the SAME captured Chrome profiles and logged-in
// sessions in .geo-sessions. Two Chromes on one profile fail (Chrome's own profile lock),
// and two parallel queries on one logged-in account look like a bot. So every local
// browser run of an engine takes .geo-sessions/locks/<engine>.lock first.
//
// The lock is a file created with O_EXCL holding {pid, owner, at}; the holder rewrites "at" every
// minute while it holds it (a report scan of 200 prompts on one engine can run for hours). A lock
// whose process is gone, or whose "at" is older than GEO_ENGINE_LOCK_STALE_MS (default 3h), is stale
// and is taken over. acquire() waits up to waitMs, polling every 2s; it returns
// null when the engine stays busy, and the caller records "lock busy" (never an answer).
// ─────────────────────────────────────────────────────────────────────────────

import fs from "node:fs";
import path from "node:path";

const POLL_MS = 2000;
const HEARTBEAT_MS = 60 * 1000;

// Locks this process holds: freed on exit (process.exit included), so a CLI that stops at its deadline
// never leaves its lock behind for the 3h stale window.
const held = new Set();
let exitHook = false;
function hookExit() {
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const file of held) {
      try {
        const cur = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Number(cur.pid) === process.pid) fs.unlinkSync(file);
      } catch { /* gone */ }
    }
  });
}

export function lockDir() {
  return path.join(".geo-sessions", "locks");
}

function lockPath(engineKey) {
  return path.join(lockDir(), `${String(engineKey).replace(/[^a-z0-9_-]/gi, "")}.lock`);
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === "EPERM"; }
}

export function readLock(engineKey) {
  try { return JSON.parse(fs.readFileSync(lockPath(engineKey), "utf8")); }
  catch { return null; }
}

function stale(info, staleMs, file) {
  if (!info) {
    // Unreadable: stale unless it was just created (another process may be writing it now).
    try { return Date.now() - fs.statSync(file).mtimeMs > 10000; } catch { return true; }
  }
  if (!alive(Number(info.pid))) return true;
  const at = Date.parse(info.at || "");
  return !Number.isFinite(at) || Date.now() - at > staleMs;
}

function tryTake(file, owner) {
  try {
    const fd = fs.openSync(file, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, owner, at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    throw e;
  }
}

/**
 * Take the engine's lock. Returns a release() function, or null when the engine stayed busy
 * for waitMs.
 */
export async function acquireEngineLock(engineKey, { waitMs = 0, owner = "geo", staleMs } = {}) {
  const staleAfter = Number(staleMs ?? process.env.GEO_ENGINE_LOCK_STALE_MS ?? 3 * 3600 * 1000);
  const file = lockPath(engineKey);
  fs.mkdirSync(lockDir(), { recursive: true });
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  for (;;) {
    if (tryTake(file, owner)) {
      let released = false;
      held.add(file);
      hookExit();
      const beat = setInterval(() => {
        try {
          const cur = readLock(engineKey);
          if (cur && Number(cur.pid) === process.pid) fs.writeFileSync(file, JSON.stringify({ ...cur, at: new Date().toISOString() }));
        } catch { /* best effort */ }
      }, HEARTBEAT_MS);
      beat.unref?.();
      return () => {
        if (released) return;
        released = true;
        clearInterval(beat);
        held.delete(file);
        try {
          const cur = readLock(engineKey);
          if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(file);
        } catch { /* already gone */ }
      };
    }
    const info = readLock(engineKey);
    if (stale(info, staleAfter, file)) {
      // Remove only the stale lock we looked at, not one another process has just taken.
      const again = readLock(engineKey);
      if (JSON.stringify(again) === JSON.stringify(info)) {
        try { fs.unlinkSync(file); } catch { /* already removed */ }
      }
      continue;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

export const LOCK_BUSY = "lock busy";
