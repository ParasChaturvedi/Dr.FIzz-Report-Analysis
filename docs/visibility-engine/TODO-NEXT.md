# Visibility Engine: what is left against the PDF (DF-PRODUCT-SPEC-01)

Written 7 Dec 2026. We continue from here tomorrow. Full evidence with file and line numbers: `SPEC-GAP-AUDIT-2026-12-07.txt` in this folder.

Order: work top to bottom. Each block unlocks the next one.

## Block 1. Business profile and locations: DONE 8 Dec 2026 (commits 7396096, 9a3610d)
Still open in Block 1: a real save has not been made yet (Paras to review the draft and save); case study URLs are stored but not used yet (used by Block 5.7 Evidence rule).
- [x] 1.1 New `ve_business_profiles` collection, versioned: services, brand name, legal name, old names, competitors, case study URLs, target locations (country + cities), language
- [x] 1.2 Profile editor in My Website (new "Business" tab), every save = new version
- [x] 1.3 Auto-fill a first draft from the crawl + WP site name (person confirms)
- [x] 1.4 Save the chosen location on the site, so weekly runs keep it; support more than one location; language not fixed to English
- [x] 1.5 Feed the profile into: brand terms (GSC Non-branded cut, LLM brand match), competitors (share of voice), services (service variant cuts, prompts)

## Block 2. Analyze fixes: BUILT 8 Dec 2026 (live checks need Google/Bing connected; AI CSV snapshots not yet used by measure)
- [x] 2.1 Send the regex cuts to the GSC API (includingRegex / excludingRegex), RE2-safe, patterns exactly as in the PDF
- [x] 2.2 Service variants cut and Local cut from the profile: DONE (app-side). Still open: Commercial currency per country, and running these cuts inside the GSC API (2.1)
- [x] 2.3 GSC split by country and by date
- [x] 2.4 Store the sitemaps list (errors, warnings, submitted, indexed) on every pull and show it
- [x] 2.5 CSV upload for the GSC generative AI report (AI Overviews / AI Mode)
- [x] 2.6 Bing: crawl issues, URL submission after apply, AI Performance CSV upload
- [x] 2.7 Playwright render on the VPS for pages flagged as needing JavaScript
- [x] 2.8 Blog pagination discovery and a separate blog inventory

## Block 3. Shortlist fixes: BUILT 8 Dec 2026 (first real run on the next analysis)
- [x] 3.1 Enforce 30 to 50 keywords and 30 to 50 prompts; top up with DataForSEO keyword ideas
- [x] 3.2 Volume, difficulty, intent and SERP features for every keyword (also GSC-only and hand-added ones), per location
- [x] 3.3 Editable scoring weights per site (relevance, volume, winnability 4 to 20, intent); relevance matched to the profile's services
- [x] 3.4 Edit in place for keywords and prompts (text, campaign, target URL), keeps metrics; locations editable; every change = new version
- [x] 3.5 Prompt fan-out, and use the prompt-set-architect method properly; unique_prompt field

## Block 4. Target stage (mostly missing)
- [x] 4.1 Join every keyword and prompt to a crawled page; label "optimise" or "create"; one target URL each; write `ve_targets`
- [x] 4.2 "Create a new page" recommendations for unmatched targets
- [x] 4.3 Cannibalisation check that also works without GSC (crawl based)
- [x] 4.4 Use the Itzfizz keyword rank checker (VPS) for weekly ranks per location
- [x] 4.5 Save a frozen baseline: citation and mention rate per engine, rank, CTR and position per query

## Block 5. Recommend: rules engine (BUILT 2026-12-08)
- [x] 5.1 Move rules into `rules/v1.yaml`; ruleset_version on every output (findings, recs, weekly report, scores)
- [x] 5.2 Meta rules: title 50 to 60, keyword first, pipe not dash, no stale year, no unsourced claim; description about 150 and answer first
- [x] 5.3 Freshness and facts: old year tokens; versioned facts table per country; flag for review, never auto edit a number
- [x] 5.4 Brand consistency (body, meta, schema, tables, data files) using the profile's brand, legal and old names
- [x] 5.5 Intent: query cluster vs page type
- [x] 5.6 Answer-first: first 100 words answer the top query
- [x] 5.7 Evidence: proof or a named source near claims
- [x] 5.8 Internal links: money page and cluster links; flag links that go through redirects
- [x] 5.9 Citation gap: which sources the engines cite per prompt and what fact or format won
- [x] 5.10 Every rec carries the prompt or query and the winning competitor source
- [x] 5.11 Wire the 5 skills for copy (serp-gap, citation-reverse-engineer, content-writer, linking, evaluator); copy beyond title/meta
- [x] 5.12 Fix the FAQ wording (FAQ rich results gone since 7 May 2026; only for AI extraction)
- [x] 5.13 PDF report (recommendations + weekly report)
- [x] 5.14 Claude narrative layer: a written summary per report and per page (the PDF says the LLM writes the narrative; today only title/meta copy exists)

## Block 6. AI engine runs (BUILT 2026-12-08; 6.6/6.7 code done but OFF until residential proxy + Copilot session + CAPTCHA decision)
- [x] 6.1 3 runs per prompt per engine per week, run_number stored, report as "2 of 3"
- [x] 6.2 Record session mode; run each engine from the target location where possible
- [x] 6.3 Read the full answer for brand extraction (not only the first 2,000 characters)
- [x] 6.4 Record whether Claude/engine web search really ran
- [x] 6.5 DataForSEO LLM Mentions for brand and competitors
- [~] 6.6 Copilot run on the VPS browser (expand +N chips, map stems to domains)
- [~] 6.7 Monthly UI spot check of ChatGPT, Gemini, Claude, Perplexity
- [x] 6.8 Share of voice per engine

## Block 7. Plugin and applying changes (BUILT 2026-12-08)
- [x] 7.1 Resubmit sitemap right after an approved change, and list changed URLs for manual Request Indexing
- [x] 7.2 After apply: fetch the live page and confirm the new title or description is live
- [x] 7.3 Non-WordPress sites: add by URL + verify (meta tag / file / DNS), checklist CSV export

## Block 8. Measure (BUILT 2026-12-09)
- [x] 8.1 Deltas vs baseline and vs last week, stored in the weekly report
- [x] 8.2 CTR compared within the same position bucket
- [x] 8.3 Per-target output: citations, mentions, rank, CTR, clicks, AI referral sessions
- [x] 8.4 Timeline with applied changes marked on it
- [x] 8.5 Verdict only after 4 weekly runs; "correlation, not cause" wording
- [x] 8.6 Measure feeds back into the shortlist (dead prompts, new keywords)
- [x] 8.7 Tests for measure
- [ ] 8.x follow-ups: GA4 ai_landing_pages report (AI referral sessions per target), auto_feedback admin toggle, WP plugin dashboard shows Stage 07 fields

## Block 9. Platform and security
- [ ] 9.1 API returns 202 + jobId; move the GSC/GA4/Bing pulls into queued jobs
- [ ] 9.2 Snapshots truly immutable (CSV import inserts a new snapshot, no same-day merge)
- [ ] 9.3 Encrypt `.geo-sessions`, remove the plaintext fallback
- [ ] 9.4 Port 80 on the VPS: close it or keep it only for certificates (decide)
- [ ] 9.5 Evidence check before a finding is saved (no evidence = not saved)
- [ ] 9.6 Every score part links to the findings, URLs or queries behind it
- [ ] 9.7 VPS provider keys (DataForSEO, Anthropic) are plaintext .env with file permissions only: encrypt or record a decision
- [ ] 9.8 AI Overviews / AI Mode runs drop out in weeks with no location: fixed by 1.4, then confirm

## Block 10. Acceptance runs from the PDF (final check)
- [ ] 10.1 Phase 1: acenteus-cca.com run reproduces the pilot regex cuts + a 50-prompt set Faizan approves
- [ ] 10.2 Phase 2: 50 prompts on 4 engines, citations per engine, matches a manual spot check of 5
- [ ] 10.3 Phase 3: finds every issue in the pilot table without being told where to look
- [ ] 10.4 Phase 4: staging install, apply one meta change, roll it back
- [ ] 10.5 Phase 5: two weekly reports in a row with deltas against baseline
- [ ] 10.6 AI CSV uploads: export the real Search Console generative AI report and the Bing AI Performance report, upload both, and fix the column names (they were guessed in Block 2). Paras asked to do this at the very end, once the whole plugin is built per the PDF.

## Needs Paras (not code)
- [ ] Connect Google for parasbuilds.in and click "Allow sitemap resubmit"
- [ ] Paste the Bing Webmaster API key
- [ ] Raise the DataForSEO cap for Acenteus (50 prompts x 4 engines does not fit in $10)
- [ ] Staging WP site with Rank Math or Yoast for the apply + rollback test (Phase 4)
- [ ] Mongo Atlas network access decision
- [ ] Connect acenteus-cca.com for the Phase 1 to 3 acceptance runs

## Deferred by the PDF itself
- Elementor support (later)
- GitHub pull request for coded sites (later)

## Added by Paras 2026-12-08 (not in the PDF)
- [x] (BUILT 2026-12-08, off until DFVE_GTM_SCOPE=on + Google consent screen) GTM: connect Google Tag Manager from the app like GSC and GA4 (Google OAuth, scope tagmanager.readonly). Pick account/container per site; weekly free pull of containers, live version, tags, triggers; checks: container on the site matches (crawl finds GTM-XXXX), GA4 config tag present and its measurement ID matches the connected GA4 property, duplicate GA4 tags, paused/unpublished changes in the workspace. Read only first; publishing tags only if Paras asks.
- [x] (BUILT 2026-12-08) Microsoft Clarity (heatmaps): connect per site with the Clarity project ID + Data Export API token (user pastes it, stored encrypted). Free API, but it only returns the last 1 to 3 days and allows about 10 requests per project per day, so pull DAILY (1 to 2 calls) and keep history in ve_clarity_daily. Metrics per URL: sessions, scroll depth, engaged time, rage clicks, dead clicks, quick backs, JS errors. Rules: pages with high rage/dead clicks or low scroll on money pages become recs. Link out to the Clarity heatmap for the page (heatmaps themselves are viewed in Clarity). Optional: plugin installs the Clarity tag if missing (only if the site has no tag and the user turns it on).
- [x] (BUILT 2026-12-08; Copilot has no Bing API, CSV + browser runs) Copilot, Bing and ChatGPT visibility (one view per engine, Paras 2026-12-08):
  - ChatGPT: already measured (DataForSEO LLM responses, 3 runs per prompt per month) + LLM Mentions ChatGPT platform; show its own card: cited k of 3, mentioned, SoV, top cited sources, trend by month.
  - Bing: Bing Webmaster query stats (free, weekly, already pulled) + Bing organic ranks for shortlisted keywords via DataForSEO SERP bing/organic (paid, monthly cache) since our rank checker is Google only; card with rank, clicks, impressions, crawl issues.
  - Copilot: Bing Webmaster AI Performance data (Copilot/Bing AI citations: API if Bing exposes it, else the CSV upload already built) + the Copilot browser run once enabled (needs residential proxy + session); card with citations per page and per query.
- [~] Full SEO suite inside the WP plugin (Phase A RELEASED v0.5.0 2026-12-09; Phase B and C next) (Paras 2026-12-09): every Rank Math feature (free + Pro, basic + advanced) plus useful extras Rank Math lacks, easy to use and highly customisable, so sites never need Rank Math. Plan: docs/visibility-engine/SEO-SUITE-PLAN.md (being written), then build in phases A (replace Rank Math core), B (advanced), C (beyond Rank Math).
- SEO suite progress (wp-plugin repo, local commits only, v0.4.1 not released): slice 1 654f462 (core, compat Auto, React admin, M02, M03), slice 2 791920d (M07, M11, M08, M09, M06 core, M10, M12, M14, role defaults). NEXT slice 3: M20 importer (Rank Math, Yoast) + take_over filters, M05 social, M04 analysis tests, M01 wizard. Slice 4: M22 change log/tools, apply flow per plan section 5, permalink/category base parity, M13/M15/M16/M18/M23 P0 rows. Then staging WP acceptance (Phase A checks 1 to 13) and release.
