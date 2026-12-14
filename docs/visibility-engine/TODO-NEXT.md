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
- [x] 4.6 (Package A, 2026-12-14, not deployed) Target map completed: WordPress page list (plugin_inventory) joined after the crawl (published, not noindex, canonical self; flagged "not in the latest crawl"); match evidence per target (matched words and fields, Search Console or DataForSEO data behind the match); proposed slug, path, title and page type for every create target (deterministic, shared per topic, in the create rec); versioned map (map_version, change and changed_from vs the previous map); baseline per target (frozen, carried, incomplete or provisional: rank checker rank, Search Console CTR and position, citations and mentions k of n per engine, null with a reason); recs carry the target reference (enrichment field "target"); SitesPanel Target step reads the map (Queued when the shortlist is ready, never "Not started" once targets exist), Target pages table shows proposal, evidence, baseline and changes

## Block 5. Recommend: rules engine (BUILT 2026-12-08)
- [x] 5.1 Move rules into `rules/v1.yaml`; ruleset_version on every output (findings, recs, weekly report, scores)
- [x] 5.2 Meta rules: title 50 to 60, keyword first, pipe not dash, no stale year, no unsourced claim; description about 150 and answer first
- [x] 5.3 Freshness and facts: old year tokens; versioned facts table per country; flag for review, never auto edit a number
- [x] 5.4 Brand consistency (body, meta, schema, tables, data files) using the profile's brand, legal and old names
- [x] 5.5 Intent: query cluster vs page type
- [x] 5.6 Answer-first: first 100 words answer the top query
- [x] 5.7 Evidence: proof or a named source near claims
- [x] 5.8 Internal links: money page and cluster links; flag links that go through redirects. 2026-12-14: internal_links.cluster_post_isolated (cluster posts that link to none of their sibling posts)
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
- [~] 8.x follow-ups: GA4 ai_landing_pages report (AI referral sessions per target), auto_feedback admin toggle, WP plugin dashboard shows Stage 07 fields (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: ai_landing_pages (PDF-03) and the auto_feedback switch (PDF-05). Open: WP plugin dashboard Stage 07 (PDF-06))

## Block 9. Platform and security
- [ ] 9.1 API returns 202 + jobId; move the GSC/GA4/Bing pulls into queued jobs (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, B9-01)
- [x] 9.2 Snapshots truly immutable (CSV import inserts a new snapshot, no same-day merge) (VERIFIED 2026-12-10: no update, replace or delete on any snapshot collection, B9-02)
- [ ] 9.3 Encrypt `.geo-sessions`, remove the plaintext fallback
- [ ] 9.4 Port 80 on the VPS: close it or keep it only for certificates (decide)
- [ ] 9.5 Evidence check before a finding is saved (no evidence = not saved) (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, B9-05)
- [ ] 9.6 Every score part links to the findings, URLs or queries behind it (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, B9-06 with GOAL-12)
- [ ] 9.7 VPS provider keys (DataForSEO, Anthropic) are plaintext .env with file permissions only: encrypt or record a decision
- [ ] 9.8 AI Overviews / AI Mode runs drop out in weeks with no location: fixed by 1.4, then confirm (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: test_llm_runs proves the profile location always reaches the SERP engines, B9-08)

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
- [ ] Path to 100 (Paras 2026-12-09): plan, analysis, recommendations/suggestions, summary and QA all built around "SEO 100/100 and GEO 100/100 using our tool and plugin". Starts after the plugin requirements audit (score component map) and v0.5.1.
- [ ] Full QC/QA (Paras 2026-12-09): deep read-only audit of the plugin + website connect (app, engine) against the 100/100 goal -> docs/visibility-engine/QA-ISSUES.md (workflow wf_e7278af7-0ae), then fix every real issue batch by batch.

## Definition of done (Paras 2026-12-09)
- The goal works end to end: on a real connected site (parasbuilds.in first) our tool + plugin produce the plan, analysis, recommendations, summary and QA, the plugin applies the fixes, and SEO and GEO move toward 100/100 with every step verified live.
- Zero known open bugs or issues in the plugin and the app: every QA-ISSUES.md item fixed and re-verified, then a SECOND full QA pass finds nothing new of high or critical severity.
- Everything in the PDF and Rank Math parity Phase A done; anything not done is listed as pending above.

## Pending from the PDF (audit 2026-12-09)
Items already open above (6.6, 6.7, 8.x, Block 9, Block 10, Needs Paras) are not repeated. Full evidence: PLUGIN-REQUIREMENTS-AUDIT.md section 10.
- [ ] Copilot as a goal engine (PDF p.1, p.4): not measured. Only the Bing AI CSV path (no CSV uploaded yet) or the browser run, which is OFF.
- [ ] Prompt coverage 30 to 50 prompts on every engine (PDF p.1, p.3): the $10 cap fits about 6 prompts x 3 runs, always the first N. The baseline is never complete. Needs a cap/rotation decision.
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, PDF-08) Brand consistency in tables and data files (PDF p.2, p.6): the brand family checks body, meta and schema only. CSV/JSON data files and tables loaded outside the HTML are not read.
- [ ] Facts table for countries other than the UK (PDF p.2, p.6): only 11 GB facts are seeded. India (parasbuilds) and others have none.
- [x] (DONE, deployed e7df847: DATA_DIR/crawls/<site>/<crawl_id>.jsonl + ve_crawls.file, PDF-10) crawl.jsonl pointer (PDF p.3, p.6, p.7): crawls are stored in Mongo (ve_crawls) with no stored crawl.jsonl file. Either write it or record an owner decision.
- [ ] Ready-to-paste copy for every rec (PDF p.3): the first parasbuilds run had suggested text on 14 of 45 recs. Check coverage on the next run and fill the gaps within the monthly Claude budget.
- [ ] Measure input "approved changes with go-live dates" covers every change (PDF p.4, p.7): edits made in the plugin's SEO suite (editor panel, bulk edit, import, redirects) and manual body edits are not sent to DoctorFizz, so the timeline and annotations miss them (old E7b).
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, PDF-04 key events per target) GA4 conversions per target page (PDF p.4, p.7): measure_targets has no conversions or key events per target (site-level only).
- [x] (DONE, deployed e7df847: location note on every Gemini run, PDF-12) Gemini runs at the target location (PDF p.5): the DataForSEO Gemini endpoint has no location parameter. Find another way or state it on every run.
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, PDF-13: targets first, rotated, cap up to 300) URL Inspection for EVERY target URL (PDF p.6): capped at 100 pages / 60 s per pull. Make sure all target URLs are inspected first.
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, PDF-14: rankings by location) Rank checks for 30 to 50 keywords PER LOCATION (PDF p.7): measure.py ranks only the main (first) location.
- [ ] Plugin applies approved meta on sites whose theme or custom code prints its own SEO (PDF p.6, Phase 4): v0.5.1 foreign-output detection (in progress). Then apply must refuse or offer take over. v0.4.1 today would print a second description after an apply.
- [ ] IndexNow ping after apply runs synchronously inside the dashboard ajax_apply (PDF p.7): move it to the background queue.
- [ ] Human approval for every site change (PDF p.9): the suite's automatic outputs (titles/meta on by default, auto alt, slug-change redirects) change sites without per-change approval. Paras approved the defaults. Record this as an owner decision against the PDF rule, or add an approval step.
- [ ] Re-verify VPS hardening (PDF p.9): SSH keys only, fail2ban and unattended upgrades were not re-checked in the audit (port 80 is already 9.4).
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be, PDF-16: test_determinism_pdf16.py passes) Repeat-run determinism test (PDF p.9): run analyze twice on the same crawl and prove identical findings. Record the result.

## Pending: Rank Math parity (audit 2026-12-09)
Checked against plugin HEAD c747ef7. Detail and evidence: PLUGIN-REQUIREMENTS-AUDIT.md section 11.

### Phase A (P0) defects: v0.5.0 shipped without these (re-checked 2026-12-10 for v0.6.0, uncommitted, not released)
- [x] M01: wizard steps for noindex empty archives, sitemap, image SEO, 404 and redirects; per-module Simple/Advanced toggle; docs links in contextual help (v0.6.0: "Search basics" step, visibleFields, dfve_docs_url filter; links show only once a real help URL is set)
- [x] M02: homepage OG title/description/image; per post type OG image, meta-box visibility and primary taxonomy; per taxonomy meta-box toggle and remove snippet data; author base slug; template variables to 60+ (v0.6.0)
- [x] M03: "redirect this post" field (creates an M08 rule); social tab player/app fields; M06 schema form editor; pillar filter in post lists (v0.6.0). Image overlay NOT built (needs server image processing; same item as Phase C M05 overlay icons)
- [x] M04: PHP and JS filters for the analysis tests (dfve_analysis_tests, dfve_analysis_config, dfve.analysis.config, dfve.analysis.results)
- [x] M05: X player and app cards
- [x] M06: 22 schema types with form editor; built-in validator + Rich Results/Schema.org test links; own FAQ block; dfve_schema_types and per-node dfve_schema_node filters (v0.6.0)
- [~] M07: background sitemap regeneration DONE (v0.6.0). GSC resubmit stays app-side (the app resubmits after an engine apply); no plugin trigger
- [x] M08: auto redirect on delete/trash with a prompt; redirect import from Redirection, AIOSEO, SEOPress and .htaccess (v0.6.0)
- [x] M13: cache the link rules filter (object cache keyed by content + rule signature)
- [~] M15: full schema.org LocalBusiness subtype list DONE (147 types + Organization/LocalBusiness, searchable picker, v0.6.0). GBP pre-fill NOT built (app-side, needs the GBP connection)
- [x] M16: remove parent slugs from product category links (wc_remove_category_parents + 301 from old paths)
- [x] M18: duplicate-tag count in the app live check (liveCheck.js readHead counts + head.duplicate_tag rule, 2026-12-10, app side DEPLOYED 2026-12-10 00958be)
- [~] M20: score, schema and links columns + score/schema/pillar filters; Rank Math llms.txt + Woo GTIN/brand import; Yoast Local + Woo import; legacy RM TOC block, Schema block, [rank_math_contact_info], [rank_math_local] all DONE (v0.6.0). Open: traffic column (needs GA4/GSC data from the app, Phase B M17); Yoast News (no news-sitemap module, mapped but skipped with a reason) and Yoast Video (no video module)
- [~] M22: Recalculate SEO scores tool DONE (v0.6.0). Rebuild link index NOT built: the link index itself is Phase B M13
- [x] M23: own Gutenberg block set (FAQ, HowTo, TOC)
- [ ] Phase A acceptance checks 1, 2, 3, 5, 6, 7, 12, 13 with REAL Rank Math and Yoast installed (v0.6.0 QA used seeded Rank Math/Yoast data in Playground, not the real plugins)

### Phase B (P1), not built unless marked partial
- [ ] M01: auto-configure wizard from crawl; Pro module wizard steps
- [ ] M02: capitalise titles; query-param canonical rules; last updated/reviewed dates; per-URL robots conflict detector (partial)
- [ ] M03: Elementor panel; Divi/WPBakery/Oxygen/Bricks adapters; rich result preview; keyword suggestions (Rank Math free); link suggestions panel; performance badges
- [ ] M04: title readability; content readability; product tests; bulk recalculate
- [ ] M05: Slack enhanced data (twitter:label/data)
- [ ] M06: extra types (Dataset, ClaimReview and more); schema builder; templates; display conditions; custom field mapping; import from URL; custom JSON-LD; carousel/ItemList; automatic video detection incl. YouTube/Vimeo thumbnail + duration; advanced HowTo; editable HowTo block (partial); TOC block; related posts block; merchant return/shipping; AIOSRS/WP Schema Pro import; coexist mode in the RM/Yoast graph; Elementor/Divi accordion to FAQ schema
- [ ] M07: accurate lastmod; HTML sitemap; Google News sitemap; video sitemap
- [ ] M08: redirect debug screen; 404 fallback; Apache/Nginx export; bulk 410/redirect from the post list
- [ ] M09: advanced monitor detail table, excludes, bot tags (partial); suggested redirect target; AI-referrer 404 tagging
- [ ] M10: Elementor breadcrumbs widget
- [ ] M11: .htaccess editor; content signals; curated llms.txt from real data
- [ ] M12: auto caption/description on upload; missing alt report + bulk alt editor
- [ ] M13: link index + post list counters; link report; link suggestions with insert; orphan finder; broken link checker; bulk link update/remove; links dashboard + CSV; link health for 3xx
- [ ] M14: per-URL GSC inspection with reasons and fix hints in WP (partial)
- [ ] M15: contact info shortcode/block; multiple locations post type
- [ ] M16: product OG price/availability/brand (partial); remove generator tag + shop archive schema; own GTIN/ISBN/MPN/brand fields incl. variations (partial); ProductGroup for variable products; noindex hidden products
- [ ] M17: GSC overview + per-post column (partial); GA4 overview + per-post traffic (partial); GA4/GTM/Clarity tag install + Consent v2 + exclude logged-in; index status per URL (partial); rank tracker in WP (partial); winning/losing keywords and posts; position history; ranking queries per post in the editor; CrUX CWV + PageSpeed per URL
- [ ] M18: site analyzer in WP with how-to-fix (partial)
- [ ] M19: bulk AI titles and descriptions (single exists, partial)
- [ ] M20: advanced bulk edit columns (partial); advanced quick edit; CSV import/export of SEO fields; AIOSEO + SEOPress import; TSF/Slim/Squirrly/Redirection import; convert legacy blocks; post list bulk actions; focus keyword CSV; Rank Math locations import
- [ ] M22: status screen + error log (partial); version rollback, beta channel, auto-update toggle; admin bar menu; WP-CLI; headless REST + WPGraphQL; RSS before/after content; crawl cleanup; new tab for image links (partial); Rank Math getHead alias; admin bar SEO controls
- [ ] M23: Elementor; builder analysis beyond classic (partial); ACF; WPML/Polylang/TranslatePress/Weglot + hreflang
- [ ] M24: per-post AI visibility widget (partial); author E-E-A-T fields (partial); reviewed by / fact checked by
- [ ] Consider moving the M04 search intent label to P1 (Rank Math free has it)

### Phase C (P2), not built unless marked partial
- [ ] M01: network defaults; update emails; usage opt-in
- [ ] M03: social/AI/messenger previews; keyword trends; per-user hide; AI visibility panel; SERP/AI gap brief
- [ ] M04: readability group; synonyms and word forms; answer-first check; intent label
- [ ] M05: overlay icons; Facebook cache flush; watermark
- [ ] M06: newer Google types (ProfilePage only, partial); speakable; mentions/about + Wikidata; video key moments; schema display block; key takeaways block; fact and citation block; bbPress QAPage; multiple location schemas; brand fact sheet
- [ ] M07: KML; per-language sitemaps
- [ ] M08: redirect categories; scheduled redirects; .htaccess sync; out-of-stock rules; redirect tracer
- [ ] M09: 404 log exposed to the app
- [ ] M11: llms-full.txt; per-page Markdown endpoint; ChatGPT readiness check
- [ ] M12: change case; find and replace; avatar alt; focus keyword in alt; AI alt; LCP hints
- [ ] M13: affiliate paths as sponsored; auto-link keyword rules; link graph + click depth; pillar workouts; AI internal links apply (partial)
- [ ] M14: Google Indexing API (with warning); Bing data panel
- [ ] M15: store locator, map, directions, hours blocks; KML; GBP sync; NAP checker
- [ ] M16: EDD; Merchant readiness; out-of-stock rules; faceted filter URLs
- [ ] M17: self-hosted gtag + IP anonymise; country filter; advanced post filtering; content SEO overview; click/download events; merged per-page stats; decay alerts; cannibalisation finder; refresh queue; AI bot crawl log; email reports; AI traffic tracker per engine (partial); low-CTR view (partial); per-fix change impact (partial); white-label reports (partial)
- [ ] M18: competitor side by side; intent signal; programmatic duplicate detector
- [ ] M19: research panel; content match; AI toolbar; AI editor + chat; language/tone targeting; MCP tools; one-click AI fixes; command center
- [ ] M20: tracked keywords import/export
- [ ] M21: client role preset
- [ ] M22: search spam protection; slug stop words
- [ ] M23: Divi; AMP; BuddyPress/bbPress; Web Stories; podcast; per-language templates
- [ ] M24: transcripts + sentiment; Copilot/Bing panel; citation gap per post (partial); entity builder (partial)
- [ ] M25: white label; client management (partial); programmatic SEO

## Paras decisions 2026-12-09 (after the requirements audit)
- 100/100 meaning: SEO and GEO scores measure "fully optimised" (everything our tool and plugin can check and fix: technical, on-page, schema, content, AI readiness), so 100 is reachable. Rankings, AI citations and AI mentions move OUT of the score and are shown next to it as result trends.
- Content edits: the plugin MAY apply page content changes (answer-first paragraphs, FAQs, internal links, evidence, image alt) after per-change approval, with before/after, change log and one-click rollback.

## Fix batch E5 worker and tests (2026-12-10, engine, uncommitted)
- [ ] ENG-21 Clarity daily pull: recorded exception to the "free data weekly" rule, needs Paras to confirm. The Clarity Data Export API returns only the last 1 to 3 days (about 10 requests per project per day), so the worker keeps pulling daily (worker.schedule_clarity); a weekly pull would lose 4 to 6 days of every week. Switch to weekly only if that data loss is accepted.
- [x] ENG-16 Provisional score: after the live check confirms an applied fix, the worker queues a "recheck" job (dfve/recheck.py) that re-fetches only the changed pages, re-runs the page rules and stores delta findings and a provisional SEO/GEO score in ve_delta_checks and on the weekly report row as "provisional" (label + weekly scores for comparison). seo_score/geo_score are unchanged until the next full crawl.
- [~] ENG-16 app side: show weekly_report.provisional (label, seo_score_value, geo_score_value) beside the scores in SitesPanel and the plugin dashboard. (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: SitesPanel, PDF and admin console. Open: plugin dashboard)
- [x] ENG-22 Several workers: job priority (manual and first jobs first), scheduler and after-apply follow up under a Mongo lock (ve_locks), paid-call holds in Mongo (ve_budget_holds, 30 min expiry). More workers = more processes of python -m dfve.worker (mind MemoryMax in the service file).
- [x] ENG-23 Tests run on their own database drfizz_paritytest_<pid>, dropped at the end of the session.

## Found in the parasbuilds.in live test of 0.5.1 (2026-12-09)
- [x] LIVE-01 (high) FIXED in 0.6.0 (Foreign.php: Auto stays silent for llms.txt until a real check succeeds; dedupe of sources). llms.txt module replaced a site's existing custom llms.txt (served by other code) with our thinner generated one. Foreign detection must cover llms.txt (and any existing /llms.txt route or file) and stay silent. Mitigation done on parasbuilds.in: our robots/llms module switched off, original restored byte for byte.
- [x] LIVE-02 (high) FIXED in 0.6.0 (PostTypes::is_listable; wp_sitemaps_post_types filter; Llms.php skips template types). Sitemaps module listed non-public post types (elementor_library-sitemap.xml). Only public, indexable post types may be listed; exclude builder/template types.
- [x] LIVE-03 (medium) FIXED in 0.6.0 (core sitemap kept unless the owner switches with a confirm; REST says which is served). Sitemaps module silently replaced core wp-sitemap on a site whose Search Console has wp-sitemap.xml submitted. Decide: keep core sitemaps unless the owner switches (or show a clear notice + resubmit to GSC). Mitigation on parasbuilds.in: our sitemaps module switched off, core wp-sitemap.xml serves again.
- Live test result otherwise: head tags single and unchanged on home and post (title, description, canonical, robots, OG, X, JSON-LD); foreign detection correctly shows every head output as Silent with source.
- [x] LIVE-04 (high) Plugin dashboard printed twice (submenu re-registered the top level render callback). Fixed in 0.5.2 (tag v0.5.2), uploaded to parasbuilds.in, verified single.
- [x] LIVE-05 (medium) FIXED in 0.6.0 (inventory uses PostTypes::is_listable). Page sync sends elementor_library templates (3 on parasbuilds.in) as pages. Inventory must skip non-public / builder template post types (same root as LIVE-02).

## Monthly cache + client refresh allowance (built 2026-12-10, app side, uncommitted)
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: engine refresh.py + analyze/geo/llm_runs/llm_mentions/paid_cache; app sends repull only when the flag is on. DFVE_REFRESH_REPULL=1 set on the engine .env and Vercel production 2026-12-10) REF-01 Engine: when job.payload.refresh, skip the month paid cache, pass refresh to the chained geo job, one extra AI pass outside RUNS_PER_MONTH, keep reuse_prompt_set; then set DFVE_REFRESH_REPULL=1 on Vercel. Do after engine + VPS GEO workflows finish (they own analyze.py, geo.py, llm_runs.py, paid_cache.py).
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be) REF-02 Engine: re-check cost caps at run time, refuse whole refresh, write ve_refresh_audit.
- [ ] (FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be; client refusal text shows no cost figures) REF-03 Global Claude cap ($300, host "*") check in the app refresh estimate.
- [ ] (app half FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: signed /api/plugin/refresh + dashboard refresh state. Open: WordPress button and line in the plugin) REF-04 Plugin dashboard line + client refresh button in WordPress (needs admin.js change; owner OK).

## VPS runner live test (2026-12-10)
- [x] Report side deployed: collector.js (lock + /sorry/ = blocked), engineLock.js, geo-run-one.mjs, dfve-geo-run.socket enabled, drfizz-geo restarted. Backup /opt/drfizz/.vps-route-bak/.
- [x] Real prompt OK via socket: google_aio and gemini returned real answers; no locks or units left behind.
- [ ] VPS-01 (high) citations came back EMPTY on google_aio and gemini (parse_confidence 0.5). Citation scoring needs sources: fix source extraction in the collector before relying on VPS for citations.
- [ ] VPS-02 (high) ChatGPT + Perplexity through the residential proxy CONNECT fine but the answer parser returns page junk (ChatGPT action JSON, Perplexity UI text / "Sign up and repeat your request"). Fix the two collectors' extraction; until then they stay on DataForSEO. Do NOT add them to GEO_WORKER_ENGINES.
- [ ] VPS-03 Engine side (config.py, vps_runs.py, llm_runs.py, measure.py) deploys WITH the engine batch after its review.


## DEPLOYED 2026-12-10 e7df847
- Engine batch E1-E5 (ENG-01/03/04/05/10/11/13/16/19/20/22/23, GOAL-03, G14, G17 engine side): VPS /opt/dfve-engine updated, dfve-engine.service restarted 08:40:50 UTC, clean start. Backup /opt/dfve-engine-bak-20261210-083957.tgz. Next scheduled analysis writes opt-2 scores to ve_weekly_reports (no job triggered by hand).
- VPS runner engine side (VPS-03): vps_runs.py, config.py, llm_runs.py, measure.py deployed; `python -m dfve.vps_runs capabilities` = google_aio, gemini; DFVE_VPS_CLAUDE not set (Claude stays off on the VPS). VPS-01 and VPS-02 still open.
- App (Vercel prod dpl_CeeH1rw8hwZvfhawW4jbe4FwtL9T on app.doctorfizz.com): not_applicable decisions with reason (recDecision.js + decide routes), refresh allowance/state/refresh actions (refreshCore.js, refreshPolicy.js, SitesPanel), live-check crawl rules, PDF and shortlist edit fixes, first analysis waits for the plugin inventory. REF-01 to REF-04 remain open (engine refresh handling not built yet).
- Not shipped here (owned by other work): src/lib/seo/geo/** (collector.js, engineLock.js, extractors.js), scripts/geo-run-one.mjs, scripts/test-geo-extractors.mjs, scripts/fixtures/geo-extractors.

## Wave 2026-12-10 (after e7df847): DEPLOYED 2026-12-10 00958be (engine VPS + app Vercel; DFVE_REFRESH_REPULL=1 on engine .env and Vercel production)
- Engine (VPS /opt/dfve-engine): REF-01, REF-02, CLAUDE-COST-SERVER-TOOLS, ENG-02 (production backfill by the owner), ENG-09, RUNS-COUNT-OFF-BY-ONE, UNMAPPED-RULES-NOT-SAVED, GOAL-04/05/11/12/13/14, B9-01, B9-05, B9-06, B9-08, PDF-04, PDF-08, PDF-14, PDF-16, PDF-18.
- App (Vercel): ENG-07, REF-01 (app), REF-03, REF-04 (app), ENG-16/GOAL-15/G10 display, GOAL-02, GOAL-05 copy, B9-01, CONN-08, CONN-09/13/15/16 (app halves), CONN-18 (app), CONN-21, IMP-04, ADMIN-CONSOLE-SCORE-MARKER, PDF-03, PDF-05, PDF-13.
- Deploy order: engine first (B9-01 pull jobs, REF-01 refresh handling), then the app, then DFVE_REFRESH_REPULL=1 on Vercel.
- Deploy 2026-12-10 (00958be, also carries the G05 merge and the GEO parser files that already ran on /opt/drfizz): final gate engine pytest 423 passed, node --test scripts/test-*.mjs 71/71, next build exit 0. Engine backup /opt/dfve-engine-bak-20261210-111439.tgz (no .venv), .env backup /opt/dfve-engine/.env.bak-20261210-111439. Vercel prod redeployed with DFVE_REFRESH_REPULL=1 and aliased to app.doctorfizz.com. Prod rec_merge: 1 site, 0 groups. Not run on prod (owner approval still needed): llm_runs.rescore_runs (ENG-02 backfill), backfill_scores --write (GOAL-05 backfill).
- Gate 2026-12-10: engine full pytest 413 passed + 1 xfailed (the xfail was the llms_txt evidence gap, fixed in signals.py afterwards; 116 affected tests re-run green with it as a normal pass); node scripts/test-*.mjs (not test-geo-*) 57/57 pass; npx next build exit 0.


## Owner decisions 2026-12-10
- [x] ENG-21 Clarity pulls daily, automatically.
- [x] G05 Merge identical recommendations (same site + url + field + proposed text) into one rec. DEPLOYED 2026-12-10 00958be; prod migration rec_merge --write ran: 1 site, 0 duplicate groups, nothing changed.
- [ ] CANON-01 (plugin) Remove the duplicate canonical automatically: when WordPress core AND the theme/other code both print rel=canonical on a page, DoctorFizz removes core's extra one ONLY on pages where the duplicate check saw 2; never leave a page with zero canonicals; Owner map shows it as fixed; undo switch in settings. Start after plugin wave wf_56e5750f-1f1 finishes (file overlap risk).

## REF-05 Per-user refresh permission (owner 2026-12-10)

DEPLOYED 2026-12-14 9876096 (app Vercel drfizz-report-analysis-185ful5yl, engine /opt/dfve-engine, GEO worker /opt/drfizz): admin full CRUD, refresh cost estimate fix, REF-05 refresh permission, REF-06 cost ledger with REF-06b Anthropic reconciliation and REF-06c per stage costs, GEO private mode. Prod index check clean (ve_cost_events not created yet).
- [ ] The admin sets each USER's refresh permission (Daily / Weekly / Every 2 weeks / Monthly) in the Admin console Users tab; it applies to all of that user's sites (per-site override stays in the Sites panel).
- [ ] Everything (plugin data, tool/report data, content, metrics, paid pulls) is cached for 1 month; a user can pull fresh values only as often as their permission allows; otherwise the cache is served.
- [ ] Clients never see the allowance controls, cost table, or costs; they only see "Refresh data" (enabled when allowed, with the next allowed date) and the data date.
- [ ] Audit that the main report tool (website report generation, not only the plugin dashboard) also follows the monthly cache + permission.
- Start after admin-full-crud (wf_a4698c37-b87) and the refresh cost-estimate fix finish (same files).

## REF-06 Admin cost ledger per client (owner 2026-12-10)

DEPLOYED 2026-12-14 9876096 (app Vercel drfizz-report-analysis-185ful5yl, engine /opt/dfve-engine, GEO worker /opt/drfizz): admin full CRUD, refresh cost estimate fix, REF-05 refresh permission, REF-06 cost ledger with REF-06b Anthropic reconciliation and REF-06c per stage costs, GEO private mode. Prod index check clean (ve_cost_events not created yet).
- [ ] Admin only: for every first data pull and every refresh, show who (user, site), date and time (IST), what was pulled (each part: keywords, ranks, backlinks, LLM mentions, AI answer runs per engine, Bing, Claude copy, crawl), and the REAL cost of each part as the provider reported it (DataForSEO task cost, Claude token usage x price, Moz, proxy bandwidth bytes), plus the total. Per-user and per-site totals by month. Never shown to clients.
- Build together with REF-05 after admin-full-crud finishes.
- [x] REF-06b (built 2026-12-14, DEPLOYED 2026-12-14 9876096; GET /api/admin/costs/anthropic + CostsPanel "Anthropic invoice check", tests scripts/test-cost-gaps.mjs) Anthropic invoice reconciliation: ANTHROPIC_ADMIN_KEY set in Vercel Production (2026-12-11, by Paras). Build after REF-05/06: admin-only monthly job/API reads the Anthropic Admin Usage and Cost API, compares to ledger Claude totals per month (and per model), shows the difference in the admin Costs view. Never log or return the key.
- [x] REF-06c (verified 2026-12-14: stage on every report event, CostsPanel per report breakdown; tests scripts/test-cost-gaps.mjs) (owner 2026-12-11): every report cost event carries stage = onboarding step 1..6 (taxonomy, bootstrap, keywords, competitors, geo prompts, validate) or report stage (validation, crawl, seo, gmb, competitors, keyword_gap, competitor_audit, geo_scan, strategic_plan, analysis); admin Costs view shows a per-report breakdown step 1 to final report with totals. Verify in the REF-05/06 build result; add if missing.
