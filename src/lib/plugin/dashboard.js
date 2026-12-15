// src/lib/plugin/dashboard.js
// Builds the WordPress dashboard payload for one connected site. Real data
// only: every section is either filled from a stored collection or returned
// empty with the reason it is empty. Nothing is estimated or generated here.
//
// Visibility Engine collections (prefixed ve_ so they never collide with the
// existing app's collections). Written by the engine workers; read here.
import { getCollection } from "@/lib/cache/mongo";
import { inventoryCol } from "@/lib/plugin/sites";
import { bareHost } from "@/lib/plugin/apiKeys";
import { getBudget, getGlobalBudget } from "@/lib/plugin/budget";
import { pluginUpdate } from "@/lib/plugin/pluginVersion";
import { ANALYZE_COUNTRIES, latestAnalyze } from "@/lib/plugin/engineJobs";
import { dataStampLabel, dayDate, nextAutoAt } from "@/lib/plugin/refreshCore";
import { getGoogleConn } from "@/lib/plugin/googleSite";
import { clarityDashboard } from "@/lib/plugin/claritySite";
import { gtmDashboard } from "@/lib/plugin/gtmSite";
import { applyWithExpectHash } from "@/lib/plugin/recDecision";
import { getWeights, promptIdOf } from "@/lib/plugin/shortlistEdit";
import { buildEngineCards } from "@/lib/plugin/engineCards";
import { afterApplyDashboard } from "@/lib/plugin/applyFollowup";
import { isOtherSite, platformOf } from "@/lib/plugin/siteVerify";

export const VE = {
  keywordSets: "ve_keyword_sets",
  promptSets: "ve_prompt_sets",
  prompts: "ve_prompts",
  runs: "ve_platform_runs",
  findings: "ve_findings",
  recommendations: "ve_recommendations",
  changes: "ve_changes",
  gsc: "ve_gsc_snapshots",
  ga4: "ve_ga4_snapshots",
  bing: "ve_bing_snapshots",
  bingAi: "ve_bing_ai_snapshots",
  bingSubmissions: "ve_bing_submissions",
  gscAi: "ve_gsc_ai_snapshots",
  crawls: "ve_crawls",
  dfs: "ve_dfs_snapshots",
  targets: "ve_targets",
  baselines: "ve_baselines",
  rankChecks: "ve_rank_checks",
  weekly: "ve_weekly_reports",
  connections: "ve_connections",
  pageNarratives: "ve_page_narratives",
  llmMentions: "ve_llm_mentions",
  uiSpotChecks: "ve_ui_spot_checks",
  jobs: "ve_jobs",
  monthPlans: "ve_llm_month_plans",
  clarityDaily: "ve_clarity_daily",
  clarityPulls: "ve_clarity_pulls",
  gtm: "ve_gtm_snapshots",
  // Stage 07 Measure (engine measure_targets.py / measure_feedback.py).
  targetMetrics: "ve_target_metrics",
  shortlistSuggestions: "ve_shortlist_suggestions",
  siteSettings: "ve_site_settings",
};
// Stage 07 fields stored on each weekly report. Sent once, for the latest week (measure.stage07), not per week.
const STAGE07_FIELDS = ["deltas", "ctr_buckets", "change_verdicts", "timeline", "shortlist_suggestions", "target_metrics", "verdict_note", "measure_errors"];
const dropStage07 = (w) => { const x = { ...w }; for (const k of STAGE07_FIELDS) delete x[k]; return x; };
export const veCol = (name) => getCollection(name);

export const ENGINES = ["chatgpt", "gemini", "claude", "perplexity", "copilot", "google_aio", "google_ai_mode"];

const MAX_ROWS = 500;
const MAX_PAGES = 5000;
const iso = (d) => (d ? new Date(d).toISOString() : null);

// AI engine runs happen 3 times per prompt per engine per calendar month (UTC),
// owner decision 2026-12-08. The month's runs stay cached in the database.
const RUNS_PER_MONTH = 3;
const PASS_EVERY_DAYS = 7; // one new pass per weekly geo job (engine waits at least 6 days)
const AI_ENGINES = new Set(["chatgpt", "claude", "gemini", "perplexity", "google_aio", "google_ai_mode"]);
// First day of the UTC month, as YYYY-MM-01.
function monthKey(d) {
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : `${t.toISOString().slice(0, 7)}-01`;
}
function prevMonthKey(k) {
  const t = new Date(`${k}T00:00:00Z`);
  t.setUTCMonth(t.getUTCMonth() - 1);
  return monthKey(t);
}
function nextMonthKey(k) {
  const t = new Date(`${k}T00:00:00Z`);
  t.setUTCMonth(t.getUTCMonth() + 1);
  return monthKey(t);
}
// "December 2026" for a YYYY-MM-01 key.
function monthName(k) {
  if (!k) return null;
  const t = new Date(`${String(k).slice(0, 7)}-01T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? null : t.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}
// Mongo filter for docs of the month starting at key k. Docs stored before
// month_start existed count by the given date field.
function monthFilter(k, dateField) {
  const from = new Date(`${k}T00:00:00Z`), to = new Date(`${nextMonthKey(k)}T00:00:00Z`);
  return { $or: [{ month_start: from }, { month_start: { $exists: false }, [dateField]: { $gte: from, $lt: to } }] };
}

// Tag Manager and gtag ids the latest crawl found in the page HTML. Pages of
// crawls made before tag ids were read have no gtm_ids field and are not counted.
async function gtmOnSite(crawl, publicId) {
  if (!crawl?._id) return null;
  const c = await veCol("ve_crawl_pages");
  if (!c) return null;
  const pages = await c.find({ crawl_id: crawl._id, gtm_ids: { $exists: true } }, { projection: { _id: 0, gtm_ids: 1, gtag_ids: 1 } }).limit(5000).toArray();
  if (!pages.length) return null;
  const uniq = (f) => [...new Set(pages.flatMap((p) => p[f] || []))].sort();
  return { checked_at: iso(crawl.created_at), pages_checked: pages.length, ids_on_site: uniq("gtm_ids"), gtag_ids_on_site: uniq("gtag_ids"),
    pages_with_container: publicId ? pages.filter((p) => (p.gtm_ids || []).includes(publicId)).length : null };
}
async function latest(colName, siteId, sort = { created_at: -1 }) {
  const c = await veCol(colName);
  return c ? c.findOne({ site_id: siteId }, { sort }) : null;
}
async function list(colName, query, sort, limit = MAX_ROWS) {
  const c = await veCol(colName);
  return c ? c.find(query).sort(sort).limit(limit).toArray() : [];
}
const strip = ({ _id, ...rest }) => ({ id: String(_id), ...rest });

// Citation gap recs (spec 5.9): which sources the engines cite per prompt and
// what won. Matched by family module or rule id, so any naming the engine uses
// for that family ("citation_gap", "citation") is picked up.
export const isCitationGap = (r) => /citation/i.test(String(r?.rule_family || "")) || /^citation/i.test(String(r?.rule_id || ""));
// A weekly or page narrative may be stored as plain text or as { text }.
const narrativeText = (n) => (typeof n === "string" ? n : n && typeof n.text === "string" ? n.text : null);

// Paid data (DataForSEO, Claude) is fetched once per calendar month (UTC),
// owner decision 2026-12-08, stored and reused until the 1st of the next
// month. Every paid value carries the date it was fetched so nothing cached
// is shown as fresh. at = fetch date, monthStart = the month it counts for.
function paidStamp(at, monthStart) {
  const m = monthKey(monthStart || at);
  if (!m) return null;
  const cur = monthKey(new Date());
  const label = monthName(m);
  const isCur = m === cur;
  return {
    fetched_at: iso(at), month_start: `${m}T00:00:00.000Z`, period: m.slice(0, 7), month_label: label,
    is_current_month: isCur, refreshes_at: `${nextMonthKey(cur)}T00:00:00.000Z`,
    label: isCur ? dataStampLabel(at) : `Data from ${dayDate(at) || label}, an earlier month. This month's pull has not run yet.`,
  };
}
const PAID_POLICY = "Paid data (DataForSEO keyword data, AI answer checks, LLM mentions, written summaries and suggested text) is fetched once a month, stored and reused until the 1st of the next month. The crawl, rule checks, Search Console, GA4, Bing and rank checks run every week.";

// DataForSEO pulls happen inside the analysis job, once a month; show the last one honestly.
function dfsSource(snap) {
  if (!snap) return { status: "missing", last_pulled_at: null, rows: null, note: "Keyword volumes, difficulty and ranking pages appear after the first analysis. They are pulled once a month, under a monthly cost cap." };
  if (snap.status === "ok") {
    const paid = paidStamp(snap.created_at, snap.month_start);
    return { status: "ok", last_pulled_at: iso(snap.created_at), rows: snap.row_count ?? null, paid,
      note: `Ranked keywords in ${snap.location_name}, pulled ${new Date(snap.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })} (monthly). ${paid?.label || ""}`.trim() };
  }
  if (snap.status === "skipped") return { status: "missing", last_pulled_at: iso(snap.created_at), rows: null, note: snap.error };
  return { status: "error", last_pulled_at: iso(snap.created_at), rows: null, note: snap.error || "The last DataForSEO pull failed." };
}

function sourceStatus(conn, snap, label, unlock) {
  if (snap && (snap.status === "error" || snap.status === "blocked")) {
    return { status: "error", last_pulled_at: iso(snap.created_at), rows: null, note: `${label}: ${snap.error || (snap.status === "blocked" ? "access was blocked" : "the last pull failed")}. Nothing from this pull is shown.` };
  }
  if (snap) return { status: "ok", last_pulled_at: iso(snap.created_at), rows: snap.row_count ?? null, note: null };
  if (conn) return { status: "waiting", last_pulled_at: null, rows: null, note: `${label} is connected; the first pull has not run yet.` };
  return { status: "missing", last_pulled_at: null, rows: null, note: unlock };
}

// Baseline: prefer a complete one for the current keyword and prompt set
// versions, then an incomplete one for them, then the newest complete one.
async function pickBaseline(siteId, kwSet, prSet) {
  const docs = await list(VE.baselines, { site_id: siteId }, { created_at: -1 }, 50);
  if (!docs.length) return null;
  const cur = (b) => b.keyword_set_version === kwSet?.version && b.prompt_set_version === prSet?.version;
  const b = docs.find((x) => cur(x) && x.complete) || docs.find(cur) || docs.find((x) => x.complete) || docs[0];
  return {
    id: String(b._id), created_at: iso(b.created_at), week_start: iso(b.week_start),
    month_start: iso(b.month_start), period: b.period || (b.month_start ? monthKey(b.month_start).slice(0, 7) : null),
    keyword_set_version: b.keyword_set_version ?? null, prompt_set_version: b.prompt_set_version ?? null,
    is_current: cur(b), complete: b.complete === true, missing: b.missing || [], notes: b.notes || [],
    engines_expected: b.engines_expected || [], per_engine: b.per_engine || {},
    per_keyword: (b.per_keyword || []).map((k) => ({ ...k, rank_checked_at: iso(k.rank_checked_at) })),
    prompts_tracked: new Set((b.per_prompt || []).map((p) => p.prompt_id)).size,
  };
}

// Latest Itzfizz rank checker result per keyword and location. When the
// latest check failed, the last successful one is kept beside it.
async function latestRanks(siteId) {
  const c = await veCol(VE.rankChecks);
  if (!c) return [];
  const docs = await c.find({ site_id: siteId }, { projection: { keyword: 1, location: 1, rank: 1, url: 1, checked_at: 1, source: 1, error: 1, found: 1 } })
    .sort({ checked_at: -1 }).limit(5000).toArray();
  const out = new Map();
  for (const d of docs) {
    const k = `${String(d.keyword || "").trim().toLowerCase()}|${d.location || ""}`;
    const row = { keyword: d.keyword, location: d.location || null, rank: d.rank ?? null, url: d.url || null, checked_at: iso(d.checked_at),
      source: d.source || null, error: d.error || null, found: d.found ?? null };
    const cur = out.get(k);
    if (!cur) out.set(k, { ...row, last_ok: d.error ? null : undefined, previous: undefined, _oks: d.error ? 0 : 1 });
    else {
      if (cur.error && cur.last_ok === null && !d.error) cur.last_ok = row;
      // previous: the successful check before the newest successful one (the rank tracker's change column).
      if (!d.error) { cur._oks += 1; if (cur._oks === 2 && cur.previous === undefined) cur.previous = { rank: row.rank, checked_at: row.checked_at, found: row.found }; }
    }
  }
  return [...out.values()].map(({ last_ok, previous, _oks, ...r }) => ({ ...r, last_ok: last_ok || null, previous: previous || null }));
}

export async function buildDashboard(site, key) {
  const siteId = site.site_id;

  // Raw inventory from the plugin's own sync (measurements, not findings).
  // Websites added by URL (not WordPress) have no plugin page sync; the DoctorFizz crawl reads their pages.
  const other = isOtherSite(site);
  let inventory = other
    ? { status: "missing", note: "This website is not on WordPress, so there is no plugin page sync. DoctorFizz reads its pages with its own crawl.", items: [], total: null }
    : { status: "missing", note: "No page sync has completed yet. Click Sync pages now.", items: [], total: null };
  if (site.last_inventory?.sync_id) {
    const col = await inventoryCol();
    const batches = col ? await col.find({ site_id: siteId, sync_id: site.last_inventory.sync_id }).sort({ batch: 1 }).toArray() : [];
    const items = batches.flatMap((b) => b.items || []);
    const byType = {};
    for (const it of items) byType[it.type || "other"] = (byType[it.type || "other"] || 0) + 1;
    inventory = {
      status: "ok",
      note: null,
      synced_at: iso(site.last_inventory.completed_at),
      total: items.length,
      by_type: byType,
      shown: Math.min(items.length, MAX_PAGES),
      items: items.slice(0, MAX_PAGES).map((it) => ({
        id: it.id, type: it.type, url: it.url, title: it.title, builder: it.builder, word_count: it.word_count,
        modified_gmt: it.modified_gmt,
        seo_title: it.seo?.title || null, seo_description: it.seo?.description || null,
        seo_read: it.seo?.read !== false, seo_title_templated: !!it.seo?.title_templated, seo_description_templated: !!it.seo?.description_templated,
        seo_plugin: it.seo?.plugin || null, noindex: it.seo?.noindex ?? null, canonical: it.seo?.canonical || null,
      })),
    };
  }

  const conns = await list(VE.connections, { site_id: siteId, status: "connected" }, { created_at: -1 }, 20);
  const conn = (p) => conns.find((c) => c.provider === p) || null;
  const [gsc, ga4, bing, crawl, dfsSnap, dfsOk, job] = await Promise.all([
    latest(VE.gsc, siteId), latest(VE.ga4, siteId), latest(VE.bing, siteId), latest(VE.crawls, siteId),
    latest(VE.dfs, siteId), (async () => { const c = await veCol(VE.dfs); return c ? c.findOne({ site_id: siteId, status: "ok" }, { sort: { created_at: -1 } }) : null; })(),
    latestAnalyze(siteId),
  ]);
  const gconn = await getGoogleConn(siteId);
  const gtmSnap = gconn?.gtm?.container_id ? await latest(VE.gtm, siteId) : null;
  const gtmSite = await gtmOnSite(crawl, gconn?.gtm?.public_id || null).catch(() => null);
  // Microsoft Clarity: connection (never the token), tag seen by the crawl, last 28 days per URL.
  const clarityOut = await clarityDashboard(siteId, crawl).catch(() => ({ clarity: { status: "error", note: "Clarity data could not be read." }, clarity_data: null }));
  // AI report uploads (not in either API yet) and Bing URL submissions.
  const [gscAi, bingAi, bingSubs] = await Promise.all([
    latest(VE.gscAi, siteId), latest(VE.bingAi, siteId), list(VE.bingSubmissions, { site_id: siteId }, { created_at: -1 }, 10),
  ]);
  const aiCsv = (snap) => (snap ? { created_at: iso(snap.created_at), kind: snap.kind, row_count: snap.row_count ?? null, totals: snap.totals || null,
    by_feature: snap.by_feature || null, top_rows: (snap.rows || []).slice(0, 25) } : null);
  // Crawl findings of the latest crawl, flattened for the issues table.
  const findings = crawl?._id ? await list(VE.findings, { site_id: siteId, crawl_id: crawl._id }, { priority: 1, rule_id: 1, url: 1 }, 1000) : [];

  const sources = {
    wordpress: { status: inventory.status === "ok" ? "ok" : "missing", last_pulled_at: inventory.synced_at || null, rows: inventory.total || null, note: inventory.note },
    gsc: sourceStatus(conn("google"), gsc, "Google Search Console", "Not connected for this site, so no Search Console data is shown."),
    ga4: sourceStatus(conn("google"), ga4, "GA4", "Not connected for this site, so no GA4 data is shown."),
    bing: sourceStatus(conn("bing"), bing, "Bing Webmaster Tools", "Not connected for this site, so no Bing data is shown."),
    dataforseo: dfsSource(dfsSnap),
    crawl: crawl && (crawl.status === "error" || crawl.status === "blocked")
      ? { status: "error", last_pulled_at: iso(crawl.created_at), rows: null, note: `The crawl ${crawl.status === "blocked" ? "was blocked" : "failed"}: ${crawl.error || "no detail"}. Its results are not used.` }
      : crawl
      ? { status: "ok", last_pulled_at: iso(crawl.created_at), rows: crawl.page_count ?? null, note: null, ruleset_version: crawl.ruleset_version || null }
      : { status: "missing", last_pulled_at: null, rows: null, note: "The DoctorFizz crawl has not run for this site yet." },
  };

  const [kwSet, prSet] = await Promise.all([latest(VE.keywordSets, siteId, { version: -1 }), (async () => {
    const c = await veCol(VE.promptSets);
    return c ? (await c.findOne({ site_id: siteId, status: "active" }, { sort: { version: -1 } })) || (await c.findOne({ site_id: siteId }, { sort: { version: -1 } })) : null;
  })()]);
  const prompts = prSet ? await list(VE.prompts, { site_id: siteId, prompt_set_version: prSet.version }, { campaign: 1, code: 1 }) : [];
  // Targets: each engine run inserts a new batch; only the newest run_id is shown.
  const lastTarget = await latest(VE.targets, siteId);
  const targets = lastTarget ? await list(VE.targets, { site_id: siteId, run_id: lastTarget.run_id }, { kind: 1, text: 1, location: 1 }, 2000) : [];
  const baseline = await pickBaseline(siteId, kwSet, prSet);
  const ranks = await latestRanks(siteId);
  // Runs of the current prompt-set version only, so weeks compare like with like.
  const runQuery = prSet ? { site_id: siteId, prompt_set_version: prSet.version } : null;
  const runsCol = runQuery ? await veCol(VE.runs) : null;
  const runs = runsCol ? await runsCol.find(runQuery, { projection: { answer: 0 } }).sort({ captured_at: -1 }).limit(20000).toArray() : [];
  const recentRuns = runsCol ? await runsCol.find(runQuery).sort({ captured_at: -1 }).limit(100).toArray() : [];
  const recs = await list(VE.recommendations, { site_id: siteId, status: { $nin: ["resolved", "merged"] } }, { priority: 1, created_at: -1 }, 1000);
  const changes = await list(VE.changes, { site_id: siteId }, { at: -1 }, 200);
  // After apply (Stage 06): Request Indexing list, sitemap resubmit state, pending live checks.
  //   { gsc_property, indexing: [{id, url, change_id, reason, added_at, requested_at, requested_by, url_inspection}],
  //     sitemap: null | {pending, pending_changes, last_submit_at, next_submit_at, last_result}, live_checks_pending }
  // Each change carries live_check {status, seen_value, error, checked_at, attempts, final, next_check_at?} once checked.
  const afterApply = await afterApplyDashboard(siteId, gsc, gconn?.gsc_property || null).catch(() => null);
  const weeks = await list(VE.weekly, { site_id: siteId }, { week_start: -1 }, 26);
  const stage07 = await stage07Of(siteId, weeks[0] || null);
  // Written page summaries (Claude narrative layer); newest per URL only.
  const narrDocs = await list(VE.pageNarratives, { site_id: siteId }, { created_at: -1 }, 2000);
  const pageNarr = new Map();
  for (const n of narrDocs) {
    const text = narrativeText(n.text);
    if (!n.url || !text || pageNarr.has(n.url)) continue;
    pageNarr.set(n.url, { url: n.url, text, ruleset_version: n.ruleset_version || null, created_at: iso(n.created_at), paid: paidStamp(n.created_at, n.month_start) });
  }
  // Prompt text for recs that only carry a prompt_id (ve_prompts id or its _id).
  const promptText = new Map();
  for (const p of prompts) { promptText.set(String(promptIdOf(p)), p.prompt); promptText.set(String(p._id), p.prompt); }
  const lastWeek = weeks[0] || null;
  const openRecUrls = new Set(recs.map((r) => r.url).filter(Boolean));

  // Cited = the engine linked to this site; mentioned = it named the brand.
  // Counted only from stored runs. Baseline = earliest month of the current
  // prompt set, latest = the current month, else the newest earlier month (cached).
  const host = bareHost(site.host || "");
  const isCited = (r) => r.cited === true || (Array.isArray(r.cited_domains) && r.cited_domains.some((d) => bareHost(d) === host));
  const isMentioned = (r) => r.mentioned === true || (r.our_position != null && r.our_position !== false);
  const monthOf = (r) => (r.month_start ? monthKey(r.month_start) : r.captured_at ? monthKey(r.captured_at) : "unknown");
  // Monthly UI spot checks (engine "<engine>_ui", no month_start) are a comparison, not a measure.
  const isSpot = (r) => r.purpose === "ui_spot_check" || /_ui$/.test(String(r.engine || ""));
  // A retried job can store the same run number twice; only the newest copy counts (runs are newest first).
  const seenRun = new Set();
  const monthRuns = runs.filter((r) => {
    if (isSpot(r)) return false;
    const k = `${monthOf(r)}|${String(r.prompt || "").toLowerCase()}|${r.engine}|${r.run_number || 1}`;
    if (seenRun.has(k)) return false;
    seenRun.add(k);
    return true;
  });
  const curMonth = monthKey(new Date());
  const monthsSeen = [...new Set(monthRuns.map(monthOf))].filter((m) => m !== "unknown" && m <= curMonth).sort();
  const baselineMonth = monthsSeen[0] || null;
  const latestMonth = monthsSeen[monthsSeen.length - 1] || null;
  const tally = (wk) => {
    const out = {};
    for (const e of ENGINES) out[e] = { runs: 0, cited: 0, mentioned: 0, no_answer: 0, last_run_at: null };
    for (const r of monthRuns) {
      if (monthOf(r) !== wk) continue;
      const p = out[r.engine];
      if (!p) continue;
      if (!p.last_run_at || new Date(r.captured_at) > new Date(p.last_run_at)) p.last_run_at = iso(r.captured_at);
      if (r.has_answer === false) { p.no_answer += 1; continue; } // Google showed no AI answer for this query
      p.runs += 1;
      if (isCited(r)) p.cited += 1;
      if (isMentioned(r)) p.mentioned += 1;
    }
    return out;
  };
  const perEngine = tally(baselineMonth);
  const latestEngine = tally(latestMonth);
  // Per prompt per engine for the shown month ("cited in 2 of 3 runs").
  const promptRates = {};
  for (const r of monthRuns) {
    if (monthOf(r) !== latestMonth) continue;
    const k = String(r.prompt_id || r.prompt || "");
    const row = (promptRates[k] ||= { prompt_id: r.prompt_id ? String(r.prompt_id) : null, prompt_code: r.prompt_code || null, prompt: r.prompt || null, engines: {} });
    const e = (row.engines[r.engine] ||= { runs: 0, cited: 0, mentioned: 0, no_answer: 0, run_numbers: [], errors: 0 });
    e.run_numbers.push(r.run_number || 1);
    if (r.has_answer === false) { e.no_answer += 1; if (r.error_code) e.errors += 1; continue; }
    e.runs += 1;
    if (isCited(r)) e.cited += 1;
    if (isMentioned(r)) e.mentioned += 1;
  }
  // Latest raw runs for audit: engine, mode, model, location, sources, brands.
  const runLog = recentRuns.map((r) => ({
    id: String(r._id), captured_at: iso(r.captured_at), engine: r.engine, mode: r.mode || null, model: r.model || null,
    location: r.location || null, location_code: r.location_code || null, location_note: r.location_note || null,
    run_number: r.run_number ?? null, runs_planned: r.runs_planned ?? null, session_mode: r.session_mode || null,
    web_search: r.web_search ?? null, web_search_evidence: r.web_search_evidence || null,
    source: r.source || null, purpose: r.purpose || null, proxy: r.proxy || null, error: r.error || null, error_code: r.error_code || null,
    brands_status: r.brands_status || null, hidden_source_count: r.hidden_source_count ?? null, citations_complete: r.citations_complete ?? null,
    prompt_code: r.prompt_code || null,
    prompt: r.prompt || null, cited: isCited(r), mentioned: isMentioned(r),
    our_position: r.our_position ?? null, has_answer: r.has_answer !== false, cited_urls: (r.cited_urls || []).slice(0, 20), brands_named: (r.brands_named || []).slice(0, 20),
    answer_excerpt: r.answer ? String(r.answer).slice(0, 600) : null,
  }));
  for (const row of Object.values(promptRates)) for (const e of Object.values(row.engines)) e.run_numbers.sort((a, b) => a - b);
  const budget = await getBudget(site.host);
  // Claude spend (ENG-07): the same ledger numbers the engine checks before every Claude call (budget.py reserve).
  const [claudeSite, claudeAll] = await Promise.all([getBudget(site.host, "anthropic").catch(() => null), getGlobalBudget("anthropic").catch(() => null)]);
  const weights = await getWeights(siteId);
  const mentions = await llmMentions(siteId);
  const uiChecks = await uiCheckStatus(siteId, monthRuns, monthOf, latestMonth);
  // Per engine cards (ChatGPT, Bing, Copilot); shapes documented in engineCards.js.
  // Ghost queries (2026-12-15): the same list as GET /api/plugin-sites/:siteId/ghost-queries, with draft text so the
  // plugin can create a written draft locally. Imported lazily (ghostQueries.js imports VE from this module).
  const ghostQueries = await import("@/lib/plugin/ghostQueries").then((m) => m.loadGhostView(site, { withContent: true }))
    .catch(() => ({ ok: false, state: "error", note: "Ghost queries could not be read.", items: [] }));
  // AUTO-APPLY: the per site switch (owner or admin in the app; shown read only in the plugin) and recent attempts.
  const autoApply = other ? null : await import("@/lib/plugin/autoApply").then((m) => m.autoApplyView(siteId))
    .catch(() => ({ enabled: false, error: "Auto apply status could not be read.", recent: [] }));
  const engineCards = await buildEngineCards({ siteId, host, monthRuns, monthOf, monthKey, monthName, paidStamp, lastWeek, isCited, isMentioned,
    bing, bingConn: conn("bing"), copilotStatus: uiChecks.copilot });
  const aiPeriod = await aiPeriodOf(siteId, prSet, monthRuns.filter((r) => monthOf(r) === latestMonth), latestMonth, curMonth);
  // Newest paid metrics fetch on the keyword set (set level, else per item).
  const metricsAt = kwSet ? (kwSet.metrics_fetched_at || (kwSet.items || []).reduce((m, i) => (i?.metrics_fetched_at && (!m || new Date(i.metrics_fetched_at) > new Date(m)) ? i.metrics_fetched_at : m), null)) : null;
  // Claude summary: written once a month. A later weekly report of the month
  // shows the month's summary, labelled with the week it was written from.
  const narrOf = (w) => (w && narrativeText(w.narrative) ? w : null);
  const narrAt = (w) => w.narrative?.created_at || w.created_at;
  const narrWeek = narrOf(lastWeek) || (lastWeek ? weeks.find((w) => narrOf(w) && monthKey(narrAt(w)) === monthKey(lastWeek.created_at)) || null : null);
  const copyNext = nextMonthKey(curMonth);

  return {
    generated_at: new Date().toISOString(),
    site: {
      site_id: siteId, host: site.host, site_url: site.site_url, connected_at: iso(site.connected_at),
      last_seen_at: iso(site.last_seen_at), meta: site.meta || {},
      // "wordpress" (plugin) or "other" (added by URL, ownership verified by meta tag, file or DNS TXT).
      platform: platformOf(site), verified_at: iso(site.verified_at), verify_method: site.verify_method || null,
    },
    key: key ? { prefix: key.prefix, client_name: key.client_name, expires_at: iso(key.expires_at) } : null,
    // Is this site linked to a DoctorFizz account? The plugin hides its link code once it is.
    account: {
      linked: !!site.linked_email,
      linked_at: iso(site.linked_at),
      email_masked: site.linked_email ? String(site.linked_email).replace(/^(.)[^@]*(@.*)$/, "$1***$2") : null,
    },
    sources,
    // Which data is paid and monthly (cached) versus free and weekly.
    paid_data: { policy: PAID_POLICY, month_label: monthName(curMonth), refreshes_at: `${nextMonthKey(curMonth)}T00:00:00.000Z` },
    // "Data from <date>, next refresh <date>": the newest paid pull (else the newest finished analysis) and the automatic refresh on the 1st.
    data_stamp: (() => {
      const at = dfsOk?.created_at || (job?.status === "done" ? job.finished_at : null);
      // The next automatic refresh is the first weekly analysis on or after the 1st (worker schedule).
      const next = nextAutoAt(job?.created_at);
      return { data_from: iso(at), next_refresh_at: iso(next), label: dataStampLabel(at, new Date(), next) };
    })(),
    // The analysis job (crawl, DataForSEO, rules, suggested text) runs on the engine.
    engine: { job, countries: ANALYZE_COUNTRIES },
    // Connect Google for this website (never the token itself).
    google: gconn ? {
      status: gconn.status, email: gconn.google_email || null, gsc_property: gconn.gsc_property || null,
      ga4_property: gconn.ga4_property || null, ga4_name: gconn.ga4_name || null, gsc_window_days: gconn.gsc_window_days || 28,
      last_pull_at: iso(gconn.last_pull_at), last_pull: gconn.last_pull || null,
      can_manage: String(gconn.scope || "").split(/\s+/).includes("https://www.googleapis.com/auth/webmasters"),
      last_sitemap_submit: gconn.last_sitemap_submit ? { ...gconn.last_sitemap_submit, at: iso(gconn.last_sitemap_submit.at) } : null,
    } : { status: "not_connected" },
    // gtm (Tag Manager, read only, on the Google connection): see gtmDashboard in gtmSite.js.
    //   { state: "not_connected"|"needs_reconnect"|"choose_container"|"connected"|"unavailable",
    //     container: null | { account_id, account_name, container_id, public_id, container_name, selected_at, last_pull_at, last_pull },
    //     snapshot: null | { status, error, fetched_at, public_id, live_version_id, live_version_name, no_live_version, published_at,
    //       published_at_source, tag_count, paused_count, trigger_count, variables: {count, by_type, built_in}, ga4_measurement_ids,
    //       unpublished_changes (null = unknown), workspaces: [{workspace_id, name, changes, conflicts, changed[]}] | null, workspaces_error,
    //       tags: [{tag_id, name, type, paused, firing_triggers[], measurement_id?, google_tag_id?, measurement_id_ref?}] (first 100) } }
    //   on_site: null | { checked_at, pages_checked, ids_on_site[], gtag_ids_on_site[], pages_with_container (null when no container chosen) }
    //     (server HTML of the latest crawl; null before a crawl that read tag ids)
    gtm: { ...gtmDashboard(gconn, gtmSnap), on_site: gtmSite },
    bing: conn("bing") ? { status: "connected", site_url: conn("bing").bing_site_url || null, last_pull_at: iso(conn("bing").last_pull_at), last_pull: conn("bing").last_pull || null } : { status: "not_connected" },
    bing_data: bing && bing.status === "ok" ? { source: bing.source || null, window: bing.window || null, totals: bing.totals || null, created_at: iso(bing.created_at), top_queries: (bing.top_queries || []).slice(0, 50) } : null,
    // Bing crawl issues from the latest API pull (null when never pulled; error when the call failed).
    bing_crawl: bing && (bing.crawl_issues || bing.crawl_issues_error) ? { created_at: iso(bing.created_at), error: bing.crawl_issues_error || null,
      total: bing.crawl_issues ? bing.crawl_issues.length : null, items: (bing.crawl_issues || []).slice(0, 100) } : null,
    // clarity: { status: "connected"|"not_connected", project_id?, dashboard_url?, last_pull_at?, last_pull?, calls_today?, calls_per_day?,
    //   tag: { found, project_ids, pages_with_tag, pages_checked, checked_at } | null (null before the first crawl that checked it) }
    // clarity_data: null | { window: {from, to, days}, pages: [{url, days, sessions, scroll_depth, engagement_active_s, rage_clicks_pct,
    //   dead_clicks_pct, quick_backs_pct, excessive_scroll_pct, js_errors_pct}] (top 100 by sessions, last 28 days), devices: [{device, sessions}] }
    clarity: clarityOut.clarity,
    clarity_data: clarityOut.clarity_data,
    bing_submissions: bingSubs.map(({ _id, site_id, ...x }) => ({ ...x, created_at: iso(x.created_at) })),
    csv_google_ai: aiCsv(gscAi),
    csv_bing_ai: aiCsv(bingAi),
    csv_google: gsc && gsc.source === "csv" ? { created_at: iso(gsc.created_at), queries: (gsc.top_queries || []).length, pages: (gsc.top_pages || []).length } : null,
    google_data: {
      gsc: gsc && gsc.status === "ok" ? { window: gsc.window, property: gsc.property, totals: gsc.totals, top_queries: (gsc.top_queries || []).slice(0, 150), top_pages: (gsc.top_pages || []).slice(0, 60),
        by_country: gsc.by_country || null, by_country_error: gsc.by_country_error || null, by_date: gsc.by_date || null, by_date_error: gsc.by_date_error || null } : null,
      ga4: ga4 && ga4.status === "ok" ? { window: ga4.window, property: ga4.property, totals: ga4.totals, ai_referrals: ga4.ai_referrals || [], ai_note: ga4.ai_note || null, landing_pages: (ga4.landing_pages || []).slice(0, 60),
        measurement_ids: ga4.measurement_ids || null, web_streams: ga4.web_streams || null, web_streams_error: ga4.web_streams_error || null } : null,
    },
    // What exists today. The UI only offers or promises what is true here.
    capabilities: {
      analysis: true,
      google_connect: true,
      sitemap_resubmit: true,
      csv_upload: true,
      bing_connect: true,
      clarity_connect: true,
      gtm_connect: true,
      shortlist_editing: true,
      shortlist_weights: true,
      manual_change_log: false,
      checklist_export: true,
      // Applying, rolling back and the WordPress page sync need the plugin.
      apply: !other,
      wp_inventory: !other,
      plugin_note: other ? "This website is not on WordPress, so DoctorFizz cannot apply or roll back changes on it. Recommendations still show here: download the checklist CSV and make the changes by hand." : null,
    },
    limits: {
      cost_cap_usd: budget?.cost_cap_usd ?? null,
      cap_is_default: !!budget?.is_default,
      spent_usd: budget?.spent_usd ?? null,
      month: budget?.month || null,
      capped: !!budget?.capped,
      note: budget?.capped
        ? "This month's DataForSEO limit (USD " + budget.cost_cap_usd + ") is reached, so paid keyword, ranking and AI answer checks are paused until next month."
        : null,
      // Claude (written copy, summaries): this website's limit and the limit of all websites together.
      // null when the cost ledger could not be read. Admin only, like the rest of limits.
      claude: claudeSite ? {
        spent_usd: claudeSite.spent_usd, cap_usd: claudeSite.cost_cap_usd, cap_is_default: !!claudeSite.is_default,
        capped: !!claudeSite.capped || !!claudeAll?.capped, month: claudeSite.month,
        site_capped: !!claudeSite.capped,
        global: claudeAll ? { spent_usd: claudeAll.spent_usd, cap_usd: claudeAll.cost_cap_usd, cap_is_default: !!claudeAll.is_default, capped: !!claudeAll.capped } : null,
        note: claudeSite.capped ? `This month's Claude limit for this website (USD ${claudeSite.cost_cap_usd}) is reached, so suggested text and written summaries are paused until next month.`
          : claudeAll?.capped ? `This month's Claude limit for all websites together (USD ${claudeAll.cost_cap_usd}) is reached, so suggested text and written summaries are paused until next month.`
          : null,
      } : null,
    },
    // Plugin version against the served release and the oldest supported one (CONN-18). WordPress sites only.
    plugin_update: other ? null : pluginUpdate(site.meta?.plugin_version || null),
    inventory,
    analyze: {
      cuts: gsc?.cuts || [],
      cuts_note: gsc ? null : "Regex cuts need Search Console data. They appear after the first Search Console pull.",
      window: gsc?.window || null,
      window_days: gsc?.window_days ?? null,
      cuts_country: gsc?.country || null,
      cuts_country_note: gsc?.country_note || null,
      index_status: gsc?.index_status || [],
      // Search Console sitemaps.list from the latest pull (null when never listed).
      sitemaps: gsc && gsc.source !== "csv" && (gsc.sitemaps || gsc.sitemaps_error) ? { items: gsc.sitemaps || [], error: gsc.sitemaps_error || null, created_at: iso(gsc.created_at) } : null,
      index_summary: gsc?.index_summary || (gsc?.index_error ? { inspected: 0, candidates: 0, indexed: 0, not_indexed: 0, failed: 1, error: gsc.index_error } : null),
      technical_issues: findings.map((f) => ({
        issue: f.problem, url: f.url, priority: f.priority, family: f.family, rule_id: f.rule_id,
        evidence: Object.entries(f.evidence?.metrics || {}).filter(([, v]) => v != null && typeof v !== "object").map(([k, v]) => `${k}: ${v}`).join(", "),
      })),
      crawl: crawl ? {
        status: crawl.status, error: crawl.error || null, created_at: iso(crawl.created_at), pages: crawl.page_count ?? null,
        fetched: crawl.fetched ?? null, failed: crawl.failed ?? null, discovery: crawl.discovery || {}, summary: crawl.issues || [],
        ruleset_version: crawl.ruleset_version || null,
      } : null,
      keywords: dfsOk ? {
        created_at: iso(dfsOk.created_at), paid: paidStamp(dfsOk.created_at, dfsOk.month_start),
        location_name: dfsOk.location_name, location_source: dfsOk.location_source || null,
        total_count: dfsOk.total_count ?? null, items: (dfsOk.items || []).slice(0, 300),
      } : null,
      keywords_note: dfsOk ? null : (dfsSnap?.error || "Keyword data appears after the first analysis pulls it from DataForSEO."),
    },
    shortlist: {
      keyword_set: kwSet ? { version: kwSet.version, created_at: iso(kwSet.created_at),
        // When the paid keyword metrics (volume, difficulty, intent) were fetched; null when not stored.
        metrics_fetched_at: iso(metricsAt), metrics_paid: metricsAt ? paidStamp(metricsAt) : null,
        weights: kwSet.weights || null, weights_version: kwSet.weights_version ?? null,
        locations: kwSet.locations || [], items: kwSet.items || [], shortlist_note: kwSet.shortlist_note || null } : null,
      // Latest saved scoring weights (or the defaults); the next analysis uses them.
      weights,
      shortlist_note: kwSet?.shortlist_note || null,
      business_profile: kwSet?.business_profile || null,
      prompt_set: prSet ? { version: prSet.version, created_at: iso(prSet.created_at) } : null,
      prompts: prompts.map((p) => ({ ...strip(p), prompt_id: promptIdOf(p) })),
      note: kwSet || prSet ? null : "The shortlist is built after Analyze has Search Console and DataForSEO data for your target locations.",
    },
    target: {
      map: targets.map(({ _id, run_id, crawl_id, site_id, ...x }) => ({ id: String(_id), ...x, created_at: iso(x.created_at) })),
      map_run: lastTarget ? { run_id: String(lastTarget.run_id), created_at: iso(lastTarget.created_at), keyword_set_version: lastTarget.keyword_set_version ?? null,
        prompt_set_version: lastTarget.prompt_set_version ?? null, map_version: lastTarget.map_version ?? null } : null,
      map_note: lastTarget ? null : "No targets yet. They are set on the next AI answer check, after the shortlist and prompt set are built.",
      baseline,
      baseline_note: baseline ? null : "No baseline yet. It is frozen from the first full month of AI answer checks (3 runs per prompt per engine) for the current keyword and prompt sets.",
      ranks,
      ranks_note: ranks.length ? null : "No rank checks yet. The Itzfizz rank checker runs weekly once it is set up on the engine.",
      engines: perEngine,
      engines_latest: latestEngine,
      baseline_month: baselineMonth,
      latest_month: latestMonth,
      // Kept for the WordPress plugin, which still reads these; they hold the month start.
      baseline_week: baselineMonth,
      latest_week: latestMonth,
      // Which month the AI run views show and how far its 3 runs are.
      ai_period: aiPeriod,
      prompt_rates: Object.values(promptRates),
      runs: runLog,
      note: monthRuns.length ? null : "No AI answers checked yet. They run on their own after the first analysis builds the shortlist and prompt set, then 3 times a month per prompt and engine.",
    },
    recommend: {
      ruleset_version: recs[0]?.ruleset_version || null,
      // query, prompt and winning source (spec 5.10) are optional; older recs kept them under evidence.
      items: recs.map((r) => {
        const x = strip(r);
        const pid = x.prompt_id != null ? String(x.prompt_id) : null;
        return { ...x, apply: applyWithExpectHash(r), query: x.query ?? x.evidence?.query ?? null, prompt_id: pid,
          prompt: x.prompt ?? x.evidence?.prompt ?? x.evidence?.metrics?.prompt ?? (pid ? promptText.get(pid) || null : null),
          competitor_source: x.competitor_source ?? x.evidence?.competitor_source ?? null, citation_gap: isCitationGap(x),
          copy_written_at: iso(x.copy_written_at), copy_pending: !x.copy && !!x.copy_note, copy_paid: x.copy && x.copy_written_at ? paidStamp(x.copy_written_at, x.copy_month) : null };
      }),
      // Suggested text (Claude) is written once a month; recs found later wait for the next monthly update.
      copy_next_at: `${copyNext}T00:00:00.000Z`,
      copy_note: `Suggested text is written once a month. Recommendations found later in the month get theirs with the monthly update on ${new Date(`${copyNext}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}.`,
      citation_gap_count: recs.filter(isCitationGap).length,
      note: recs.length ? null : crawl?.status === "ok" ? "The last analysis found nothing to fix." : "No recommendations yet. They appear when the first analysis of the whole site finishes.",
    },
    measure: {
      // Per prompt rows are only sent for the latest week; older weeks keep their totals.
      // Score checklists (seo_checks, geo_checks, readiness_checks, blockers) too: older weeks keep scores, parts and results.
      // plan_to_100 (the path to 100 per score) is sent for the latest week only too.
      weeks: weeks.map((w, i) => strip(i === 0 ? dropStage07(w) : { ...dropStage07(w), per_prompt: undefined, seo_checks: undefined, geo_checks: undefined,
        readiness_checks: undefined, seo_blockers: undefined, geo_blockers: undefined, accepted_exceptions: undefined, plan_to_100: undefined })),
      // Stage 07 comparisons of the latest weekly report; shapes documented at stage07Of.
      stage07,
      sov_by_engine: lastWeek?.sov_by_engine || null,
      sov_week: lastWeek ? iso(lastWeek.week_start) : null,
      // Month whose AI runs the latest weekly report counted (absent on reports made before the monthly rule).
      ai_period: lastWeek?.ai_period ? { ...lastWeek.ai_period, month_start: iso(lastWeek.ai_period.month_start) } : null,
      sov_note: !lastWeek ? "No weekly report yet, so there is no share of voice per engine."
        : lastWeek.sov_by_engine ? null : "This weekly report was worked out before share of voice per engine was recorded. It appears from the next weekly report.",
      rate_method: lastWeek?.rate_method || null,
      runs_per_prompt_max: lastWeek?.runs_per_prompt_max ?? null,
      brand_extraction_failed_runs: lastWeek?.brand_extraction_failed_runs ?? null,
      ruleset_version: lastWeek?.ruleset_version || null,
      note: weeks.length ? null : "The weekly report and the SEO and GEO scores are worked out after the first analysis, then every week.",
    },
    // Written summaries. Never a source of numbers; shown only when stored.
    narratives: {
      // week_start = the weekly report whose numbers the text was written from.
      weekly: narrWeek
        ? { text: narrativeText(narrWeek.narrative), week_start: iso(narrWeek.narrative?.source_week_start || narrWeek.narrative?.week_start || narrWeek.week_start),
          ruleset_version: narrWeek.narrative?.ruleset_version || narrWeek.ruleset_version || null, created_at: iso(narrAt(narrWeek)),
          is_latest_week: narrWeek === lastWeek && (!narrWeek.narrative?.source_week_start || iso(narrWeek.narrative.source_week_start) === iso(lastWeek.week_start)), paid: paidStamp(narrAt(narrWeek), narrWeek.narrative?.month_start) }
        : null,
      weekly_note: !lastWeek ? "No weekly report yet, so there is no written summary." : narrWeek ? null : "No written summary this month yet. It is written once a month, with the first weekly report of the month.",
      // Only pages that still have an open recommendation; a summary of a page whose recs all resolved is stale.
      pages: [...pageNarr.values()].filter((n) => openRecUrls.has(n.url)),
      pages_note: [...pageNarr.keys()].some((u) => openRecUrls.has(u)) ? null : "No page summaries have been written yet. They are written once a month, for pages with open recommendations.",
    },
    llm_mentions: mentions,
    ui_checks: uiChecks,
    engine_cards: engineCards,
    ghost_queries: ghostQueries,
    auto_apply: autoApply,
    changes: changes.map(strip),
    after_apply: afterApply,
  };
}

// Stage 07 Measure for the latest weekly report (all worked out by the engine; nothing computed here):
//   week_start, deltas {vs_last_week[], vs_baseline[], baseline, method} (each {metric, current, previous, change,
//     change_pct, period_current, period_previous, cadence, better, reason_if_null}),
//   ctr_buckets {method, queries|pages: {vs_last_week, vs_baseline}}, change_verdicts[], timeline[], verdict_note,
//   measure_errors[], target_metrics[] (ve_target_metrics of that week), target_metrics_note,
//   suggestions[] (ve_shortlist_suggestions, newest month first), auto_feedback (ve_site_settings, default off),
//   suggestions_apply_at (when an accepted suggestion is applied: the 1st of next month, before its first AI run).
async function stage07Of(siteId, w) {
  const out = { week_start: iso(w?.week_start), deltas: w?.deltas || null, ctr_buckets: w?.ctr_buckets || null,
    change_verdicts: Array.isArray(w?.change_verdicts) ? w.change_verdicts : null, timeline: Array.isArray(w?.timeline) ? w.timeline : null,
    verdict_note: w?.verdict_note || null, measure_errors: w?.measure_errors || [],
    note: !w ? "No weekly report yet, so there is nothing to compare."
      : w.deltas === undefined ? "This weekly report was worked out before the comparisons (deltas, verdicts, timeline) were recorded. They appear from the next weekly report." : null,
    target_metrics: [], target_metrics_note: null, suggestions: [], auto_feedback: false,
    suggestions_apply_at: `${nextMonthKey(monthKey(new Date()))}T00:00:00.000Z` };
  try {
    const tm = w ? await list(VE.targetMetrics, { site_id: siteId, week_start: w.week_start }, { kind: 1, text: 1, location: 1 }, 2000) : [];
    out.target_metrics = tm.map(({ site_id, created_at, prompt_ids, ...x }) => ({ ...strip(x), prompt_count: Array.isArray(prompt_ids) ? prompt_ids.length : 0 }));
    out.target_metrics_note = !w ? "No weekly report yet." : tm.length ? null : "No per target numbers for this week yet. They are worked out with the weekly report once targets are set.";
  } catch { out.target_metrics_note = "Per target numbers could not be read."; }
  try {
    const sug = await list(VE.shortlistSuggestions, { site_id: siteId }, { month_start: -1 }, 6);
    out.suggestions = sug.map((x) => ({ ...strip(x), site_id: undefined, month_start: iso(x.month_start),
      drop_prompts: (x.drop_prompts || []).map((p) => ({ ...p, prompt_oid: p.prompt_oid ? String(p.prompt_oid) : null })),
      superseded_by: x.superseded_by ? String(x.superseded_by) : null }));
    const c = await veCol(VE.siteSettings);
    out.auto_feedback = !!(c && (await c.findOne({ site_id: siteId }))?.auto_feedback);
  } catch { /* shown as no suggestions */ }
  return out;
}

// The month the AI run views show: passes done of the planned runs, and when
// the next pass is due. Read from the stored runs and the month plan only.
async function aiPeriodOf(siteId, prSet, runs, month, curMonth) {
  if (!month) return null;
  const pc = prSet ? await veCol(VE.monthPlans) : null;
  const plan = pc ? await pc.findOne({ site_id: siteId, month_start: new Date(`${month}T00:00:00Z`), prompt_set_version: prSet.version }) : null;
  const planned = Number(plan?.runs_planned) || RUNS_PER_MONTH;
  const ai = runs.filter((r) => AI_ENGINES.has(r.engine));
  // A data refresh pass (refresh_pass, REF-01) is an extra pass outside the planned runs: not in passes_done,
  // counted in refresh_passes (same rule as the engine's measure.ai_month); its answers still count in the rates.
  const done = ai.filter((r) => !r.refresh_pass).reduce((n, r) => Math.max(n, r.run_number || 1), 0);
  const refreshPasses = new Set(ai.filter((r) => r.refresh_pass).map((r) => r.run_number || 1)).size;
  const isCurrent = month === curMonth;
  const passes = Array.isArray(plan?.passes) ? plan.passes : [];
  const lastRunAt = ai.reduce((t, r) => (r.captured_at && (!t || new Date(r.captured_at) > t) ? new Date(r.captured_at) : t), null);
  const lastPassAt = passes.length && passes[passes.length - 1].started_at ? new Date(passes[passes.length - 1].started_at) : lastRunAt;
  const monthEnd = new Date(`${nextMonthKey(month)}T00:00:00Z`);
  let nextAt = null;
  if (isCurrent && done < planned && lastPassAt) {
    const t = new Date(lastPassAt.getTime() + PASS_EVERY_DAYS * 86400000);
    if (t < monthEnd) nextAt = t;
  }
  const days = nextAt ? Math.max(0, Math.ceil((nextAt.getTime() - Date.now()) / 86400000)) : null;
  return {
    month_start: `${month}T00:00:00.000Z`, period: month.slice(0, 7), label: monthName(month),
    passes_done: done, runs_planned: planned, runs_complete: `${done} of ${planned}`, refresh_passes: refreshPasses,
    is_current_month: isCurrent, fallback_previous_month: !isCurrent,
    complete: done >= planned,
    last_pass_at: iso(lastPassAt), next_run_at: iso(nextAt), next_run_in_days: days,
    // Cached in the database until the 1st of the next month.
    cached_until: iso(monthEnd),
    prompts_total: plan?.prompts_total ?? null, plan_note: plan?.note || null,
  };
}

// DataForSEO LLM Mentions for the brand and tracked competitors, newest month only.
async function llmMentions(siteId) {
  const c = await veCol(VE.llmMentions);
  const last = c ? await c.findOne({ site_id: siteId }, { sort: { created_at: -1 } }) : null;
  if (!last) return { month_start: null, period: null, label: null, fallback_previous_month: false, rows: [], note: "No LLM mention data yet. It is pulled from DataForSEO once a month with the AI answer checks." };
  const month = monthKey(last.month_start || last.created_at);
  const all = await c.find({ site_id: siteId, ...monthFilter(month, "created_at") }).sort({ created_at: -1 }).limit(200).toArray();
  // Docs from the older weekly rule can hold the same target twice in one month; the newest counts.
  const seen = new Set();
  const docs = all.filter((m) => {
    const k = `${m.is_brand ? "brand" : ""}|${m.target?.type || ""}|${String(m.target?.value || m.competitor_name || "").toLowerCase()}|${m.platform || ""}|${m.location || ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => (b.is_brand ? 1 : 0) - (a.is_brand ? 1 : 0) || new Date(a.created_at) - new Date(b.created_at)).slice(0, 50);
  return {
    month_start: `${month}T00:00:00.000Z`, period: month.slice(0, 7), label: monthName(month),
    fallback_previous_month: month !== monthKey(new Date()),
    week_start: iso(last.week_start),
    rows: docs.map((m) => ({
      id: String(m._id), is_brand: !!m.is_brand, name: m.is_brand ? null : m.competitor_name || null,
      target: m.target || null, platform: m.platform || null, location: m.location || null, language_code: m.language_code || null,
      status: m.status || null, mentions: m.mentions ?? null, ai_search_volume: m.ai_search_volume ?? null,
      impressions: m.impressions ?? null, impressions_note: m.impressions_note || null,
      by_platform: (m.by_platform || []).slice(0, 10), top_sources: (m.top_sources || []).slice(0, 10),
      note: m.note || null, created_at: iso(m.created_at),
    })),
    note: null,
  };
}

// Copilot monthly runs and monthly web UI spot checks (VPS browser). "not_enabled"
// means the engine has never queued either job for this site and there is no data.
async function uiCheckStatus(siteId, monthRuns, monthOf, latestMonth) {
  const jc = await veCol(VE.jobs);
  const lastJob = async (type) => {
    const j = jc ? await jc.findOne({ type, site_id: siteId }, { sort: { created_at: -1 } }) : null;
    return j ? { status: j.status || null, error: j.error || null, note: j.result?.note || null, created_at: iso(j.created_at), finished_at: iso(j.finished_at) } : null;
  };
  const [copJob, spotJob] = await Promise.all([lastJob("ui_copilot"), lastJob("ui_spot")]);

  const cop = monthRuns.filter((r) => r.engine === "copilot");
  const copMonth = cop.length ? [...new Set(cop.map(monthOf))].sort().pop() : null;
  const copThis = cop.filter((r) => monthOf(r) === copMonth);
  const errorCodes = {};
  for (const r of copThis) if (r.has_answer === false && r.error_code) errorCodes[r.error_code] = (errorCodes[r.error_code] || 0) + 1;
  const copAnswered = copThis.filter((r) => r.has_answer !== false);
  const copilot = !cop.length && !copJob
    ? { status: "not_enabled", note: "Copilot checks are not switched on. They need the VPS browser collector, a residential proxy and a Copilot login session on the engine." }
    : {
      status: cop.length ? "ok" : "no_data", month_start: copMonth ? `${copMonth}T00:00:00.000Z` : null, label: monthName(copMonth),
      is_latest_month: copMonth != null && copMonth === latestMonth, is_current_month: copMonth != null && copMonth === monthKey(new Date()),
      runs: copThis.length, answered: copAnswered.length,
      cited: copAnswered.filter((r) => r.cited === true).length, mentioned: copAnswered.filter((r) => r.mentioned === true).length,
      error_codes: errorCodes, session_mode: copThis.find((r) => r.session_mode)?.session_mode || null,
      proxy: copThis.find((r) => r.proxy)?.proxy || null,
      hidden_sources: copThis.reduce((n, r) => n + (r.hidden_source_count || 0), 0),
      job: copJob,
      note: cop.length ? null : "Copilot is switched on but no Copilot run is stored yet.",
    };

  const sc = await veCol(VE.uiSpotChecks);
  const lastSpot = sc ? await sc.findOne({ site_id: siteId }, { sort: { month: -1, created_at: -1 } }) : null;
  let spot;
  if (!lastSpot) {
    spot = spotJob
      ? { status: "no_data", month: null, engines: [], job: spotJob, note: spotJob.note || "The monthly UI spot check is switched on but has not stored a result yet." }
      : { status: "not_enabled", month: null, engines: [], job: null, note: "Monthly UI spot checks are not switched on. They need the VPS browser collector on the engine." };
  } else {
    const docs = await sc.find({ site_id: siteId, month: lastSpot.month }).sort({ created_at: -1 }).limit(20).toArray();
    const byEngine = new Map();
    for (const x of docs) if (!byEngine.has(x.engine)) byEngine.set(x.engine, x);
    spot = {
      status: "ok", month: lastSpot.month, job: spotJob, note: null,
      engines: [...byEngine.values()].map((x) => ({
        engine: x.engine, status: x.status || null, note: x.note || null, session_mode: x.session_mode || null, proxy: x.proxy || null,
        prompts: (x.prompts || []).length,
        agree: x.api_vs_ui?.agree ?? null, disagree: x.api_vs_ui?.disagree ?? null, compared: x.api_vs_ui?.compared ?? 0,
        details: (x.api_vs_ui?.details || []).slice(0, 10).map((d) => ({
          prompt_code: d.prompt_code || null, prompt: d.prompt || null, status: d.status || null, agree: d.agree ?? null,
          differs_on: d.differs_on || [], ui: d.ui ? { has_answer: d.ui.has_answer ?? null, mentioned: d.ui.mentioned ?? null, cited: d.ui.cited ?? null, error: d.ui.error || null } : null,
          api: d.api ? { mentioned: d.api.mentioned ?? null, cited: d.api.cited ?? null, captured_at: iso(d.api.captured_at) } : null,
        })),
        created_at: iso(x.created_at),
      })),
    };
  }
  return { copilot, spot };
}
