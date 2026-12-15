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

// REF-05 (owner 2026-12-11): the cadence is set per USER by the admin (users.refresh_permission, see
// src/lib/refresh/allowance.js) and applies to all that user's websites; ve_refresh_settings.allowance_override is
// an optional per website override (null = use the user's setting). The older per website "allowance" field is read
// as the override only when no allowance_override is stored and it is not monthly. A website with no linked user is
// Monthly (D7). Clients get only can_refresh, next_allowed_at, the data date and a client safe reason: never the
// cadence, a cost or a limit. Every queued refresh, first pull and admin run opens a cost pull (ve_cost_pulls) whose
// id rides in the engine job payload (pull_id), so the engine ledgers the real spend against it (REF-06).
import { effectiveCadence, resolveUserForSite, costUserForSite, isCadence } from "../refresh/allowance.js";
import { PULLS, newPullId, pullDoc } from "../cost/schema.js";
import { formatIST } from "../cost/ist.js";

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

// AI answer routing (engine/dfve/llm_runs.py engine_routes, month_plan): engines the VPS browser collector runs
// (engine/dfve/vps_runs.py capabilities) are asked there at no DataForSEO cost; only the rest are paid per call.
// engine/dfve/vps_runs.py SUPPORTED: google_ai_mode has no local collector and always uses DataForSEO.
export const VPS_SUPPORTED = ["google_aio", "gemini", "claude", "chatgpt", "perplexity"];
// Used when this month's plan is not stored yet. DFVE_VPS_ENGINES (same name as the engine's setting) overrides it.
export const DEFAULT_VPS_ENGINES = ["google_aio", "gemini", "chatgpt", "perplexity"];
export const ENGINE_NAMES = { chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini", perplexity: "Perplexity",
  google_aio: "Google AI Overviews", google_ai_mode: "Google AI Mode" };
const LLM_ENGINES = ["chatgpt", "claude", "gemini", "perplexity"]; // llm_runs.ENGINES
const SERP_ENGINES = ["google_aio", "google_ai_mode"]; // llm_runs.SERP_ENGINES: only with a search location
export function vpsEnginesFrom(value) {
  const list = String(value ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  return (list.length ? list : DEFAULT_VPS_ENGINES).filter((e) => VPS_SUPPORTED.includes(e));
}
const names = (es) => { const n = es.map((e) => ENGINE_NAMES[e] || e); return n.length <= 1 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n.at(-1)}`; };

// [{engine, via, prompts}] for the AI answer checks, the way the engine routes them:
// plan = this month's ve_llm_month_plans doc (engine_plan per engine; a plan from before engine_plan ran every
// engine on DataForSEO over its prompt list, llm_runs.plan_engines); without a plan every prompt on every engine
// (Google engines only with a search location), VPS engines from vpsEngines.
export function aiRouting({ plan = null, prompts = null, vpsEngines = DEFAULT_VPS_ENGINES, searchLocation = true } = {}) {
  if (plan?.engine_plan && Object.keys(plan.engine_plan).length) {
    const engines = Object.entries(plan.engine_plan).filter(([e]) => e in PRICES.ai_engines).map(([e, ep]) => ({
      engine: e, via: ep.via === "vps" ? "vps" : "dataforseo",
      prompts: Number(ep.runs_planned) > 0 ? (ep.prompt_ids || []).length : 0,
    }));
    return { engines, source: "plan" };
  }
  if (plan && (plan.prompt_ids || []).length) {
    const n = Number(plan.runs_planned) > 0 ? plan.prompt_ids.length : 0;
    return { engines: (plan.engines || Object.keys(PRICES.ai_engines)).filter((e) => e in PRICES.ai_engines)
      .map((e) => ({ engine: e, via: "dataforseo", prompts: n })), source: "plan" };
  }
  if (prompts == null) return { engines: null, source: "default" };
  const vps = new Set(vpsEngines);
  const engines = [...LLM_ENGINES, ...(searchLocation ? SERP_ENGINES : [])];
  return { engines: engines.map((e) => ({ engine: e, via: vps.has(e) ? "vps" : "dataforseo", prompts })), source: "default" };
}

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
// inputs: { prompts, ai_engines, ai_routes_source, mention_targets, bing_keywords, claude_cycle_usd } (null = not
// known yet, never guessed). ai_engines [{engine, via, prompts}] (aiRouting); when it is missing it is worked out
// from prompts with the default VPS engines. Engines on the VPS cost nothing from the DataForSEO limit: they are one
// "vps" part at $0 (the residential proxy's bandwidth is billed outside the engine's ledger).
export function partsFor(inputs, aiRuns) {
  const { prompts = null, mention_targets = null, bing_keywords = null, claude_cycle_usd = null } = inputs || {};
  const n = (x) => (x == null ? null : Math.max(0, Number(x) || 0));
  const mt = n(mention_targets) == null ? null : Math.min(n(mention_targets), PRICES.mentions_max_targets);
  const bk = n(bing_keywords) == null ? null : Math.min(n(bing_keywords), PRICES.bing_max_keywords);
  const ai = inputs?.ai_engines !== undefined ? inputs.ai_engines : aiRouting({ prompts: n(prompts) }).engines;
  const fromPlan = inputs?.ai_routes_source === "plan";
  const runs = `${aiRuns} ${aiRuns === 1 ? "run" : "runs"}`;
  const dfs = (ai || []).filter((e) => e.via !== "vps");
  const vps = (ai || []).filter((e) => e.via === "vps");
  const dfsPaid = dfs.filter((e) => e.prompts > 0);
  const dfsUsd = round4(dfsPaid.reduce((a, e) => a + e.prompts * PRICES.ai_engines[e.engine] * aiRuns, 0));
  const counts = (es) => {
    const k = [...new Set(es.map((e) => e.prompts))];
    return k.length === 1 ? `${k[0]} prompts each` : es.map((e) => `${ENGINE_NAMES[e.engine]} ${e.prompts}`).join(", ") + " prompts";
  };
  const where = fromPlan ? "this month's plan" : "default routing, no plan this month yet";
  const parts = [
    { key: "keyword_data", label: "Keyword data", provider: "dataforseo", usd: PRICES.keyword_data,
      detail: "ranked keywords, keyword ideas and overview" },
    { key: "llm_mentions", label: "LLM mentions", provider: "dataforseo", usd: mt == null ? null : round4(mt * PRICES.llm_mentions_per_target),
      detail: mt == null ? "no mention pull yet, so the number of brand and competitor targets is not known" : `${mt} brand and competitor targets at ${usd(PRICES.llm_mentions_per_target)}` },
    { key: "bing_ranks", label: "Bing ranks", provider: "dataforseo", usd: bk == null ? null : round4(bk * PRICES.bing_per_keyword),
      detail: bk == null ? "no keyword shortlist yet" : `${bk} keywords at ${usd(PRICES.bing_per_keyword)}` },
    { key: "ai_answers", label: "AI answer checks (DataForSEO engines)", provider: "dataforseo", usd: ai == null ? null : dfsUsd,
      detail: ai == null ? "no prompt set yet"
        : !dfs.length ? `every AI engine runs on the VPS (${where})`
          : !dfsPaid.length ? `${names(dfs.map((e) => e.engine))}: no prompts planned this month (${where})`
            : `${names(dfsPaid.map((e) => e.engine))}: ${counts(dfsPaid)}, ${runs} each, ${usd(round4(dfsPaid.reduce((a, e) => a + PRICES.ai_engines[e.engine], 0)))} per prompt per run (${where})` },
  ];
  if (vps.length) {
    parts.push({ key: "ai_answers_vps", label: "AI answer checks (VPS browser)", provider: "vps", usd: 0,
      detail: `${names(vps.map((e) => e.engine))}: ${counts(vps)}, ${runs} each, no DataForSEO cost, only proxy bandwidth (${where})` });
  }
  parts.push({ key: "claude", label: "Written copy and summaries", provider: "anthropic", usd: claude_cycle_usd == null ? null : round4(claude_cycle_usd),
    detail: claude_cycle_usd == null ? "no Claude spend recorded for this website yet" : "Claude spend of the last full cycle (cost ledger)" });
  return parts;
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
  if (isAdmin) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: last, reason: null, detail: null };
  // reason: what a client may read (only the date, never the cadence). detail: the admin and audit wording.
  if (!a.days) {
    return { allowed: false, next_allowed_at: next_auto_at, next_auto_at, last_refresh_at: last,
      reason: `Next refresh possible from ${dayDate(next_auto_at)}.`,
      detail: `Monthly: the data refreshes automatically once a month, in the first week of the month. Next refresh ${dayDate(next_auto_at)}.` };
  }
  if (!last) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: null, reason: null, detail: null };
  const next = new Date(last.getTime() + a.days * DAY);
  if (now.getTime() >= next.getTime()) return { allowed: true, next_allowed_at: null, next_auto_at, last_refresh_at: last, reason: null, detail: null };
  return { allowed: false, next_allowed_at: next, next_auto_at, last_refresh_at: last,
    reason: `Next refresh possible from ${formatIST(next)}.`,
    detail: `Data was refreshed on ${dayDate(last)}. ${a.label} allows a refresh ${a.key === "daily" ? "once a day" : `every ${a.days} days`}, so the next one is possible from ${formatIST(next)}.` };
}

// What a client is told when a refresh cannot run for a reason other than the date (a cost limit): no amounts.
export const CLIENT_UNAVAILABLE = "Refresh is temporarily unavailable. Your current data stays. Please try again later.";

// The cadence that applies to this website: site override, else the linked user's setting, else Monthly.
export function siteOverrideOf(s) {
  if (s && Object.prototype.hasOwnProperty.call(s, "allowance_override")) return isCadence(s.allowance_override) ? s.allowance_override : null;
  return s?.allowance && s.allowance !== DEFAULT_ALLOWANCE && isCadence(s.allowance) ? s.allowance : null;
}
export async function siteCadence(col, site, s) {
  const siteOverride = siteOverrideOf(s);
  const user = await resolveUserForSite(col, site).catch(() => null);
  const eff = effectiveCadence({ user, siteOverride });
  return { ...eff, site_override: siteOverride, user_cadence: isCadence(user?.refresh_permission?.cadence) ? user.refresh_permission.cadence : null,
    user_email: user?.email || null };
}

// Open the cost pull of an engine job that is about to be queued. Returns { pull_id, payload } (payload goes into
// the job). trigger: first_pull | refresh | admin_manual.
export async function openPluginPull(col, { site, trigger, by = null, now = new Date() }) {
  const pull_id = newPullId();
  const who = await costUserForSite(col, site).catch(() => null);
  // The engine (engine/dfve/cost_events.py pull_for_job) reads exactly these payload keys.
  const payload = { pull_id, trigger, ...(who?.id ? { user_id: who.id } : {}), ...(who?.email ? { user_email: who.email } : {}) };
  const doc = pullDoc({ pull_id, product: "plugin", trigger, user: who?.email ? { id: who.id, email: who.email } : null,
    site_id: site.site_id, host: site.host, refresh: trigger === "refresh" || trigger === "admin_manual",
    extra: { requested_by: by || null, user_via: who?.via || null, job_status: "queuing" }, now });
  const pc = await col(PULLS);
  if (pc) { try { await pc.insertOne(doc); } catch { /* the engine upserts it on its first event */ } }
  return { pull_id, payload };
}
// After the enqueue: the job id on the pull, or the pull closed when nothing was queued.
export async function settlePluginPull(col, pull_id, r, { refresh = false } = {}) {
  const pc = await col(PULLS);
  if (!pc || !pull_id) return;
  if (r?.ok && !r.already && r.job_id) {
    await pc.updateOne({ _id: pull_id }, { $set: { job_status: "queued", ...(refresh ? { refresh_id: String(r.job_id) } : {}) }, $addToSet: { job_ids: String(r.job_id) } });
  } else {
    await pc.updateOne({ _id: pull_id }, { $set: { status: "closed", closed_at: new Date(), job_status: r?.already ? "already_running" : "not_queued" } });
  }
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
//   vpsEngines?: engines on the VPS when no plan is stored this month (vpsEnginesFrom(DFVE_VPS_ENGINES)),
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
// vpsEngines: the engines the VPS runs when this month's plan is not stored yet (DFVE_VPS_ENGINES, else the default).
export async function costInputs(col, site, now = new Date(), { vpsEngines = DEFAULT_VPS_ENGINES } = {}) {
  const siteId = site.site_id;
  const [ps, pr, plans, men, kw, led] = await Promise.all(["ve_prompt_sets", "ve_prompts", "ve_llm_month_plans", "ve_llm_mentions", "ve_keyword_sets", "ve_cost_ledger"].map((n) => col(n)));
  const set = ps ? (await ps.findOne({ site_id: siteId, status: "active" }, { sort: { version: -1 } })) : null;
  // This month's plan (llm_runs.month_plan) is what really runs: its routes and, per engine, the prompts sized to
  // the money left. refresh.py ai_plan reads the same document for the run time check.
  const ms0 = monthStart(now);
  const plan = set && plans ? await plans.findOne({ site_id: siteId, prompt_set_version: set.version, month_start: { $gte: ms0, $lt: nextMonthStart(ms0) } }) : null;
  const allPrompts = set && pr ? await pr.countDocuments({ site_id: siteId, prompt_set_version: set.version }) : null;
  const usePlan = plan && ((plan.prompt_ids || []).length || (plan.passes || []).length) ? plan : null;
  const prompts = usePlan ? (usePlan.prompts_measured ?? (usePlan.prompt_ids || []).length) : allPrompts;
  let mention_targets = null;
  const lastM = men ? await men.findOne({ site_id: siteId }, { sort: { created_at: -1 }, projection: { month_start: 1, created_at: 1 } }) : null;
  if (lastM) {
    const ms = monthStart(new Date(lastM.month_start || lastM.created_at));
    const docs = await men.find({ site_id: siteId, created_at: { $gte: ms, $lt: nextMonthStart(ms) } }, { projection: { target: 1, competitor_name: 1, is_brand: 1 } }).limit(500).toArray();
    mention_targets = new Set(docs.map((m) => `${m.is_brand ? "b" : "c"}|${m.target?.type || ""}|${String(m.target?.value || m.competitor_name || "").toLowerCase()}`)).size;
  }
  const kwSet = kw ? await kw.findOne({ site_id: siteId }, { sort: { version: -1 }, projection: { items: 1, locations: 1 } }) : null;
  const bing_keywords = kwSet ? (kwSet.items || []).length : null;
  let ai = { engines: null, source: "default" };
  if (usePlan) ai = aiRouting({ plan: usePlan });
  else if (allPrompts != null) {
    // llm_runs.target_location: Google AI Overviews and AI Mode run only when the site has a search location
    // (keyword set location, business profile country or the last DataForSEO pull's location).
    let searchLocation = !!(kwSet?.locations || [])[0];
    if (!searchLocation) {
      const [bp, dfs] = await Promise.all([col("ve_business_profiles"), col("ve_dfs_snapshots")]);
      const prof = bp ? await bp.findOne({ site_id: siteId }, { sort: { version: -1 }, projection: { locations: 1 } }) : null;
      searchLocation = (prof?.locations || []).some((l) => l && typeof l === "object" && l.country)
        || !!(dfs && await dfs.findOne({ site_id: siteId, status: "ok", location_name: { $ne: null } }, { projection: { _id: 1 } }));
    }
    ai = aiRouting({ prompts: allPrompts, vpsEngines, searchLocation });
  }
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
  return { prompts, prompt_set_version: set?.version ?? null, ai_engines: ai.engines, ai_routes_source: ai.source,
    mention_targets, bing_keywords, claude_cycle_usd, claude_month };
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
  const cad = await siteCadence(col, site, s);
  const allowance = allowanceOf(cad.cadence).key;
  const paidAt = await lastPaidAt(col, site.site_id);
  const dataAt = paidAt || (await lastPaidAt(col, site.site_id, { orJob: true }));
  const nextAuto = nextAutoAt(await lastAnalyzeAt(col, site.site_id), now);
  const win = refreshWindow({ allowance, isAdmin, lastRefreshAt: s?.last_refresh_at, lastPaidAt: paidAt, nextAuto, now });
  const jc = await col("ve_jobs");
  const open = jc ? await jc.findOne({ type: "analyze", site_id: site.site_id, status: { $in: OPEN } }, { projection: { _id: 1, status: 1, payload: 1 } }) : null;
  // Client view (REF-05): the data date, whether a refresh is possible now and from when. Nothing else.
  const out = {
    data_from: iso(dataAt), next_auto_at: iso(win.next_auto_at), label: dataStampLabel(dataAt, now, nextAuto),
    can_refresh: win.allowed && !open, next_allowed_at: iso(win.next_allowed_at),
    blocked_reason: open ? "A data refresh or analysis is already running for this website." : win.reason,
    running: !!open,
  };
  if (isAdmin) {
    out.allowance = allowance;
    out.allowance_source = cad.source; // site | user | default
    out.site_override = cad.site_override;
    out.user_cadence = cad.user_cadence;
    out.user_email = cad.user_email;
    out.allowances = ALLOWANCES.map(({ key, label, days, help }) => ({ key, label, days, help }));
    out.last_refresh_at = iso(s?.last_refresh_at);
    out.last_refresh_role = s?.last_refresh_role || null;
    out.blocked_detail = open ? null : win.detail || null;
    // Until the engine re-pulls paid data for refresh jobs (follow up), a refresh reruns the crawl and checks on this month's cached paid data.
    out.engine_repull = deps.engineRepull === true;
    const inputs = await costInputs(col, site, now, { vpsEngines: deps.vpsEngines || DEFAULT_VPS_ENGINES });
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
// The per website override (REF-05). allowance: a cadence, or null / "user" to use the linked user's setting again.
export async function setAllowance(col, { site, allowance, by, now = new Date() }) {
  const clear = allowance == null || allowance === "" || allowance === "user";
  if (!clear && !ALLOWANCES.some((a) => a.key === allowance)) return { error: "Choose Use the user's setting, Monthly, Every 2 weeks, Weekly or Daily." };
  await ensureRefreshIndexes(col);
  const sc = await col(SETTINGS);
  const ac = await col(AUDIT);
  if (!sc || !ac) return { error: "DB unavailable" };
  const override = clear ? null : allowance;
  const before = await sc.findOneAndUpdate(
    { site_id: site.site_id },
    // allowance (legacy field) mirrors the override for older readers; DEFAULT when cleared.
    { $set: { allowance_override: override, allowance: override || DEFAULT_ALLOWANCE, host: bare(site.host), allowance_updated_by: by, allowance_updated_at: now }, $setOnInsert: { site_id: site.site_id } },
    { upsert: true, returnDocument: "before" },
  );
  const prevDoc = docOf(before);
  const prev = prevDoc ? (siteOverrideOf(prevDoc) || DEFAULT_ALLOWANCE) : DEFAULT_ALLOWANCE;
  await ac.insertOne({ site_id: site.site_id, host: bare(site.host), event: "allowance_changed", at: now, by, role: "admin", from: prev, to: override || "user" });
  return { ok: true, allowance: override, previous: prev };
}

// Admin "Run analysis now" (REF-06): an admin_manual pull and an audit record, then the job.
export async function adminAnalyze(col, deps, { site, by, location_name = null, now = new Date() }) {
  const ac = await col(AUDIT);
  const { pull_id, payload } = await openPluginPull(col, { site, trigger: "admin_manual", by, now });
  const r = await deps.enqueue(site, { by, reason: "manual", location_name, payload });
  await settlePluginPull(col, pull_id, r, { refresh: true });
  if (ac && r?.ok && !r.already) await ac.insertOne({ site_id: site.site_id, host: bare(site.host), event: "admin_analyze_queued", at: now, by, role: "admin", job_id: r.job_id, pull_id });
  return r;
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
  // error: what the caller shows. A client gets extra.client (no cadence, no amounts) when given; the audit keeps
  // the full wording.
  const refuse = async (status, error, extra = {}) => {
    // One refusal record per person and reason a minute, so repeated presses cannot flood the audit log.
    const seen = await ac.findOne({ site_id: site.site_id, by, event: "refresh_refused", refused: error, at: { $gte: new Date(now.getTime() - 60000) } }, { projection: { _id: 1 } });
    if (!seen) await audit({ event: "refresh_refused", refused: error, ...(extra.estimate ? { estimate: extra.estimate } : {}), ...(extra.skipped ? { skipped: extra.skipped } : {}), next_allowed_at: extra.next_allowed_at || null });
    const shown = !isAdmin && extra.client ? extra.client : error;
    return { error: shown, status, next_allowed_at: iso(extra.next_allowed_at), skipped: extra.skipped || [] };
  };

  if (await jc.findOne({ type: "analyze", site_id: site.site_id, status: { $in: OPEN } }, { projection: { _id: 1 } })) {
    return refuse(409, "A data refresh or analysis is already running for this website. It updates this page when it finishes.");
  }
  const s = await sc.findOne({ site_id: site.site_id });
  const allowance = allowanceOf((await siteCadence(col, site, s)).cadence);
  const paidAt = await lastPaidAt(col, site.site_id);
  const nextAuto = allowance.days ? null : nextAutoAt(await lastAnalyzeAt(col, site.site_id), now);
  const win = refreshWindow({ allowance: allowance.key, isAdmin, lastRefreshAt: s?.last_refresh_at, lastPaidAt: paidAt, nextAuto, now });
  if (!win.allowed) return refuse(429, win.detail || win.reason, { next_allowed_at: win.next_allowed_at, client: win.reason });

  // Client credits (2026-12-15): allowance window, then a credit hold, then the internal caps, then the queue.
  // The hold stays open on the queued job (payload.credit_hold_id); the engine settles it when the job finishes
  // and releases it when the job fails (engine/dfve/credits.py). Any refusal below gives it back.
  let credit = { ok: true, hold_id: null };
  if (deps.reserveCredits) {
    credit = await deps.reserveCredits(site, { isAdmin: !!isAdmin, by });
    if (!credit.ok) return refuse(402, credit.error, { client: credit.error, credits: credit.code });
  }
  const giveBack = (reason) => (credit.hold_id && deps.releaseCredits ? deps.releaseCredits(credit.hold_id, reason) : null);

  const inputs = await costInputs(col, site, now, { vpsEngines: deps.vpsEngines || DEFAULT_VPS_ENGINES });
  const est = estimateCosts(inputs).refresh;
  const estimate = { total: est.total, dataforseo: est.dataforseo, anthropic: est.anthropic, incomplete: est.incomplete };
  const cap = capCheck(est, await budgetsFor(deps, site.host), { host, now, showGlobal: !!isAdmin });
  if (!cap.ok) { await giveBack("cost limit"); return refuse(402, cap.message, { estimate, skipped: cap.skipped, client: CLIENT_UNAVAILABLE }); }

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
    if (e?.code === 11000) { await giveBack("lost race"); return refuse(429, "Another refresh was started for this website a moment ago."); }
    await giveBack("claim error"); throw e;
  }
  const mine = { site_id: site.site_id, refresh_lock_until: lockUntil };
  const restore = () => sc.updateOne(mine, before
    ? { $set: { last_refresh_at: before.last_refresh_at ?? null, last_refresh_by: before.last_refresh_by ?? null, last_refresh_role: before.last_refresh_role ?? null, refresh_lock_until: null } }
    : { $set: { last_refresh_at: null, last_refresh_by: null, last_refresh_role: null, refresh_lock_until: null } });

  let r;
  // REF-06: the pull this refresh's spend is ledgered against (trigger refresh, or admin_manual for an admin).
  const pull = await openPluginPull(col, { site, trigger: isAdmin ? "admin_manual" : "refresh", by, now });
  try {
    r = await deps.enqueue(site, {
      by, reason: `refresh by ${role}`, location_name,
      // repull (REF-01): the engine pulls the paid data again only when this is true (Vercel DFVE_REFRESH_REPULL=1)
      // and its own flag is on too; otherwise the refresh reruns on this month's cached paid data.
      payload: { refresh: true, refresh_role: role, reuse_prompt_set: true, prompt_set_version: inputs.prompt_set_version, estimate_usd: estimate,
        repull: deps.engineRepull === true, ...pull.payload, ...(credit.hold_id ? { credit_hold_id: credit.hold_id } : {}) },
    });
  } catch (e) { await restore(); await giveBack("enqueue error"); await settlePluginPull(col, pull.pull_id, null); throw e; }
  await settlePluginPull(col, pull.pull_id, r, { refresh: true });
  if (!r?.ok || r.already) {
    await restore();
    await giveBack(r?.already ? "already running" : "not queued");
    return refuse(r?.already ? 409 : 503, r?.already ? "A data refresh or analysis is already running for this website." : r?.error || "The refresh could not be queued.");
  }
  await sc.updateOne(mine, { $set: { last_refresh_job_id: r.job_id, refresh_lock_until: null } });
  if (credit.hold_id && deps.attachCreditJob) await deps.attachCreditJob(credit.hold_id, r.job_id);
  const next = isAdmin ? null : (allowance.days ? new Date(now.getTime() + allowance.days * DAY) : nextMonthStart(now));
  await audit({ event: "refresh_queued", job_id: r.job_id, estimate, next_allowed_at: next, pull_id: pull.pull_id });
  return { ok: true, job_id: r.job_id, next_allowed_at: iso(next), estimate, pull_id: pull.pull_id };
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
