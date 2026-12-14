// src/lib/auth/reportWindow.js
// A saved report opens for this many days (the /api/report/by-id read window). Older copies stay listed in the
// admin console so they can be deleted, but they are marked as no longer opening (QA F-08, 2026-12-14).
export const REPORT_OPEN_DAYS = 30;
export function reportOpens(savedAt, now = Date.now()) {
  const t = savedAt ? new Date(savedAt).getTime() : NaN;
  return Number.isFinite(t) && t >= now - REPORT_OPEN_DAYS * 86400000;
}
