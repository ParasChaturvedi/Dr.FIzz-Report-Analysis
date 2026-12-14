# REF-05 + REF-06 audit and build plan (2026-12-11)

## Design

BUILD PLAN: REF-05 (per-user refresh permission) + REF-06 (admin-only real-cost ledger) as one change set
(Read-only planning. No edits, DB writes or deploys were made. I spot-checked the audit's key claims against code at HEAD f3e09f2.)

== 0. CORRECTIONS TO THE AUDIT AND NEW RISKS FOUND WHILE CHECKING ==
- The engine already prices Claude cache write/read tokens, long-context tiers and web search (`engine/dfve/paid_cache.py` claude_usd ~l.234-245).
  - Only the app's `src/lib/claude/client.js` (l.137-140 create, l.231-234 stream) and `src/lib/cache/usage.js` claudeCostUSD (l.47) ignore cache tokens and web search.
  - The app's price table (`usage.js` l.38-44) has no claude-opus-5-5 / haiku-5-5. Unknown models fall back to Sonnet pricing, so they are wrong today.
- There are only 3 Anthropic call sites in total:
  - `src/lib/claude/client.js:129`
  - `src/lib/claude/client.js:200`
  - `src/lib/seo/geo/collector.js:635` (askClaudeAPI, with web_search; its usage is thrown away)
  - Every engine Claude call goes through `paid_cache.claude_create` (paid_cache.py ~l.294).
- Thread-context leak (NEW). The engine runs paid work inside ThreadPoolExecutor:
  - `llm_runs.py:806`, inside `one()` → save_run
  - `vps_runs.py:399`
  - `crawl.py:917/947`
  - Python contextvars are NOT inherited by pool threads. Any Claude call made inside those threads (e.g. brand extraction, llm_runs.py:449, if reached via save_run) hits `_ctx.get() is None` and returns early at paid_cache.py:252. That spend is silently unledgered and escapes the caps.
  - The new helper must propagate context explicitly (`contextvars.copy_context().run` per submitted task). A test must cover this.
- The engine's db.py docstring says "the engine writes only ve_* collections; it reads plugin_sites and plugin_inventory". So the new collections are named `ve_cost_events` / `ve_cost_pulls`.
  - The engine has no read access to `users` today.
  - Plan: the app stamps user_id/email into the job payload. For engine-scheduled jobs, the engine reads plugin_sites.linked_user_id plus a narrow read of users {_id,email}. That is a docstring/convention change, flagged.
- The app has no test runner (package.json has only dev/build/start/lint). App tests follow the existing `scripts/test-*.mjs` pattern (e.g. test-refresh-policy.mjs, test-claude-budget.mjs). Engine tests are pytest in `engine/tests/`.

== 1. DATA MODEL (new, additive) ==

1a. `ve_cost_events`: the single ledger. One doc per paid HTTP call (per DFS task, per Anthropic message, per Moz request, etc.).
- `_id`
- `pull_id` (str, required; see 1b)
- `product`: "plugin" | "report"
- `trigger`: first_pull | refresh | scheduled | rerun | admin_manual | system
  - admin_manual and system are additions to the owner's 4, see Decision D6.
- `user_id` (str|null), `user_email` (email at time of call, null if none)
- `site_id` (plugin site id | null), `host` (bare)
- `report_id` (report cache key / report doc id | null), `refresh_id` (refresh analyze job id | null), `job_id` (engine job or geo_runs id | null)
- `part`: catalogue id, e.g. ranked_keywords, keyword_ideas, keyword_overview, llm_mentions, ai_answers_chatgpt, ai_answers_aio, bing_ranks, claude_copy, claude_prompt_set, claude_narrative, claude_brand_extract, claude_geo_answer, report_keywords_for_site, report_subtopics, report_serp_top3, report_backlinks, report_domain_rank, report_competitors_domain, report_ranked_kw, report_gmb_info, report_gmb_maps, report_gmb_reviews, report_gmb_qa, report_gmb_directories, report_keyword_gap_*, report_indexed_count, report_onpage, moz_url_metrics, moz_linking_domains, psi, apyhub_extract, rapidapi_audit, claude_report_analysis, claude_gmb_sentiment, …
  - The full list lives in one JSON (see WP0).
- `provider`: dataforseo | anthropic | moz | google_psi | apyhub | rapidapi | proxy
- `endpoint`
- `units`: {keywords, targets, limit, rows, items_returned, tokens:{input,output,cache_write,cache_read}, web_search_requests, bytes}
- `provider_request_id`: DFS tasks[0].id, or the Anthropic msg.id
- `real_cost_usd`: number | null
- `cost_source`, one of:
  - provider_reported (DFS json.cost)
  - token_usage_x_price (Anthropic)
  - units_x_contract_rate (Moz rows, ApyHub atoms)
  - bytes_x_rate (proxy)
  - free (PSI)
  - unmetered (no number obtainable: cost null, shown as "unknown")
- `exact`: bool. True only for provider_reported, token_usage_x_price and free.
- `price_ref`: rate-card version id, for token/unit pricing
- `ok`, `http_status`, `error` (short code, no secrets)
- `at`: UTC Date
- `backfilled`: bool

Indexes:
- {pull_id:1, at:1}
- {user_id:1, at:-1}
- {site_id:1, at:-1}
- {host:1, provider:1, at:-1}: this one replaces the ve_cost_ledger cap index
- {product:1, at:-1}
- unique partial {provider:1, provider_request_id:1} where provider_request_id exists, for retry de-duplication

1b. `ve_cost_pulls`: one doc per first pull, refresh, scheduled cycle or rerun (the "group").
- `_id` = pull_id (uuid string)
- `product`, `trigger`, `user_id`, `user_email`, `site_id`, `host`
- `report_id`, `refresh_id`, `job_ids[]`
- `started_at`, `last_event_at`, `closed_at`, `status` (open | closed)
- `total_usd`, `unknown_cost_events` (count of null-cost events), `inexact_usd`
- `by_provider` {p:{usd,calls}}, `by_part` {part:{usd,calls,exact}}
- `cached_parts[]`: parts served from cache at $0. These are markers, not events, to avoid bloat.
- Totals are kept with `$inc` in the same helper call that inserts the event. The pull doc is upserted if missing, which makes it concurrency-safe.

Indexes:
- {user_id:1, started_at:-1}
- {site_id:1, started_at:-1}
- {host:1, product:1, started_at:-1}
- {started_at:-1}
- {status:1, last_event_at:1}

1c. Refresh permission storage:
- `users.refresh_permission` = {cadence: daily|weekly|biweekly|monthly, set_by, set_at}
- Site override = `ve_refresh_settings.allowance_override` (existing per-site doc; the current `allowance` field is migrated into the override only when it differs from monthly)
- Report-tool refresh state: new `report_refresh_state` {host, user_id, last_refresh_at, last_pull_id, lock_until}, unique (host, user_id)
- Audit continues in `ve_refresh_audit`, with new events: permission_changed (per user) and report_refresh_*

Pull-id rules:
- Plugin first pull: the app creates the pull at enqueue (connect/key, siteVerify) and puts pull_id in the analyze job payload. analyze.py copies it into the geo job payload, next to refresh_job_id.
- Plugin refresh: requestRefresh creates the pull, with refresh_id = the analyze job id.
- Plugin scheduled: the engine uses a deterministic pull_id `sched:<site_id>:<YYYY-MM>` (IST month), so the monthly pull and the weekly AI passes 2/3 group under one monthly event.
- Admin manual analyze (actions route l.177): creates a pull with trigger admin_manual.
- Report tool:
  - The client calls a new POST /api/report/pull/start {host, refresh?: bool} at the start of onboarding (StepSlide2), and again at Step5Slide2 when a fresh run starts.
  - The server decides the trigger: first_pull if no closed report pull exists for (host,user); refresh if refresh=true and allowed; else rerun.
  - The client sends `x-df-pull` on every subsequent API call. The server validates pull.user_id === session user and status open (<3h).
  - Fallback when the header is missing: open-or-reuse the latest open pull for (user, host).
  - geo/ensure stamps pull_id/user onto geo_runs, so the VPS worker records against it later.
  - generate-analysis closes the pull.
- No context at all (CLI, scripts): trigger system, pull_id `sys:<host>:<date>`. It is recorded, never dropped.

== 2. SHARED HELPERS ==

JS: `src/lib/cost/` (new)
- `context.js`: AsyncLocalStorage `costScope`.
  - `withCostScope({pull_id, product, trigger, user_id, user_email, site_id, host, report_id, refresh_id, job_id, refresh:bool}, fn)`
  - `currentScope()`
- `events.js`:
  - `recordCostEvent({part, provider, endpoint, units, provider_request_id, real_cost_usd, cost_source, ok, http_status})`: insert, then $inc on the pull, using the current scope. Never throws. If there is no scope, it records with trigger system.
  - `markCached(part)`
  - `openPull(...)`, `closePull(id)`
  - `ensureCostIndexes()`
- `dfs.js`: `dfsPost(endpoint, tasks, {part, units})`. One fetch to api.dataforseo.com/v3. It reads `json.cost` (top-level, the sum over tasks) and records one event per task, using tasks[i].cost and tasks[i].id. It returns the parsed json unchanged so callers keep their parsing.
  - No-JSON or HTTP failure → event with real_cost_usd null and cost_source unmetered (never a guessed number).
- `anthropic.js`: `recordClaudeUsage(msg, model, part)` → tokens (input, output, cache_creation, cache_read, server_tool_use.web_search_requests) × the shared rate card → token_usage_x_price, with units.tokens stored so the event can be re-priced later.
- `prices.js`: loads the shared rate card JSON.
- `ist.js`: formatIST(date) and the IST month key. Mongo uses $dateTrunc with timezone "Asia/Kolkata".
- `allowance.js` (src/lib/refresh/allowance.js):
  - `effectiveCadence({user, siteOverride})` = siteOverride ?? user.refresh_permission?.cadence ?? "monthly"
  - `nextAllowedAt(dataDate, cadence)`: daily +1d, weekly +7d, biweekly +14d, monthly +1 calendar month
  - `resolveUserForSite(site)`: linked_user_id → user. If unlinked → null, and the default monthly applies.
- `auth/requireUser.js` (src/lib/auth/requireUser.js): `requireUser(req)` → {user, sessionId} or a 401 Response; `requireAdmin(req)` → rank ≥ 1 via adminUsers.rankOf, else 403.

Python: `engine/dfve/cost_events.py` (new)
- Context, mirroring the JS helper:
  - `cost_scope(...)` contextvar context manager
  - `run_in_scope(fn)`: wraps for ThreadPoolExecutor using copy_context
- Recording:
  - `record_event(...)`: insert, $inc on the pull, never raises
  - `mark_cached(part)`
- Pull lifecycle:
  - `pull_for_job(job)`: resolve the pull_id from the payload, or the deterministic sched id
  - `open_pull(...)`, `close_pull(...)`
- Sharing with JS:
  - The rate card is the same JSON file as JS: `engine/dfve/prices/anthropic.json` plus `engine/dfve/prices/units.json` (Moz $/row, ApyHub $/atom, proxy $/GB from the contract, each with a version id).
  - JS imports it from the repo path. Vercel builds the whole repo; verify the engine/ dir is not excluded by .vercelignore.
  - `engine/dfve/prices/parts.json`: the part catalogue (id → label) used by both sides.
- Coexistence with the old `paid_cache.py` price table (l.42-50): either replaced by a loader of the JSON, or kept as the single source that writes the JSON. Pick one; do not keep two tables.

== 3. WHERE A NUMBER CANNOT BE EXACT (flagged, shown as such in the UI with an "approx"/"unknown" badge) ==
- Anthropic: Anthropic returns no per-call $ figure.
  - Exact method: provider-reported usage tokens (all four token classes plus web_search_requests) × the published rate card for that model and tier. This is exact provided the card is current.
  - Wrong-number risks: pricing-tier/priority/batch discounts, long-context premium, data-residency multipliers, and stale cards.
  - Mitigation: a monthly reconciliation script against the Anthropic Admin Usage & Cost API (org-level daily totals, not per call). It needs an admin API key that the owner must create.
  - Unknown model → event with real_cost_usd null and cost_source unmetered, plus a warning. Today's behaviour (Opus price in the engine, Sonnet price in the app) is replaced.
- DataForSEO: exact (json.cost / tasks[].cost).
  - on_page task_post: the cost is on the POST. The summary/pages GETs (dataforseo.js:983/1008/1471) return cost 0: record them as free events or skip.
  - Optional daily reconciliation against DFS appendix/user_data spend (field names to verify).
- Moz v2 (moz/client.js:67/97): no cost or credits in the response; it is a subscription with a row quota.
  - Best available: rows consumed (1 per url_metrics target, N returned rows for linking_root_domains) × the contract $/row → units_x_contract_rate, exact:false.
  - Optional reconcile: Moz usage_data endpoint (verify it exists for the account).
- ApyHub: per-call atoms by plan, not returned per call (verify response headers) → units_x_contract_rate, exact:false. APYHUB_API_KEY presence in prod is unknown.
- RapidAPI audit (seo/route.js:432): flat subscription, no marginal cost → event with cost null and source unmetered, plus units.calls=1.
- PSI: free → free events at $0, so the part shows in the list.
- VPS browser engines: no API fee. Residential proxy (DataImpulse) is billed per GB, and bytes per run are not measured today.
  - Option: meter request+response sizes in collector.js via Playwright response events → bytes_x_rate, exact:false.
  - Truly exact only if DataImpulse per-sub-user stats are used (verify).
  - Until then the event is unmetered.
- Historic `usage_log` (estimates) and `geo_runs.actual_cost_usd` (APPROX_COST, worker.js:43):
  - Not migrated into totals.
  - Shown only behind a "legacy estimates" toggle, never mixed with real costs.

== 4. WORK PACKAGES (no two packages edit the same file) ==
WP0 must merge first. WP1-WP8 can then proceed in parallel, because each only imports WP0's APIs.

WP0: Foundation (new files only, plus one index file)
- NEW:
  - src/lib/cost/context.js, events.js, dfs.js, anthropic.js, prices.js, ist.js
  - src/lib/refresh/allowance.js
  - src/lib/auth/requireUser.js
  - engine/dfve/cost_events.py
  - engine/dfve/prices/anthropic.json, units.json, parts.json
  - scripts/test-cost-events.mjs, scripts/test-allowance.mjs
  - engine/tests/test_cost_events.py
- EDIT: engine/dfve/db.py ensure_indexes: add ve_cost_events/ve_cost_pulls indexes, and update the docstring re a read of users {email}.
- Tests:
  - event shape
  - $inc totals under concurrent inserts
  - dedupe on provider_request_id
  - null-cost unmetered path
  - scope propagation through Promise.all (JS) and ThreadPoolExecutor via run_in_scope (Py)
  - rate card: cache_write/read/web_search pricing equals the paid_cache.claude_usd outputs for the same usage (parity test)
  - nextAllowedAt for all 4 cadences, including month-end (Jan 31 + 1 month)
  - effectiveCadence precedence: override > user > default

WP1: Engine ledger + attribution (Python)
- `engine/dfve/budget.py`:
  - record() keeps writing ve_cost_ledger (phase 1 dual-write) AND calls cost_events.record_event.
  - Phase 3 switches get_budget/get_global_budget (l.38-59) to aggregate ve_cost_events (provider, host, IST/UTC month, real_cost_usd).
- `engine/dfve/dataforseo.py:34`: pass the endpoint→part map, units (keywords count, limit, target) and t["id"] as provider_request_id; record null cost when there is no JSON (today it raises before recording, l.31-32).
- `engine/dfve/paid_cache.py`:
  - record_claude (l.246-258): store tokens + msg.id + part.
  - The no-context path records with trigger system instead of returning early (l.252-253).
  - Price table → JSON loader.
- `engine/dfve/worker.py:154`: wrap each job in cost_scope(pull_for_job(job)). Stamp user from payload, else from plugin_sites.linked_user_id.
- Wrap the pool tasks with run_in_scope:
  - `engine/dfve/llm_runs.py:806` (pool.map), and label the country-less retry at :387 as part ai_answers_* with units.retry=true
  - `engine/dfve/vps_runs.py:399` (pool.map)
  - `engine/dfve/crawl.py:917/947` (defensive)
- `engine/dfve/vps_runs.py:297`: read the Claude usage that geo-run-one now emits (WP2) and record it as part claude_geo_answer, token_usage_x_price.
- `engine/dfve/shortlist.py:346-347`: keep the summed cost in update_data.
- `engine/dfve/analyze.py`:
  - l.247-262 and l.701-712: copy payload.pull_id into the geo job.
  - When the geo job is already running (l.707-712), attach the refresh pull_id to the running job instead of losing it.
  - REMOVE dollar amounts from result.notes (l.258-259). Keep `refresh.estimate` / `dataforseo.cost_usd` in an admin-only `result.internal` sub-object.
- `engine/dfve/refresh.py:174-188`: produce two messages, a client-safe one (no $) and an admin one.
- `engine/dfve/geo.py:68-75`: propagate pull_id.
- `engine/dfve/measure.py` / `narrative.py`: nothing beyond the scope, which comes via worker.
- Cache-hit markers: `paid_cache.get_or_fetch` calls cost_events.mark_cached(part) on a hit.
- Tests:
  - engine/tests/test_cost_ledger_engine.py: DFS row = response cost and task id
  - Claude row includes cache tokens; no-context rows are not dropped; pool-thread Claude call is recorded (regression for the leak)
  - scheduled pull id is deterministic per IST month
  - refresh pull totals = sum of events across the analyze and geo jobs
  - notes contain no "$"
  - update test_refresh_ref.py and test_claude_cost.py expectations

WP2: VPS GEO Node side
- `src/lib/seo/geo/collector.js` askClaudeAPI (l.617-660): return usage + msg.id + model.
- `scripts/geo-run-one.mjs`: include `usage`, `model` and `request_id` in its JSON output. This lets the engine (WP1) record the cost; the Node script itself has no DB scope.
- `src/lib/seo/geo/worker.js` (report geo_runs path; APPROX_COST l.43, l.141, l.184):
  - Wrap run execution in withCostScope from the geo_runs doc fields (pull_id, user_id, host, trigger) that WP4's geo/ensure stamps.
  - Record Claude via recordClaudeUsage; record browser engines as free/unmetered proxy events.
  - Keep actual_cost_usd only as an internal number derived from the event sum, never APPROX_COST.
- Optional: proxy byte metering in collector `_runLocal` (l.695-826).
- Test: scripts/test-geo-cost.mjs with a mocked Anthropic client → usage propagated, event recorded, no APPROX_COST.

WP3: Report-tool provider libraries (src/lib only)
- `src/lib/seo/dataforseo.js`: replace raw fetches at l.225, 337, 513, 562, 644, 774, 948, 983, 1008, 1080, 1141, 1179, 1245, 1330, 1438, 1471 with cost/dfs.dfsPost and part ids.
  - Remove the bundle logUsage 0.18 estimate (l.892).
  - Move fetchDataForSeoBacklinkStats (l.1179, in-memory 30 min) and sub_topics (l.224, in-memory 24h) to data_cache 30d via getOrFetch, so they stop re-billing.
- `src/lib/seo/moz/client.js` l.67/97: record units_x_contract_rate events. Mark cached on getCached hits (l.123-140).
- `src/lib/seo/psi.js:59`: free event; mark cached.
- `src/lib/seo/apyhub.js:34`: event + add a 30d cache.
- `src/lib/claude/client.js` l.129-140 and l.200-234:
  - recordClaudeUsage (all token classes, msg.id).
  - Keep logUsage for one release (dual-write), then drop it.
- `src/lib/cache/usage.js`: mark API_COST_USD/claudeCostUSD deprecated. Not used for the new ledger; kept for the legacy view.
- `src/lib/cache/mongo.js` getOrFetch / getCached (l.78, l.169), REF-05:
  - If currentScope().refresh === true and the kind is in the PAID_KINDS list → bypass the read and fetch fresh, then write.
  - On a hit → markCached(part).
  - TTL: 30 days. Decision D1 below covers the calendar-month question.
- Test: scripts/test-report-cost-libs.mjs with mocked fetch:
  - a DFS response with cost 0.0123 → event 0.0123 and the task id
  - two tasks → two events
  - Moz rows × rate flagged exact:false
  - a cached call → no event + a cached marker
  - scope.refresh bypasses the cache for paid kinds only
  - client.js charges cache_read at the read rate

WP4: Report-tool API routes: auth, pull scope, gating, payload stripping (src/app/api/** report-side only)
- NEW:
  - src/app/api/report/pull/start/route.js: requireUser; open the pull; decide the trigger; for refresh, check allowance and claim atomically on report_refresh_state (409 locked / 429 with next_allowed_at); return {pull_id, next_allowed_at, data_date}.
  - src/app/api/report/refresh-state/route.js: returns only {can_refresh, next_allowed_at, data_date}, never the cadence or any cost.
- EDIT (add `requireUser` + `withCostScope(fromHeader x-df-pull)` around the handler):
  - src/app/api/seo/route.js: also RapidAPI l.432-458 → event unmetered; the Claude FAQs get a cache
  - src/app/api/seo/website-crawl/route.js: l.40 → dfsPost; remove the logUsage estimate (l.1103)
  - src/app/api/seo/gmb/route.js:
    - dfsPost at l.42 → shared helper; calls at l.108/171/223/244/288; remove the estimate at l.620
    - Name-only competitors: cache key by name+location instead of domain "", so they stop re-billing
  - src/app/api/seo/keyword-gap/route.js: l.22 dfsPost → shared helper, calls at l.50/112/157/195/216/242; remove the 0.23 estimate (l.446)
  - src/app/api/seo/competitor-audit/route.js: forward the cookie and x-df-pull on internal fetches to website-crawl/gmb. Alternatively, call the libs directly rather than over HTTP.
  - src/app/api/seo/onpage-audit, strategic-plan, draft-scan route.js (add a 30d cache where paid)
  - src/app/api/seo/geo/ensure/route.js and geo/runs/queue/route.js: stamp pull_id/user/trigger onto geo_runs
  - src/app/api/competitors/**, src/app/api/keywords/**, src/app/api/onboarding/**, business-taxonomy, validate-inputs, geo/prompts/onboard routes
  - src/app/api/report/generate-analysis/route.js:
    - Close the pull at the end.
    - DELETE reportData.metrics.cost (l.1593-1600). The admin gets the cost from the ledger by report_id.
    - Record report_id = the report cache key (l.894-895) on the pull.
  - src/app/api/report/by-id/route.js and src/app/api/report/cached/route.js: requireUser; strip any metrics.cost already present in stored reports (read-time strip, non-destructive).
- Gating rule (report tool):
  - With no refresh, everything is served from cache ≤30d. Missing parts are fetched and attributed to the pull.
  - refresh=true is allowed only when now ≥ nextAllowedAt(data_date, effectiveCadence(user)).
  - data_date = the latest closed first_pull/refresh pull for (host) where fresh paid parts were fetched.
  - Admins bypass, with trigger admin_manual.
- Test: scripts/test-report-routes-auth.mjs:
  - every paid route returns 401 without a session
  - a pull_id belonging to another user → 403
  - refresh before next_allowed_at → 429 with the date only, no cadence text and no $
  - generate-analysis output has no metrics.cost

WP5: Plugin REF-05 server side
- `src/lib/plugin/refreshCore.js`:
  - refreshState (l.365), requestRefresh (l.421-491) and refreshWindow (l.196) use allowance.effectiveCadence(linked user, site override). setAllowance (l.401) becomes setSiteOverride.
  - requestRefresh opens the pull (trigger refresh, refresh_id = job id) and passes pull_id in the payload.
  - Blocked reasons (l.204, l.210) and capCheck messages (l.236-242) get a client variant: "Next refresh available on <date>" / "Refresh is temporarily unavailable". No cadence words and no $. The detailed variant goes to the audit and admin only.
  - The skipped[] usd is removed from client responses.
  - The copied estimate price table (l.28-43) stays for the cap pre-check only.
- `src/lib/plugin/refreshPolicy.js`: same resolver; dataStamp returns the data_date.
- `src/lib/plugin/budget.js` l.28-89: phase 3 switch to ve_cost_events.
- `src/lib/plugin/engineJobs.js` l.36-49 and l.74-85: for non-admin callers, send `result` minus refresh.estimate/parts, dataforseo.cost_usd and internal; notes filtered.
- `src/lib/plugin/dashboard.js` l.421 (engine.job) and l.479-498 (caps for admin only): apply the same sanitiser.
- `src/app/api/plugin/refresh/route.js` l.37: drop skipped[].usd and the cap message.
- `src/app/api/plugin-sites/actions/route.js`:
  - l.171-213: drop skipped/usd for clients.
  - The admin "analyze" (l.177) opens a pull with trigger admin_manual + writes ve_refresh_audit.
  - The refresh_allowance action becomes admin-only (site override).
- `src/app/api/plugin/dashboard/route.js` l.21 and `src/app/api/plugin-sites/[siteId]/route.js` l.55: keep stripping; add the result sanitiser.
- `src/app/api/plugin/connect/key/route.js` l.56 and `src/lib/plugin/siteVerify.js` l.345: open a first_pull pull; put pull_id + user_id/email into the analyze payload.
- Test: extend scripts/test-refresh-policy.mjs:
  - user weekly + no override → 7d; override daily wins; unlinked site → monthly
  - client payloads contain no allowance/cadence/usd keys (deep scan for "usd", "$", "allowance")
  - the admin analyze path writes an audit row and opens an admin_manual pull

WP6: Report-tool client UI
- `src/app/components/Step5Slide2.js` (~l.826-1600): call pull/start, then send the x-df-pull header on every fetch (one fetch wrapper).
- `StepSlide2.js` / `StepSlide3.js` / `StepSlide4.js` / `StepSlide5.js` / `StepSlideGeoPrompts.js`: same, starting the pull at onboarding.
- Report view (the live deck page / DeckReport.js host page): add a "Refresh data" button + "Data from <date> · next refresh <date>" from /api/report/refresh-state. No cadence label and no costs.
- `src/app/components/DoctorFizzReport.js` l.2146-2163: remove the "Internal · Report Cost" block.
- Test: manual run plus a DOM check via the existing report/preview harness: no cost text, and the button disables until next_allowed_at.

WP7: Plugin client UI cleanup
- `src/app/components/admin/SitesPanel.js`:
  - Remove `Refresh allowance: {label}` (l.3329).
  - RefreshDataButton (l.2978-3006): drive it from next_allowed_at only; remove the internal hint (l.2995-2999).
  - RunAnalysisCard (l.2265/2287): show the client-safe message.
  - JobLine (l.2253): render the filtered notes only.
  - The admin site view keeps an "Override for this site" dropdown (default "Use user's setting").
- Test: render check as a client and as an admin (admin sees the override; the client sees no cadence and no $).

WP8: Admin cost ledger + permission UI (admin-only, authz via requireAdmin)
- NEW API:
  - src/app/api/admin/costs/pulls/route.js: GET with filters user_id, site_id/host, product, trigger, month (IST), page.
    - Returns pulls with started_at IST, user, site, trigger, total_usd, unknown/inexact flags.
    - With ?id=, returns events grouped by part.
  - src/app/api/admin/costs/summary/route.js: per user / per site / per IST month totals, via aggregation on ve_cost_pulls with $dateTrunc timezone Asia/Kolkata.
  - src/app/api/admin/costs/export/route.js: CSV with one row per event (pull_id, IST datetime, user_email, host, trigger, part, provider, endpoint, units, real_cost_usd, cost_source, exact), streaming, admin-only.
  - src/app/api/admin/refresh-permission/route.js: POST {user_id, cadence}, requireAdmin, writes users.refresh_permission + ve_refresh_audit permission_changed.
- EDIT:
  - src/app/api/admin/costs/route.js: rewrite on ve_cost_events. Keep the old usage_log output under ?legacy=1, labelled "estimates".
  - src/app/api/admin/console/route.js: the users section (l.146) and user section (l.159) add refresh_permission + this-month cost per user.
- NEW UI: src/app/components/admin/CostsPanel.js
  - Filters: user, site, month, product, trigger.
  - Month total cards.
  - A table of pulls (date/time IST, user, site, trigger, total) with expandable rows: parts → events with cost and source badge, "unknown"/"approx" badges.
  - CSV export button; legacy-estimates toggle.
- EDIT UI: src/app/components/admin/AdminConsole.js
  - Add a "Costs" tab to the tabs at l.737/774-778.
  - Users list/detail: a "Refresh permission" dropdown (Daily/Weekly/Every 2 weeks/Monthly) and a per-user cost column (this month / all time).
- Never visible to clients: every route returns 403 for non-admins; the components render only inside the AdminConsole gate.
- Test: scripts/test-admin-costs.mjs:
  - non-admin 403 on all 5 routes
  - totals: sum(events) == pull.total_usd
  - IST boundary: an event at 2026-12-31T19:00Z belongs to the Jan IST month
  - CSV header and escaping
  - the permission change audit row

== 5. MIGRATION (all additive, none destructive) ==
1. Create the indexes (WP0 ensure_indexes plus the JS ensureCostIndexes).
2. Backfill script `scripts/backfill-cost-events.mjs` (dry-run default, `--confirm-db` like backfill_scores). It copies ve_cost_ledger rows → ve_cost_events:
   - backfilled:true, trigger derived by joining job_id → ve_jobs.reason (first / weekly / manual / refresh payload), else "unknown"
   - user from plugin_sites.linked_user_id
   - cost_source provider_reported (dataforseo) or token_usage_x_price (anthropic)
   - It builds the pull docs from the job groups.
   - ve_cost_ledger is left untouched.
3. usage_log is NOT backfilled; it is viewable only as legacy estimates.
4. ve_refresh_settings: copy allowance → allowance_override only where ≠ monthly. Keep the old field until the cutover is verified.
5. users.refresh_permission unset = monthly (no write needed).
6. Stored reports carrying metrics.cost: strip at read time (WP4). An optional later $unset needs owner approval.

== 6. ROLLOUT ORDER ==
1. WP0 merged, then deploy indexes.
2. WP1 + WP2 to the VPS: dual-write, readers unchanged. Verify for 48h on one test site (drfizz_paritytest) that ve_cost_events sums equal ve_cost_ledger sums.
3. WP3 + WP4 + WP6 together. Session enforcement on the report routes breaks unauthenticated callers, so the client header plumbing must ship in the same deploy. Verify a full report run creates one pull with all parts.
4. WP5 + WP7 together (client message changes need both sides).
5. WP8 admin UI.
6. Phase-3 cutover: budget.py/budget.js/refreshCore.js:309-318/llm_runs.py:203-219,490-500 read ve_cost_events. Stop writing ve_cost_ledger one release later. Stop logUsage from client.js.
7. Run the backfill (owner-approved, --confirm-db).
8. Monthly reconciliation scripts (Anthropic Admin API, DFS user_data), report only.

== 7. OWNER DECISIONS NEEDED ==
- D1: What "cached 1 month" means.
  - Today the plugin re-pulls per calendar month (paid_cache.py) and the report tool caches a rolling 30 days.
  - Recommend: report = rolling 30d from the data date; plugin keeps the calendar-month scheduled cycle (anchored to the IST month), and next_allowed = data_date + cadence for both. Alternatively, convert the plugin to rolling as well, which is a bigger engine change.
- D2: Report reruns with changed inputs (new competitors, keyword or country) miss the cache, so the input-dependent parts (keyword-gap, competitor GMB/audits, Claude analysis) are paid. Should those be blocked unless a refresh is allowed, or allowed and simply ledgered as "rerun"?
- D3: "Refresh covers ALL paid data". Today a refresh reuses the prompt set and Claude copy and needs both DFVE_REFRESH_REPULL flags. Should a refresh also regenerate the Claude copy and keyword ideas/overview? The prompt set is reused for comparability.
- D4: Plugin AI answer passes 2 and 3 run weekly (3 runs/month), which conflicts with a strict 1-month cache. The plan groups them under the monthly scheduled pull; confirm they should continue.
- D5: Whether a refresh in the report tool and a refresh in the plugin for the same host share one allowance window. The plan keeps them separate, with the same cadence.
- D6: Two triggers beyond the owner's four: admin_manual and system (no-context CLI/scripts).
- D7: Sites with no linked user. The plan applies monthly and records user null. Alternative: attribute to the plugin key's admin user.
- D8: Proxy GB cost and Moz/ApyHub per-row cost are not provider-reported per call. They are shown as "approx" (bytes/rows × contract rate) or "unknown" until a per-call meter exists. The owner must supply the contract rates for units.json.
- D9: Anthropic exactness = usage tokens × published price. The owner must create an Anthropic Admin API key for monthly invoice reconciliation, otherwise it is unreconciled.

Key files for reference:
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/budget.py
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/dataforseo.py
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/paid_cache.py
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/worker.py
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/llm_runs.py
- /Users/paraschaturvedi/dev/drfizz/engine/dfve/vps_runs.py
- /Users/paraschaturvedi/dev/drfizz/src/lib/claude/client.js
- /Users/paraschaturvedi/dev/drfizz/src/lib/cache/usage.js
- /Users/paraschaturvedi/dev/drfizz/src/lib/seo/dataforseo.js
- /Users/paraschaturvedi/dev/drfizz/src/lib/seo/geo/collector.js
- /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/refreshCore.js
- /Users/paraschaturvedi/dev/drfizz/src/app/api/admin/costs/route.js
- /Users/paraschaturvedi/dev/drfizz/src/app/components/admin/AdminConsole.js
- /Users/paraschaturvedi/dev/drfizz/src/app/components/admin/SitesPanel.js

## Audit parts

## Plugin and Visibility Engine paid-call and cost-ledger audit (read only, code only)

I made no edits, no DB writes and no deploy. My one read-only query against prod Mongo was blocked by the permission classifier, so everything below comes from reading the code. I did not confirm live row shapes or counts.

### 1. Every paid call on the plugin/engine side

All DataForSEO calls go through `engine/dfve/dataforseo.py:21-42 post()`. It does `budget.reserve(estimate)`, then the HTTP call, then **`budget.record(host, site_id, float(data["cost"]), endpoint, job_id)` at :34**. The amount is the response's own `cost`, i.e. the **real cost reported by the provider**. It is recorded even when the task errors, and it is written before the status check. There is one task per POST, so each ledger row is one task. All Claude calls go through `paid_cache.py:294 claude_create()`, which calls `record_claude` (:246-258).

| Part | Provider / endpoint written to ledger `endpoint` | Call site file:line | Cost in ledger | Also stored per item | Cached |
|---|---|---|---|---|---|
| Ranked keywords (first pull, monthly, refresh re-pull) | DFS `dataforseo_labs/google/ranked_keywords/live` | analyze.py:314 → dataforseo.py:45-66 | REAL (`cost`) | `ve_dfs_snapshots.cost_usd` (analyze.py:316) | monthly per input hash (analyze.py:286-306) |
| Keyword ideas | DFS `dataforseo_labs/google/keyword_ideas/live` | shortlist.py:265 → dataforseo.py:107 | REAL | `ve_paid_cache.cost_usd` kind `dfs_keyword_ideas` (shortlist.py:270-273) | monthly |
| Keyword overview (batched, up to 700 keywords per call) | DFS `dataforseo_labs/google/keyword_overview/live` | shortlist.py:340 → dataforseo.py:88-104 | REAL, one row per batch | `ve_paid_cache` `dfs_keyword_overview`. The summed cost is lost when `update_data` runs (shortlist.py:346-347 does not update `cost_usd`) | monthly |
| LLM mentions (per brand/competitor target, max 8) | DFS `ai_optimization/llm_mentions/target_metrics/live` | llm_mentions.py:152 → dataforseo.py:125 | REAL | `ve_llm_mentions.cost` (llm_mentions.py:162) | monthly per target |
| AI answers: ChatGPT, Claude, Gemini, Perplexity | DFS `ai_optimization/{chat_gpt,claude,gemini,perplexity}/llm_responses/live` | llm_runs.py:379. Retry without country at :387 pays a 2nd time, and both calls are ledgered | REAL | `ve_platform_runs.cost_usd` (llm_runs.py:406, 877) | 3 runs/month plan |
| AI answers: Google AIO and AI Mode | DFS `serp/google/organic/live/advanced`, `serp/google/ai_mode/live/advanced` | llm_runs.py:316 | REAL | `ve_platform_runs.cost_usd` (:336) | same |
| Bing ranks (max 20 keywords) | DFS `serp/bing/organic/live/regular` | bing_ranks.py:109 (inside paid_cache.get_or_fetch :113) | REAL | `ve_bing_ranks.cost_usd` (:130), `ve_paid_cache` `bing_serp` | monthly |
| Backlinks | none: the plugin engine makes **no** DataForSEO backlinks call (grep found nothing) | n/a | n/a | n/a | n/a |
| Claude copy (suggested text, write + review) | Anthropic, endpoint `"{model}:copy"` (default claude-opus-5-5) | copywriter.py:608, from analyze.py:150-166 | COMPUTED: provider usage tokens × hard-coded price table (paid_cache.py:42-50, 234-245). No provider $ figure | `ve_paid_cache` `claude_copy` / `claude_copy_run` with **`cost_usd` = None** | monthly |
| Claude brand extraction | `"{EXTRACT_MODEL}:brand_extraction"` (haiku-5-5) | llm_runs.py:449 | COMPUTED, same as above | none | n/a |
| Claude prompt set | `"{COPY_MODEL}:prompt_set"` | shortlist.py:511 | COMPUTED | `ve_paid_cache` `claude_prompt_set`, no cost | monthly |
| Claude weekly narrative | `"{COPY_MODEL}:narrative"` | narrative.py:174, from measure.py:289-291 | COMPUTED | none | n/a |
| **Claude on VPS collector** (when `DFVE_VPS_CLAUDE=1` or `claude` is listed in `DFVE_VPS_ENGINES`) | Anthropic SDK called directly | src/lib/seo/geo/collector.js:617 `askClaudeAPI`. `resp.usage` is thrown away; vps_runs.py:297 sets `cost_usd: None` | **NOT RECORDED anywhere**: not in the ledger, not in `usage_log`, and not counted against the Claude caps | none | n/a |
| VPS browser engines (AIO, Gemini, ChatGPT/Perplexity via proxy) | none (no API fee; only proxy bandwidth when the proxy is on) | vps_runs.py → scripts/geo-run-one.mjs → collector.js `_runLocal` :695-826 | $0, nothing written | `ve_platform_runs.proxy` = `residential` or `none`, **no bytes** | n/a |
| Copilot / UI spot checks (VPS) | none | ui_check.py:119, 312 (`cost_usd: None`) | nothing | `proxy` field only | monthly |
| Google ranks (own VPS rank checker) | none | ranks.py:106 | nothing | n/a | weekly |
| Free sources: GSC/GA4/GTM, Bing Webmaster, Clarity, crawl | none | google_pull.py:35, clarity_pull.py:27, crawl.py | nothing (correct: they are free) | n/a | n/a |

### 2. What the ledger records today (`ve_cost_ledger`)

- **Writer:** `budget.py:82-89`. A row is skipped when `usd <= 0`.
- **Fields:** `{host (bare), site_id, provider ("dataforseo" | "anthropic"), usd, endpoint, job_id (str), at (UTC datetime)}`.
- **Index:** only `(host, provider, at)` (db.py:33). There is no index on `site_id` or `job_id`.
- **Granularity:** one row per HTTP call. That is per task for DataForSEO, and per message for Claude.
- **Readers:**
  - budget caps: `budget.py:38-59`, `src/lib/plugin/budget.js:28-89`
  - `refreshCore.js:309-318` (Claude cycle estimate)
  - `llm_runs.py:203-219, 490-500` (cost ratio)
- **Admin UI:** there is no line-item admin view of the ledger. The admin only sees month totals and caps (`dashboard.js:479-498`). Clients don't get these: they are stripped in `api/plugin/dashboard/route.js:21` and `plugin-sites/[siteId]/route.js:55`.

**Not stored on a ledger row:**
- **user:** no `user_id` or email.
- **trigger:** nothing says first pull, refresh or automatic.
- **refresh id.**
- **units:** keyword count, prompt id, engine, target.
- **DataForSEO task id** (`t["id"]`), which is needed to reconcile against DataForSEO billing.
- **Claude token counts:** only `usd` is kept, so a row cannot be re-priced later.
- **cache hits:** these write nothing, so "served from cache, $0" is not visible in the ledger.

**Claude "real cost" is an estimate in disguise.** It is exact provider-reported token usage times list prices hard-coded in `paid_cache.py:42-50`. A model missing from the table is charged at the Opus price, and web search is priced at $0.01 each. It is not reconciled with an Anthropic invoice.

**Claude calls with no job context are never ledgered.** `record_claude` returns early when there is no `claude_context` (paid_cache.py:252-253). Worker jobs are always wrapped (worker.py:154), but ad-hoc CLI or script runs are not.

### 3. How the first pull and refreshes record cost

**First pull.** It is queued as an `analyze` job with `reason: "first"` from three places:
- `api/plugin/connect/key/route.js:56`, with `requested_by: "plugin_connect"`
- `siteVerify.js:345`, with `requested_by: "app:<email>"`
- the engine scheduler (`worker.py:62-66`), with `requested_by: "engine"`

The analyze job then queues a `geo` job with `reason: "after analyze <id>"` (analyze.py:704-705). The geo job's payload has no "first" marker. Ledger rows carry that job's `job_id`. So "first pull cost" can only be found by joining: ledger.job_id → `ve_jobs` (analyze with reason first) plus the geo job whose reason names that analyze id. Nothing writes a total for the event.

**Refresh (app or WordPress).**
- `refreshCore.js:421-491 requestRefresh` writes `ve_refresh_audit {event: "refresh_queued", by: "app:<email>" | "wordpress:<login>", role, job_id, estimate}` (:489).
- That **estimate** comes from the copied price table `refreshCore.js:28-43`, not from real charges.
- The engine's `refresh.py:117-150 estimate` and `gate` (:192-206) also work only on estimates. The engine writes an audit row only when it refuses a refresh.
- `analyze.py:247-262` stores `result.refresh = {estimate, parts}`, again estimates only.
- The geo job gets `payload.refresh_job_id` (analyze.py:701-703; geo.py:68-75).
- **Nothing writes the real cost of a refresh back.** It can be rebuilt as the sum of ledger rows where `job_id` is the refresh analyze job or a geo job with `payload.refresh_job_id` equal to it.
- Edge case: if a geo job was already running, the refresh flags are lost (analyze.py:707-712). Its spend then cannot be tied to the refresh.

**Re-pulls are gated twice.** A refresh only re-pulls paid data when both flags are on: Vercel `DFVE_REFRESH_REPULL=1` and the engine's `config.REFRESH_REPULL` (refresh.py:56-68). Otherwise a "refresh" costs $0, and no ledger row shows that.

**Third category the owner didn't name.** The automatic monthly cycle also pays: AI passes 2 and 3 run in later weekly geo jobs (llm_runs.py:1-36), and the first geo job of the month does the monthly pulls. These rows are neither "first" nor "refresh"; only `ve_jobs.reason` ("weekly", "after analyze …") tells them apart.

### 4. Can user / site / date / part be attributed?

| Dimension | Today | How |
|---|---|---|
| Site | YES | `site_id`, `host` on every row |
| Date/time | YES (UTC) | `at`; IST conversion is display-only |
| Part | MOSTLY | `endpoint` maps 1:1 to a part (the engine is in the DataForSEO path; Claude rows say `model:kind`). There are no units (prompt, engine, keyword count) on the row; those sit in `ve_platform_runs`, `ve_llm_mentions`, `ve_bing_ranks`, `ve_dfs_snapshots` and `ve_paid_cache` |
| Real cost | DataForSEO YES. Claude computed from tokens. VPS Claude NO | see above |
| Event (first / refresh / auto) | ONLY BY JOIN | ledger.job_id → `ve_jobs.{type, reason, requested_by, payload.refresh, payload.refresh_job_id}` |
| Who pressed it | ONLY BY JOIN, refreshes only | `ve_refresh_audit.by` via job_id. For the first pull, `ve_jobs.requested_by` (email only on the siteVerify path) |
| User (account) | NO on the row | Only the **current** `plugin_sites.linked_user_id` / `linked_email` (access.js:346). This can be unlinked or relinked (access.js:367), so it is not a snapshot at charge time. `plugin_api_keys.client_email` is reachable via `key_id` |
| Per user / site / month totals | Site/month YES (budget aggregates). User NO | needs a user field |

### 5. Proxy bandwidth on the VPS GEO workers

- **Report worker** (`src/lib/seo/geo/worker.js`):
  - `geo_runs.actual_cost_usd` is **an estimate**: `APPROX_COST[engine] × saved answers` (:43, :141, :184).
  - No bytes are recorded.
  - Storytelling Claude is logged to `usage_log` by domain (geoStorytelling.js:81-86 → claude/client.js:139, cache/usage.js:55), not per user.
- **Engine VPS runs** (vps_runs.py → geo-run-one.mjs → collector.js):
  - Only a `proxy` label is kept (geo-run-one.mjs:148, vps_runs.py:290-299).
  - **No bandwidth is measured or recorded anywhere.** A grep across src/scripts/engine for `encodedDataLength`, `sizes()`, `transferSize` and bytes found nothing.
  - The collector only reduces traffic: it blocks images, media and fonts (collector.js:350-358).
  - The proxy is used only for engines in `GEO_LOCAL_PROXY_ENGINES` when `GEO_LOCAL_PROXY_SERVER` is set (collector.js:720-726, 759-774).
  - `refreshCore.js:121, 153-154` says outright that proxy bandwidth "is billed outside the engine's ledger".
- **Is it measurable?** Yes, per run:
  - In Playwright, sum `request.sizes()` (request and response headers plus bodies) per page, or use CDP `Network.loadingFinished.encodedDataLength` plus request sizes. Do this inside `askInContext`, return the total through geo-run-one's JSON, and store it on `ve_platform_runs` / `geo_runs`.
  - The provider's own usage API (DataImpulse) gives only per-account or sub-user totals, not per run.
  - Bytes × provider $/GB would be **derived**, not provider-reported, unless reconciled against the provider's usage.

### 6. Gaps to close for REF-06 (engine side)

1. Add to every ledger row: `user_id` and `email` as a snapshot at charge time, `event` (first / refresh / auto_monthly / weekly / manual), `refresh_id` (the analyze job id), `job_type`, a human `part` label, `units` (prompt_id, engine, keyword count, target), DataForSEO `task_id`, and Claude `usage` tokens. Index on `(site_id, at)` and `job_id`.
2. Ledger VPS Claude: capture `resp.usage` in collector.js:617, pass it through geo-run-one, and record it in vps_runs.
3. Record proxy bytes per VPS run (Playwright `sizes()`). Price them from the provider's $/GB, labelled as derived.
4. Write the **actual** refresh/first-pull total back into `ve_refresh_audit` or the job when the geo job finishes. Today only the estimate is stored.
5. Make cache hits visible: write a $0 "served from cache, fetched <date>" line per part.
6. Report-tool `geo_runs.actual_cost_usd` is an APPROX estimate and must not be shown as real.

Side note for REF-05: the allowance is stored per **site** (`ve_refresh_settings.site_id`, refreshCore.js:18-21, 401-415), not per user as the owner wants.

Main files: /Users/paraschaturvedi/dev/drfizz/engine/dfve/budget.py, dataforseo.py, paid_cache.py, refresh.py, analyze.py, geo.py, llm_runs.py, vps_runs.py, worker.py; /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/refreshCore.js, budget.js; /Users/paraschaturvedi/dev/drfizz/src/lib/seo/geo/collector.js, worker.js; /Users/paraschaturvedi/dev/drfizz/scripts/geo-run-one.mjs.

---

REF-05 AUDIT: the refresh allowance model as it stands (read only, code only, no DB queries; checked 2026-12-10)

1. WHERE THE ALLOWANCE IS STORED: PER SITE ONLY, NOT PER USER
- /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/refreshCore.js
  - Collection `ve_refresh_settings`, one doc per site, keyed by site_id with a unique index. Fields: allowance, allowance_updated_by/at, last_refresh_at/by/role, last_refresh_job_id, refresh_lock_until.
  - Audit collection `ve_refresh_audit` (lines 18-25). Events: allowance_changed, refresh_queued, refresh_refused.
  - ALLOWANCES are monthly, biweekly, weekly and daily (lines 86-92). The default is monthly, and a site with no doc is on monthly.
  - setAllowance (l.401) writes per site. refreshState (l.365) and requestRefresh (l.421) both read `sc.findOne({site_id})` only. Nothing looks up the user.
- /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/refreshPolicy.js is the app wiring for this, plus dataStamp.
- /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/budget.js holds the per-site monthly caps: `ve_cost_caps` (DataForSEO default $10, Claude global $300) and the spend from `ve_cost_ledger`.
- GAP: there is no per-user allowance anywhere. The users doc fields are email, name, role, credits, plugin_key_admin, disabled and similar (/Users/paraschaturvedi/dev/drfizz/src/lib/auth/users.js l.46-60). Nothing resolves user setting, then site override, then default.
- Sites link to users through `plugin_sites.linked_user_id` (string id; /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/access.js l.129-174). One account holds the sites of one plugin key only (/Users/paraschaturvedi/dev/drfizz/src/lib/auth/adminUsers.js linkRuleProblem).
- Sites with no linked_user_id (plugin-only clients, or sites left unlinked after a user is deleted) have no user. A fallback is needed, for example the plugin key's client or the default monthly.

2. HOW IT IS ENFORCED

Plugin and app refresh: enforced on the server.
- requestRefresh (/Users/paraschaturvedi/dev/drfizz/src/lib/plugin/refreshCore.js l.421-491) checks, in this order:
  1. an open analyze job (409)
  2. the client window from max(last_refresh_at, newest ok ve_dfs_snapshots), via refreshWindow l.196 (429)
  3. the per-site and global caps, via capCheck (402, refused whole)
  4. an atomic claim with a 60 s lock
  5. enqueueAnalyze with payload `{refresh:true, refresh_role, reuse_prompt_set, prompt_set_version, estimate_usd, repull}`.
- Callers:
  - WP: /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin/refresh/route.js (signed, always isAdmin false).
  - App: /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin-sites/actions/route.js. The actions refresh_state, refresh and refresh_allowance are at l.194-213. The client "analyze" action is routed through requestRefresh at l.171-175.
- The admin "analyze" (l.177) bypasses requestRefresh completely. It calls enqueueAnalyze with reason "manual", writes no refresh audit, does not update last_refresh_at, and sends no payload.refresh. Admin pulls are therefore invisible in ve_refresh_audit, which matters for REF-06.
- First pulls are not gated, which is correct:
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin/connect/key/route.js l.56 (reason "first")
  - /Users/paraschaturvedi/dev/drfizz/src/lib/plugin/siteVerify.js l.345 (reason "first")
- Engine side:
  - /Users/paraschaturvedi/dev/drfizz/engine/dfve/refresh.py: mode() l.56 and gate() l.192, which runs the cost check again at run time.
  - /Users/paraschaturvedi/dev/drfizz/engine/dfve/analyze.py l.247-325: re-pulls ranked keywords only when repull is set.
  - /Users/paraschaturvedi/dev/drfizz/engine/dfve/geo.py l.70-73: LLM mentions, Bing ranks and AI answers are re-pulled with refresh_since.
  - A re-pull needs BOTH the Vercel DFVE_REFRESH_REPULL=1 and the engine's DFVE_REFRESH_REPULL (/Users/paraschaturvedi/dev/drfizz/engine/dfve/config.py l.46-49). It is off by default, so a "refresh" today reruns the crawl and checks on cached paid data.
  - The engine itself never checks the allowance; it trusts the app.
  - The automatic schedule is weekly (REANALYZE_DAYS 7), with paid data cached per calendar month in paid_cache.py.

Main report tool: NOT GATED AT ALL.
- No per-user or per-site allowance, and no refresh concept.
- Paid data is cached per domain in `data_cache` for a rolling 30 days from the fetch (/Users/paraschaturvedi/dev/drfizz/src/lib/cache/mongo.js getCached/getOrFetch l.78 and l.169). The plugin uses calendar months, so the two do not match.
- The cache is shared across users: one user's fresh pull serves the others.
- The report cache key includes the inputs: business data, competitors, keyword, country, mode and exclusions (/Users/paraschaturvedi/dev/drfizz/src/app/api/report/generate-analysis/route.js l.894-895, reportCacheType). Changing any input gives a cache miss, which means a fresh Claude Opus run and fresh paid pulls with no limit.
- Several paid fetches are not cached at all:
  - Serper and ApyHub, and the Claude FAQs in /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/route.js
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/competitor-audit/route.js
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/onpage-audit/route.js
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/strategic-plan/route.js
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/draft-scan/route.js
  - Cached ones: dataforseo.js (cached plus logUsage), gmb, keyword-gap, website-crawl, geo-scan (getOrFetch 30 d), psi and moz.
- None of the report-tool API routes check a server session:
  - routes: /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/**, /Users/paraschaturvedi/dev/drfizz/src/app/api/report/generate-analysis, /Users/paraschaturvedi/dev/drfizz/src/app/api/report/by-id and /Users/paraschaturvedi/dev/drfizz/src/app/api/report/cached
  - grep for getSessionUser/readSessionCookie finds nothing in them.
  - AuthGate (/Users/paraschaturvedi/dev/drfizz/src/app/layout.js l.59) is client-side only, and there is no middleware.
  - So today the server cannot tell which user pulled report-tool data. Gating per user, or attributing cost per user, first needs server-side session checks on these routes.
- GEO runs for the report tool are queued through /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/geo/ensure/route.js and /Users/paraschaturvedi/dev/drfizz/src/app/api/seo/geo/runs/queue/route.js. The queue route is guarded only by GEO_ADMIN_SECRET; neither checks a user.
- usage_log (/Users/paraschaturvedi/dev/drfizz/src/lib/cache/usage.js) is keyed by domain only, with no user or job. Its API costs are fixed ESTIMATES (API_COST_USD table), not provider-reported. Claude cost is computed from tokens times list price.

3. WHAT CLIENTS CAN SEE TODAY: allowance labels and costs, every place found

App (/Users/paraschaturvedi/dev/drfizz/src/app/components/admin/SitesPanel.js):
- l.3329: client header "Data" line appends `Refresh allowance: {label}` (`d.refresh && !isAdmin`). Remove.
- l.2978 allowanceLabel and l.2989 `timed` in RefreshDataButton use `rf.allowances` and `rf.allowance` on the client. If allowance data is removed from the client payload, rework this to use next_allowed_at only.
- l.2995-2999, client hint text: "Paid data stays this month's cached pull until the engine update for refreshes is live" (internal wording).
- l.2265 and l.2287: RunAnalysisCard shows `d.refresh.blocked_reason` to clients. From refreshCore l.204 and l.210, the reason states the cadence: "Your plan allows a refresh every N days / once a day" and "refreshes automatically once a month".
- RefreshDataButton l.3001-3006 and the analyze error show the server `error` text as is. For a 402 that is the capCheck message (refreshCore l.236-242): "It needs about $X of DataForSEO spend and $Y is left of this month's $Z limit for host …, these parts would be skipped: Keyword data (about $0.15) …". Only the global Claude amounts are hidden (showGlobal false); per-site amounts reach clients.
- The 402 JSON also returns `skipped[]` with `usd` per part, to clients:
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin-sites/actions/route.js l.175 and l.212
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin/refresh/route.js l.37
- JobLine l.2253 renders `job.result.notes` to clients.
  - When the engine refuses a re-pull, analyze.py l.258-259 appends the refresh.check message, with dollar amounts including the "all websites" global Claude cap (/Users/paraschaturvedi/dev/drfizz/engine/dfve/refresh.py l.174-188).
  - job.result also carries `dataforseo.cost_usd` (analyze.py l.302, l.316, l.324) and `refresh.estimate` / `refresh.parts` with usd (l.255) or the refused message (l.258).
  - The raw `result` is sent to clients by latestAnalyze (/Users/paraschaturvedi/dev/drfizz/src/lib/plugin/engineJobs.js l.36-49, `result: j.result`) through dashboard `engine.job` (/Users/paraschaturvedi/dev/drfizz/src/lib/plugin/dashboard.js l.421), and by jobStatus (engineJobs.js l.74-85) through the job_status action.
- Data sources table (Setup tab, not admin-gated): shows `sources.dataforseo.note`. When a pull is capped, that note is the engine CapReached text, "spent $X of $Y, and this pull needs about $Z" (/Users/paraschaturvedi/dev/drfizz/engine/dfve/budget.py l.62-72, stored in ve_dfs_snapshots.error, surfaced by dashboard.js dfsSource l.157).
- Correctly admin-only today: SpendLimits (l.3427), RefreshAllowanceCard with its cost table and history (l.3035-3120, l.3432), and `limits`, which /Users/paraschaturvedi/dev/drfizz/src/app/api/plugin-sites/[siteId]/route.js l.50 strips for non-admins.

Server payloads to clients:
- refreshState with isAdmin false (refreshCore l.376-385) still returns `allowance`, the full `allowances` list (labels and help texts such as "The client can refresh once every 7 days"), `last_refresh_role`, `engine_repull` and `blocked_reason`.
  - Routes: GET /api/plugin-sites/[siteId] (l.47) and the actions route `refresh_state` (l.200).
- Under REF-05 a client should only get can_refresh, next_allowed_at, data_from/label and running.

WordPress plugin:
- POST /api/plugin/dashboard (/Users/paraschaturvedi/dev/drfizz/src/app/api/plugin/dashboard/route.js l.21-24) strips only `limits`. It still sends data.refresh (allowance, allowances, blocked_reason), engine.job.result (cost_usd, refresh estimate/parts/message, notes) and sources notes.
- /Users/paraschaturvedi/dev/doctorfizz-wp-plugin/src/connector/components/DataBar.js:
  - shows `view.reason`, which is blocked_reason and reveals the cadence (/Users/paraschaturvedi/dev/doctorfizz-wp-plugin/src/connector/logic.js refreshView l.722-770)
  - shows `local.error`, the 402 cap message with dollar amounts
  - shows `data.paid_data.policy` ("fetched once a month … until the 1st"), which becomes wrong for daily or weekly users.
- /Users/paraschaturvedi/dev/doctorfizz-wp-plugin/doctorfizz-visibility/includes/class-dfve-dashboard.php ajax_refresh l.257-276 and /Users/paraschaturvedi/dev/doctorfizz-wp-plugin/doctorfizz-visibility/includes/class-dfve-client.php l.229-231 pass `skipped` (with usd) through to the browser.
- The legacy dashboard /Users/paraschaturvedi/dev/doctorfizz-wp-plugin/doctorfizz-visibility/assets/admin.js:
  - l.103-106 renders the sources notes, so the capped DataForSEO note with dollar amounts shows.
  - l.121 renders `d.limits` costs if present (stripped now, but the code path exists).

Main report tool:
- generate-analysis embeds `reportData.metrics.cost` (usd, inr, claudeUSD, apiUSD, byApi, tokens) at l.1591-1605.
- It is stored in data_cache and report-by-id and returned in the JSON. The by-id and cached routes have no auth.
- The only renderer that shows it is the dead /Users/paraschaturvedi/dev/drfizz/src/app/components/report/DoctorFizzReport.js l.2145-2165, which nothing imports. So it is not visible in the UI, but it is visible to clients in network responses and session storage. It should be stripped or moved to an admin ledger.

4. ADMIN CONSOLE STRUCTURE (where per-user settings would go)
- UI: /Users/paraschaturvedi/dev/drfizz/src/app/components/admin/AdminConsole.js. This file changed while I was reading it (537 → 734 lines), so line numbers may shift.
  - Tabs (l.689): overview, users, sites, activity.
  - `Users` (l.521): list with inline edit of name, role and credits, plus "Add user".
  - `UserView` (l.347): sub-tabs summary, websites, activity, devices, manage. The manage form at l.469 posts `user_update {id, name, role, credits}`.
- API: /Users/paraschaturvedi/dev/drfizz/src/app/api/admin/console/route.js
  - GET section=users (l.145) and user (l.158).
  - POST op user_update (l.239-284) whitelists name, role, credits and disabled. A refresh_allowance field would need to be added here, logged, and run through guardTarget.
  - siteRows (l.54) adds a per-site DataForSEO `cost` (spent, cap, total).
- /Users/paraschaturvedi/dev/drfizz/src/lib/auth/users.js publicUser (l.135) whitelists its fields. A new users.refresh_allowance would not leak through /api/auth/me unless it is added there.
- The per-site allowance control stays in SitesPanel RefreshAllowanceCard (l.3035, admin-only, Setup → "Data refresh"). It could become the optional "site override".
- Older admin surfaces:
  - /Users/paraschaturvedi/dev/drfizz/src/app/components/admin/AdminPanel.js, opened from /Users/paraschaturvedi/dev/drfizz/src/app/components/auth/AccountControl.js. It reads /api/admin/costs, which shows usage_log cost per domain in INR (estimated API costs, no user, no VPS GEO cost).
  - /Users/paraschaturvedi/dev/drfizz/src/app/api/admin/overview/route.js and /Users/paraschaturvedi/dev/drfizz/src/app/api/admin/user-update/route.js.

5. GAPS FOR REF-05
- G1: Allowance is per site only. Add a user-level setting (for example users.refresh_allowance, or a ve_user_refresh_settings collection). Resolve as site override, then the setting of the site's linked_user_id, then the key-level or monthly default, in refreshState and requestRefresh. Decide the rule for sites with no linked user.
- G2: The admin Users tab and UserView have no allowance control. user_update needs the field, the activity log and guards. A per-site override UI already exists (RefreshAllowanceCard), but it is labelled as the site allowance.
- G3: The main report tool has no gate and no per-user identity on the server. It needs server session checks on /api/seo*, /api/report/generate-analysis and the GEO ensure/queue routes. It needs a 1-month cache aligned with the plugin (the rolling 30 d TTL, and cache-key changes on inputs, bypass any limit). Several paid fetches are not cached at all (serper, apyhub, competitor-audit, onpage-audit, strategic-plan, draft-scan, Claude FAQs). It also needs a client Refresh button that goes through the same allowance.
- G4: Client payloads leak allowance and costs:
  - refreshState client output: allowance, allowances, cadence text in blocked_reason, engine_repull, last_refresh_role.
  - 402 messages and skipped[].usd.
  - job.result in engine.job and job_status (cost_usd, refresh estimate/parts, notes with dollar amounts).
  - sources.dataforseo.note with the CapReached text.
  - WP dashboard and refresh passthrough.
  - report-tool metrics.cost.
  - Files to change: refreshCore.js (refreshWindow reason l.204/210, capCheck l.218, refreshState l.376), the actions route l.175 and l.212, plugin/refresh/route.js l.37, plugin/dashboard/route.js l.21, engineJobs.js latestAnalyze/jobStatus, dashboard.js dfsSource l.157, analyze.py notes l.258, SitesPanel.js l.2253/l.2287/l.2989/l.2995/l.3329, WP DataBar.js, logic.js refreshView, class-dfve-dashboard.php l.270, class-dfve-client.php l.230, assets/admin.js l.106/l.121, and generate-analysis l.1591.
- G5: A re-pull refresh does not work by default (both DFVE_REFRESH_REPULL flags are off). A Daily or Weekly allowance today gives no fresh paid data, only a rerun on cached data. REF-05 "covers ALL paid data" needs the flags on, and confirmation that geo.py re-pulls every paid part (it re-pulls mentions, Bing ranks and AI answers through refresh_since).
- G6: Admin "analyze" and admin refreshes are not recorded consistently. The admin analyze path skips ve_refresh_audit. The engine never checks the allowance itself; it only re-checks cost.
- G7, related to REF-06: ve_cost_ledger (engine budget.record: host, site_id, provider, usd, endpoint, job_id, at) has no user. Per-user attribution would go through job_id → ve_jobs.requested_by, or site.linked_user_id. Report-tool usage_log has domain only, uses estimated API prices, and does not include VPS GEO cost.


---

MAIN REPORT TOOL: AUDIT OF PAID CALLS, COST RECORDING AND CACHING (read-only; no edits and no DB writes)

Repo: /Users/paraschaturvedi/dev/drfizz. The fresh-run flow is driven client-side by src/app/components/Step5Slide2.js (lines ~826-1600), in this order:
- /api/report/cached short-circuit
- website-validation
- website-crawl
- /api/seo (SSE; providers psi, content, onpageKeywords, dataforseo)
- gmb
- competitors/suggest
- keyword-gap
- competitor-audit
- geo/ensure
- strategic-plan
- generate-analysis

Onboarding runs before that:
- StepSlide2: business-taxonomy
- StepSlide3: onboarding/bootstrap
- StepSlide4: keywords/suggest
- StepSlide5: competitors/suggest
- StepSlideGeoPrompts: geo/prompts/onboard
- validate-inputs

There is NO cron for the report tool (no vercel.json crons), NO refresh button, and NO per-user allowance. Report API routes do no session/user check at all (no middleware; none of src/app/api/{seo,report,competitors,keywords,onboarding} call getSessionUser), so no server-side user identity exists for any report spend today.

== A. COST RECORDING TODAY ==
- Collection `usage_log` (src/lib/cache/usage.js:55 logUsage). Fields: domain, api, kind ("api"|"claude"), endpoint, cost_usd, cached, in_tokens, out_tokens, model, at.
  - It has NO user_id, site_id, report/run id, IST time or per-part breakdown.
  - Prod read-only check: 1204 docs, last write 2026-11-03.
  - 667 of 696 api:"claude" rows have domain "" (calls with no meta). /api/admin/costs (src/app/api/admin/costs/route.js) filters out the empty domain, so that spend is invisible.
- Non-Claude cost_usd values are HARDCODED ESTIMATES (API_COST_USD table usage.js:21, plus literals: dataforseo 0.18, keyword-gap 0.23, gmb 0.03/0.015, crawl 0.02). They are logged once per route, not per provider call.
- Claude cost = claudeCostUSD(model, input_tokens, output_tokens) (usage.js:47). It is derived from tokens, and it IGNORES usage.cache_creation_input_tokens, cache_read_input_tokens and server_tool_use.web_search_requests. Nothing in src reads those fields. The system prompt uses cache_control, so cache writes are under-billed.
- NO code in src/ ever reads DataForSEO `cost` (top-level json.cost or tasks[].cost). grep confirms there are zero reads.
  - Contrast: engine/dfve/dataforseo.py:34 records the real data["cost"] into ve_cost_ledger (fields host, site_id, provider, usd, endpoint, job_id, at; 140 docs). The report tool never writes ve_cost_ledger.
- The report payload embeds the cost: generate-analysis/route.js:1593-1600 writes reportData.metrics.cost (usd, inr, byApi, tokens) into the cached report. It is returned unauthenticated by /api/report/by-id and the cached path, and rendered as "Internal · Report Cost" in the legacy DoctorFizzReport.js:2146-2163 (not the live deck). Cost data therefore leaks to clients in JSON, which violates REF-06.
- GEO worker: geo_runs.actual_cost_usd (src/lib/seo/geo/worker.js:141,184) = APPROX_COST per engine (worker.js:43: aio 0.02, gemini 0.025, claude 0.006). This is a fixed estimate, not provider-reported.

== B. PAID CALL TABLE ==
Column legend:
- Fires: 1st = first report for the domain/inputs; Rerun = a report run with changed inputs (report cache miss) inside 30 days; After30d = any run after 30 days. No refresh or cron exists.
- RealCost: what the provider response gives.
- Recorded: what is written today.

| # | file:line | provider / endpoint | when it fires | cache today | RealCost in response | Recorded today |
|---|---|---|---|---|---|---|
| 1 | src/lib/seo/dataforseo.js:643 (full path; KO path :336) | DFS dataforseo_labs/google/keywords_for_site/live | /api/seo dataforseo provider (route.js:1449); 1st, After30d | Mongo data_cache `dataforseo:<loc>:kw5:full:sub` 30d (dataforseo.js:310/891) + 10-min in-memory | yes, json.cost + tasks[0].cost | usage_log api:"dataforseo" one row, estimate 0.18 for the whole bundle (:892); real cost ignored |
| 2 | dataforseo.js:224 | DFS content_generation/generate_sub_topics/live, 1 call per top keyword (≤5) | inside #1 when includeSubtopics (default true) | in-memory 24h only (lost on cold start); its result rides #1's 30d doc | yes | folded into the 0.18 estimate |
| 3 | dataforseo.js:773 | DFS serp/google/organic/live/advanced ×3 keywords | inside #1 | rides #1's 30d doc | yes | folded into 0.18 |
| 4 | dataforseo.js:512 and :561 | DFS backlinks/summary/live + backlinks/referring_domains/live | inside #1, ONLY when Moz fails | rides #1 | yes | folded into 0.18 |
| 5 | src/lib/seo/moz/client.js:67 (url_metrics), :97 (linking_root_domains, limit ≤50) | Moz lsapi.seomoz.com/v2 | inside #1 (dataforseo.js:496); generate-analysis :1035 (withList) and :758 (×≤5 competitors); strategic-plan :338; info-stats | Mongo `moz:l{0/1}:25` 30d (moz/client.js:123-140) | no per-call cost/credits field in the v2 response; rows consumed = 1 per url_metrics target + N rows returned for linking_root_domains (derivable, not reported) | NOTHING ("moz" 0.001 is in the table but logUsage is never called for Moz) |
| 6 | dataforseo.js:1079 | DFS dataforseo_labs/google/domain_rank_overview/live | /api/seo dataforseoExtra; generate-analysis :992 (if traffic missing) and :759 (×≤5 competitors) | Mongo `df-domain-rank:<cc>` 30d | yes | NOTHING |
| 7 | dataforseo.js:1244 | DFS dataforseo_labs/google/competitors_domain/live | /api/seo dataforseoExtra; competitors/suggest :62 | Mongo `df-competitors:<cc>` 30d (empty result not cached) | yes | NOTHING |
| 8 | dataforseo.js:1329 | DFS dataforseo_labs/google/ranked_keywords/live | /api/seo dataforseoExtra | Mongo `df-ranked-kw:<cc>` 30d (empty not cached) | yes | NOTHING |
| 9 | dataforseo.js:1179 (fetchDataForSeoBacklinkStats) | DFS backlinks/summary/live | generate-analysis :1056 (client, when Moz left DR/RD null) and :760 (EVERY competitor, ≤5) | in-memory 30 min ONLY, so it re-bills on every fresh report run | yes | NOTHING |
| 10 | src/app/api/seo/website-crawl/route.js:40 | DFS serp/google/organic/live/advanced (`site:host`, indexed count) | website-crawl: client + every domain competitor via competitor-audit | whole crawl result Mongo `crawl-<ver>` 30d (:1084) | yes | usage_log api:"crawl" estimate 0.02 (:1103) |
| 11 | src/app/api/seo/gmb/route.js:108 | DFS business_data/google/my_business_info/live | gmb: client + every competitor (competitor-audit :42, skipDirectories) | Mongo `gmb:v2:<loc>:full/nodirs` 30d (:612). Name-only competitors send domain "" so the cache is a no-op and they re-bill every run | yes | usage_log api:"gmb" estimate 0.03 / 0.015 (:620) |
| 12 | gmb/route.js:171 | DFS serp/google/maps/live/advanced | gmb fallback listing lookup | rides #11 | yes | in the gmb estimate |
| 13 | gmb/route.js:223, :244 | DFS business_data/google/reviews/live + questions_and_answers/live | gmb, when listing found | rides #11 | yes | in the gmb estimate |
| 14 | gmb/route.js:288 | DFS serp organic live/advanced, "name" site:dir, ~14 dirs × ≤3 name variants | client gmb only. On Vercel the LLM marketplace inline scan is disabled (marketplace-source.js:105), so this DFS fan-out runs | rides #11 | yes | in the gmb estimate |
| 15 | gmb/route.js:373 | Anthropic Claude (default model), review sentiment | inside gmb | rides #11 | usage tokens | usage_log kind:"claude", domain "" (no meta) |
| 16 | src/app/api/seo/keyword-gap/route.js:50 | DFS labs ranked_keywords/live (target + ≤4 competitors) | keyword-gap | Mongo `keyword-gap:<loc>:<sorted comps>` 30d (:302). A changed competitor set means a full re-bill | yes | usage_log api:"keyword-gap" estimate 0.23 for the whole route (:446) |
| 17 | keyword-gap :112 | DFS serp organic live/advanced + AI Overview + PAA, ×SERP_INTEL_KEYWORDS (default 15) | keyword-gap | rides #16 | yes | in 0.23 |
| 18 | keyword-gap :157, :195, :216, :242 | DFS bulk_keyword_difficulty, backlinks/domain_intersection, keywords_for_site, keywords_data/google_ads/search_volume | keyword-gap | rides #16 | yes | in 0.23 |
| 19 | src/lib/seo/psi.js:59 | Google PageSpeed Insights (mobile + desktop) | /api/seo psi; generate-analysis :993-994 | Mongo `psi:<strategy>` 30d (psi.js:189) | free (key quota); no cost | NOTHING (cost 0) |
| 20 | src/lib/seo/apyhub.js:34 | ApyHub extract text | /api/seo content provider (route.js:331, buildContentPayload) | NONE | no cost field | NOTHING. APYHUB_API_KEY is not in .env.local (prod unknown) |
| 21 | src/app/api/seo/route.js:432-458 | RapidAPI website-analyze-and-seo-audit-pro | /api/seo, only when backlinks come back 0/0 | NONE | no | NOTHING. RAPIDAPI_KEY not in .env.local |
| 22 | src/lib/seo/openpagerank.js:20, src/lib/seo/serper.js:16 | OpenPageRank, Serper | only if providers include "authority"/"serper"; the report flow does NOT request them | none | n/a | NOTHING. Keys not in .env.local |
| 23 | src/lib/seo/extraction.js:127, src/lib/seo/crawler/playwrightFetch.js:31 | Browserless (leftover) | only if BROWSERLESS_TOKEN is set; token was removed, so it falls back to direct fetch / local Playwright | n/a | n/a | n/a (dormant) |
| 24 | src/app/api/seo/route.js:695 (generateFaqsViaClaude, called :1513) | Anthropic Claude (CLAUDE_MODEL or sonnet-4-6) | EVERY /api/seo call with content (wantsFaqs defaults true, :891) | NONE | usage tokens | usage_log claude, domain "" |
| 25 | src/lib/claude/pipeline.js:274 (getKeywordsForPage via onpageKeywords, route.js:1418) | Claude | /api/seo onpageKeywords | in-memory 10 min only | tokens | usage_log claude, domain "" |
| 26 | pipeline.js:391 / :475 / :577 (getSiteProfile, getKeywordsFromProfile, getCompetitorsFromProfile) | Claude | onboarding/bootstrap, keywords/suggest, competitors/suggest, generate-analysis :913 | in-memory 10 min only | tokens | usage_log claude, domain "" |
| 27 | src/app/api/seo/business-taxonomy/route.js:80, :111, :126 | Claude Opus 4.8 / Sonnet 4.6 | onboarding step 2 | Mongo `taxo-*` 30d (:148-156) | tokens | usage_log api:"business-taxonomy" (with domain) |
| 28 | src/app/api/seo/validate-inputs/route.js:101 | Claude Opus 4.8 | onboarding final check | NONE | tokens | usage_log api:"validate-inputs" |
| 29 | src/lib/seo/geo/promptSetArchitect.js:286 (via geo/prompts/onboard/route.js:58 and geo/ensure/route.js:~70); promptPlanner.js:539/:572 fallback | Claude Opus 4.8 (GEO_ARCHITECT_MODEL) | onboard: EVERY visit to the GEO Prompts step (regenerate:true, uncached). ensure: only when no run or the run is >30d (REFRESH_DAYS, ensure :22) | onboard none; ensure 30d via geo_runs idempotency | tokens | usage_log api:"claude-geo-prompt-set-architect" / "geo-prompt-analysis" |
| 30 | src/app/api/seo/strategic-plan/route.js:375 | Claude Opus 4.8, 8000 max tokens | every fresh report run (comment says "cached per site", but there is NO cache in the route) | NONE (only the report-level cache) | tokens | usage_log claude, domain "" (no meta) |
| 31 | src/app/api/report/generate-analysis/route.js:1286 (generateWebsiteAnalysis, :80 Opus 4.8, 16000 max tokens + adaptive thinking); :1313 QA regen ≤1; :1438 page reports; :1491 deck narrative (:861) | Claude Opus 4.8 | every fresh report run | report-level 30d cache only | tokens | usage_log api:"claude", labels website-analysis / page-analysis / deck-narrative (with domain) |
| 32 | src/lib/seo/geo/collector.js:635 (askClaudeAPI) | Anthropic Claude (GEO_CLAUDE_MODEL / sonnet-4-6) + web_search tool, max_uses GEO_WEB_SEARCH_MAX (default 3) | VPS GEO worker, once per prompt (fast mode ~30 prompts), queued by geo/ensure | geo_runs 30d | usage tokens + server_tool_use.web_search_requests | NOTHING. resp.usage is discarded; only the APPROX_COST 0.006/prompt goes to geo_runs.actual_cost_usd |
| 33 | collector.js (AIO / Gemini local Playwright; proxy :734-738 GEO_LOCAL_PROXY_SERVER) | residential proxy (dormant unless set); VPS compute | GEO worker | geo_runs 30d | proxy is billed per GB, no per-request cost | APPROX_COST 0.02 / 0.025 per prompt in geo_runs.actual_cost_usd |
| 34 | src/lib/seo/geo/geoStorytelling.js:82 (worker.js:175) | Claude Opus 4.8 | end of each GEO run on the VPS | per run | tokens | usage_log api:"geo-storytelling" (only if the VPS has MONGODB_URI) |

Claude calls with NO meta (so domain "" in usage_log): seo/route.js:695, pipeline.js (all five), gmb:373, strategic-plan:375, ai/analyze:300, keywords/page-suggest:109.

== C. IS REPORT DATA CACHED 1 MONTH TODAY? HOW IS A RE-RUN GATED? ==
1. Report-level cache: report/cached/route.js:36 and generate-analysis:894 use getCached(dataType = reportCacheType(...), ttlDays 30).
   - The key is a hash of reportType + business name + competitor set + mode + keyword + country + exclusions (src/lib/cache/report-key.js:10-33).
   - Identical inputs within 30 days serve the saved report with zero provider calls. The UI replays a fake "realistic journey" so the user does not see it came from cache (Step5Slide2:846-905).
   - Any input change is a cache miss and runs the full pipeline.
2. Per-domain 30-day caches (data_cache, append-only, read-time TTL; src/lib/cache/mongo.js) cover: DFS bundle, Labs (rank / competitors / ranked_kw), Moz, PSI, crawl, GMB, keyword-gap (per competitor set), taxonomy, and GEO (geo/ensure, 30d by latest run). A changed-input rerun therefore mostly hits cache.
3. On EVERY fresh run, these re-bill regardless:
   - #9: DFS backlinks/summary for ≤5 competitors (+ client fallback)
   - #11: name-only competitor GMB
   - #20/#21: ApyHub / RapidAPI, if keys are set
   - #24 FAQ, #25/#26 pipeline Claude, #28 validate-inputs, #29 onboard prompt set, #30 strategic-plan Opus, #31 website-analysis Opus (+≤1 regen) and deck narrative
   - in-memory-only caches (subtopics 24h, pipeline 10 min) that die on cold start
4. Desync: the cached-report path still calls geo/ensure (Step5Slide2:857). If GEO is >30 days old while the report is not, it re-queues a full GEO scan + Opus prompt generation.
5. No gating by user or plan. No "next allowed date". No force-refresh parameter. No auth on the routes, so anyone can POST to /api/seo, keyword-gap, gmb, generate-analysis or geo/ensure and trigger spend. After 30 days the next run silently re-fetches everything.

== D. GAPS AGAINST REF-05 / REF-06 ==
- Real cost is available but not captured:
  - DataForSEO: json.cost / tasks[].cost on every call (#1-4, 6-14, 16-18, 10)
  - Anthropic: usage tokens incl. cache_creation / cache_read and web_search_requests (#15, 24-32, 34). Anthropic returns tokens, not dollars, so dollars need a price table that is currently missing cache and web-search pricing.
- Not available per call: Moz v2 (rows only, derivable), PSI (free), proxy (per GB), VPS compute.
- Needed and missing:
  - user_id on every report request (routes are anonymous today)
  - site_id / report run_id to group the parts of one pull
  - a per-call ledger row (one per provider call, not per route)
  - IST timestamp
  - removal of metrics.cost from client-served report JSON
  - a refresh-allowance check in front of the report cache (the only gate today is the 30d input-hash cache)
  - a GEO worker that records real Claude usage instead of APPROX_COST

Read-only helper used for the prod Mongo counts: /private/tmp/claude-501/s/454921175887/scratchpad/ul.mjs (aggregate reads only, no secrets printed).