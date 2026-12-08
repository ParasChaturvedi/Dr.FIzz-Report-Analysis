// src/lib/plugin/engineCards.js
// Per engine visibility cards for ChatGPT, Bing and Copilot, built only from
// stored data. A card with nothing stored says so and why; nothing is estimated.
//
//   chatgpt: ve_platform_runs (engine chatgpt), ve_weekly_reports (sov_by_engine),
//            ve_llm_mentions (DataForSEO platform chat_gpt, United States English only)
//   bing:    ve_bing_ranks (DataForSEO Bing organic, monthly, engine bing_ranks.py)
//            and ve_bing_snapshots (Bing Webmaster API pull: queries, pages, crawl issues)
//   copilot: ve_bing_ai_snapshots (Bing Webmaster AI Performance CSV uploads) and
//            ve_platform_runs (engine copilot, VPS browser collector, when switched on).
//            Bing Webmaster has no AI Performance API endpoint (checked Dec 2026: the
//            documented IWebmasterApi methods have none), so source "api" is never live.
import { getCollection } from "@/lib/cache/mongo";
import { bareHost } from "@/lib/plugin/apiKeys";

const iso = (d) => (d ? new Date(d).toISOString() : null);
const rate = (k, n) => (n ? Math.round((k / n) * 10000) / 10000 : null);
const TREND_MONTHS = 6;
const hostOfUrl = (u) => { try { return bareHost(new URL(u).hostname); } catch { return null; } };
const domainsOf = (r) => {
  const d = Array.isArray(r.cited_domains) && r.cited_domains.length ? r.cited_domains : (r.cited_urls || []).map(hostOfUrl);
  return [...new Set(d.map((x) => bareHost(x || "")).filter(Boolean))];
};
const isOwn = (d, host) => !!(d && host && (d === host || d.endsWith(`.${host}`)));

// k of n per prompt for one engine and month, from deduplicated runs.
function perPrompt(runs, isCited, isMentioned) {
  const m = new Map();
  for (const r of runs) {
    const k = String(r.prompt_id || r.prompt || "");
    const row = m.get(k) || { prompt_id: r.prompt_id ? String(r.prompt_id) : null, prompt_code: r.prompt_code || null, prompt: r.prompt || null,
      runs: 0, no_answer: 0, cited_runs: 0, mentioned_runs: 0 };
    if (r.has_answer === false) row.no_answer += 1;
    else { row.runs += 1; if (isCited(r)) row.cited_runs += 1; if (isMentioned(r)) row.mentioned_runs += 1; }
    m.set(k, row);
  }
  return [...m.values()].map((p) => ({ ...p, cited_label: p.runs ? `${p.cited_runs} of ${p.runs}` : null, mentioned_label: p.runs ? `${p.mentioned_runs} of ${p.runs}` : null,
    cited: p.runs ? p.cited_runs * 2 > p.runs : null, mentioned: p.runs ? p.mentioned_runs * 2 > p.runs : null }))
    .sort((a, b) => String(a.prompt_code || "").localeCompare(String(b.prompt_code || "")) || String(a.prompt || "").localeCompare(String(b.prompt || "")));
}

function tallyRuns(runs, isCited, isMentioned) {
  const answered = runs.filter((r) => r.has_answer !== false);
  const cited = answered.filter(isCited).length, mentioned = answered.filter(isMentioned).length;
  return { runs: runs.length, answered: answered.length, no_answer: runs.length - answered.length, cited, mentioned,
    citation_rate: rate(cited, answered.length), mention_rate: rate(mentioned, answered.length) };
}

function topDomains(runs, host, limit = 10) {
  const c = new Map();
  for (const r of runs) if (r.has_answer !== false) for (const d of domainsOf(r)) c.set(d, (c.get(d) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)
    .map(([domain, answers]) => ({ domain, answers, is_own: isOwn(domain, host) }));
}

// ChatGPT mention counts from DataForSEO LLM Mentions (platform chat_gpt) for the newest month that has them.
async function chatgptMentions(siteId, monthKey) {
  const c = await getCollection("ve_llm_mentions");
  if (!c) return null;
  const docs = await c.find({ site_id: siteId, "by_platform.key": "chat_gpt" }).sort({ created_at: -1 }).limit(50).toArray();
  if (!docs.length) return null;
  const month = monthKey(docs[0].month_start || docs[0].created_at);
  const seen = new Set();
  const rows = [];
  for (const d of docs) {
    if (monthKey(d.month_start || d.created_at) !== month) continue;
    const k = `${d.target?.type}|${String(d.target?.value || "").toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const p = (d.by_platform || []).find((x) => x.key === "chat_gpt");
    rows.push({ is_brand: !!d.is_brand, name: d.is_brand ? null : d.competitor_name || null, target: d.target || null, location: d.location || null,
      mentions: p?.mentions ?? null, ai_search_volume: p?.ai_search_volume ?? null, created_at: iso(d.created_at) });
  }
  rows.sort((a, b) => (b.is_brand ? 1 : 0) - (a.is_brand ? 1 : 0));
  return { month_start: `${month}T00:00:00.000Z`, period: month.slice(0, 7), rows };
}

function chatgptCard(ctx, mentions) {
  const { monthRuns, monthOf, monthKey, monthName, lastWeek, isCited, isMentioned, host } = ctx;
  const all = monthRuns.filter((r) => r.engine === "chatgpt");
  const months = [...new Set(all.map(monthOf))].filter((m) => m && m !== "unknown").sort();
  const month = months[months.length - 1] || null;
  const cur = monthKey(new Date());
  const runs = month ? all.filter((r) => monthOf(r) === month) : [];
  const prompts = perPrompt(runs, isCited, isMentioned);
  const answeredPrompts = prompts.filter((p) => p.runs);
  // Share of voice from the latest weekly report, only when it counted this same month.
  const wkMonth = lastWeek?.ai_period?.month_start ? monthKey(lastWeek.ai_period.month_start) : null;
  const sovRow = lastWeek?.sov_by_engine?.chatgpt || null;
  const sov = sovRow && (!wkMonth || wkMonth === month)
    ? { sov: sovRow.sov ?? null, brand_mentions: sovRow.brand_mentions ?? null, total_mentions: sovRow.total_mentions ?? null,
      competitor_mentions: sovRow.competitor_mentions || {}, runs: sovRow.runs ?? null, note: sovRow.note || null, week_start: iso(lastWeek.week_start) }
    : null;
  return {
    engine: "chatgpt",
    status: runs.length ? "ok" : mentions ? "mentions_only" : "no_data",
    month_start: month ? `${month}T00:00:00.000Z` : null, label: monthName(month), is_current_month: !!month && month === cur,
    totals: tallyRuns(runs, isCited, isMentioned),
    prompts_total: prompts.length,
    prompts_cited: answeredPrompts.filter((p) => p.cited).length,
    prompts_mentioned: answeredPrompts.filter((p) => p.mentioned).length,
    prompts_cited_label: prompts.length ? `${answeredPrompts.filter((p) => p.cited).length} of ${prompts.length} prompts cited (2 of 3 runs or more)` : null,
    per_prompt: prompts,
    sov,
    sov_note: sov ? null : !lastWeek ? "No weekly report yet, so there is no ChatGPT share of voice." : sovRow ? "The latest weekly report counted a different month." : "The latest weekly report has no ChatGPT share of voice.",
    top_cited_domains: topDomains(runs, host),
    trend: months.slice(-TREND_MONTHS).map((m) => ({ month_start: `${m}T00:00:00.000Z`, label: monthName(m), ...tallyRuns(all.filter((r) => monthOf(r) === m), isCited, isMentioned) })),
    trend_note: months.length > 1 ? null : "The trend fills in month by month; only runs of the current prompt set are compared.",
    llm_mentions: mentions,
    llm_mentions_note: mentions ? null : "No ChatGPT mention data from DataForSEO. It exists for the United States in English only; elsewhere only Google AI Overviews are covered.",
    note: runs.length ? null : "No ChatGPT answers checked yet. They run 3 times a month per prompt once the prompt set is built.",
  };
}

async function bingCard(ctx) {
  const { siteId, bing, bingConn, paidStamp, monthKey, monthName } = ctx;
  const c = await getCollection("ve_bing_ranks");
  const last = c ? await c.findOne({ site_id: siteId }, { sort: { month_start: -1, updated_at: -1 } }) : null;
  let ranks = null;
  if (last) {
    const docs = await c.find({ site_id: siteId, month_start: last.month_start }).sort({ rank: 1, keyword: 1 }).limit(200).toArray();
    const ok = docs.filter((d) => d.status !== "error");
    const found = ok.filter((d) => d.rank != null);
    const fetchedAt = docs.reduce((t, d) => (d.fetched_at && (!t || new Date(d.fetched_at) > new Date(t)) ? d.fetched_at : t), null);
    const month = monthKey(last.month_start);
    ranks = {
      month_start: iso(last.month_start), label: monthName(month), location: last.location || null, depth: last.depth ?? null,
      paid: paidStamp(fetchedAt || last.updated_at, last.month_start),
      summary: { keywords: docs.length, checked: ok.length, errors: docs.length - ok.length, found: found.length,
        top3: found.filter((d) => d.rank <= 3).length, top10: found.filter((d) => d.rank <= 10).length,
        avg_rank: found.length ? Math.round((found.reduce((n, d) => n + d.rank, 0) / found.length) * 10) / 10 : null },
      items: docs.map((d) => ({ keyword: d.keyword, location: d.location || null, rank: d.rank ?? null, rank_absolute: d.rank_absolute ?? null, url: d.url || null,
        found: d.found ?? null, status: d.status || null, error: d.error || null, top_domains: (d.top_domains || []).slice(0, 5),
        fetched_at: iso(d.fetched_at), cached: !!d.cached })),
    };
  }
  const wm = bing && bing.status === "ok" ? bing : null;
  const byIssue = {};
  for (const it of bing?.crawl_issues || []) for (const i of it.issues || []) byIssue[i] = (byIssue[i] || 0) + 1;
  return {
    engine: "bing",
    status: ranks || wm ? "ok" : "no_data",
    ranks,
    ranks_note: ranks ? null : "No Bing ranks yet. They are checked once a month from DataForSEO for the shortlisted keywords of the main location, inside the monthly limit.",
    webmaster: {
      connected: !!bingConn, site_url: bingConn?.bing_site_url || null, last_pull_at: iso(bingConn?.last_pull_at),
      source: wm?.source || null, created_at: iso(wm?.created_at), window: wm?.window || null, totals: wm?.totals || null,
      top_queries: (wm?.top_queries || []).slice(0, 25), top_pages: (wm?.top_pages || []).slice(0, 25),
      error: bing && bing.status !== "ok" ? bing.error || "The last Bing pull failed." : null,
      crawl_issues: bing && (bing.crawl_issues || bing.crawl_issues_error)
        ? { created_at: iso(bing.created_at), error: bing.crawl_issues_error || null, total: bing.crawl_issues ? bing.crawl_issues.length : null,
          by_issue: byIssue, items: (bing.crawl_issues || []).slice(0, 25) }
        : null,
      note: bingConn ? (bing ? null : "Bing Webmaster is connected; the first weekly pull has not run yet.")
        : "Bing Webmaster is not connected. Paste the Bing Webmaster API key to see Bing queries and crawl issues.",
    },
  };
}

// Sum citations (else impressions) per page or per query from AI Performance CSV rows.
function aggregate(rows, key) {
  const m = new Map();
  for (const r of rows || []) {
    const k = r[key];
    if (!k) continue;
    const x = m.get(k) || { [key]: k, citations: null, impressions: null, clicks: null };
    for (const f of ["citations", "impressions", "clicks"]) if (r[f] != null) x[f] = (x[f] || 0) + r[f];
    m.set(k, x);
  }
  return [...m.values()].sort((a, b) => (b.citations ?? b.impressions ?? 0) - (a.citations ?? a.impressions ?? 0));
}

async function copilotCard(ctx) {
  const { siteId, monthRuns, monthOf, monthName, isCited, isMentioned, host, copilotStatus } = ctx;
  const c = await getCollection("ve_bing_ai_snapshots");
  const [q, p] = c ? await Promise.all([
    c.findOne({ site_id: siteId, kind: "queries" }, { sort: { created_at: -1 } }),
    c.findOne({ site_id: siteId, kind: "pages" }, { sort: { created_at: -1 } }),
  ]) : [null, null];
  const lastImport = [q, p].filter(Boolean).reduce((t, s) => (!t || new Date(s.created_at) > new Date(t) ? s.created_at : t), null);
  // A queries export may also carry a page column, so pages come from either file.
  const pageRows = [...(p?.rows || []), ...(q?.rows || []).filter((r) => r.page)];
  const csv = q || p ? {
    last_import_at: iso(lastImport),
    queries_import_at: iso(q?.created_at), pages_import_at: iso(p?.created_at),
    totals: { queries: q?.totals || null, pages: p?.totals || null },
    by_query: aggregate(q?.rows, "query").slice(0, 100),
    by_page: aggregate(pageRows, "page").slice(0, 100),
  } : null;

  const cop = monthRuns.filter((r) => r.engine === "copilot");
  const months = [...new Set(cop.map(monthOf))].filter((m) => m && m !== "unknown").sort();
  const month = months[months.length - 1] || null;
  const runs = month ? cop.filter((r) => monthOf(r) === month) : [];
  const ownPages = new Map();
  for (const r of runs) if (r.has_answer !== false) for (const u of new Set(r.cited_urls || [])) if (isOwn(hostOfUrl(u), host)) ownPages.set(u, (ownPages.get(u) || 0) + 1);
  const browser = runs.length ? {
    month_start: `${month}T00:00:00.000Z`, label: monthName(month), totals: tallyRuns(runs, isCited, isMentioned),
    per_prompt: perPrompt(runs, isCited, isMentioned),
    by_page: [...ownPages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 50).map(([page, answers]) => ({ page, answers })),
    top_cited_domains: topDomains(runs, host),
    last_run_at: iso(runs.reduce((t, r) => (r.captured_at && (!t || new Date(r.captured_at) > new Date(t)) ? r.captured_at : t), null)),
  } : null;

  const sources = [
    { source: "api", available: false, note: "Bing Webmaster Tools has no API for AI Performance (Copilot citations) yet. The report can be exported as CSV in Bing Webmaster." },
    { source: "csv", available: !!csv, last_import_at: csv?.last_import_at || null,
      note: csv ? null : "No Bing AI Performance CSV uploaded yet. Export it from Bing Webmaster > AI Performance and upload it here." },
    { source: "browser", available: !!browser, status: copilotStatus?.status || null, last_run_at: browser?.last_run_at || null,
      note: browser ? null : copilotStatus?.note || "Copilot browser checks are not switched on." },
  ];
  const primary = csv ? "csv" : browser ? "browser" : null;
  return {
    engine: "copilot",
    status: primary ? "ok" : "not_connected",
    source: primary,
    sources,
    last_import_at: csv?.last_import_at || null,
    citations_by_page: primary === "csv" ? csv.by_page : browser?.by_page || [],
    citations_by_query: csv?.by_query || [],
    csv,
    browser,
    note: primary ? null : "Copilot is not connected. Bing Webmaster has no AI Performance API yet: upload the AI Performance CSV export, or switch on the Copilot browser checks on the engine.",
  };
}

// ctx: { siteId, host, monthRuns, monthOf, monthKey, monthName, paidStamp, lastWeek, isCited, isMentioned,
//        bing (latest ve_bing_snapshots doc), bingConn (connected ve_connections doc or null), copilotStatus (ui_checks.copilot) }
export async function buildEngineCards(ctx) {
  const safe = async (fn, engine) => {
    try { return await fn(); } catch (e) { return { engine, status: "error", note: `This card could not be built: ${String(e?.message || e).slice(0, 160)}` }; }
  };
  const [chatgpt, bing, copilot] = await Promise.all([
    safe(async () => chatgptCard(ctx, await chatgptMentions(ctx.siteId, ctx.monthKey)), "chatgpt"),
    safe(() => bingCard(ctx), "bing"),
    safe(() => copilotCard(ctx), "copilot"),
  ]);
  return { chatgpt, bing, copilot };
}
