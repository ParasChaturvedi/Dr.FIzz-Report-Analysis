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
import { getBudget } from "@/lib/plugin/budget";
import { ANALYZE_COUNTRIES, latestAnalyze } from "@/lib/plugin/engineJobs";
import { getGoogleConn } from "@/lib/plugin/googleSite";
import { getWeights, promptIdOf } from "@/lib/plugin/shortlistEdit";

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
  weekly: "ve_weekly_reports",
  connections: "ve_connections",
};
export const veCol = (name) => getCollection(name);

export const ENGINES = ["chatgpt", "gemini", "claude", "perplexity", "copilot", "google_aio", "google_ai_mode"];

const MAX_ROWS = 500;
const MAX_PAGES = 5000;
// Monday (UTC) of the week a run was captured in, as YYYY-MM-DD.
function weekStart(d) {
  const t = new Date(d);
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day);
  return t.toISOString().slice(0, 10);
}
const iso = (d) => (d ? new Date(d).toISOString() : null);

async function latest(colName, siteId, sort = { created_at: -1 }) {
  const c = await veCol(colName);
  return c ? c.findOne({ site_id: siteId }, { sort }) : null;
}
async function list(colName, query, sort, limit = MAX_ROWS) {
  const c = await veCol(colName);
  return c ? c.find(query).sort(sort).limit(limit).toArray() : [];
}
const strip = ({ _id, ...rest }) => ({ id: String(_id), ...rest });

// DataForSEO pulls happen inside the analysis job; show the last one honestly.
function dfsSource(snap) {
  if (!snap) return { status: "missing", last_pulled_at: null, rows: null, note: "Keyword volumes, difficulty and ranking pages appear after the first analysis. A monthly cost cap applies." };
  if (snap.status === "ok") return { status: "ok", last_pulled_at: iso(snap.created_at), rows: snap.row_count ?? null, note: `Ranked keywords in ${snap.location_name}.` };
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

export async function buildDashboard(site, key) {
  const siteId = site.site_id;

  // Raw inventory from the plugin's own sync (measurements, not findings).
  let inventory = { status: "missing", note: "No page sync has completed yet. Click Sync pages now.", items: [], total: null };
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
  const targets = await list(VE.targets, { site_id: siteId }, { kind: 1, label: 1 });
  // Runs of the current prompt-set version only, so weeks compare like with like.
  const runQuery = prSet ? { site_id: siteId, prompt_set_version: prSet.version } : null;
  const runsCol = runQuery ? await veCol(VE.runs) : null;
  const runs = runsCol ? await runsCol.find(runQuery, { projection: { answer: 0 } }).sort({ captured_at: -1 }).limit(20000).toArray() : [];
  const recentRuns = runsCol ? await runsCol.find(runQuery).sort({ captured_at: -1 }).limit(100).toArray() : [];
  const recs = await list(VE.recommendations, { site_id: siteId, status: { $ne: "resolved" } }, { priority: 1, created_at: -1 }, 1000);
  const changes = await list(VE.changes, { site_id: siteId }, { at: -1 }, 200);
  const weeks = await list(VE.weekly, { site_id: siteId }, { week_start: -1 }, 26);

  // Cited = the engine linked to this site; mentioned = it named the brand.
  // Counted only from stored runs. Baseline = earliest week of the current
  // prompt set, latest = most recent week.
  const host = bareHost(site.host || "");
  const isCited = (r) => r.cited === true || (Array.isArray(r.cited_domains) && r.cited_domains.some((d) => bareHost(d) === host));
  const isMentioned = (r) => r.mentioned === true || (r.our_position != null && r.our_position !== false);
  const weekOf = (r) => (r.week_start ? iso(r.week_start).slice(0, 10) : r.captured_at ? weekStart(r.captured_at) : "unknown");
  const weeksSeen = [...new Set(runs.map(weekOf))].sort();
  const baselineWeek = weeksSeen[0] || null;
  const latestWeek = weeksSeen[weeksSeen.length - 1] || null;
  const tally = (wk) => {
    const out = {};
    for (const e of ENGINES) out[e] = { runs: 0, cited: 0, mentioned: 0, no_answer: 0, last_run_at: null };
    for (const r of runs) {
      if (weekOf(r) !== wk) continue;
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
  const perEngine = tally(baselineWeek);
  const latestEngine = tally(latestWeek);
  // Per prompt per engine for the latest week ("cited in 2 of 3 runs").
  const promptRates = {};
  for (const r of runs) {
    if (weekOf(r) !== latestWeek) continue;
    const k = String(r.prompt_id || r.prompt || "");
    const row = (promptRates[k] ||= { prompt_id: r.prompt_id ? String(r.prompt_id) : null, prompt: r.prompt || null, engines: {} });
    const e = (row.engines[r.engine] ||= { runs: 0, cited: 0, mentioned: 0, no_answer: 0 });
    if (r.has_answer === false) { e.no_answer += 1; continue; }
    e.runs += 1;
    if (isCited(r)) e.cited += 1;
    if (isMentioned(r)) e.mentioned += 1;
  }
  // Latest raw runs for audit: engine, mode, model, location, sources, brands.
  const runLog = recentRuns.map((r) => ({
    id: String(r._id), captured_at: iso(r.captured_at), engine: r.engine, mode: r.mode || null, model: r.model || null,
    location: r.location || null, prompt: r.prompt || null, cited: isCited(r), mentioned: isMentioned(r),
    our_position: r.our_position ?? null, has_answer: r.has_answer !== false, cited_urls: (r.cited_urls || []).slice(0, 20), brands_named: (r.brands_named || []).slice(0, 20),
    answer_excerpt: r.answer ? String(r.answer).slice(0, 600) : null,
  }));
  const budget = await getBudget(site.host);
  const weights = await getWeights(siteId);

  return {
    generated_at: new Date().toISOString(),
    site: {
      site_id: siteId, host: site.host, site_url: site.site_url, connected_at: iso(site.connected_at),
      last_seen_at: iso(site.last_seen_at), meta: site.meta || {},
    },
    key: key ? { prefix: key.prefix, client_name: key.client_name, expires_at: iso(key.expires_at) } : null,
    // Is this site linked to a DoctorFizz account? The plugin hides its link code once it is.
    account: {
      linked: !!site.linked_email,
      linked_at: iso(site.linked_at),
      email_masked: site.linked_email ? String(site.linked_email).replace(/^(.)[^@]*(@.*)$/, "$1***$2") : null,
    },
    sources,
    // The analysis job (crawl, DataForSEO, rules, suggested text) runs on the engine.
    engine: { job, countries: ANALYZE_COUNTRIES },
    // Connect Google for this website (never the token itself).
    google: gconn ? {
      status: gconn.status, email: gconn.google_email || null, gsc_property: gconn.gsc_property || null,
      ga4_property: gconn.ga4_property || null, ga4_name: gconn.ga4_name || null,
      last_pull_at: iso(gconn.last_pull_at), last_pull: gconn.last_pull || null,
      can_manage: String(gconn.scope || "").split(/\s+/).includes("https://www.googleapis.com/auth/webmasters"),
      last_sitemap_submit: gconn.last_sitemap_submit ? { ...gconn.last_sitemap_submit, at: iso(gconn.last_sitemap_submit.at) } : null,
    } : { status: "not_connected" },
    bing: conn("bing") ? { status: "connected", site_url: conn("bing").bing_site_url || null, last_pull_at: iso(conn("bing").last_pull_at), last_pull: conn("bing").last_pull || null } : { status: "not_connected" },
    bing_data: bing && bing.status === "ok" ? { source: bing.source || null, window: bing.window || null, totals: bing.totals || null, created_at: iso(bing.created_at), top_queries: (bing.top_queries || []).slice(0, 50) } : null,
    // Bing crawl issues from the latest API pull (null when never pulled; error when the call failed).
    bing_crawl: bing && (bing.crawl_issues || bing.crawl_issues_error) ? { created_at: iso(bing.created_at), error: bing.crawl_issues_error || null,
      total: bing.crawl_issues ? bing.crawl_issues.length : null, items: (bing.crawl_issues || []).slice(0, 100) } : null,
    bing_submissions: bingSubs.map(({ _id, site_id, ...x }) => ({ ...x, created_at: iso(x.created_at) })),
    csv_google_ai: aiCsv(gscAi),
    csv_bing_ai: aiCsv(bingAi),
    csv_google: gsc && gsc.source === "csv" ? { created_at: iso(gsc.created_at), queries: (gsc.top_queries || []).length, pages: (gsc.top_pages || []).length } : null,
    google_data: {
      gsc: gsc && gsc.status === "ok" ? { window: gsc.window, property: gsc.property, totals: gsc.totals, top_queries: (gsc.top_queries || []).slice(0, 150), top_pages: (gsc.top_pages || []).slice(0, 60),
        by_country: gsc.by_country || null, by_country_error: gsc.by_country_error || null, by_date: gsc.by_date || null, by_date_error: gsc.by_date_error || null } : null,
      ga4: ga4 && ga4.status === "ok" ? { window: ga4.window, property: ga4.property, totals: ga4.totals, ai_referrals: ga4.ai_referrals || [], ai_note: ga4.ai_note || null, landing_pages: (ga4.landing_pages || []).slice(0, 60) } : null,
    },
    // What exists today. The UI only offers or promises what is true here.
    capabilities: {
      analysis: true,
      google_connect: true,
      sitemap_resubmit: true,
      csv_upload: true,
      bing_connect: true,
      shortlist_editing: true,
      shortlist_weights: true,
      manual_change_log: false,
      checklist_export: true,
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
    },
    inventory,
    analyze: {
      cuts: gsc?.cuts || [],
      cuts_note: gsc ? null : "Regex cuts need Search Console data. They appear after the first Search Console pull.",
      window: gsc?.window || null,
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
        created_at: iso(dfsOk.created_at), location_name: dfsOk.location_name, location_source: dfsOk.location_source || null,
        total_count: dfsOk.total_count ?? null, items: (dfsOk.items || []).slice(0, 300),
      } : null,
      keywords_note: dfsOk ? null : (dfsSnap?.error || "Keyword data appears after the first analysis pulls it from DataForSEO."),
    },
    shortlist: {
      keyword_set: kwSet ? { version: kwSet.version, created_at: iso(kwSet.created_at), weights: kwSet.weights || null, weights_version: kwSet.weights_version ?? null,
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
      map: targets.map(strip),
      engines: perEngine,
      engines_latest: latestEngine,
      baseline_week: baselineWeek,
      latest_week: latestWeek,
      prompt_rates: Object.values(promptRates),
      runs: runLog,
      note: runs.length ? null : "No AI answers checked yet. They run on their own after the first analysis builds the shortlist and prompt set, then every week.",
    },
    recommend: {
      ruleset_version: recs[0]?.ruleset_version || null,
      items: recs.map(strip),
      note: recs.length ? null : crawl?.status === "ok" ? "The last analysis found nothing to fix." : "No recommendations yet. They appear when the first analysis of the whole site finishes.",
    },
    measure: {
      weeks: weeks.map(strip),
      note: weeks.length ? null : "The weekly report and the SEO and GEO scores are worked out after the first analysis, then every week.",
    },
    changes: changes.map(strip),
  };
}
