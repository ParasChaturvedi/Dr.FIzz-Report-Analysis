// node --test scripts/test-report-pdf.mjs
// PDF report (src/lib/plugin/reportPdf.js) rendered from a fixture dashboard payload, with and without the
// newer weekly report fields (provisional, ai_crawlers, runs_answered/runs_no_answer, score_method, key_events).
// The PDF text is read back by inflating the page streams; no network, no database.
import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { buildReportPdf, pdfText, evItem, coverAiRuns, coverWeekRuleset, provisionalText, runsText, aiCrawlerRows, keyEventsText, SCORE_METHOD_TEXT, OLD_METHOD_TEXT } from "../src/lib/plugin/reportPdf.js";

const DASH = /[\u2013\u2014]/;

// Text drawn in the PDF, in drawing order, joined with spaces (wrapped lines come back as one sentence).
function pdfStrings(buf) {
  const raw = buf.toString("latin1");
  const out = [];
  const re = /(?<!end)stream\r?\n/g;
  let m;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    const bytes = Buffer.from(raw.slice(start, end), "latin1");
    let body;
    try { body = zlib.inflateSync(bytes).toString("latin1"); } catch { body = bytes.toString("latin1"); }
    for (const t of body.matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)) out.push(t[1].replace(/\\([()\\])/g, "$1"));
    re.lastIndex = end;
  }
  return out.join(" ").replace(/\s+/g, " ");
}

const week = (over = {}) => ({
  week_start: "2026-12-07T00:00:00.000Z", created_at: "2026-12-07T06:00:00.000Z",
  seo_score: 72, geo_score: 64, seo_score_status: "published", geo_score_status: "published",
  citation_rate: 0.1, mention_rate: 0.2, share_of_voice: 0.15, avg_rank: 12.4, keywords_ranked: 9,
  gsc_clicks: 40, gsc_impressions: 900, runs: 132,
  engines: { chatgpt: { runs: 25, cited: 1, mentioned: 2, no_answer: 0 }, google_aio: { runs: 15, cited: 0, mentioned: 0, no_answer: 1 } },
  ...over,
});
const NEW_FIELDS = {
  score_method: "opt-2", seo_coverage: 0.9, geo_coverage: 0.8, runs_checked: 133, runs_answered: 132, runs_no_answer: 1,
  provisional: { provisional: true, at: "2026-12-09T10:00:00.000Z", urls_rechecked: 2, findings_fixed: 3, findings_new: 0,
    seo_score: 75, seo_score_value: 75.4, geo_score: null, geo_score_value: 66, weekly: { seo_score_value: 72, geo_score_value: 64 } },
  ai_crawlers: { checked: ["Bingbot", "CCBot", "ClaudeBot", "GPTBot", "Google-Extended", "OAI-SearchBot", "PerplexityBot"],
    blocked_required: ["PerplexityBot"], blocked_warn: ["Google-Extended"], blocked_training: ["GPTBot", "CCBot"] },
};
const payload = (cur, prev, targetMetrics) => ({
  site: { host: "example.com", site_url: "https://example.com" },
  measure: { weeks: [cur, prev], stage07: { target_metrics: targetMetrics, target_metrics_note: null } },
  recommend: { items: [] },
  target: { map: [{ kind: "keyword", key: "blue widgets", text: "blue widgets", action: "optimise" }], map_run: { created_at: "2026-12-01" } },
});
const prevWeek = week({ week_start: "2026-11-30T00:00:00.000Z", seo_score: 70, geo_score: 60 });

test("helpers: new fields", () => {
  const p = provisionalText(NEW_FIELDS.provisional);
  assert.match(p, /^Provisional after confirmed fixes: SEO 75\.4, GEO 66 \(worked out 2026-12-09 on the changed pages only; the score updates with the next full crawl\)\./);
  assert.match(p, /2 pages re-checked, 3 findings fixed, 0 new\./);
  assert.equal(runsText({ runs: 132, runs_checked: 133, runs_answered: 132, runs_no_answer: 1 }), "133 checked, 132 answered, 1 without an AI answer");
  // Prod week 2026-12-07 shape: runs (answered) and runs_checked only.
  assert.equal(runsText({ runs: 132, runs_checked: 133 }), "133 checked, 132 answered, 1 without an AI answer");
  const rows = aiCrawlerRows(NEW_FIELDS);
  const txt = rows.map((r) => r.join(": ")).join("\n");
  assert.match(txt, /AI search and user fetch agents: Blocked: PerplexityBot\./);
  assert.match(txt, /Warning: Blocked: Google-Extended\. Not scored/);
  assert.match(txt, /AI training crawlers: Blocked: GPTBot, CCBot\. Information only, not scored/);
  assert.match(txt, /Allowed in robots\.txt: Bingbot, ClaudeBot, OAI-SearchBot/);
  assert.match(aiCrawlerRows({ ai_crawlers: null }), /^Not known: the last crawl did not read robots\.txt/);
  assert.match(aiCrawlerRows({}), /^Not recorded/);
  const none = aiCrawlerRows({ ai_crawlers: { checked: ["GPTBot"], blocked_required: [], blocked_warn: [], blocked_training: [] } });
  assert.equal(none[0][1], "None blocked.");
  assert.equal(keyEventsText({ key_events: 4 }), "4");
  assert.equal(keyEventsText({ key_events: 0 }), "0");
  assert.equal(keyEventsText({ key_events: null, reasons_if_null: { key_events: "no GA4 data this week" } }), "not known: no GA4 data this week");
  assert.equal(keyEventsText({ key_events: { value: null, reason_if_null: "GA4 is not connected" } }), "not known: GA4 is not connected");
  assert.equal(keyEventsText({}), "not known: not recorded in this weekly report");
  for (const s of [p, runsText({ runs: 1 }), txt, SCORE_METHOD_TEXT, OLD_METHOD_TEXT, keyEventsText({})]) assert.doesNotMatch(s, DASH);
});

test("helpers: old reports without the new fields", () => {
  assert.equal(provisionalText(undefined), null);
  assert.equal(provisionalText(null), null);
  assert.equal(runsText({ runs: 132 }), "132 answered (the number checked was not recorded in this report)");
  assert.equal(runsText({}), "no data");
});

test("PDF with the new fields", () => {
  const tm = [
    { kind: "keyword", key: "blue widgets", text: "blue widgets", location: "India", target_url: "https://example.com/blue/", key_events: 4 },
    { kind: "prompt", key: "p1", text: "best widget shop", target_url: null, key_events: null, reasons_if_null: { key_events: "the prompt has no target page yet" } },
  ];
  const s = pdfStrings(buildReportPdf(payload(week(NEW_FIELDS), { ...prevWeek, score_method: "opt-2" }, tm), { now: new Date("2026-12-10T00:00:00Z") }));
  assert.ok(s.includes("Provisional after confirmed fixes: SEO 75.4, GEO 66 (worked out 2026-12-09 on the changed pages only; the score updates with the next full crawl)."), "provisional line");
  assert.ok(s.includes("SEO score (of 100) 72"), "the published score is still shown");
  assert.ok(s.includes("133 checked, 132 answered, 1 without an AI answer"), "runs line");
  assert.ok(!s.includes("AI answer runs counted"), "old runs label gone");
  assert.ok(s.includes("Engine Checked Answered Without an AI answer Cited Named"), "engines table head");
  assert.ok(s.includes("google_aio 16 15 1 0 0"), "engines row: checked = answered + without an answer");
  assert.ok(s.includes(SCORE_METHOD_TEXT), "opt-2 score sentence");
  assert.ok(s.includes("Results, listed separately (not part of the scores)"), "results listed separately");
  assert.ok(s.includes("AI crawlers (robots.txt, last crawl)"));
  assert.ok(s.includes("Blocked: PerplexityBot."));
  assert.ok(s.includes("Blocked: GPTBot, CCBot. Information only, not scored"));
  assert.ok(s.includes("Key events (GA4)"));
  assert.ok(s.includes("https://example.com/blue/ 4"), "key events value");
  assert.ok(s.includes("not known: the prompt has no target page yet"), "key events reason");
  assert.doesNotMatch(s, DASH);
});

test("PDF of an old report without the new fields", () => {
  const tm = [{ kind: "keyword", key: "blue widgets", text: "blue widgets", target_url: "https://example.com/blue/" }];
  const s = pdfStrings(buildReportPdf(payload(week(), prevWeek, tm), { now: new Date("2026-12-10T00:00:00Z") }));
  assert.ok(!s.includes("Provisional after confirmed fixes"));
  assert.ok(s.includes("132 answered (the number checked was not recorded in this report)"));
  assert.ok(s.includes(OLD_METHOD_TEXT), "old method marker");
  assert.ok(s.includes("(old score method)"), "week by week marker");
  assert.ok(!s.includes(SCORE_METHOD_TEXT));
  assert.ok(s.includes("Not recorded: this weekly report was worked out before AI crawler access was recorded."));
  assert.ok(s.includes("not known: not recorded in this weekly report"));
  assert.doesNotMatch(s, DASH);
});

test("PDF when robots.txt was not read and there are no targets", () => {
  const s = pdfStrings(buildReportPdf(payload(week({ ...NEW_FIELDS, ai_crawlers: null, provisional: null }), prevWeek, []), { now: new Date("2026-12-10T00:00:00Z") }));
  assert.ok(s.includes("Not known: the last crawl did not read robots.txt, so AI crawler access was not checked."));
  assert.ok(s.includes("No per target numbers for this week yet."));
  assert.ok(s.includes("score method changed, not compared"));
  assert.doesNotMatch(s, DASH);
});

test("cover lines do not contradict a site with runs and weekly reports (QA F-07)", () => {
  const withData = { target: { ai_period: null, runs: [{}, {}] }, measure: { weeks: [{ week_start: "2026-12-07", seo: 31, geo: 37 }] } };
  assert.equal(coverAiRuns(withData), "2 AI answer runs recorded, month not tracked on these runs");
  assert.equal(coverWeekRuleset(withData), "not recorded on this weekly report");
  assert.equal(coverAiRuns({}), "no AI answer runs yet");
  assert.equal(coverWeekRuleset({}), "no weekly report yet");
  assert.equal(coverWeekRuleset({ measure: { weeks: [{ ruleset_version: "r7" }] } }), "r7");
});

test("cover AI runs falls back to the weekly report the body shows (QA F-07 re-test 2)", () => {
  const wk = { week_start: "2026-12-07", runs_checked: 133, runs_answered: 132, runs_no_answer: 1 };
  const d = { target: { ai_period: null, runs: [] }, measure: { weeks: [wk] } };
  assert.match(coverAiRuns(d), /^133 checked, 132 answered, 1 without an AI answer \(weekly report of /);
  assert.doesNotMatch(coverAiRuns(d), /no AI answer runs yet/);
  const p = { target: {}, measure: { weeks: [{ ai_period: { label: "December 2026", passes_done: 2, runs_planned: 3 } }] } };
  assert.equal(coverAiRuns(p), "December 2026, 2 of 3 runs done");
  assert.equal(coverAiRuns({ target: {}, measure: { weeks: [{ runs_checked: 0, runs_answered: 0 }] } }), "no AI answer runs yet");
});

test("rupee sign and evidence examples print as text (QA F-10)", () => {
  assert.equal(pdfText("costs ₹24,999"), "costs Rs 24,999");
  assert.equal(pdfText("€ 10"), "EUR 10");
  assert.doesNotMatch(pdfText("₹ 5"), /\?/);
  const ex = { kind: "statistic", match: "50%", snippet: "Cut costs by 50% in a year" };
  assert.equal(evItem(ex), 'statistic: "50%" in "Cut costs by 50% in a year"');
  assert.doesNotMatch(evItem([ex, { a: { b: 1 } }]), /[{}]/);
  assert.equal(evItem({ keyword: "red shoes", x: 1 }), "red shoes");
});
