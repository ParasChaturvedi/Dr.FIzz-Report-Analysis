// src/lib/cost/ist.js
// India Standard Time helpers for the admin cost views. IST is UTC+5:30 with no daylight saving.
export const IST_OFFSET_MS = 330 * 60000;
export const IST_TZ = "Asia/Kolkata";

// "YYYY-MM" of the IST month a moment falls in.
export function istMonthKey(d = new Date()) {
  const t = new Date(new Date(d).getTime() + IST_OFFSET_MS);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}`;
}

// [start, end) of an IST month key, as UTC Dates.
export function istMonthRange(key) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(key || ""));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1;
  if (mo < 0 || mo > 11) return null;
  return { start: new Date(Date.UTC(y, mo, 1) - IST_OFFSET_MS), end: new Date(Date.UTC(y, mo + 1, 1) - IST_OFFSET_MS) };
}

// "11 Dec 2026, 17:30 IST"
export function formatIST(d) {
  if (!d) return null;
  const x = new Date(d);
  if (!Number.isFinite(x.getTime())) return null;
  const date = x.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: IST_TZ });
  const time = x.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: IST_TZ });
  return `${date}, ${time} IST`;
}

export function formatISTDate(d) {
  if (!d) return null;
  const x = new Date(d);
  if (!Number.isFinite(x.getTime())) return null;
  return x.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: IST_TZ });
}
