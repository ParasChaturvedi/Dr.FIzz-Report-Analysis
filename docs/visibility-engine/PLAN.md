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
