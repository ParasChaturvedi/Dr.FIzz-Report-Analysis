// src/lib/plugin/refreshCore.js
// Data refresh allowance per website (owner decision 2026-12-09).
//
// Data is made fresh once a month and cached for the month (paid_cache.py on the
// engine). Per website the DoctorFizz admin grants the client a refresh allowance:
//   monthly   (default) only the automatic refresh on the 1st
//   biweekly  the client may press "Refresh data" at most every 14 days
//   weekly    at most every 7 days
//   daily     at most once a day
// The admin can always refresh. A refresh reuses the stored prompt set (it never
// writes a new one), pulls the paid data again and runs the measurement again.
// The monthly cost limits per website still apply: a refresh that would pass one
// is refused whole, with the parts that would not fit, never started half way.
//
// No "@/..." imports here: every database read goes through the col(name) function
// the caller passes, so node --test can run this file against drfizz_paritytest.
//
//   ve_refresh_settings { site_id (unique), host, allowance, allowance_updated_by, allowance_updated_at,
//                         last_refresh_at, last_refresh_by, last_refresh_role, last_refresh_job_id }
//   ve_refresh_audit    { site_id, host, event: "allowance_changed"|"refresh_queued"|"refresh_refused",
//                         at, by, role, from?, to?, job_id?, estimate?, refused?, skipped?, next_allowed_at? }
// A website with no settings document is on the monthly allowance (no migration).

export const SETTINGS = "ve_refresh_settings";
export const AUDIT = "ve_refresh_audit";

// Real per call prices, copied from the engine (scripts/test-refresh-policy.mjs fails when they drift):
export const PRICES = {
  // engine/dfve/llm_runs.py ENGINES and SERP_ENGINES: USD per call, one prompt on one engine.
  ai_engines: { chatgpt: 0.026, claude: 0.049, gemini: 0.033, perplexity: 0.007, google_aio: 0.004, google_ai_mode: 0.004 },
  // engine/dfve/llm_runs.py RUNS_PER_MONTH: runs per prompt per engine in the automatic monthly cycle.
  runs_per_month: 3,
  // engine/dfve/llm_runs.py OTHER_MONTHLY_FLOOR_USD: the analysis keyword pull (ranked keywords, ideas, overview).
  keyword_data: 0.15,
  // engine/dfve/dataforseo.py LLM_MENTIONS_ESTIMATE: per brand or competitor target.
  llm_mentions_per_target: 0.13,
  // engine/dfve/llm_mentions.py MAX_TARGETS
  mentions_max_targets: 8,
  // engine/dfve/dataforseo.py BING_SERP_ESTIMATE (0.002 per SERP of 10, depth 30) per keyword.
  bing_per_keyword: 0.006,
  // engine/dfve/bing_ranks.py MAX_KEYWORDS
  bing_max_keywords: 20,
};
export const PER_PROMPT = Math.round(Object.values(PRICES.ai_engines).reduce((a, b) => a + b, 0) * 10000) / 10000;

const DAY = 86400000;
export const ALLOWANCES = [
  { key: "monthly", label: "Monthly", days: null, help: "Only the automatic refresh on the 1st." },
  { key: "biweekly", label: "Every 2 weeks", days: 14, help: "The client can refresh once every 14 days." },
  { key: "weekly", label: "Weekly", days: 7, help: "The client can refresh once every 7 days." },
  { key: "daily", label: "Daily", days: 1, help: "The client can refresh once a day." },
];
export const DEFAULT_ALLOWANCE = "monthly";
export const allowanceOf = (key) => ALLOWANCES.find((a) => a.key === key) || ALLOWANCES[0];
// Most client refreshes a month can hold on top of the automatic one (30 day month, window counted from the last refresh).
export const maxClientRefreshes = (key) => { const a = allowanceOf(key); return a.days ? Math.floor(30 / a.days) : 0; };

const round4 = (n) => Math.round(n * 10000) / 10000;
export const usd = (n) => (n == null ? "unknown" : `$${(Math.round(n * 100) / 100).toFixed(2)}`);
export const dayDate = (d) => (d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : null);
export const nextMonthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
// engine/dfve/config.py REANALYZE_DAYS: the worker queues the next analysis this many days after the last one
// was created (worker.py schedule). The monthly paid pull is the first of those runs on or after the 1st, so it
// can land up to a week after the 1st; the label shows that date instead of claiming the 1st.
export const REANALYZE_DAYS = 7;
export function nextAutoAt(lastAnalyzeAt, now = new Date()) {
  const nm = nextMonthStart(now);
  const last = lastAnalyzeAt ? new Date(lastAnalyzeAt).getTime() : NaN;
  if (!Number.isFinite(last)) return nm;
  const step = REANALYZE_DAYS * DAY;
  let t = last + step;
  if (t < nm.getTime()) t += Math.ceil((nm.getTime() - t) / step) * step;
  return new Date(t);
}

// The cost of one refresh and of the automatic monthly cycle, part by part, in the order the engine runs them
// (analysis keyword pull, then the geo job: LLM mentions, Bing ranks, AI answers; Claude writes copy and summaries).
// inputs: { prompts, mention_targets, bing_keywords, claude_cycle_usd } (null = not known yet, never guessed).
export function partsFor(inputs, aiRuns) {
  const { prompts = null, mention_targets = null, bing_keywords = null, claude_cycle_usd = null } = inputs || {};
  const n = (x) => (x == null ? null : Math.max(0, Number(x) || 0));
  const mt = n(mention_targets) == null ? null : Math.min(n(mention_targets), PRICES.mentions_max_targets);
  const bk = n(bing_keywords) == null ? null : Math.min(n(bing_keywords), PRICES.bing_max_keywords);
  const pr = n(prompts);
  return [
    { key: "keyword_data", label: "Keyword data", provider: "dataforseo", usd: PRICES.keyword_data,
      detail: "ranked keywords, keyword ideas and overview" },
    { key: "llm_mentions", label: "LLM mentions", provider: "dataforseo", usd: mt == null ? null : round4(mt * PRICES.llm_mentions_per_target),
      detail: mt == null ? "no mention pull yet, so the number of brand and competitor targets is not known" : `${mt} brand and competitor targets at ${usd(PRICES.llm_mentions_per_target)}` },
    { key: "bing_ranks", label: "Bing ranks", provider: "dataforseo", usd: bk == null ? null : round4(bk * PRICES.bing_per_keyword),
      detail: bk == null ? "no keyword shortlist yet" : `${bk} keywords at ${usd(PRICES.bing_per_keyword)}` },
    { key: "ai_answers", label: "AI answer checks", provider: "dataforseo", usd: pr == null ? null : round4(pr * PER_PROMPT * aiRuns),
      detail: pr == null ? "no prompt set yet" : `${pr} prompts on 6 engines, ${aiRuns} ${aiRuns === 1 ? "run" : "runs"} each, ${usd(PER_PROMPT)} per prompt per run` },
    { key: "claude", label: "Written copy and summaries", provider: "anthropic", usd: claude_cycle_usd == null ? null : round4(claude_cycle_usd),
      detail: claude_cycle_usd == null ? "no Claude spend recorded for this website yet" : "Claude spend of the last full cycle (cost ledger)" },
  ];
}

function sumParts(parts) {
  const by = (p) => parts.filter((x) => x.provider === p);
  const sum = (arr) => round4(arr.reduce((a, x) => a + (x.usd || 0), 0));
  return {
    parts,
    dataforseo: sum(by("dataforseo")),
    anthropic: sum(by("anthropic")),
    total: sum(parts),
    incomplete: parts.some((x) => x.usd == null),
  };
}

// caps: { dataforseo: cap USD, anthropic: cap USD }
export function estimateCosts(inputs, caps = {}) {
  const refresh = sumParts(partsFor(inputs, 1));
  const cycle = sumParts(partsFor(inputs, PRICES.runs_per_month));
  const by_allowance = ALLOWANCES.map((a) => {
    const k = maxClientRefreshes(a.key);
    const dfs = round4(cycle.dataforseo + k * refresh.dataforseo);
    const ant = round4(cycle.anthropic + k * refresh.anthropic);
    return {
      key: a.key, label: a.label, days: a.days, max_client_refreshes: k,
      per_refresh_usd: a.days ? refresh.total : null,
      month_usd: round4(dfs + ant), month_dataforseo_usd: dfs, month_anthropic_usd: ant,
      over_cap: {
        dataforseo: caps.dataforseo != null && dfs > caps.dataforseo,
        anthropic: caps.anthropic != null && ant > caps.anthropic,
      },
    };
  });
  return { refresh, cycle, by_allowance, prices: { per_prompt_usd: PER_PROMPT, ...PRICES } };
}

// When may this person refresh? lastRefreshAt = last refresh queued by anyone; lastPaidAt = date of the
// newest paid data pull (the automatic monthly one included). Admins are never held by the window.
export function refreshWindow({ allowance, isAdmin, lastRefreshAt, lastPaidAt, nextAuto = null, now = new Date() }) {
  const a = allowanceOf(allowance);
  const next_auto_at = nextAuto ? new Date(nextAuto) : nextMonthStart(now);
  const times = [lastRefreshAt, lastPaidAt].filter(Boolean).map((d) => new Date(d).getTime()).filter(Number.isFinite);
  const last = times.length ? new Date(Math.max(...times)) : null;
  if (isAdmin) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: last, reason: null };
  if (!a.days) {
    return { allowed: false, next_allowed_at: next_auto_at, next_auto_at, last_refresh_at: last,
      reason: `Your data refreshes automatically once a month, in the first week of the month. Next refresh ${dayDate(next_auto_at)}.` };
  }
  if (!last) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: null, reason: null };
  const next = new Date(last.getTime() + a.days * DAY);
  if (now.getTime() >= next.getTime()) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: last, reason: null };
  return { allowed: false, next_allowed_at: next, next_auto_at, last_refresh_at: last,
    reason: `Data was refreshed on ${dayDate(last)}. Your plan allows a refresh ${a.key === "daily" ? "once a day" : `every ${a.days} days`}, so the next one is possible from ${new Date(next).toUTCString().slice(5, 22)} UTC.` };
}

// Would this refresh pass a monthly limit? budgets: { dataforseo: {cap, spent}, anthropic: {cap, spent},
// anthropic_global: {cap, spent} } (anthropic_global = the Claude limit of all websites together, REF-03).
// Parts are checked in engine order; the ones that would not fit are listed. Never partial: ok false refuses all.
// showGlobal false (a client): the limit of all websites together is named without its amounts, which are the
// spend of every DoctorFizz website and for the admin only.
export function capCheck(estimate, budgets, { host, now = new Date(), showGlobal = true } = {}) {
  const lines = [];
  const skipped = [];
  for (const key of ["dataforseo", "anthropic", "anthropic_global"]) {
    const b = budgets?.[key];
    if (!b || b.cap == null) continue;
    const provider = key === "dataforseo" ? "dataforseo" : "anthropic";
    const left = round4(Number(b.cap) - Number(b.spent || 0));
    const need = provider === "dataforseo" ? estimate.dataforseo : estimate.anthropic;
    if (need <= left) continue;
    let room = left;
    for (const p of estimate.parts.filter((x) => x.provider === provider && x.usd != null)) {
      if (p.usd <= room) { room = round4(room - p.usd); continue; }
      if (!skipped.some((x) => x.key === p.key)) skipped.push({ key: p.key, label: p.label, provider, usd: p.usd });
    }
    const name = provider === "anthropic" ? "Claude" : "DataForSEO";
    const whose = key === "anthropic_global" ? " for all websites together" : host ? ` for ${host}` : "";
    if (key === "anthropic_global" && !showGlobal) { lines.push("DoctorFizz's monthly Claude limit for all websites together has no room for it."); continue; }
    lines.push(`It needs about ${usd(need)} of ${name} spend and ${usd(Math.max(left, 0))} is left of this month's ${usd(b.cap)} limit${whose}.`);
  }
  if (!lines.length) return { ok: true, skipped: [], message: null };
  const list = skipped.map((s) => `${s.label} (about ${usd(s.usd)})`).join(", ");
  return {
    ok: false, skipped,
    message: `Refresh not started. ${lines.join(" ")} If it ran now these parts would be skipped: ${list || "all paid parts"}. Nothing was changed and the current data stays. The limit resets on ${dayDate(nextMonthStart(now))}, or the admin can raise it.`,
  };
}

/* ------------------------------ database ------------------------------ */
// col(name) → Promise<Collection | null>. deps: { getBudget(host, provider) → {cost_cap_usd, spent_usd},
//   getGlobalBudget?(provider) → {cost_cap_usd, spent_usd} | null (all websites together),
//   enqueue(site, opts) → {ok, job_id, already} | {error}, engineRepull: boolean }

const OPEN = ["queued", "running"];
const LOCK_MS = 60000; // the claim lock lasts at most a minute if a request dies between claim and queue
const bare = (h) => String(h || "").toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, "");
const iso = (d) => (d ? new Date(d).toISOString() : null);

// Driver 7 returns the document; older drivers returned { value, ok }.
const docOf = (r) => (r && typeof r === "object" && "value" in r && "ok" in r ? r.value : r);

const _ready = new WeakMap();
export async function ensureRefreshIndexes(col) {
  if (_ready.get(col)) return;
  const s = await col(SETTINGS);
  const a = await col(AUDIT);
  if (!s || !a) return;
  await s.createIndex({ site_id: 1 }, { unique: true });
  try { await a.createIndex({ site_id: 1, at: -1 }); } catch { /* exists */ }
  _ready.set(col, true);
}

// Real numbers the estimate is built from. Nothing is guessed: a count that is not known stays null.
export async function costInputs(col, site, now = new Date()) {
  const siteId = site.site_id;
  const [ps, pr, plans, men, kw, led] = await Promise.all(["ve_prompt_sets", "ve_prompts", "ve_llm_month_plans", "ve_llm_mentions", "ve_keyword_sets", "ve_cost_ledger"].map((n) => col(n)));
  const set = ps ? (await ps.findOne({ site_id: siteId, status: "active" }, { sort: { version: -1 } })) : null;
  // The month plan sizes the prompt list to the money left; when one exists for this set it is what really runs.
  const plan = set && plans ? await plans.findOne({ site_id: siteId, prompt_set_version: set.version }, { sort: { month_start: -1 } }) : null;
  const allPrompts = set && pr ? await pr.countDocuments({ site_id: siteId, prompt_set_version: set.version }) : null;
  const prompts = plan?.prompts != null && plan.prompts > 0 ? Math.min(plan.prompts, allPrompts ?? plan.prompts) : allPrompts;
  let mention_targets = null;
  const lastM = men ? await men.findOne({ site_id: siteId }, { sort: { created_at: -1 }, projection: { month_start: 1, created_at: 1 } }) : null;
  if (lastM) {
    const ms = monthStart(new Date(lastM.month_start || lastM.created_at));
    const docs = await men.find({ site_id: siteId, created_at: { $gte: ms, $lt: nextMonthStart(ms) } }, { projection: { target: 1, competitor_name: 1, is_brand: 1 } }).limit(500).toArray();
    mention_targets = new Set(docs.map((m) => `${m.is_brand ? "b" : "c"}|${m.target?.type || ""}|${String(m.target?.value || m.competitor_name || "").toLowerCase()}`)).size;
  }
  const kwSet = kw ? await kw.findOne({ site_id: siteId }, { sort: { version: -1 }, projection: { items: 1 } }) : null;
  const bing_keywords = kwSet ? (kwSet.items || []).length : null;
  // Claude: the newest full month with Claude spend for this website (else this month so far), from the ledger.
  let claude_cycle_usd = null, claude_month = null;
  if (led) {
    const rows = await led.aggregate([
      { $match: { host: bare(site.host), provider: "anthropic" } },
      { $group: { _id: { y: { $year: "$at" }, m: { $month: "$at" } }, usd: { $sum: "$usd" } } },
      { $sort: { "_id.y": -1, "_id.m": -1 } }, { $limit: 3 },
    ]).toArray();
    const cur = { y: now.getUTCFullYear(), m: now.getUTCMonth() + 1 };
    const full = rows.find((r) => !(r._id.y === cur.y && r._id.m === cur.m)) || rows[0];
    if (full) { claude_cycle_usd = round4(full.usd); claude_month = `${full._id.y}-${String(full._id.m).padStart(2, "0")}`; }
  }
  return { prompts, prompt_set_version: set?.version ?? null, mention_targets, bing_keywords, claude_cycle_usd, claude_month };
}

export async function budgetsFor(deps, host) {
  const [d, a, g] = await Promise.all([deps.getBudget(host, "dataforseo"), deps.getBudget(host, "anthropic"),
    typeof deps.getGlobalBudget === "function" ? deps.getGlobalBudget("anthropic") : null]);
  return {
    dataforseo: d ? { cap: d.cost_cap_usd, spent: d.spent_usd } : null,
    anthropic: a ? { cap: a.cost_cap_usd, spent: a.spent_usd } : null,
    // The Claude limit of all websites together (REF-03); null when it could not be read.
    anthropic_global: g ? { cap: g.cost_cap_usd, spent: g.spent_usd } : null,
  };
}

// Date of the newest paid pull (the analysis keyword snapshot). For the data date label only (orJob), else the
// newest finished analysis; the refresh window never counts a weekly analysis, which reuses the month's paid data.
export async function lastPaidAt(col, siteId, { orJob = false } = {}) {
  const dfs = await col("ve_dfs_snapshots");
  const s = dfs ? await dfs.findOne({ site_id: siteId, status: "ok" }, { sort: { created_at: -1 }, projection: { created_at: 1 } }) : null;
  if (s?.created_at) return s.created_at;
  if (!orJob) return null;
  const j = await col("ve_jobs");
  const done = j ? await j.findOne({ type: "analyze", site_id: siteId, status: "done" }, { sort: { finished_at: -1 }, projection: { finished_at: 1 } }) : null;
  return done?.finished_at || null;
}

// "Data from <date>, next refresh <date>" for every reader (app, PDF, plugin source note).
// nextAuto: the date from nextAutoAt when the last analysis is known; without it the honest range is the
// first week of next month (the weekly schedule reaches the new month within REANALYZE_DAYS of the 1st).
export function dataStampLabel(dataFrom, now = new Date(), nextAuto = null) {
  const nm = nextMonthStart(now);
  const when = nextAuto ? dayDate(nextAuto)
    : `between ${dayDate(nm)} and ${dayDate(new Date(nm.getTime() + (REANALYZE_DAYS - 1) * DAY))}`;
  if (dataFrom && new Date(dataFrom) < monthStart(now)) return `Data from ${dayDate(dataFrom)}. This month's refresh has not run yet.`;
  return dataFrom ? `Data from ${dayDate(dataFrom)}, next refresh ${when}.` : `No data pulled yet. Next refresh ${when}.`;
}

// created_at of the newest analysis job (any status): the worker's weekly schedule counts from it.
export async function lastAnalyzeAt(col, siteId) {
  const j = await col("ve_jobs");
  const last = j ? await j.findOne({ type: "analyze", site_id: siteId }, { sort: { created_at: -1 }, projection: { created_at: 1 } }) : null;
  return last?.created_at || null;
}

// Everything the Sites page shows about refreshes for this website and this person.
export async function refreshState(col, deps, { site, isAdmin, now = new Date() }) {
  const sc = await col(SETTINGS);
  const ac = await col(AUDIT);
  const s = sc ? await sc.findOne({ site_id: site.site_id }) : null;
  const allowance = allowanceOf(s?.allowance).key;
  const paidAt = await lastPaidAt(col, site.site_id);
  const dataAt = paidAt || (await lastPaidAt(col, site.site_id, { orJob: true }));
  const nextAuto = nextAutoAt(await lastAnalyzeAt(col, site.site_id), now);
  const win = refreshWindow({ allowance, isAdmin, lastRefreshAt: s?.last_refresh_at, lastPaidAt: paidAt, nextAuto, now });
  const jc = await col("ve_jobs");
  const open = jc ? await jc.findOne({ type: "analyze", site_id: site.site_id, status: { $in: OPEN } }, { projection: { _id: 1, status: 1, payload: 1 } }) : null;
  const out = {
    allowance, allowances: ALLOWANCES.map(({ key, label, days, help }) => ({ key, label, days, help })),
    data_from: iso(dataAt), next_auto_at: iso(win.next_auto_at), label: dataStampLabel(dataAt, now, nextAuto),
    last_refresh_at: iso(s?.last_refresh_at), last_refresh_role: s?.last_refresh_role || null,
    can_refresh: win.allowed && !open, next_allowed_at: iso(win.next_allowed_at),
    blocked_reason: open ? "A data refresh or analysis is already running for this website." : win.reason,
    running: !!open,
    // Until the engine re-pulls paid data for refresh jobs (follow up), a refresh reruns the crawl and checks on this month's cached paid data.
    engine_repull: deps.engineRepull === true,
  };
  if (isAdmin) {
    const inputs = await costInputs(col, site, now);
    const budgets = await budgetsFor(deps, site.host);
    out.cost = { inputs, budgets, ...estimateCosts(inputs, { dataforseo: budgets.dataforseo?.cap, anthropic: budgets.anthropic?.cap }) };
    out.allowance_updated_by = s?.allowance_updated_by || null;
    out.allowance_updated_at = iso(s?.allowance_updated_at);
    out.history = ac ? (await ac.find({ site_id: site.site_id }).sort({ at: -1 }).limit(20).toArray()).map((h) => ({
      event: h.event, at: iso(h.at), by: h.by || null, role: h.role || null, from: h.from || null, to: h.to || null,
      job_id: h.job_id || null, estimate_usd: h.estimate?.total ?? null, refused: h.refused || null,
    })) : [];
  }
  return out;
}

// Admin only (the caller checks the role on the server). Writes the setting and an audit record.
export async function setAllowance(col, { site, allowance, by, now = new Date() }) {
  if (!ALLOWANCES.some((a) => a.key === allowance)) return { error: "Choose Monthly, Every 2 weeks, Weekly or Daily." };
  await ensureRefreshIndexes(col);
  const sc = await col(SETTINGS);
  const ac = await col(AUDIT);
  if (!sc || !ac) return { error: "DB unavailable" };
  const before = await sc.findOneAndUpdate(
    { site_id: site.site_id },
    { $set: { allowance, host: bare(site.host), allowance_updated_by: by, allowance_updated_at: now }, $setOnInsert: { site_id: site.site_id } },
    { upsert: true, returnDocument: "before" },
  );
  const prev = docOf(before)?.allowance || DEFAULT_ALLOWANCE;
  await ac.insertOne({ site_id: site.site_id, host: bare(site.host), event: "allowance_changed", at: now, by, role: "admin", from: prev, to: allowance });
  return { ok: true, allowance, previous: prev };
}

// Client or admin presses "Refresh data". Server side checks, in order: a job already open, the window
// (client only), the monthly limits (everyone), then an atomic claim on the settings document so two
// presses at once cannot both pass, then the engine job through the existing enqueue path.
// Returns { ok, job_id, next_allowed_at } or { error, status, next_allowed_at?, skipped? }.
export async function requestRefresh(col, deps, { site, isAdmin, by, location_name = null, now = new Date() }) {
  await ensureRefreshIndexes(col);
  const sc = await col(SETTINGS);
  const ac = await col(AUDIT);
  const jc = await col("ve_jobs");
  if (!sc || !ac || !jc) return { error: "DB unavailable", status: 503 };
  const role = isAdmin ? "admin" : "client";
  const host = bare(site.host);
  const audit = (x) => ac.insertOne({ site_id: site.site_id, host, at: now, by, role, ...x });
  const refuse = async (status, error, extra = {}) => {
    // One refusal record per person and reason a minute, so repeated presses cannot flood the audit log.
    const seen = await ac.findOne({ site_id: site.site_id, by, event: "refresh_refused", refused: error, at: { $gte: new Date(now.getTime() - 60000) } }, { projection: { _id: 1 } });
    if (!seen) await audit({ event: "refresh_refused", refused: error, ...(extra.estimate ? { estimate: extra.estimate } : {}), ...(extra.skipped ? { skipped: extra.skipped } : {}), next_allowed_at: extra.next_allowed_at || null });
    return { error, status, next_allowed_at: iso(extra.next_allowed_at), skipped: extra.skipped || [] };
  };

  if (await jc.findOne({ type: "analyze", site_id: site.site_id, status: { $in: OPEN } }, { projection: { _id: 1 } })) {
    return refuse(409, "A data refresh or analysis is already running for this website. It updates this page when it finishes.");
  }
  const s = await sc.findOne({ site_id: site.site_id });
  const allowance = allowanceOf(s?.allowance);
  const paidAt = await lastPaidAt(col, site.site_id);
  const nextAuto = allowance.days ? null : nextAutoAt(await lastAnalyzeAt(col, site.site_id), now);
  const win = refreshWindow({ allowance: allowance.key, isAdmin, lastRefreshAt: s?.last_refresh_at, lastPaidAt: paidAt, nextAuto, now });
  if (!win.allowed) return refuse(429, win.reason, { next_allowed_at: win.next_allowed_at });

  const inputs = await costInputs(col, site, now);
  const est = estimateCosts(inputs).refresh;
  const estimate = { total: est.total, dataforseo: est.dataforseo, anthropic: est.anthropic, incomplete: est.incomplete };
  const cap = capCheck(est, await budgetsFor(deps, site.host), { host, now, showGlobal: !!isAdmin });
  if (!cap.ok) return refuse(402, cap.message, { estimate, skipped: cap.skipped });

  // Atomic claim. Everyone (admin too) takes a short lock, so two tabs or a double click cannot both reach the
  // queue (enqueueAnalyze's own open job check is a read then an insert). A client also needs last_refresh_at
  // to be older than the window. The unique site_id index turns a lost race on a missing document into a
  // duplicate key error, which is refused the same way.
  const lockUntil = new Date(Date.now() + LOCK_MS);
  const claim = { last_refresh_at: now, last_refresh_by: by, last_refresh_role: role, refresh_lock_until: lockUntil };
  const conds = [{ $or: [{ refresh_lock_until: { $exists: false } }, { refresh_lock_until: null }, { refresh_lock_until: { $lte: new Date() } }] }];
  if (!isAdmin) conds.push({ $or: [{ last_refresh_at: { $exists: false } }, { last_refresh_at: null }, { last_refresh_at: { $lte: new Date(now.getTime() - allowance.days * DAY) } }] });
  let before;
  try {
    before = docOf(await sc.findOneAndUpdate({ site_id: site.site_id, $and: conds }, { $set: { ...claim, host }, $setOnInsert: { allowance: DEFAULT_ALLOWANCE } }, { upsert: true, returnDocument: "before" }));
  } catch (e) {
    if (e?.code === 11000) return refuse(429, "Another refresh was started for this website a moment ago.");
    throw e;
  }
  const mine = { site_id: site.site_id, refresh_lock_until: lockUntil };
  const restore = () => sc.updateOne(mine, before
    ? { $set: { last_refresh_at: before.last_refresh_at ?? null, last_refresh_by: before.last_refresh_by ?? null, last_refresh_role: before.last_refresh_role ?? null, refresh_lock_until: null } }
    : { $set: { last_refresh_at: null, last_refresh_by: null, last_refresh_role: null, refresh_lock_until: null } });

  let r;
  try {
    r = await deps.enqueue(site, {
      by, reason: `refresh by ${role}`, location_name,
      // repull (REF-01): the engine pulls the paid data again only when this is true (Vercel DFVE_REFRESH_REPULL=1)
      // and its own flag is on too; otherwise the refresh reruns on this month's cached paid data.
      payload: { refresh: true, refresh_role: role, reuse_prompt_set: true, prompt_set_version: inputs.prompt_set_version, estimate_usd: estimate,
        repull: deps.engineRepull === true },
    });
  } catch (e) { await restore(); throw e; }
  if (!r?.ok || r.already) {
    await restore();
    return refuse(r?.already ? 409 : 503, r?.already ? "A data refresh or analysis is already running for this website." : r?.error || "The refresh could not be queued.");
  }
  await sc.updateOne(mine, { $set: { last_refresh_job_id: r.job_id, refresh_lock_until: null } });
  const next = isAdmin ? null : (allowance.days ? new Date(now.getTime() + allowance.days * DAY) : nextMonthStart(now));
  await audit({ event: "refresh_queued", job_id: r.job_id, estimate, next_allowed_at: next });
  return { ok: true, job_id: r.job_id, next_allowed_at: iso(next), estimate };
}

/* --------------------- shortlist auto feedback (PDF-05) --------------------- */
// ve_site_settings { site_id, host, auto_feedback, auto_feedback_by, auto_feedback_at }. When auto_feedback is true
// the engine (measure_feedback.auto_feedback) applies last month's shortlist suggestion at the start of the month
// even without a decision. Default off. Admin only (the caller checks the role); the route writes the activity log.
export const SITE_SETTINGS = "ve_site_settings";
export async function setAutoFeedback(col, { site, on, by, now = new Date() }) {
  if (typeof on !== "boolean") return { error: "Send on: true or false." };
  const c = await col(SITE_SETTINGS);
  if (!c) return { error: "DB unavailable" };
  const before = docOf(await c.findOneAndUpdate(
    { site_id: site.site_id },
    { $set: { auto_feedback: on, host: bare(site.host), auto_feedback_by: by || null, auto_feedback_at: now }, $setOnInsert: { site_id: site.site_id } },
    { upsert: true, returnDocument: "before" },
  ));
  return { ok: true, auto_feedback: on, previous: !!before?.auto_feedback };
}
