// GSC searchanalytics.query only accepts YYYY-MM-DD dates (GA4-style "28daysAgo" is rejected).
// GSC reports in Pacific time; using the UTC calendar date for "today" is safe (GSC simply returns
// no rows for days it has not processed yet).
function ymd(d) {
  return d.toISOString().slice(0, 10);
}

export function gscDateRange(days, now = new Date()) {
  const n = Number.isFinite(days) && days >= 1 ? Math.floor(days) : 28;
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - n * 86400000);
  return { startDate: ymd(start), endDate: ymd(end) };
}

// Map Google API errors to honest user copy; never forward raw provider text.
export function gscErrorCopy(err) {
  const code = Number(err?.code || err?.status || err?.response?.status || 0);
  const msg = String(err?.message || "");
  if (code === 401 || /invalid_grant|unauthori[sz]ed|login required/i.test(msg)) {
    return { status: 401, error: "Your Google connection has expired. Please reconnect Google Search Console." };
  }
  if (code === 403 || /permission|forbidden/i.test(msg)) {
    return { status: 403, error: "This Google account does not have access to the selected Search Console property." };
  }
  if (code === 429 || /quota|rate limit/i.test(msg)) {
    return { status: 429, error: "Google Search Console is busy right now. Please try again in a few minutes." };
  }
  return { status: 502, error: "Could not load keywords from Google Search Console right now. Please try again later." };
}
