// src/lib/plugin/reportPdf.js
// Recommendations + weekly report PDF for one connected website (spec 5.13).
// Input is the payload from buildDashboard(), so the PDF shows exactly what the
// My Website page shows: stored data only. A section with no data says so; the
// written summary is printed only when the engine stored one. The only
// arithmetic here is the difference between two stored weekly values.
// Uses jsPDF (pure JS, built-in fonts, no file system), so it runs on the
// Vercel Node runtime without extra bundling config.
import { jsPDF } from "jspdf";

const RUST = [195, 83, 40];
const INK = [17, 17, 17];
const MUTED = [107, 114, 128];
const LINE = [229, 231, 235];
const M = 44; // page margin (pt)

// Built-in PDF fonts cover Latin-1 only. Dashes and smart punctuation are
// rewritten (no em or en dashes in output); the rupee and euro signs print as
// "Rs" and "EUR"; anything else outside Latin-1
// becomes "?" so nothing is silently dropped.
export function pdfText(v) {
  return String(v ?? "")
    .replace(/(\d)\s*[\u2013\u2014]\s*(\d)/g, "$1 to $2")
    .replace(/\s*[\u2013\u2014\u2015\u2212]\s*/g, ", ")
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[\u00A0\u2007\u202F]/g, " ")
    .replace(/[\u2022\u25CF]/g, "-")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    // Currency signs the built-in fonts lack are written as their codes (QA F-10), never "?".
    .replace(/\u20B9\s?/g, "Rs ")
    .replace(/\u20AC\s?/g, "EUR ")
    .replace(/\u20A8\s?/g, "Rs ")
    .replace(/[^\n\x20-\x7E\u00A1-\u00FF]/g, "?");
}

const fmtDate = (d) => {
  if (!d) return "unknown";
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? "unknown" : t.toISOString().slice(0, 10);
};
// "December 2026" for a YYYY-MM value or a date in that month (UTC).
const monthName = (m) => {
  if (!m) return null;
  const ym = /^\d{4}-\d{2}/.test(String(m)) ? String(m).slice(0, 7) : (() => { const x = new Date(m); return Number.isNaN(x.getTime()) ? null : x.toISOString().slice(0, 7); })();
  if (!ym) return null;
  const t = new Date(`${ym}-01T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? null : t.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
};
// AI engine runs are 3 per prompt per engine per calendar month; this says how far the shown month is.
export function aiPeriodText(p) {
  if (!p) return null;
  const label = p.label || monthName(p.month_start || p.period) || "this month";
  if (p.fallback_previous_month || p.is_current_month === false) return `Cached from ${p.label || monthName(p.month_start || p.period) || "an earlier month"}: ${p.passes_done} of ${p.runs_planned} runs were done that month. No AI answer check has run this month yet.`;
  if (p.passes_done >= p.runs_planned) return `Runs this month (${label}): ${p.passes_done} of ${p.runs_planned} done. The AI engines are not asked again this month; the results stay cached in the database${p.cached_until ? ` until ${fmtDate(p.cached_until)}` : " until next month"}.`;
  if (!p.passes_done) return `Runs this month (${label}): 0 of ${p.runs_planned} done. The first run comes with the next weekly check.`;
  if (p.next_run_in_days != null) return `Runs this month (${label}): ${p.passes_done} of ${p.runs_planned} done, next run ${p.next_run_in_days <= 0 ? "with the next weekly check" : `in about ${p.next_run_in_days} ${p.next_run_in_days === 1 ? "day" : "days"}`}.`;
  return `Runs this month (${label}): ${p.passes_done} of ${p.runs_planned} done. No more runs fit before the month ends.`;
}
const pct = (v) => (v == null ? "no data" : `${Math.round(v * 1000) / 10}%`);
const num = (v) => (v == null ? "no data" : String(v));

// Difference between this week and last week for one stored field.
// rate=true shows percentage points. Returns "" when either side is missing.
export function delta(cur, prev, field, { rate = false, lowerIsBetter = false } = {}) {
  const a = cur?.[field], b = prev?.[field];
  if (typeof a !== "number" || typeof b !== "number") return "";
  const d = rate ? Math.round((a - b) * 1000) / 10 : Math.round((a - b) * 10) / 10;
  if (d === 0) return "no change";
  const better = lowerIsBetter ? d < 0 : d > 0;
  return `${d > 0 ? "+" : ""}${d}${rate ? " pts" : ""} (${better ? "better" : "worse"})`;
}

// Stage 07 deltas as stored by the engine: {metric, current, previous, change, change_pct, period_previous, better, reason_if_null}.
const M_NAMES = { seo_score: "SEO score", geo_score: "GEO score", gsc_clicks: "Search Console clicks", gsc_impressions: "Search Console impressions",
  gsc_ctr: "Search Console CTR", gsc_avg_position: "Search Console average position", gsc_position: "Search Console position",
  rank_avg: "Average rank (rank checker)", rank_top3: "Keywords in the top 3", rank_top10: "Keywords in the top 10", rank: "Rank (rank checker)",
  citation_rate: "Cited by AI", mention_rate: "Named by AI", share_of_voice: "Share of voice" };
const mRate = (m) => ["gsc_ctr", "citation_rate", "mention_rate", "share_of_voice"].includes(m) || String(m).startsWith("sov.");
export const metricLabel = (m) => (String(m).startsWith("sov.") ? `Share of voice, ${m.slice(4)}` : M_NAMES[m] || String(m));
export const metricValue = (m, v) => (v == null ? "no data" : mRate(m) ? `${Math.round(v * 1000) / 10}%` : typeof v === "number" ? String(Math.round(v * 100) / 100) : String(v));
const periodLabel = (p) => (!p ? "" : /^\d{4}-\d{2}$/.test(String(p)) ? monthName(p) || String(p) : String(p));
export function deltaText(x) {
  if (!x) return "not available";
  if (x.change == null) return `not available${x.reason_if_null ? `: ${x.reason_if_null}` : ""}`;
  if (x.change === 0) return "no change";
  const good = x.better === "lower" ? x.change < 0 : x.change > 0;
  const ch = mRate(x.metric) ? `${x.change > 0 ? "+" : ""}${Math.round(x.change * 1000) / 10} pts` : `${x.change > 0 ? "+" : ""}${Math.round(x.change * 100) / 100}`;
  const rel = x.change_pct != null && !mRate(x.metric) ? ` (${x.change_pct > 0 ? "+" : ""}${x.change_pct}%)` : "";
  return `${x.change > 0 ? "up" : "down"} ${ch}${rel}, ${good ? "better" : "worse"}${x.previous != null ? `; was ${metricValue(x.metric, x.previous)}${x.period_previous ? ` (${periodLabel(x.period_previous)})` : ""}` : ""}`;
}
const FIELD_LABEL = { seo_title: "SEO title", seo_description: "Meta description" };
function verdictText(p) {
  if (!p) return "not worked out";
  const ms = (p.metrics || []).map((m) => `${metricLabel(m.metric)} ${m.before == null || m.after == null ? `not available (${m.reason_if_null || "no value on one side"})` : `${metricValue(m.metric, m.before)} to ${metricValue(m.metric, m.after)}${m.direction ? ` (${m.direction === "flat" ? "within noise" : m.direction})` : ""}`}`);
  return [p.verdict || "not available", p.reason_if_null || "", ...ms].filter(Boolean).join(". ");
}

// One evidence item as plain text (QA F-10): never raw JSON.
export function evItem(x, depth = 0) {
  if (x == null) return "";
  if (typeof x !== "object") return String(x);
  if (Array.isArray(x)) return x.slice(0, 8).map((y) => evItem(y, depth + 1)).filter(Boolean).join("; ");
  const name = x.keyword || x.prompt || x.url || x.label || x.title;
  if (name) return String(name);
  if (x.match != null || x.snippet != null) {
    const kind = x.kind ? `${String(x.kind).replace(/_/g, " ")}: ` : "";
    const m = x.match != null ? `"${x.match}"` : "";
    const sn = x.snippet != null ? `${m ? " in " : ""}"${String(x.snippet).replace(/\s+/g, " ").trim()}"` : "";
    return `${kind}${m}${sn}`;
  }
  if (x.text != null) return String(x.text);
  if (depth > 2) return "";
  return Object.entries(x).filter(([, y]) => y != null && y !== "").map(([k, y]) => `${k.replace(/_/g, " ")} ${evItem(y, depth + 1)}`).join(", ");
}
const evText = (v) => {
  if (Array.isArray(v)) return v.slice(0, 8).map((x) => evItem(x)).join("; ") + (v.length > 8 ? ` and ${v.length - 8} more` : "");
  if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${k} ${evItem(x)}`).join(", ");
  return String(v);
};

// What the scores mean (score method opt-2, GOAL-05). Weeks without score_method used the old outcome method.
export const SCORE_METHOD_TEXT = "Both scores count only what DoctorFizz and the plugin can check and fix, so a site that passes every check reaches 100. Rankings, AI citations and mentions are results, listed separately and never part of the scores.";
export const OLD_METHOD_TEXT = "Old method: rankings and AI citations were part of these scores, so they are not compared with weeks scored with the current method.";

// Provisional scores after confirmed fixes (ENG-16): shown beside the scores, never in place of them.
export function provisionalText(p) {
  if (!p || typeof p !== "object") return null;
  const v = (k) => { const x = p[`${k}_score_value`] ?? p[`${k}_score`]; return typeof x === "number" ? String(Math.round(x * 10) / 10) : "no data"; };
  if (v("seo") === "no data" && v("geo") === "no data") return null; // no provisional number worked out: nothing to show
  const extra = [
    typeof p.urls_rechecked === "number" ? `${p.urls_rechecked} ${p.urls_rechecked === 1 ? "page" : "pages"} re-checked` : null,
    typeof p.findings_fixed === "number" ? `${p.findings_fixed} ${p.findings_fixed === 1 ? "finding" : "findings"} fixed` : null,
    typeof p.findings_new === "number" ? `${p.findings_new} new` : null,
  ].filter(Boolean).join(", ");
  return `Provisional after confirmed fixes: SEO ${v("seo")}, GEO ${v("geo")} (worked out ${fmtDate(p.at)} on the changed pages only; the score updates with the next full crawl).${extra ? ` ${extra[0].toUpperCase()}${extra.slice(1)}.` : ""}`;
}

// AI answer runs of the report's month: checked, answered, without an AI answer (RUNS-COUNT). cur.runs is the answered count.
export function runsText(w) {
  const checked = typeof w?.runs_checked === "number" ? w.runs_checked : null;
  const answered = typeof w?.runs_answered === "number" ? w.runs_answered : typeof w?.runs === "number" ? w.runs : null;
  const none = typeof w?.runs_no_answer === "number" ? w.runs_no_answer : checked != null && typeof w?.runs === "number" ? checked - w.runs : null;
  if (checked == null) return answered == null ? "no data" : `${answered} answered (the number checked was not recorded in this report)`;
  return `${checked} checked, ${answered == null ? "no data" : answered} answered, ${none == null ? "no data" : none} without an AI answer`;
}

// AI crawler access from robots.txt (G10). Returns kv rows, or a sentence when there is nothing to list.
export function aiCrawlerRows(w) {
  if (!w || !("ai_crawlers" in w) || w.ai_crawlers === undefined) return "Not recorded: this weekly report was worked out before AI crawler access was recorded. It appears from the next weekly report.";
  const a = w.ai_crawlers;
  if (a == null) return "Not known: the last crawl did not read robots.txt, so AI crawler access was not checked. This is not counted as a pass.";
  const list = (x) => (Array.isArray(x) && x.length ? x.join(", ") : null);
  const blocked = new Set([...(a.blocked_required || []), ...(a.blocked_warn || []), ...(a.blocked_training || [])]);
  const allowed = (a.checked || []).filter((b) => !blocked.has(b));
  return [
    ["AI search and user fetch agents", list(a.blocked_required) ? `Blocked: ${list(a.blocked_required)}. Blocking them keeps the site out of those AI answers; this counts in the GEO score.` : "None blocked."],
    ...(list(a.blocked_warn) ? [["Warning", `Blocked: ${list(a.blocked_warn)}. Not scored, shown as a warning: it does not affect Google Search, but Gemini answers may not use the site.`]] : []),
    ["AI training crawlers", list(a.blocked_training) ? `Blocked: ${list(a.blocked_training)}. Information only, not scored: blocking training crawlers does not remove the site from search or AI answers.` : "None blocked (information only, not scored)."],
    ["Allowed in robots.txt", list(allowed) || "None of the checked agents"],
  ];
}

// GA4 key events of one target (PDF-04). The field may be missing on reports made before it was recorded.
export function keyEventsText(t) {
  if (!t || !("key_events" in t)) return "not known: not recorded in this weekly report";
  const k = t.key_events;
  const val = typeof k === "number" ? k : k && typeof k === "object" ? (typeof k.value === "number" ? k.value : typeof k.count === "number" ? k.count : typeof k.key_events === "number" ? k.key_events : null) : null;
  if (val != null) return String(val);
  const reason = t.reasons_if_null?.key_events || t.key_events_reason || (k && typeof k === "object" ? k.reason_if_null || k.reason : null);
  return `not known${reason ? `: ${reason}` : ""}`;
}

// Cover lines that must not contradict the pages that follow (QA F-07, 2026-12-14): a site with AI runs or a
// weekly report never reads "no ... yet" just because an older record lacks the period or ruleset field.
export function coverAiRuns(d) {
  const aiP = d?.target?.ai_period || null;
  if (aiP) {
    const aiMonth = aiP.label || monthName(aiP.month_start || aiP.period);
    return `${aiP.fallback_previous_month ? "cached from " : ""}${aiMonth || "unknown month"}, ${aiP.passes_done} of ${aiP.runs_planned} runs done`;
  }
  const n = (d?.target?.runs || []).length;
  if (n) return `${n} AI answer run${n === 1 ? "" : "s"} recorded, month not tracked on these runs`;
  // Re-test 2: the target record can lack runs while the weekly report (page 1) has them; use the weekly report.
  const cur = (d?.measure?.weeks || [])[0] || null;
  const wP = cur?.ai_period || null;
  if (wP && typeof wP.passes_done === "number" && typeof wP.runs_planned === "number") {
    const m = wP.label || monthName(wP.month_start || wP.period);
    return `${wP.fallback_previous_month ? "cached from " : ""}${m || "unknown month"}, ${wP.passes_done} of ${wP.runs_planned} runs done`;
  }
  if (cur && [cur.runs_checked, cur.runs_answered, cur.runs].some((v) => typeof v === "number" && v > 0)) return `${runsText(cur)} (weekly report of ${fmtDate(cur.week_start)})`;
  return "no AI answer runs yet";
}
export function coverWeekRuleset(d) {
  const cur = (d?.measure?.weeks || [])[0] || null;
  const v = d?.measure?.ruleset_version || cur?.ruleset_version || null;
  if (v) return v;
  return cur ? "not recorded on this weekly report" : "no weekly report yet";
}

export function buildReportPdf(d, { now = new Date() } = {}) {
  const doc = new jsPDF({ unit: "pt", format: "a4", compress: true });
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const CW = W - 2 * M;
  let y = M;

  const font = (style = "normal", size = 10, color = INK) => { doc.setFont("helvetica", style); doc.setFontSize(size); doc.setTextColor(...color); };
  const ensure = (h) => { if (y + h > H - M - 16) { doc.addPage(); y = M; } };
  const para = (text, { style = "normal", size = 10, color = INK, indent = 0, gap = 4, width = CW - indent } = {}) => {
    const t = pdfText(text);
    if (!t.trim()) return;
    font(style, size, color);
    const lh = size * 1.32;
    for (const line of doc.splitTextToSize(t, width)) { ensure(lh); doc.text(line, M + indent, y + size); y += lh; }
    y += gap;
  };
  const heading = (text) => {
    ensure(40);
    y += 8;
    font("bold", 14, RUST);
    doc.text(pdfText(text), M, y + 14);
    y += 20;
    doc.setDrawColor(...LINE); doc.line(M, y, W - M, y);
    y += 8;
  };
  const sub = (text) => { ensure(28); y += 4; para(text, { style: "bold", size: 11.5, gap: 2 }); };
  const kv = (rows) => {
    // Two column label/value list.
    for (const [k, v] of rows) {
      font("normal", 9.5, MUTED);
      const vl = doc.splitTextToSize(pdfText(v), CW - 170);
      ensure(vl.length * 12.5 + 2);
      doc.text(pdfText(k), M, y + 9.5);
      font("normal", 9.5, INK);
      vl.forEach((line, i) => doc.text(line, M + 170, y + 9.5 + i * 12.5));
      y += vl.length * 12.5 + 2;
    }
    y += 4;
  };
  const table = (head, rows, widths) => {
    const total = widths.reduce((a, b) => a + b, 0);
    const ws = widths.map((w) => (w / total) * CW);
    const drawRow = (cells, bold) => {
      font(bold ? "bold" : "normal", 8.5, bold ? MUTED : INK);
      const lines = cells.map((c, i) => doc.splitTextToSize(pdfText(c), ws[i] - 6));
      const h = Math.max(...lines.map((l) => l.length)) * 11 + 6;
      ensure(h);
      let x = M;
      lines.forEach((l, i) => { l.forEach((line, j) => doc.text(line, x + 3, y + 11 + j * 11)); x += ws[i]; });
      y += h;
      doc.setDrawColor(...LINE); doc.line(M, y, W - M, y);
    };
    drawRow(head, true);
    rows.forEach((r) => drawRow(r, false));
    y += 8;
  };
  const empty = (text) => para(text, { size: 9.5, color: MUTED, gap: 6 });

  const weeks = d.measure?.weeks || [];
  const cur = weeks[0] || null;
  const prev = weeks[1] || null;
  const recs = d.recommend?.items || [];
  const rulesetRecs = d.recommend?.ruleset_version || null;
  const rulesetWeek = d.measure?.ruleset_version || cur?.ruleset_version || null;
  const rulesetCrawl = d.analyze?.crawl?.ruleset_version || null;
  const host = d.site?.host || "website";
  const aiP = d.target?.ai_period || null;
  const aiMonth = aiP ? aiP.label || monthName(aiP.month_start || aiP.period) : null;

  // ---------- cover ----------
  doc.setFillColor(...RUST); doc.rect(0, 0, W, 8, "F");
  y = 120;
  font("bold", 11, RUST); doc.text("DOCTORFIZZ VISIBILITY ENGINE", M, y); y += 30;
  font("bold", 26, INK); doc.text(pdfText(host), M, y); y += 28;
  font("normal", 13, MUTED); doc.text("Recommendations and weekly report", M, y); y += 40;
  kv([
    ["Report date", fmtDate(now)],
    ["Week of", cur ? fmtDate(cur.week_start) : "no weekly report yet"],
    ["AI engine runs", coverAiRuns(d)],
    ["Data date", d.data_stamp?.label || "not pulled yet"],
    ["Keyword data (DataForSEO)", d.analyze?.keywords?.paid ? `${d.analyze.keywords.paid.month_label}, pulled ${fmtDate(d.analyze.keywords.created_at)}, monthly` : "not pulled yet"],
    ["Ruleset (recommendations)", rulesetRecs || "no recommendations yet"],
    ["Ruleset (weekly scores)", coverWeekRuleset(d)],
    ...(rulesetCrawl && rulesetCrawl !== rulesetRecs ? [["Ruleset (last crawl)", rulesetCrawl]] : []),
    ["Open recommendations", String(recs.length)],
    ["Website", d.site?.site_url || host],
  ]);
  y += 10;
  para("Every number in this report comes from stored measurements: the site crawl, Google Search Console, GA4, Bing Webmaster Tools, DataForSEO and the recorded AI engine answers. Where data is missing the report says so instead of estimating. Written summaries, when present, were produced from those measurements and contain no numbers of their own.", { size: 9.5, color: MUTED });
  para(d.paid_data?.policy || "Paid data (DataForSEO keyword data, AI answer checks, LLM mentions, written summaries and suggested text) is fetched once a month, stored and reused until the 1st of the next month. The crawl, rule checks, Search Console, GA4, Bing and rank checks run every week.", { size: 9.5, color: MUTED });

  // ---------- scores ----------
  doc.addPage(); y = M;
  heading("Scores this week");
  if (!cur) empty(d.measure?.note || "No weekly report yet.");
  else {
    para(`Week of ${fmtDate(cur.week_start)}, worked out ${fmtDate(cur.created_at)}.${prev ? ` Changes are against the week of ${fmtDate(prev.week_start)}.` : " There is no earlier week to compare with yet."}`, { size: 9.5, color: MUTED });
    // Score method opt-2 (QA ENG-01, ENG-03): scores reachable to 100, published only with enough coverage; reports
    // without score_method used the old outcome method and are not compared with opt-2 weeks.
    const sameMethod = prev && (cur.score_method || "outcome-1") === (prev.score_method || "outcome-1");
    const row = (label, field, fmt, opts) => [label, fmt(cur[field]), prev ? delta(cur, prev, field, opts) || "no data" : ""];
    const scoreRow = (label, k) => [label, cur[`${k}_score`] != null ? String(cur[`${k}_score`])
      : cur[`${k}_score_status`] === "partial" ? `${cur[`${k}_score_partial_label`] || "partial"} (${cur[`${k}_score_value`]} so far)` : "no data",
      !prev ? "" : sameMethod ? delta(cur, prev, `${k}_score`) || "no data" : "score method changed, not compared"];
    const rk = cur.results?.rankings;
    table(["Score", "This week", "Change vs last week"], [
      scoreRow("SEO score (of 100)", "seo"),
      scoreRow("GEO score (of 100)", "geo"),
    ], [3, 2, 2.4]);
    const pv = provisionalText(cur.provisional);
    if (pv) para(pv, { size: 9.5 });
    sub(cur.score_method ? "Results, listed separately (not part of the scores)" : "Results");
    table(["Result", "This week", "Change vs last week"], [
      ...(rk ? [["Shortlist keywords in the Google top 10", rk.measured ? `${rk.top10} of ${rk.measured} measured` : "not measured", ""]] : []),
      row("Cited by AI engines (linked)", "citation_rate", pct, { rate: true }),
      row("Named by AI engines", "mention_rate", pct, { rate: true }),
      row("Share of voice", "share_of_voice", pct, { rate: true }),
      row("Average rank (shortlist)", "avg_rank", num, { lowerIsBetter: true }),
      row("Keywords ranked", "keywords_ranked", num),
      row("Search Console clicks", "gsc_clicks", num),
      row("Search Console impressions", "gsc_impressions", num),
      row("Bing clicks", "bing_clicks", num),
      row("AI referral sessions (GA4)", "ai_referral_sessions", num),
    ], [3, 2, 2.4]);
    if (aiP) para(`AI engine answers are checked 3 times per prompt per engine per month, not every week. ${aiPeriodText(aiP)}`, { size: 9.5, color: MUTED });
    const parts = (o) => Object.entries(o || {}).map(([k, v]) => `${k.replace(/_/g, " ")} ${v == null ? "no data" : v}`).join(", ");
    kv([
      ["SEO score parts", parts(cur.seo_parts) || "no data"],
      ["GEO score parts", parts(cur.geo_parts) || "no data"],
      [cur.ai_period ? `AI answer runs (${monthName(cur.ai_period.month_start || cur.ai_period.period) || "month"})` : "AI answer runs", runsText(cur)],
      ...(cur.score_method ? [["How the scores work", SCORE_METHOD_TEXT],
        ["Checks covered", `SEO ${cur.seo_coverage != null ? Math.round(cur.seo_coverage * 100) + "%" : "no data"}, GEO ${cur.geo_coverage != null ? Math.round(cur.geo_coverage * 100) + "%" : "no data"}${cur.pages_scored != null ? `, scored on ${cur.pages_scored}${cur.pages_discovered ? ` of ${cur.pages_discovered}` : ""} pages` : ""}`]]
        : [["How the scores work", OLD_METHOD_TEXT]]),
      ...(cur.accepted_exceptions?.length ? [["Marked not applicable", `${cur.accepted_exceptions.length} finding(s) left out of the scores, each with a reason`]] : []),
      ...(cur.missing?.length ? [["Not in this report", cur.missing.join(", ")]] : []),
    ]);
    // Per engine runs of the same month: checked = answered + without an AI answer, so the totals match the line above.
    const engRows = Object.entries(cur.engines || {});
    if (engRows.length) table(["Engine", "Checked", "Answered", "Without an AI answer", "Cited", "Named"],
      engRows.map(([k, e]) => [k, num(typeof e?.runs === "number" && typeof e?.no_answer === "number" ? e.runs + e.no_answer : null), num(e?.runs), num(e?.no_answer), num(e?.cited), num(e?.mentioned)]),
      [1.8, 1, 1, 1.4, 1, 1]);
    // AI crawlers from robots.txt (G10): only search and user fetch agents count; training blocks are information only.
    sub("AI crawlers (robots.txt, last crawl)");
    const ac = aiCrawlerRows(cur);
    if (typeof ac === "string") empty(ac);
    else kv(ac);
    if (Array.isArray(cur.top_brands) && cur.top_brands.length) {
      sub(cur.ai_period ? "Brands the AI engines named most this month" : "Brands the AI engines named most in this report");
      para(cur.top_brands.slice(0, 10).map((b) => (b && typeof b === "object" ? `${b.brand || b.name || "?"} (${b.answers ?? b.count ?? "?"} answers)` : String(b))).join(", "), { size: 9.5 });
    }
  }

  // ---------- share of voice per engine ----------
  heading("Share of voice by engine");
  const sovRows = Object.entries(d.measure?.sov_by_engine || {});
  if (!sovRows.length) empty(d.measure?.sov_note || "No share of voice per engine yet.");
  else {
    const sp = d.measure.ai_period;
    para(`${sp ? `From the AI runs of ${monthName(sp.month_start || sp.period) || "the month"} (${sp.runs_complete || `${sp.passes_done} of ${sp.runs_planned}`} runs)${sp.fallback_previous_month ? ", cached from the previous month" : ""}.` : `Report of the week of ${fmtDate(d.measure.sov_week)}.`} Share of voice = answers naming this site, divided by answers naming this site plus answers naming each tracked competitor, on that engine.`, { size: 9.5, color: MUTED });
    table(["Engine", "Share of voice", "Answered runs", "Named this site", "Named a competitor", "Competitors named"],
      sovRows.map(([k, e]) => {
        const comps = Object.entries(e.competitor_mentions || {}).filter(([, n]) => n > 0).map(([n, c]) => `${n} ${c}`).join(", ");
        return [k, e.sov == null ? `not available${e.note ? `: ${e.note}` : ""}` : pct(e.sov), num(e.runs), num(e.brand_mentions),
          num(e.total_mentions != null && e.brand_mentions != null ? e.total_mentions - e.brand_mentions : null), comps || "none"];
      }), [1.4, 2, 0.8, 1, 1.1, 2]);
  }

  // ---------- written summary (only when stored) ----------
  const wn = d.narratives?.weekly;
  if (wn?.text) {
    heading("Summary");
    para(wn.text, { size: 10 });
    para(`Written ${fmtDate(wn.created_at)} from the report of the week of ${fmtDate(wn.week_start)}${wn.ruleset_version ? `, ruleset ${wn.ruleset_version}` : ""}. The summary is written once a month${wn.is_latest_week === false ? ", so the numbers it describes are that week's, not the latest week's" : ""}.${wn.paid?.label ? ` ${wn.paid.label}` : ""}`, { size: 8.5, color: MUTED });
  }

  // ---------- week by week ----------
  if (weeks.length > 1) {
    heading("Week by week");
    table(["Week", "SEO", "GEO", "Cited", "Named", "Share of voice", "Avg rank", "Clicks", "AI visits"],
      // Weeks scored with the old outcome method (no score_method) are marked: their scores are not comparable (QA ENG-01).
      weeks.slice(0, 12).map((w) => [`${fmtDate(w.week_start)}${w.score_method ? "" : " (old score method)"}`,
        w.seo_score == null && w.seo_score_status === "partial" ? "partial" : num(w.seo_score),
        w.geo_score == null && w.geo_score_status === "partial" ? "partial" : num(w.geo_score), pct(w.citation_rate), pct(w.mention_rate), pct(w.share_of_voice), num(w.avg_rank), num(w.gsc_clicks), num(w.ai_referral_sessions)]),
      [1.6, 0.8, 0.8, 1, 1, 1.2, 1, 1, 1]);
  }

  // ---------- Stage 07: deltas, verdicts, timeline (stored on the latest weekly report by the engine) ----------
  const s7 = d.measure?.stage07 || null;
  if (s7 && cur) {
    heading("What changed");
    if (s7.measure_errors?.length) para(`Some comparisons failed this week and are missing: ${s7.measure_errors.join(", ")}.`, { size: 9, color: MUTED });
    const dl = s7.deltas;
    if (!dl) empty(s7.note || "No deltas for this week.");
    else {
      const base = new Map((dl.vs_baseline || []).map((x) => [x.metric, x]));
      const last = dl.vs_last_week || [];
      const metrics = [...last.map((x) => x.metric), ...(dl.vs_baseline || []).map((x) => x.metric).filter((m) => !last.some((x) => x.metric === m))];
      const byLast = new Map(last.map((x) => [x.metric, x]));
      table(["Measure", "Now", "Vs last week (AI: vs last month)", "Vs baseline"], metrics.map((m) => {
        const a = byLast.get(m), b = base.get(m), c = a || b;
        return [`${metricLabel(m)}${c?.cadence === "monthly" ? " (monthly)" : ""}`, `${metricValue(m, c?.current)}${c?.period_current ? `, ${periodLabel(c.period_current)}` : ""}`, deltaText(a), deltaText(b)];
      }), [2.2, 1.4, 2.6, 2.6]);
      para(`${dl.baseline ? `Baseline: ${periodLabel(dl.baseline.period) || "unknown month"}${dl.baseline.complete ? ", frozen" : ", not complete yet"}. ` : "No baseline frozen yet. "}${dl.method || ""} Paid AI metrics are monthly, so they are compared month with month, never week with week.`, { size: 8.5, color: MUTED });
    }

    heading("Did the changes work?");
    const vs = s7.change_verdicts || [];
    if (!vs.length) empty("No applied changes to judge yet.");
    else {
      table(["Change", "Search (4 weeks after)", "AI answers (month after)"], vs.slice(0, 40).map((v) => [
        `${FIELD_LABEL[v.field] || v.field || "field"} on ${v.url || "unknown page"}, applied ${fmtDate(v.applied_at)}${v.rolled_back_at ? `, rolled back ${fmtDate(v.rolled_back_at)}` : ""}`,
        verdictText(v.search), verdictText(v.ai),
      ]), [2.4, 2.6, 2.4]);
      if (vs.length > 40) para(`${vs.length - 40} more changes are on the My Website page.`, { size: 9, color: MUTED });
      para(s7.verdict_note || vs[0]?.note || "This is correlation, not proof that the change caused it.", { style: "bold", size: 9.5 });
      if (vs[0]?.method) para(vs[0].method, { size: 8.5, color: MUTED });
    }

    heading("Timeline");
    const tl = s7.timeline || [];
    if (!tl.length) empty("No timeline yet.");
    else {
      const count = (t) => tl.filter((e) => e.type === t).length;
      para(`Last ${count("weekly_report")} weekly reports: ${count("change_applied")} changes applied, ${count("change_rolled_back")} rolled back, ${count("ai_pass")} AI answer passes, ${count("baseline_frozen")} baselines frozen, ${count("ruleset_changed")} ruleset changes.`, { size: 9.5 });
      const ev = tl.filter((e) => e.type !== "weekly_report").sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 25);
      const evLine = (e) => e.type === "change_applied" || e.type === "change_rolled_back" ? `${e.type === "change_applied" ? "Applied" : "Rolled back"}: ${FIELD_LABEL[e.field] || e.field || "field"} on ${e.url || "unknown page"}`
        : e.type === "ai_pass" ? `AI pass ${e.pass} of ${periodLabel(e.period)}: ${e.runs} runs on ${(e.engines || []).join(", ")}`
        : e.type === "baseline_frozen" ? `Baseline frozen: ${periodLabel(e.period)}, keyword set v${e.keyword_set_version ?? "?"}, prompt set v${e.prompt_set_version ?? "?"}`
        : e.type === "ruleset_changed" ? `Ruleset changed from ${e.from || "none"} to ${e.to || "none"}` : e.type;
      if (ev.length) table(["Date", "Event"], ev.map((e) => [fmtDate(e.at), evLine(e)]), [1, 5]);
    }
  }

  // ---------- recommendations by family ----------
  heading("Open recommendations");
  if (!recs.length) empty(d.recommend?.note || "No open recommendations.");
  else {
    const gaps = recs.filter((r) => r.citation_gap).length;
    para(`${recs.length} open, grouped by area and sorted by priority (P1 first).${gaps ? ` ${gaps} ${gaps === 1 ? "is a citation gap" : "are citation gaps"}: prompts where AI engines cite another source instead of this site.` : ""} Nothing changes on the website without approval; numbers and facts are flagged for review, never edited automatically.`, { size: 9.5, color: MUTED });
    const groups = new Map();
    for (const r of recs) {
      const g = r.family || r.rule_family || "Other";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    }
    const order = [...groups.keys()].sort((a, b) => Math.min(...groups.get(a).map((r) => r.priority ?? 9)) - Math.min(...groups.get(b).map((r) => r.priority ?? 9)) || a.localeCompare(b));
    for (const g of order) {
      const items = groups.get(g).slice().sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9));
      sub(`${g} (${items.length})`);
      for (const r of items) {
        ensure(60);
        para(`P${r.priority ?? "?"}  ${r.problem || ""}`, { style: "bold", size: 9.5, gap: 1 });
        const ev = Object.entries(r.evidence?.metrics || {}).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${evText(v)}`).join(", ");
        kv([
          ["Page", r.url || "No page yet: create one"],
          ...(r.query ? [["Query", r.query]] : []),
          ...(r.prompt || r.prompt_id ? [["Prompt", r.prompt || `id ${r.prompt_id} (not in the current prompt set)`]] : []),
          ...(r.competitor_source ? [["Winning source", r.competitor_source]] : []),
          ...(ev ? [["Evidence", ev]] : []),
          ["Fix", r.fix || ""],
          ...(r.copy ? [["Suggested text", r.copy_written_at ? `${r.copy} (written ${fmtDate(r.copy_written_at)}, monthly)` : r.copy]] : []),
          ["Status", `${r.status || "proposed"}${r.rule_id ? `, rule ${r.rule_id}` : ""}${r.ruleset_version ? `, ruleset ${r.ruleset_version}` : ""}`],
        ]);
      }
    }
  }

  // ---------- page summaries ----------
  const pages = d.narratives?.pages || [];
  if (pages.length) {
    heading("Page summaries");
    for (const n of pages.slice(0, 60)) {
      ensure(40);
      para(n.url, { style: "bold", size: 9.5, gap: 1 });
      para(n.text, { size: 9.5, gap: 1 });
      para(`Written ${fmtDate(n.created_at)}${n.ruleset_version ? `, ruleset ${n.ruleset_version}` : ""}.${n.paid?.label ? ` Written once a month. ${n.paid.label}` : ""}`, { size: 8, color: MUTED, gap: 6 });
    }
    if (pages.length > 60) para(`${pages.length - 60} more page summaries are on the My Website page.`, { size: 9, color: MUTED });
  }

  // ---------- tracking: Tag Manager and Microsoft Clarity ----------
  heading("Tracking and visitor behaviour");
  const gt = d.gtm || { state: "not_connected" };
  const gs = gt.snapshot;
  sub("Google Tag Manager (read only)");
  const gtState = { not_connected: "Not connected (Google is not connected).", unavailable: "Not switched on.", needs_reconnect: "Google must be connected again to allow Tag Manager.", choose_container: "Allowed, no container chosen yet." }[gt.state];
  if (gt.state !== "connected" || !gt.container) empty(gtState || "Not connected.");
  else {
    const c = gt.container;
    kv([
      ["Container", `${c.public_id}${c.container_name ? ` (${c.container_name})` : ""}, account ${c.account_name || c.account_id}`],
      ["Last read", fmtDate(c.last_pull_at)],
      ...(!gs ? [["Live version", "not read yet"]] : gs.status !== "ok" ? [["Last read result", gs.error || "failed"]] : [
        ["Live version", gs.no_live_version ? "never published, no live tags" : `${gs.live_version_name || gs.live_version_id}, ${num(gs.tag_count)} tags (${num(gs.paused_count)} paused), ${num(gs.trigger_count)} triggers`],
        ["GA4 IDs in tags", (gs.ga4_measurement_ids || []).join(", ") || "none"],
        ["Unpublished changes", gs.unpublished_changes == null ? "could not be read" : String(gs.unpublished_changes)],
      ]),
    ]);
  }
  const os = gt.on_site;
  para(os ? `On the website (page HTML of ${os.pages_checked} crawled pages): Tag Manager ${(os.ids_on_site || []).join(", ") || "none"}; gtag.js ${(os.gtag_ids_on_site || []).join(", ") || "none"}${gt.container && os.pages_with_container != null ? `; container ${gt.container.public_id} on ${os.pages_with_container} of ${os.pages_checked} pages` : ""}.` : "Tag ids on the website: not checked yet (read by the next crawl).", { size: 9, color: MUTED });
  sub("Microsoft Clarity");
  const cl = d.clarity || { status: "not_connected" };
  const ct = cl.tag;
  const tagText = !ct ? "not checked yet" : ct.found ? `found on ${ct.pages_with_tag ?? "?"} of ${ct.pages_checked ?? "?"} crawled pages${ct.project_ids?.length ? ` (project ${ct.project_ids.join(", ")})` : ""}` : `not found in the page HTML of ${ct.pages_checked ?? "?"} crawled pages`;
  if (cl.status !== "connected") { empty(cl.status === "error" ? cl.note || "Clarity data could not be read." : "Not connected."); para(`Clarity tag on the website: ${tagText}.`, { size: 9, color: MUTED }); }
  else {
    const cd = d.clarity_data;
    kv([["Project", String(cl.project_id)], ["Last read", fmtDate(cl.last_pull_at)], ["Tag on the website", tagText],
      ["Data window", cd ? `${cd.window.from} to ${cd.window.to}, ${cd.window.days} days, all devices` : "no data yet"]]);
    const cp = (v) => (v == null ? "not sent" : `${v}%`);
    if (cd?.pages?.length) table(["Page", "Sessions", "Scroll", "Rage", "Dead", "Quick backs", "JS errors"],
      cd.pages.slice(0, 15).map((p) => [p.url, String(p.sessions), cp(p.scroll_depth), cp(p.rage_clicks_pct), cp(p.dead_clicks_pct), cp(p.quick_backs_pct), cp(p.js_errors_pct)]),
      [4, 1, 1, 1, 1, 1.1, 1]);
  }

  // ---------- ChatGPT, Bing, Copilot ----------
  heading("ChatGPT, Bing and Copilot");
  const ec = d.engine_cards || {};
  const rl = (t) => (t ? `${t.runs} runs, ${t.answered} answered, cited in ${t.cited} (${pct(t.citation_rate)}), named in ${t.mentioned} (${pct(t.mention_rate)})` : "no runs");
  const gpt = ec.chatgpt;
  sub("ChatGPT");
  if (!gpt || gpt.status === "error") empty(gpt?.note || "No ChatGPT data.");
  else kv([
    ["AI answers", gpt.status === "ok" ? `${gpt.label || "month unknown"}${gpt.is_current_month === false ? " (cached)" : ""}: ${rl(gpt.totals)}` : gpt.note || "no answers checked yet"],
    ...(gpt.prompts_cited_label ? [["Prompts", gpt.prompts_cited_label]] : []),
    ["Share of voice", gpt.sov ? pct(gpt.sov.sov) : gpt.sov_note || "not available"],
    ["LLM mentions (DataForSEO)", gpt.llm_mentions?.rows?.length ? `${monthName(gpt.llm_mentions.month_start || gpt.llm_mentions.period) || "month unknown"}, monthly: ${gpt.llm_mentions.rows.map((r) => `${r.is_brand ? "this site" : r.name || r.target?.value || "competitor"} ${r.mentions ?? "no count"}`).join(", ")}` : gpt.llm_mentions_note || "no data"],
  ]);
  const bg = ec.bing;
  sub("Bing");
  if (!bg || bg.status === "error") empty(bg?.note || "No Bing data.");
  else kv([
    ["Bing ranks (DataForSEO, monthly)", bg.ranks ? `${bg.ranks.label || "month unknown"}: found for ${bg.ranks.summary.found} of ${bg.ranks.summary.checked} keywords, ${bg.ranks.summary.top10} in the top 10${bg.ranks.summary.avg_rank != null ? `, average rank ${bg.ranks.summary.avg_rank}` : ""}` : bg.ranks_note || "no data"],
    ["Bing Webmaster", bg.webmaster?.totals ? `${bg.webmaster.window || "last pull"}: ${num(bg.webmaster.totals.clicks)} clicks, ${num(bg.webmaster.totals.impressions)} impressions` : bg.webmaster?.error || bg.webmaster?.note || "no data"],
  ]);
  const cop = ec.copilot;
  sub("Copilot");
  if (!cop || cop.status === "error") empty(cop?.note || "No Copilot data.");
  else if (cop.status !== "ok") empty(cop.note || "Not connected.");
  else kv([
    ["Source", cop.source === "csv" ? `AI Performance CSV, uploaded ${fmtDate(cop.last_import_at)}` : "Copilot browser checks"],
    ...(cop.citations_by_page?.length ? [["Most cited pages", cop.citations_by_page.slice(0, 5).map((x) => `${x.page} ${x.citations ?? x.answers ?? x.impressions ?? ""}`.trim()).join("; ")]] : []),
    ...(cop.browser ? [["Browser checks", `${cop.browser.label || "month unknown"}: ${rl(cop.browser.totals)}`]] : []),
  ]);

  // ---------- targets ----------
  heading("Targets");
  const t = d.target || {};
  const map = t.map || [];
  if (!map.length) empty(t.map_note || "No targets yet.");
  else {
    const c = { keyword: 0, prompt: 0, optimise: 0, create: 0, cannibal: 0 };
    for (const x of map) { c[x.kind === "prompt" ? "prompt" : "keyword"] += 1; c[x.action === "create" ? "create" : "optimise"] += 1; if (x.cannibal?.urls?.length) c.cannibal += 1; }
    para(`Set ${fmtDate(t.map_run?.created_at)} for keyword set v${t.map_run?.keyword_set_version ?? "?"} and prompt set v${t.map_run?.prompt_set_version ?? "?"}: ${c.keyword} keywords and ${c.prompt} prompts, ${c.optimise} mapped to an existing page, ${c.create} need a new page${c.cannibal ? `, ${c.cannibal} with competing pages` : ""}.`, { size: 9.5 });
    const creates = map.filter((x) => x.action === "create").slice(0, 25);
    if (creates.length) {
      sub("Need a new page");
      table(["Keyword or prompt", "Type", "Location"], creates.map((x) => [x.text || x.key, x.kind, x.location || ""]), [4, 1, 1.4]);
    }
  }
  // Per target numbers of the latest weekly report (ve_target_metrics): GA4 key events of the target page (PDF-04).
  const tms = d.measure?.stage07?.target_metrics || [];
  sub("Per target this week");
  if (!tms.length) empty(d.measure?.stage07?.target_metrics_note || "No per target numbers for this week yet.");
  else {
    table(["Keyword or prompt", "Type", "Target page", "Key events (GA4)"],
      tms.slice(0, 40).map((x) => [`${x.text || x.key || "unknown"}${x.location ? `, ${x.location}` : ""}`, x.kind || "", x.target_url || "no page yet", keyEventsText(x)]),
      [3, 0.9, 2.6, 2]);
    if (tms.length > 40) para(`${tms.length - 40} more targets are on the My Website page.`, { size: 9, color: MUTED });
  }

  // ---------- baseline ----------
  heading("Baseline");
  const b = t.baseline;
  if (!b) empty(t.baseline_note || "No baseline yet.");
  else {
    kv([
      ...(b.month_start || b.period ? [["Month", monthName(b.month_start || b.period) || "unknown"]] : [["Week of", fmtDate(b.week_start)]]),
      ["Taken", fmtDate(b.created_at)],
      ["Status", b.complete ? "complete and frozen" : b.month_start || b.period ? "incomplete, retaken until a month has all 3 runs for every prompt and engine" : "incomplete, retaken until complete"],
      ["For", `keyword set v${b.keyword_set_version ?? "?"}, prompt set v${b.prompt_set_version ?? "?"}${b.is_current ? " (current)" : " (an older set)"}`],
      ["Prompts tracked", String(b.prompts_tracked ?? 0)],
      ["Keywords with a rank", String((b.per_keyword || []).length)],
      ...(b.missing?.length ? [["Missing", b.missing.join(", ")]] : []),
    ]);
    const eng = Object.entries(b.per_engine || {});
    if (eng.length) table(["Engine", "Runs", "Answered", "Cited", "Named"],
      eng.map(([k, e]) => [k, num(e.runs), num(e.answered), e.answered ? `${e.cited} (${pct(e.citation_rate)})` : "no answers", e.answered ? `${e.mentioned} (${pct(e.mention_rate)})` : "no answers"]),
      [2, 1, 1, 1.4, 1.4]);
  }

  // ---------- footer on every page ----------
  const n = doc.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    font("normal", 7.5, MUTED);
    doc.text(pdfText(`DoctorFizz Visibility Engine, ${host}, ${fmtDate(now)}`), M, H - 22);
    doc.text(`Page ${i} of ${n}`, W - M, H - 22, { align: "right" });
  }
  return Buffer.from(doc.output("arraybuffer"));
}
