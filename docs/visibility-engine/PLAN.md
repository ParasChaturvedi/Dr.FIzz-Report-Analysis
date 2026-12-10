# DoctorFizz Visibility Engine — build plan (from DF-PRODUCT-SPEC-01, 4 Dec 2026)

Source: `DoctorFizz Visibility Engine Plugin Spec.pdf` (Faizan → Paras). Paras: build it
"exactly as per the PDF". Where the PDF lists an open decision, Faizan's recommendation is
adopted (table at the end) unless Paras overrides it.

## Architecture (PDF p.6, exact)

| Component | Where | Does |
|---|---|---|
| WordPress plugin (thin client) | site | connect, dashboard + recommendations, approve, apply approved meta, IndexNow ping, sitemap resubmit. Stores only site key + job IDs |
| Next.js UI + API | Vercel (`~/dev/drfizz`) | web app for every other CMS; API only enqueues jobs → `202 {jobId}`; Google OAuth + Bing key live here |
| Jobs + data | MongoDB Atlas | `jobs` with claim / lease / heartbeat; all snapshots & runs immutable |
| report-worker | VPS (`dfve-engine`, Python) | GSC, GA4, Bing, DataForSEO pulls, regex cuts, rules engine, Claude narrative/copy, PDF reports |
| crawl-worker | VPS (Python) | doctorfizz-site-crawler → `crawl.jsonl`; Playwright only when a page needs JS |
| geo-worker | VPS | prompt runs for engines the APIs don't cover (Copilot) + monthly UI spot checks (Browserless + residential proxy) |

Keys (DataForSEO, Anthropic, Google client secret) never reach the plugin.

## Data model (PDF p.7, exact)

`sites`, `business_profiles` (versioned), `keyword_sets` (new version per edit), `prompts`
(one per prompt, never per platform), `platform_runs` (prompt × engine × run), `gsc_snapshots`,
`ga4_snapshots`, `bing_snapshots` (immutable weekly), `crawls` (pointer + ruleset_version),
`findings` (no evidence = bug), `recommendations` (proposed/approved/applied/rejected),
`changes` (before/after, applied_at, approver), plus `jobs`.
Step A already added `plugin_sites`, `plugin_connect_codes`, `plugin_nonces`, `plugin_inventory`
(`plugin_sites` becomes the WordPress side of `sites`).

## Stages → components

1. **Analyze** — inputs: URL, sitemap, locations, business profile. Runs: crawl; GSC query+page
   with regex cuts (Search Analytics API, ≤25k rows/request, paged); URL Inspection per key URL;
   sitemaps; GA4 landing pages, conversions, AI referrers (chatgpt.com, perplexity.ai,
   gemini.google.com, copilot.microsoft.com, claude.ai); Bing query stats + crawl issues;
   DataForSEO ranked keywords. CSV upload for GSC generative-AI report and Bing AI Performance
   (no API). Outputs: page inventory, query→page map, regex cut tables, technical issues, index
   status.
2. **Shortlist** — DataForSEO keyword data per location; keyword scoring (editable weights,
   defaults relevance / volume / winnability pos 4–20 / intent); prompt set via
   seo-geo-prompt-set-architect → Citation Commercial / Mentions / Citation Information.
   30–50 keywords, 30–50 prompts, versioned, editable by Faizan or client.
3. **Target** — join to crawled URL inventory (exists → optimise, missing → create);
   cannibalisation check; baseline prompt runs on every engine; baseline ranks (Itzfizz rank
   checker); baseline CTR/position per query.
4. **Recommend** — deterministic Python rules (`rules/v1.yaml`, ruleset_version stamped);
   families: Meta, Freshness & facts, Brand, Intent, Answer-first, Evidence, Internal links,
   Index, Citation gap. Skills write copy (serp-gap-analyst, citation-reverse-engineer,
   content-writer-expert, linking-expert, content-evaluator). Every rec: problem, evidence,
   exact fix, ready-to-paste copy. Never applied without approval.
5. **Measure** — weekly: same prompts/engines/mode/location (3 runs → rate), ranks for the
   keyword set, GSC CTR+position within the same position bucket, GA4 sessions/conversions/AI
   referrals, change annotations; judge on ≥4 weekly runs.

Regex library (RE2, GSC): Questions, Non-branded (excludingRegex, no lookahead), Commercial
(currency per location), Service variants (per site), Comparison, Local (from locations).

Engine capture rules: new chat each run, location = target market, wait until answer stable,
store answer + every cited source + every brand; cited vs mentioned stored separately; expand
every "+N" chip (ChatGPT, Copilot), keep only source chips (Gemini), read anchors + whether
search ran (Claude), AIO/AI Mode via DataForSEO SERP API; record engine, mode, model, location.

## Build phases & done-when (PDF p.8–9, exact)

| Phase | Scope | Done when |
|---|---|---|
| 0 (done) | Plugin connector: handshake, signed API, inventory sync | 24/24 local e2e; staging install pending |
| 1 | Analyze + Shortlist: GSC (API + regex), GA4, Bing, DataForSEO keywords, crawl, prompt set | run on acenteus-cca.com reproduces the pilot regex cuts + a 50-prompt set Faizan approves |
| 2 | Target: prompt runs on all engines, capture rules, platform_runs, baseline | 50 prompts × 4 engines, citations per engine, Acenteus count matches a manual spot check of 5 prompts |
| 3 | Recommend: rules engine + skills, read-only report in plugin + PDF | finds every issue in the pilot table without being told where to look |
| 4 | WordPress plugin: connect, dashboard, approve, apply meta, IndexNow, sitemap resubmit | installs on staging, applies one approved meta change and rolls it back |
| 5 | Measure: weekly runs, snapshots, annotations, weekly report | two consecutive weekly reports with deltas vs baseline |

## Non-negotiables (PDF p.9)
Determinism (Python, same input → same output, ruleset_version stamped) · Evidence on every
finding · No invented data (empty shown as empty, with why) · Human approval + rollback ·
Security (keys server-only, encrypted at rest, check TOKEN_ENCRYPTION_KEY really encrypts
.geo-sessions; VPS SSH keys only, ufw 22/443, fail2ban, unattended upgrades; Mongo never
exposed) · Monthly DataForSEO cap per site (job stops and says so) · Terms risk (prefer APIs,
UI runs only where APIs can't).

## Open decisions — adopted (Faizan's recommendation)
1 prompts: DataForSEO LLM Responses for ChatGPT/Gemini/Claude/Perplexity + VPS for Copilot +
monthly UI spot check · 2 runs: 3/week, reported as a rate · 3 session: temporary/logged-out,
proxy at target location, mode recorded · 4 apply: MVP read-only; Phase 4 applies meta via Rank
Math/Yoast; body edits manual · 5 builders: Gutenberg + classic first, Elementor later · 6 ranks:
weekly via existing rank checker · 7 scoring: editable weights with the defaults above ·
8 non-WP: web app + checklist CSV (GitHub PR later) · 9 cost: hard monthly DataForSEO cap/site.

## Known conflicts with today's stack (for Paras/Faizan)
- Browserless was removed in July 2026 (VPS runs browsers locally). PDF's geo-worker uses
  Browserless + residential proxy → needs a paid account decision (Copilot only).
- Existing crawler and app are JavaScript; PDF requires Python for crawl/audit/scoring → new
  Python `dfve-engine` on the VPS; the JS app stays for UI/API.
- Google OAuth today is read-only (`webmasters.readonly`); sitemap resubmit needs `webmasters`
  → re-consent. GSC tokens currently live in a browser cookie → must move to server-side,
  per site, encrypted, so weekly workers can run.

## AI answer runs on the VPS (owner decision 2026-12-09)
The full prompt set (30 to 50 per site) runs 3 times a month. Engines the report GEO worker's
local collector runs on the VPS are asked there on every prompt with no DataForSEO cost; only
the rest use DataForSEO and only they are sized to the USD 10 cap (rotating "N of M" prompts).
- Path: `dfve/llm_runs.py` plans per engine (`engine_plan` in `ve_llm_month_plans`, `via` =
  `vps` or `dataforseo`) → `dfve/vps_runs.py` → socket `/run/dfve-geo-run.sock`
  (`engine/deploy/dfve-geo-run.socket`, `Accept=yes`) → one root service instance
  `dfve-geo-run@.service` running `node /opt/drfizz/scripts/geo-run-one.mjs` (one
  `{engine, prompt, location, lock_wait_ms, deadline_ms}` JSON in, one JSON line out) → the
  existing collector (`src/lib/seo/geo/collector.js`, local Playwright). The socket is needed
  because `dfve-engine` runs as `dfve` with `ProtectSystem=strict` and cannot enter
  `/opt/drfizz` (mode 700, root's Chrome profiles and `.env.local`). When the CLI ends or passes
  `RuntimeMaxSec`, systemd stops the instance's whole cgroup, so no Chrome outlives a run; the CLI
  also stops itself at `deadline_ms` (Playwright's exit hook kills its Chrome). No report Mongo
  collection or queue is written (the collector may read a stored Gemini session).
- Default VPS engines = the report worker's `GEO_WORKER_ENGINES` in `/opt/drfizz/.env.local`
  (today `aioverviews,gemini,claude`). Google AI Mode has no local collector: DataForSEO.
  Claude on the VPS is the Anthropic API with web search (billed to the Anthropic key in
  `/opt/drfizz/.env.local`, outside the engine's ledger and caps, and not the claude.ai web UI),
  so it is used only with `DFVE_VPS_CLAUDE=1`; otherwise Claude stays on DataForSEO.
- Safety: one prompt at a time per engine, shared engine lock with the report worker
  (`.geo-sessions/locks/<engine>.lock`, `src/lib/seo/geo/engineLock.js`), pacing, backoff on a
  busy lock, stop for the pass after 2 blocks in a row. Google's 429 "unusual traffic" page is
  now an error in the collector, not "no AI Overview".
- A blocked, captcha, timed out, lock busy or malformed run is stored with `status: "failed"`,
  `has_answer: false`, `cited`/`mentioned` null and `error_code` + `error`; it never counts as
  "not cited". The plan note carries per engine coverage ("7 of 8 prompts measured on Google
  AI Overviews (VPS browser); failed runs: 1 timeout"). A retry in the same week re-asks failed rows.
- The engine lock holder rewrites its timestamp every minute and frees the lock on exit; a lock
  of a dead process, or not refreshed for 3h, is taken over.
- Engine env (`/opt/dfve-engine/.env`): `DFVE_VPS_RUN_SOCKET` (default `/run/dfve-geo-run.sock`
  when it exists), `DFVE_VPS_RUN_CMD` (run the CLI directly, local development only),
  `DFVE_VPS_CLAUDE`, `DFVE_VPS_ENGINES` (override list), `DFVE_VPS_TIMEOUT_SECONDS` 240,
  `DFVE_VPS_KILL_GRACE_SECONDS` 20,
  `DFVE_VPS_CONCURRENCY` 2, `DFVE_VPS_PACE_SECONDS` 8, `DFVE_VPS_LOCK_*`, `DFVE_VPS_BLOCK_*`.
- Try one prompt (writes nothing): `cd /opt/dfve-engine && .venv/bin/python -m dfve.vps_runs
  capabilities` and `... -m dfve.vps_runs try --engine gemini --prompt "..." --country IN`.
- Enable ChatGPT/Perplexity on the VPS: set `GEO_LOCAL_PROXY_SERVER` (+ username/password) in
  `/opt/drfizz/.env.local`, keep them in `GEO_LOCAL_PROXY_ENGINES`, and add them to
  `GEO_WORKER_ENGINES`. The CLI then reports them and next month's plan routes them to the VPS;
  no code change. Deploy `scripts/geo-run-one.mjs`, `engineLock.js` and `collector.js` to
  `/opt/drfizz` together (and restart the pm2 geo worker) so both sides take the lock.
