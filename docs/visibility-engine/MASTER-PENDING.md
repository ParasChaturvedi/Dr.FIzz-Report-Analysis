# DoctorFizz Visibility Engine: master pending list

Written 2026-12-09. This is the single list of everything still open for the WP plugin, the app and the engine. It merges, without duplicates:
- all 75 findings in QA-ISSUES.md (each QA ID appears exactly once below);
- the must-do list, the 32 Phase A Rank Math parity defects, the PDF pending items and the older review gaps from PLUGIN-REQUIREMENTS-AUDIT.md;
- the open items in TODO-NEXT.md (Blocks 6, 8, 9, 10, "Pending from the PDF", "Needs Paras");
- the two owner decisions of 2026-12-09 as work items;
- the "Path to 100" product work and the v0.5.1 release work.

**Final goal:** a connected site reaches SEO 100/100 and GEO 100/100 using our tool and our plugin.
**Definition of done:** zero known bugs in the plugin and the app, a second full QA pass finds nothing new of high or critical severity, and the PDF plus Rank Math parity Phase A are done.

**Rules for every fix:** real data only (missing data is an honest empty state with a reason, never a pass); paid data (DataForSEO, Claude) cached monthly, free data weekly; no em or en dashes in UI copy; surgical changes; all tests pass and every fix adds a test; engine tests only on db drfizz_paritytest, never on drfizz; no commit, push or deploy without Paras.

**How to read a line:** `[ ] ID | what | where | batch`. "plugin:" means the repo `~/dev/doctorfizz-wp-plugin/doctorfizz-visibility`. App paths start at `~/dev/drfizz`. Batch names come from the QA-ISSUES.md fix plan (E1 to E5, P1 to P6, C1 to C4, R1); new batches are G1 to G4 (goal work), V1 (v0.5.1), RMA (Rank Math Phase A), PDF, B9, B10, GAP, RMB, RMC, PARAS. "Also covers" marks items from other lists merged into that line.

## Counts

| Group | Lines |
|---|---|
| 1. Critical and High bugs | 22 |
| 2. Goal 100/100 work | 23 |
| 3. Rank Math parity Phase A defects | 33 |
| 4. PDF pending | 30 |
| 5. Medium and Low bugs and improvements | 65 |
| 6. Phase B (grouped by module) | 24 |
| 7. Phase C (grouped by module) | 23 |
| 8. Waiting on Paras | 17 |
| **Total** | **237** |

QA-ISSUES.md split: 22 high in group 1; ENG-01 (critical), G17 and ENG-16 in group 2; ENG-21 in group 8; the other 49 in group 5. Total 75.

---

## 1. Critical and High bugs

The only critical finding, ENG-01 (score definition), is now owner decision 1 and is tracked in group 2.

- [ ] ENG-03 | Partial score shown as a full score; missing GSC counts as a pass in readiness check 5. Store score_complete and coverage, show "partial: readiness only" | engine/dfve/measure.py, SitesPanel.js KpiTile, plugin dashboard, PDF report | E1 | PARTIAL 2026-12-10: engine + SitesPanel + PDF done (E1); WordPress plugin dashboard still shows no partial state (P batch)
- [x] ENG-04 | Headings, Keywords, gsc.not_indexed, gsc.canonical_mismatch, wp.not_crawlable never affect the SEO score. Map every v1.yaml family to a score part or an explicit NOT_SCORED set, with a test. Also covers audit must-do 7 (Headings and Keywords into a part) | engine/dfve/measure.py, engine/rules/v1.yaml | E1 | DONE 2026-12-10: every family mapped to a part or not_scored, test in test_scoring_e1.py; scoring_inputs stored per crawl
- [x] ENG-05 | Rejected or intentional findings count against the score forever. Add a "not_applicable" decision with a reason, exclude from both sides, re-raise on evidence change | engine/dfve/measure.py, rec decide route, SitesPanel.js | E1 | DONE 2026-12-10: not_applicable decision with reason (src/lib/plugin/recDecision.js, both decide routes), excluded both sides, re-raised on evidence change (analyze.py)
- [x] G03 | img.alt_missing counts noscript tracking pixels and decorative alt="". Skip noscript, 1x1, presentation and hidden images; add a Meta Pixel regression test | engine/dfve/crawl.py | E2 | DONE 2026-12-10: crawl.image_alt_audit skips noscript, 1x1, presentation, hidden; alt="" decorative; Meta Pixel test
- [ ] G08 | FAQ readiness treats "What we do" style headings as questions. Count only real questions; plugin faq_schema field builds FAQPage from real Q and A blocks. Also covers audit must-do 7 (auto FAQPage from question headings) | engine/rules/v1.yaml, engine/dfve/signals.py, plugin: modules/schema | E2 (engine), P3 (plugin) | PARTIAL 2026-12-10: engine part done (E2: real question headings only). Open: plugin faq_schema field (P3)
- [x] G06 | Applied recs are re-created while the finding still fires; approved recs never resolve. Include applied in existing, set verified or applied_not_fixed each crawl | engine/dfve/analyze.py, src/lib/plugin/liveCheck.js | E3 | DONE 2026-12-10: applied/applied_not_fixed tracked; verified or applied_not_fixed each crawl; app can decide applied_not_fixed
- [x] G05 | Approved title copy is checked by a looser rule than the crawl rule. copywriter.check() must run the same predicates; merge all title and description findings per URL into one rec | engine/dfve/copywriter.py, engine/dfve/rec_merge.py | E3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (owner decided merge): copywriter.meta_issues runs the crawl predicates; recs with the same site, URL, field and proposed text are merged into one rec (rule_ids, finding_ids, members, merged_from); prod clean-up via python -m dfve.rec_merge (dry run first)
- [ ] CONN-04 | App and engine accept only seo_title and seo_description; AIOSEO apply hidden. One vendored fields.json (canonical, robots, focus_keyword, image_alt, redirect), engine emits robots and canonical fixes, drop the aioseo guard, gate on plugin_version. Also covers audit must-do 4 (field registry) and audit gap "image_alt and redirect missing from fields.json" | src/app/api/plugin/changes/route.js, plugin: assets/admin.js, plugin: lib/Changes/fields.json, engine families | C3
- [ ] CONN-05 | No server to plugin channel, so nothing applies, syncs or configures without a click. Signed pull on heartbeat plus a 15 minute dfve_poll cron, settings bundle, "Approve and apply", bulk "Apply all approved", opt-in auto apply | new src/app/api/plugin/queue, plugin: includes/class-dfve-dashboard.php, SitesPanel.js | C4
- [ ] G02 | Production serves plugin 0.4.1 with none of the score-fixing modules. Ship 0.5.1 after the PHP suite and the staging test, signed (CONN-03) and version gated (CONN-18); mark recs needing 0.5.x as "needs plugin update" until then. Release steps are V051-01 to V051-04 | public/downloads/doctorfizz-visibility.json, SitesPanel.js | R1
- [ ] ENG-02 | Brand mention and citation use substring regex with no word boundaries; short host labels and site_name match noise. Add boundaries, SERP cited = domain match only, re-score on drfizz_paritytest then backfill | engine/dfve/llm_runs.py | E4 | PARTIAL 2026-12-10: code done (match_terms, brand_regex, domain-only cited, llm_runs.rescore_runs). Open: run rescore_runs on drfizz_paritytest, then production backfill by the owner | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (engine): rescore_runs run on drfizz_paritytest. Open: production backfill (llm_runs.rescore_runs) by the owner
- [x] ENG-08 | kw.* recs auto-resolve when the DataForSEO pull did not happen. Treat kw. as a data rule checked only when dfs status is ok | engine/dfve/analyze.py | E3 | DONE 2026-12-10: kw. is a data prefix, checked only when the DataForSEO pull status is ok
- [ ] ENG-09 | Keyword and prompt set versions change almost weekly and reset the baseline. Rebuild only on the month's first geo job or a manual edit; deltas on the intersection | engine/dfve/geo.py, shortlist.py, target.py | E4 | PARTIAL 2026-12-10: rebuild only on month's first geo job or hand edit; baseline carry at >= 50% overlap; baseline side on shared prompts. Open: current-month side of the deltas still uses all prompts | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: current side of the deltas now on the shared baseline prompts too (measure_targets._current_ai_shared)
- [ ] SEO-01 | Noindex read only from _dfve_robots; in auto mode robots goes to Rank Math, Yoast or SEOPress meta, so sitemaps, llms.txt and IndexNow list noindexed URLs. Add Indexable::is_noindex() | plugin: lib/Crawl/Indexable.php, lib/Crawl/Invalidation.php, modules/instant-indexing/Watcher.php | P2
- [ ] SEO-02 | Writers picks the adapter by which SEO plugin is installed, not who prints. Resolve per field from the output owner, return dfve_no_writer otherwise; add SEOPress and TSF tests | plugin: lib/Changes/Writers.php, includes/class-dfve-inventory.php, includes/class-dfve-apply.php | P1
- [ ] SEO-03 | Connector own_title and own_description print raw _dfve values next to TSF or Slim SEO tags, ignore off mode and variables | plugin: includes/class-dfve-apply.php, modules/titles-meta/Module.php | P1
- [ ] SEO-04 | WooCommerce Shop page title, description, robots, canonical and OG are ignored | plugin: modules/titles-meta/Context.php, modules/social, modules/schema | P3
- [ ] CONN-02 | Queued "applied" records undo live approved changes on any non-5xx reply; queue silently cut to 100. Undo only on explicit refusal codes, backoff, dropped counter | plugin: includes/class-dfve-dashboard.php, src/app/api/plugin/changes/route.js | C1
- [ ] CONN-01 | Cloned staging sites impersonate the production connection. Compare home_url() with stored site_url, send home_url, app returns url_mismatch | plugin: includes/class-dfve-store.php, class-dfve-client.php, src/lib/plugin/sites.js | C2 (plugin check after C1)
- [x] ENG-06 | AI answer runs saved only after the whole pass, so a crash pays again. Upsert each run as it returns under a unique index | engine/dfve/llm_runs.py | E4 | DONE 2026-12-10: each run upserted as it returns under unique index uniq_run; fill_brands picks up pending rows
- [ ] ENG-07 | Claude spend has no cap; unpriced models not recorded. Anthropic per-site and global caps, reserve around every messages.create, show Claude spend in SitesPanel | engine/dfve/budget.py, paid_cache.py, copywriter.py, narrative.py, SitesPanel.js | E4 | PARTIAL 2026-12-10: engine caps done (site + global, every Claude call via paid_cache.claude_create). Open: Claude spend tile in SitesPanel (geo job result carries claude_budget) | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: Claude spend and limits (site and all sites) in SitesPanel, admin only; plugin dashboard drops it
- [ ] CONN-03 | Self-updater installs an unsigned zip from a mutable URL and forces auto-update. Ed25519 signing, sha256, host pin, versioned zips, respect opt-in. Also covers audit must-do 9 (signed packages) and plan 3.11 | plugin: includes/class-dfve-updater.php, release build script | R1

## 2. Goal 100/100 work

### Owner decision 1: redefine the scores (100 = fully optimised)
- [x] ENG-01 | Critical, owner decision 1: rebuild SEO and GEO scores so they cover only what our tool and plugin can check and fix (technical, on-page, schema, content, AI readiness). 100 = every fixable check passes. Store the new parts in ve_weekly_reports | engine/dfve/measure.py, engine/rules/v1.yaml | G1 (with E1) | DONE 2026-12-10: opt-2 scores in engine/dfve/scoring.py + v1.yaml scoring section; results block beside the scores; reviewer capped a score at 99 while any check did not run (2026-12-10)
- [ ] GOAL-02 | Move rankings, AI citations and AI mentions out of the scores; keep storing them and show them beside the scores as result trends (vs baseline and best competitor). Also covers audit section 8 item 3 (which GEO model) for the outcome part | engine/dfve/measure.py, SitesPanel.js ScoreCard and KpiTile, plugin dashboard | G1 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: engine results beside the scores + SitesPanel result trends vs baseline and best competitor + PDF results table. Open: WP plugin dashboard
- [x] GOAL-03 | Weighted checklist scoring per part: site checks with fixed weights, page rules by pass share; replaces per-URL binary scoring. Covers G14, listed in group 5 | engine/dfve/measure.py | G1 (with E1) | DONE 2026-12-10: weighted checklist per part in scoring.compute (site pass/fail, page pass share, counted denominators)
- [ ] GOAL-04 | Mark theme-only findings (site.lang_missing, site.viewport_missing, page.needs_js, clarity.js_errors) as "theme fix" with honest copy, and decide how they count in the new score. Audit must-do 7 | engine/rules/v1.yaml, engine/dfve/measure.py, SitesPanel.js RecRow | G1 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: v1.yaml fix_by theme on theme-only rules, shown in SitesPanel; counting kept as is, Paras to confirm (PARAS-13)
- [ ] GOAL-05 | Update every place that says what the scores mean: SitesPanel.js:1174 "both scores to 100", ScoreCard, KpiTile, plugin dashboard, PDF report, plus a recompute and backfill of past weekly reports on drfizz_paritytest first | SitesPanel.js, plugin: includes/class-dfve-dashboard.php, src/app/api/plugin-sites/report-pdf | G1 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: SitesPanel and PDF copy (results listed separately), backfill_scores.py (keeps first previous). Open: plugin dashboard copy; backfill --write on production by the owner after deploy

### Owner decision 2: plugin applies page content changes after per-change approval
- [ ] GOAL-06 | New content fields in the shared field registry: answer_first block, faq block, internal_link, evidence/source block, image_alt; versioned and gated on plugin version | plugin: lib/Changes/fields.json, FieldRegistry.php, app and engine copies | G2 (after C3)
- [ ] GOAL-07 | Engine emits content fixes with ready copy (answer-first, FAQ, evidence, internal links, alt) for content-family findings, within the monthly Claude budget | engine/dfve/analyze.py, copywriter.py, engine/dfve/skills | G2
- [ ] GOAL-08 | App approval screen per content change with before/after diff and the score points it unlocks | SitesPanel.js, src/app/api/plugin/changes/route.js | G2
- [ ] GOAL-09 | Plugin block-aware insert for Gutenberg and classic content (no Elementor yet), change log entry, one-click rollback, live check after apply | plugin: lib/Changes (new content adapter), modules/change-log, includes/class-dfve-dashboard.php | G2
- [ ] GOAL-10 | Tests: insert, re-apply idempotence, rollback restores exact content, refusal when the page changed since approval | plugin: tests/php, engine tests | G2

### Path to 100 product work
- [ ] GOAL-11 | Per-site plan to 100: ordered list of every gap per score part with points, who fixes it (plugin auto, approve and apply, theme fix, manual) and the expected new score | engine/dfve/measure.py (new plan output), SitesPanel.js | G3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: plan_to_100 in the weekly report (steps, points, fix_by, expected score) and in SitesPanel
- [ ] GOAL-12 | Analysis view: score component map per site (each check, pass or fail, evidence URLs), linked to Block 9.6 | engine/dfve/measure.py, SitesPanel.js | G3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: every check row and blocker carries evidence (URLs, queries); SitesPanel analysis view
- [ ] GOAL-13 | Recommendations tied to score gaps: every rec carries the part and points it unlocks; sort by points; recs that move no part are flagged or dropped. Covers the "every rec serves SEO and GEO 100" rule | engine/dfve/analyze.py, engine families, SitesPanel.js RecRow | G3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: rec points and part, sorted by points, recs that move no score flagged with the reason (SitesPanel RecRow); 2026-12-14 (not deployed): engine stamps score_impact {score, part, points_per_fix, moves_score, reason} on every open rec in analyze and after each weekly report (scoring.stamp_recs)
- [ ] GOAL-14 | Summary: Claude narrative per site written against the 100 plan (where it stands, what is left, what moved), honest when data is missing | engine/dfve/narrative.py | G3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: narrative.plan_facts written against the 100 plan; fixed_since_last_week only counts checks that ran and pass
- [ ] GOAL-15 | QA loop: after each applied fix, re-check the live page, re-run the rules on the changed URLs and re-score (provisional score labelled as such). Built on ENG-16 | src/lib/plugin/liveCheck.js, engine/dfve/apply_followup.py, measure.py | G3 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): provisional score from recheck shown beside the scores, labelled provisional
- [ ] G17 | Store readiness_checks and per-part blocker counts by rule; show blockers per part in ScoreCard and points plus apply mode in RecRow (path-to-100 view) | engine/dfve/measure.py, SitesPanel.js | E1 | PARTIAL 2026-12-10: readiness_checks, per-part blockers and points stored; ScoreCard shows path to 100 per part (reviewer), RecRow shows points and apply mode. Open: WP plugin dashboard
- [x] ENG-16 | Applied fixes do not move the score until the next weekly crawl. Re-crawl only changed URLs after a confirmed live check, publish a provisional score | engine/dfve/measure.py, worker.py | E5 | DONE 2026-12-10: dfve/recheck.py provisional scores after confirmed live checks (app display still open, see TODO-NEXT)

### v0.5.1 custom-theme SEO detection and live test
- [ ] V051-01 | Finish v0.5.1 foreign SEO output detection (theme or custom code title, description, canonical, OG, JSON-LD, robots.txt): safe-silent by default, offer take over. Work in progress, uncommitted (lib/Compat/Foreign.php, ForeignPanel.js, tests/php/foreign.php) | plugin: lib/Compat/Compat.php, lib/Compat/Foreign.php, src/admin/components/ForeignPanel.js | V1
- [ ] V051-02 | Apply must refuse or offer take over on custom-SEO sites; stop v0.4.1 style apply printing _dfve_description on top of a theme description. Also covers PDF pending "plugin applies on sites whose theme prints its own SEO" | plugin: includes/class-dfve-apply.php | V1
- [ ] V051-03 | Playground test with a custom-SEO fixture, full PHP suite and Jest green, then upload 0.5.1 to parasbuilds.in through wp-admin | plugin: tests/php/fixtures/foreign, public/downloads | V1
- [ ] V051-04 | Live test from outside on parasbuilds.in: exactly one of each tag, sitemap_index.xml, robots.txt and llms.txt served, app shows 0.5.1, 0.4.1 to 0.5.x migration keeps _dfve_history | live site, src/lib/plugin/liveCheck.js | V1

### End to end acceptance of the goal
- [ ] GOAL-16 | On parasbuilds.in: our tool and plugin produce the plan, analysis, recs, summary and QA; the plugin applies fixes; SEO and GEO move toward 100 with each step verified live | live site | G4
- [ ] GOAL-17 | Second full QA pass after all fixes: re-verify every QA-ISSUES item and find nothing new of high or critical severity | docs/visibility-engine/QA-ISSUES.md | G4

## 3. Rank Math parity Phase A defects

Source: PLUGIN-REQUIREMENTS-AUDIT.md section 11.1 (checked against plugin HEAD c747ef7). All in the plugin repo.

- [ ] RMA-01 | M01 setup wizard: add "noindex empty archives" step; configure sitemap, image SEO, 404 and redirects in the wizard, not just toggles | lib/Setup/Wizard.php, src/admin/screens/Setup.js | RMA
- [ ] RMA-02 | M01 per-module Simple/Advanced toggle (only a global switch today) | lib/Settings, src/admin/screens/Settings.js | RMA
- [ ] RMA-03 | M01 docs links in contextual help | src/admin | RMA
- [ ] RMA-04 | M02 homepage OG title, description and image | modules/titles-meta, modules/social | RMA
- [ ] RMA-05 | M02 per post type OG image, meta-box visibility and primary taxonomy setting | modules/titles-meta | RMA
- [ ] RMA-06 | M02 per taxonomy meta-box toggle and "remove snippet data" | modules/titles-meta | RMA
- [ ] RMA-07 | M02 author base slug setting | modules/titles-meta, modules/permalinks | RMA
- [ ] RMA-08 | M02 template variables to 60+ (about 45 today) | modules/titles-meta Variables | RMA
- [ ] RMA-09 | M03 "redirect this post" editor field that creates an M08 rule | modules/editor-panel, modules/redirections | RMA
- [ ] RMA-10 | M03 social tab overlay, player card and app card fields | modules/editor-panel, src/editor | RMA
- [ ] RMA-11 | M03 mount the M06 schema form editor in the schema tab | modules/schema/Editor.php, src/editor | RMA
- [ ] RMA-12 | M03 pillar content filter in post lists | modules/bulk-edit or editor-panel | RMA
- [ ] RMA-13 | M04 PHP and JS filters to disable or customise analysis tests | modules/content-analysis, src/editor/lib/analysis.js | RMA
- [ ] RMA-14 | M05 X player and app cards | modules/social | RMA
- [ ] RMA-15 | M06 18 core schema types with form editor (Book, Course, Event, JobPosting, Music, Recipe, Restaurant, Review, Service, SoftwareApplication, VideoObject and others). Overlaps SEO-11 (group 5), do together | modules/schema | RMA
- [ ] RMA-16 | M06 built-in schema validator plus Rich Results and Schema.org test links | modules/schema | RMA
- [ ] RMA-17 | M06 own DoctorFizz FAQ block (only legacy Rank Math and Yoast FAQ blocks render) | modules/schema/Blocks.php | RMA
- [ ] RMA-18 | M06 per-type and per-piece developer filters | modules/schema | RMA
- [ ] RMA-19 | M07 background sitemap regeneration | modules/sitemaps | RMA
- [ ] RMA-20 | M07 GSC sitemap resubmit trigger from the plugin | modules/sitemaps, includes/class-dfve-client.php | RMA
- [ ] RMA-21 | M08 auto redirect on delete or trash, with a prompt | modules/redirections/AutoRedirect.php | RMA
- [ ] RMA-22 | M08 redirect import from Redirection, AIOSEO, SEOPress and .htaccess | modules/redirections, modules/importer | RMA
- [ ] RMA-23 | M13 cache the link rules filter (regex on every the_content render) | modules/links | RMA
- [ ] RMA-24 | M15 GBP pre-fill of the single location when connected | modules/local-seo | RMA
- [ ] RMA-25 | M16 remove parent slugs from product category links | modules/woocommerce, modules/permalinks | RMA
- [ ] RMA-26 | M18 duplicate-tag count in the app live check | src/lib/plugin/liveCheck.js (app) | RMA
- [ ] RMA-27 | M20 score, schema, links and traffic columns plus filters in post lists | modules/bulk-edit | RMA
- [ ] RMA-28 | M20 Rank Math import of llms.txt settings and Woo GTIN and brand | modules/importer | RMA
- [ ] RMA-29 | M20 Yoast Local, WooCommerce, News and Video add-on import | modules/importer | RMA
- [ ] RMA-30 | M20 legacy rank-math/toc-block, rank-math/rich-snippet block, [rank_math_contact_info] and [rank_math_local] rendering (content breaks when Rank Math is off) | modules/importer | RMA
- [ ] RMA-31 | M22 "recalculate scores" and "rebuild link index" tools | modules/tools | RMA
- [ ] RMA-32 | M23 own Gutenberg block set (FAQ, HowTo, TOC) | modules/schema, src | RMA
- [ ] RMA-33 | Phase A acceptance checks 1, 2, 3, 5, 6, 7, 12 and 13 with REAL Rank Math and Yoast (output parity on 20 URLs, duplicate check, 10,000 rule redirect benchmark, front-end budgets, Rich Results Test, switch-off, importer parity) plus uninstall on multisite. Also covers audit gaps "real Rank Math and Yoast never installed" and "hook removal for Yoast Premium redirects unverified". Needs PARAS-03 | staging WP | RMA

## 4. PDF pending

Source: TODO-NEXT.md Blocks 6, 8, 9, 10 and "Pending from the PDF"; PLUGIN-REQUIREMENTS-AUDIT.md section 10.

- [ ] PDF-01 | Copilot as a goal engine (PDF p.1, p.4, p.5): browser run on the VPS (expand +N chips, map stems to domains) is OFF; the Bing AI CSV path has no upload yet. TODO 6.6. Needs PARAS-07 | engine/dfve/ui_check.py, llm_runs.py | PDF
- [ ] PDF-02 | Monthly UI spot check of ChatGPT, Gemini, Claude, Perplexity (TODO 6.7), OFF | engine/dfve/ui_check.py | PDF
- [ ] PDF-03 | GA4 ai_landing_pages report: AI referral sessions per target (TODO 8.x, PDF p.4) | engine/dfve/measure_targets.py, google pull | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: GA4 ai_landing_pages (AI referral sessions per landing page) pulled in googleSite.js, used by measure_targets
- [ ] PDF-04 | GA4 conversions or key events per target page (PDF p.4, p.7) | engine/dfve/measure_targets.py | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: GA4 key events per target page in measure_targets, shown in SitesPanel
- [ ] PDF-05 | auto_feedback admin toggle for measure feeding the shortlist (TODO 8.x) | engine/dfve/measure_feedback.py, SitesPanel.js | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: auto_feedback admin switch in SitesPanel
- [ ] PDF-06 | WP plugin dashboard shows Stage 07 measure fields and per-target metrics (TODO 8.x, audit must-do 8) | plugin: includes/class-dfve-dashboard.php, src/app/api/plugin/dashboard | PDF
- [ ] PDF-07 | Measure input covers every change: send suite-side edits (editor panel, bulk edit, import, redirects) to DoctorFizz as change records so the timeline annotates them (old E7b, audit must-do 6) | plugin: lib/Changes/Changes.php, modules/change-log, src/app/api/plugin/changes | PDF
- [ ] PDF-08 | Brand consistency in tables and CSV/JSON data files loaded outside the HTML (PDF p.2, p.6) | engine/dfve/families (brand), crawl.py | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: crawl fetches same-host CSV/JSON data files (max 20, robots respected); brand family checks them; malformed refs never break the crawl
- [ ] PDF-09 | Facts table for countries other than the UK (India first for parasbuilds); real sourced facts only | engine/dfve/facts.py, ve_facts | PDF
- [x] PDF-10 | crawl.jsonl pointer (PDF p.3, p.6, p.7): write the file or record an owner decision that ve_crawls replaces it | engine/dfve/crawl.py | PDF | DONE (deployed e7df847): analyze.py writes DATA_DIR/crawls/<site>/<crawl_id>.jsonl and stores ve_crawls.file
- [ ] PDF-11 | Ready-to-paste copy for every rec (14 of 45 on the first parasbuilds run); check the next run and fill gaps within the monthly Claude budget. Linked to ENG-15 | engine/dfve/copywriter.py | PDF
- [x] PDF-12 | Gemini runs at the target location: endpoint has no location parameter; find another way or state it on every run (PDF p.5) | engine/dfve/llm_runs.py | PDF | DONE (deployed e7df847): NO_LOCATION_NOTE on every Gemini run, shown in the SitesPanel run log (location_note)
- [ ] PDF-13 | URL Inspection for every target URL: today capped at 100 pages / 60 s; inspect target URLs first (PDF p.6) | src/lib (pullGoogle URL Inspection) | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: URL Inspection inspects target URLs first (cap up to 300 by quota), rotated so the least recently inspected go first
- [ ] PDF-14 | Rank checks for 30 to 50 keywords per location, not just the main location (PDF p.7) | engine/dfve/measure.py, ranks.py | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: rankings reported per location of the keyword set (by_location) in measure and SitesPanel
- [ ] PDF-15 | Human approval for every site change (PDF p.9): the suite's automatic outputs (titles/meta defaults, auto alt, slug redirects) change sites without per-change approval. Paras approved the defaults: record it as an owner decision against the PDF rule, or add an approval step | TODO-NEXT.md, plugin modules | PDF
- [ ] PDF-16 | Repeat-run determinism test: analyze twice on the same crawl, prove identical findings, record the result (PDF p.9) | engine tests | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: tests/test_determinism_pdf16.py analyzes the same crawl twice and proves identical findings (passes)
- [ ] PDF-17 | Re-verify VPS hardening: SSH keys only, fail2ban, unattended upgrades (PDF p.9) | VPS | PDF
- [ ] PDF-18 | AI CSV snapshots (GSC generative AI, Bing AI Performance) are stored but not used by measure (Block 2 note) | engine/dfve/measure.py | PDF | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: uploaded AI report CSVs (Search Console AI, Bing AI Performance) used by measure as results only. Column names still guessed until 10.6
- [ ] PDF-19 | Verify Playwright render on a real JS page (PDF p.4, Block 2.7) and Bing crawl issues plus URL submission live (only mock-tested) | engine/dfve/crawl.py, src/lib bingSite.js | PDF
- [ ] B9-01 | API returns 202 + jobId; move the GSC, GA4 and Bing pulls into queued jobs (TODO 9.1) | src/app/api/engine/google-pull, engine/dfve/jobs.py | B9 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: google-pull and bing-pull return 202 + jobId, pulls run as queued engine jobs, SitesPanel polls the job
- [ ] B9-02 | Snapshots truly immutable: CSV import inserts a new snapshot, no same-day merge (TODO 9.2) | CSV import routes, snapshot writers | B9 | VERIFIED 2026-12-10: no update, replace or delete on any snapshot collection (src, engine, scripts); nothing to deploy
- [ ] B9-03 | Encrypt .geo-sessions, remove the plaintext fallback (TODO 9.3) | VPS geo worker | B9
- [ ] B9-04 | Port 80 on the VPS: close it or keep it only for certificates (decision plus change, TODO 9.4) | VPS | B9
- [ ] B9-05 | Evidence check before a finding is saved; no evidence = not saved (TODO 9.5) | engine/dfve/analyze.py, rules.py | B9 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: rules.has_evidence gate in analyze and target; findings without evidence are not saved and counted in the job result; geo.llms_txt_missing now carries measured metrics (signals.py)
- [ ] B9-06 | Every score part links to the findings, URLs or queries behind it (TODO 9.6). Feeds GOAL-12 | engine/dfve/measure.py | B9 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: done with GOAL-12 (evidence per check row and blocker)
- [ ] B9-07 | VPS provider keys (DataForSEO, Anthropic) in plaintext .env: encrypt or record a decision (TODO 9.7) | VPS .env | B9
- [ ] B9-08 | Confirm AI Overviews and AI Mode runs no longer drop out in weeks with no location (TODO 9.8, fixed by 1.4) | engine/dfve/llm_runs.py | B9 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: test_llm_runs covers AI Overviews and AI Mode in a week with no location
- [ ] B10-01 | Acceptance Phases 1 to 3 on acenteus-cca.com: pilot regex cuts + 50-prompt set Faizan approves; 50 prompts on 4 engines matching a manual spot check of 5; finds every pilot issue unprompted (TODO 10.1 to 10.3). Needs PARAS-05, PARAS-06 | engine, app | B10
- [ ] B10-02 | Acceptance Phase 4: staging install, apply one meta change, roll it back, with real Rank Math then real Yoast (TODO 10.4). Run with RMA-33. Needs PARAS-03 | staging WP | B10
- [ ] B10-03 | Acceptance Phase 5: two weekly reports in a row with deltas against a complete baseline (TODO 10.5) | engine/dfve/measure.py | B10

(TODO 10.6, the AI CSV column check, is PARAS-08: Paras asked for it last.)

## 5. Medium and Low bugs and improvements

### QA medium (25 here; ENG-16 is in group 2)
- [x] ENG-10 | Rankings part ignores the weekly rank checker and uses frozen positions; use this week's ve_rank_checks, then GSC under 8 days, else not measured. Still matters for the result trend after GOAL-02 | engine/dfve/measure.py | E1 | DONE 2026-12-10: measure.rankings_result: rank checker this week, else GSC under 8 days, else not measured; result only
- [x] G14 | Per-URL binary scoring: site-wide blockers barely count, one template defect zeroes a part (fix is GOAL-03) | engine/dfve/measure.py | E1 | DONE 2026-12-10: fixed by GOAL-03 (scoring.py page rules use crawled-URL pass share)
- [ ] G10 | Plugin offers "block training crawlers", then the engine fails readiness for it; fail only search and user-fetch agents; one shared bot classification JSON | engine/dfve/crawl.py, signals.py, plugin: modules/robots-txt Bots.php | E2 (engine), P4 (plugin) | PARTIAL 2026-12-10: engine part done (E2: ai_bots.json, only search/user agents fail). Open: Bots.php reads the JSON + plugin UI (P4); SitesPanel/PDF do not show ai_crawlers yet | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: SitesPanel and PDF show the AI crawlers block (required, Google-Extended warning, training info only). Open: Bots.php reads ai_bots.json + plugin UI (P4)
- [ ] G04 | LocalBusiness subtypes our plugin outputs fail geo.org_schema_missing; engine accepts any Organization or LocalBusiness descendant; plugin outputs [subtype, "Organization"] | engine/rules/v1.yaml, signals.py, plugin: modules/local-seo/Business.php | E2 (engine), P3 (plugin) | PARTIAL 2026-12-10: engine part done (E2: every Organization/LocalBusiness subtype). Open: plugin outputs [subtype, "Organization"] (P3)
- [x] ENG-11 | Weekly report reads GSC, GA4, Bing and crawl snapshots of any age; 8-day and 14-day windows, store *_snapshot_at | engine/dfve/measure.py | E1 | DONE 2026-12-10: measure._latest_fresh: 8 day GSC/GA4/Bing, 14 day crawl, *_snapshot_at stored
- [x] ENG-13 | Headline SoV uses every brand named, not tracked competitors; word-boundary _is_us | engine/dfve/measure.py | E1 | DONE 2026-12-10: headline SoV = tracked competitors summed over engines; share_of_voice_all_brands; whole-word _is_us
- [x] ENG-12 | USD 10 cap fits about 6 prompts and the same tail prompts are always dropped; rotate by month stratified by campaign, show "N of M prompts measured". Also covers PDF pending "prompt coverage 30 to 50 on every engine". Cap decision is PARAS-04 | engine/dfve/llm_runs.py, budget.py | E4 | DONE 2026-12-10: monthly rotation stratified by campaign; "N of M prompts measured this month"
- [x] CONN-06 | First analysis queued before the inventory exists; those recs never get post_id or apply. Requeue with delay, backfill post_id | src/app/api/plugin/connect/key/route.js, engine/dfve/analyze.py | E3 | DONE 2026-12-10: first analysis waits for the inventory (up to 6 x 10 min); post_id and apply backfilled each analysis
- [ ] CONN-10 | Homepage (latest posts), terms, author and archive pages cannot be applied. Also covers audit must-do 4 (terms, home and archive targets) | plugin: includes/class-dfve-apply.php, class-dfve-inventory.php, lib/Changes | C3
- [ ] CONN-07 | Inventory reports the foreign plugin's fields after take over; Compat and module state never reported to the app | plugin: includes/class-dfve-inventory.php, src/app/api/plugin/inventory, heartbeat | P1 (plugin), C3 (app)
- [x] ENG-15 | Suggested copy capped at 60 meta and 20 long items a month; size by Claude budget after ENG-07, prioritise by score impact | engine/dfve/copywriter.py | E3 | DONE 2026-12-10: copy runs sized to 60% of Claude budget left, ordered by score impact, backlog up to 4 runs a month
- [ ] SEO-07 | Meta-only SEO changes (bulk edit, rollback, editor meta) never queue IndexNow; fire dfve_change_applied from Changes::set_field | plugin: lib/Changes, modules/instant-indexing | P2
- [ ] SEO-05 | React admin Settings reloads stale values after save; the next save reverts the change | plugin: src/admin/screens/Settings.js, SchemaForm | P4
- [ ] SEO-06 | Editor panel writes _dfve_* while Rank Math or Yoast print; show owner values read-only or route through Changes::set_field | plugin: modules/editor-panel/Meta.php | P1
- [ ] SEO-08 | Schema object cache and page cache purge miss meta-only and foreign-adapter writes | plugin: modules/schema/Module.php, modules/cache-purge | P2
- [x] ENG-14 | A failed crawl skips the week's geo and measure; retries have no backoff | engine/dfve/analyze.py, geo.py, jobs.py | E4 | DONE 2026-12-10: geo queued after failed crawl; geo.run steps guarded; 5/20 min backoff; failed analyze retried after 24 h
- [ ] CONN-09 | Daily full re-sync stored forever; offset paging can skip items; failed sync waits a day | plugin: includes/class-dfve-inventory.php, src/app/api/plugin/inventory/route.js | C3 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): inventory retention (keep the completed sync and the newest others) in the inventory route. Open: plugin side (C3)
- [ ] CONN-11 | Heartbeat relies on one WP-cron event that is never re-created | plugin: lib/Plugin.php, includes/class-dfve-connect.php, src/lib/plugin/access.js | C1
- [ ] CONN-12 | Apply pings IndexNow and purges before recording; timeouts leave unlogged live changes; IndexNow ignores blog_public. Also covers TODO "IndexNow sync inside ajax_apply" and audit gap of the same name | plugin: includes/class-dfve-dashboard.php | C1 (after P2)
- [ ] SEO-09 | Auto redirects cover only the edited object, not child pages or %category% post URLs | plugin: modules/redirections/AutoRedirect.php | P5
- [ ] SEO-10 | Category-base stripping hijacks a page whose slug equals a category path | plugin: modules/permalinks/CategoryBase.php | P5
- [ ] CONN-08 | Sites keyed by host only; a second WordPress on the same host hijacks or revokes the first | src/lib/plugin/sites.js | C2 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: install identity by host plus path, revocation limited to the same install
- [ ] CONN-13 | Ownership callback re-enters the site while connect holds a PHP worker; errors flattened | plugin: includes/class-dfve-connect.php, src/lib/plugin/sites.js | C2 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): ownership callback reasons (redirect, rest_blocked, timeout, dns, ...) with help. Open: plugin side (C2)
- [ ] CONN-14 | Rotating WordPress salts silently disconnects the site; add a refresh notice, prefer DFVE_SECRET_KEY | plugin: includes/class-dfve-store.php | C1
- [ ] CONN-15 | 6-digit link code is brute-forceable over months; 8+ alphanumeric, escalating lockout | src/lib/plugin/access.js | C2 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): escalating website lock with real locked_until, race-safe reserve. Open: 8 character code in the plugin

### QA low (20 here; ENG-21 is in group 8)
- [ ] G18 | Plugin passes 30 to 60 char titles; engine flags under 50. Align defaults or send engine thresholds | plugin: src/editor/lib/analysis.js, ARCHITECTURE.md | P4
- [x] ENG-19 | FAQ and question-gap readiness checks diluted toward 1.0; store denominators | engine/dfve/signals.py, measure.py | E1 | DONE 2026-12-10: signals.denominators stored in scoring_inputs; counted rules scored against them
- [x] ENG-20 | Scores use at most 500 crawled URLs with no disclosure; show "scored on N of M pages" | engine/dfve/config.py, crawl.py, measure.py | E1 | DONE 2026-12-10: moving page slice above the cap; pages_scored / pages_discovered shown in SitesPanel and PDF
- [x] ENG-17 | A month where every LLM Mentions call errored still counts as done | engine/dfve/llm_mentions.py | E4 | DONE 2026-12-10: month done only on ok or empty results; errored targets retried
- [x] ENG-18 | Prompt set row written before its prompts; a crash leaves an empty active set | engine/dfve/shortlist.py, geo.py | E4 | DONE 2026-12-10: engine writes pending, prompts, then active; reviewer applied the same order to the app editor (shortlistEdit.js, both edit paths)
- [ ] SEO-18 | Automatic alt text overwrites intentional alt="" on decorative images | plugin: modules/image-seo/Attributes.php | P4
- [ ] SEO-16 | Woo priceValidUntil invented when there is no sale end date | plugin: modules/woocommerce/Reader.php | P3
- [ ] SEO-15 | Author schema uses Gravatar placeholder and maybe-redirected archive URLs; wordCount breaks on non-Latin scripts | plugin: modules/schema/Collector.php | P3
- [ ] SEO-17 | take_over prints duplicates next to AIOSEO, SEOPress, TSF or Slim SEO. Also covers audit gap "take over readiness is all or nothing across sources" | plugin: lib/Compat, modules/importer/TakeOver.php | P1
- [ ] CONN-18 | No minimum or latest plugin version logic in the app; badge and feature gating | public/downloads/doctorfizz-visibility.json, src/app/api/plugin, SitesPanel.js | R1 | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): pluginVersion.js latest/minimum logic, update notice in SitesPanel (plugin_update). Deploy order: ship the release JSON and the app together. Open: G02 release
- [ ] CONN-16 | Sites with skewed clocks fail every signed call; app returns code clock, plugin stores an offset | src/lib/plugin/sites.js, plugin: includes/class-dfve-client.php | C1 (plugin), C2 (app) | PARTIAL FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be (app): signed calls return code clock + server_time. Open: plugin stores the offset (C1)
- [ ] CONN-17 | Deactivation and uninstall no longer notify the app; paid jobs run up to 3 days. Also covers audit must-do 2 (restore requirement #14) | plugin: lib/Plugin.php, includes/class-dfve-connect.php, uninstall.php | C1
- [ ] SEO-14 | Rollback skips dfve_edit_advanced_meta for robots, canonical and schema | plugin: modules/change-log/Rest.php | P2
- [ ] CONN-22 | Rollback notifications dropped by WP-cron de-duplication | plugin: modules/change-log | P2
- [ ] CONN-20 | Connector AJAX requires manage_options, ignoring dfve_* caps | plugin: includes/class-dfve-dashboard.php | C1
- [ ] CONN-21 | assertPublicHost is check-then-fetch and misses some mapped ranges (SSRF) | src/lib/plugin/sites.js | C2 | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: SSRF guard checks every resolved address, callback pinned to the checked address
- [ ] SEO-19 | Above 5,000 exact redirects every uncached request runs a DB query | plugin: modules/redirections/Matcher.php | P5
- [ ] CONN-19 | No automated tests for connector classes | plugin: tests/php/connector.php (new) | C1
- [x] ENG-22 | One sequential FIFO worker stalls as sites grow; move the hold to Mongo, add priority | engine/dfve/worker.py, budget.py | E5 | DONE 2026-12-10: job priority, ve_locks, Mongo budget holds with TTL
- [x] ENG-23 | Engine tests share drfizz_paritytest with fixed site ids; per-session db or uuid site ids | engine/tests/conftest.py | E5 | DONE 2026-12-10: per-session drfizz_paritytest_<pid> db in conftest, guarded drop

### QA improvements (4 here; G17 is in group 2)
- [ ] SEO-12 | llms.txt lists newest posts by date and ignores pillar flags and key pages | plugin: modules/robots-txt/LlmsSource.php | P3
- [ ] SEO-13 | No GEO checks in editor analysis; pages without a focus keyword score high | plugin: modules/content-analysis/Rest.php, src/editor/lib/analysis.js | P4
- [ ] SEO-11 | Per-post schema picker allows only Article types (do with RMA-15) | plugin: modules/schema/Editor.php | P3
- [ ] SEO-20 | No WPML or Polylang integration | plugin: new lib/Compat/Multilingual | P6

### Older review gaps (audit section 4, still open in code)
- [ ] GAP-01 | Connector dashboard says "this plugin (no SEO plugin found)" in take over mode (the AIOSEO apply block itself is in CONN-04) | plugin: assets/admin.js:247, 261 | GAP (with C3)
- [ ] GAP-02 | AIOSEO's own cache not cleared after a write or rollback | plugin: lib/Changes/Adapters/Aioseo.php | GAP (with P1)
- [ ] GAP-03 | Yoast term meta has no writer, so term writes under Yoast are refused | plugin: lib/Changes/Adapters/Yoast.php | GAP (with CONN-10)
- [ ] GAP-04 | Bulk edit shows the post title as SEO title placeholder, not the rendered template | plugin: src/admin/screens/BulkEdit.js:477 | GAP
- [ ] GAP-05 | Settings import that switches modes skips the change-log re-point (re-check first) | plugin: modules/tools Transfer.php | GAP
- [ ] GAP-06 | Importer job lock can stick for 120 s if new_job() throws early | plugin: modules/importer | GAP
- [ ] GAP-07 | Rank Math schema templates import and IndexNow key import missing | plugin: modules/importer | GAP
- [ ] GAP-08 | Re-check duplicates after the other SEO plugin updates (upgrader_process_complete) | plugin: lib/Compat | GAP
- [ ] GAP-09 | Category base strip only while no SEO plugin is active; may need a rewrite flush after Rank Math is removed | plugin: modules/permalinks/CategoryBase.php | GAP (with P5)

### Release hardening and small app cleanups (audit must-do 9 and 12)
- [ ] IMP-01 | Beta channel and rollback to the previous plugin version (plan 3.11; signing is CONN-03) | plugin: includes/class-dfve-updater.php | R1
- [ ] IMP-02 | Compatibility matrix WP 5.8 to latest, PHP 7.4 to 8.4 (only WP 7.2 on PHP 8.3 and 7.4 tested) | plugin: tests | R1
- [ ] IMP-03 | PHPCS/WPCS run and an automated dash check (no em or en dashes in UI copy) in CI; consider wp-env and golden files | plugin repo, app repo | R1
- [ ] IMP-04 | Replace the long dash placeholder shown for empty values with honest empty states | src/app/components/admin/PluginKeysPanel.js | GAP | FIXED 2026-12-10, DEPLOYED 2026-12-10 00958be: honest empty states instead of long dash placeholders in PluginKeysPanel
- [ ] IMP-05 | Check the redesigned Connected websites screen in every real state (failed job, expired key, unverified, added by URL) | SitesPanel.js | GAP
- [ ] IMP-06 | D2 paid-plan check for engine features | src/app/api/plugin-sites, access checks | GAP
- [ ] IMP-07 | Move the connector dashboard into the React admin (later, Phase B) | plugin: includes/class-dfve-dashboard.php, src/admin | RMB

## 6. Phase B (P1), grouped by module

Source: TODO-NEXT.md "Phase B" and audit section 11.3 (108 rows). All plugin repo, batch RMB. Highest value first per audit must-do 10: AIOSEO/SEOPress importers, broken links and link index, multi-location, full WooCommerce, Elementor, analytics in WP, HTML/news/video sitemaps.

- [ ] RMB-01 | M01: auto-configure wizard from crawl; Pro module wizard steps | lib/Setup | RMB
- [ ] RMB-02 | M02: capitalise titles; query-param canonical rules; last updated/reviewed dates; per-URL robots conflict detector (partial) | modules/titles-meta | RMB
- [ ] RMB-03 | M03: Elementor panel; Divi/WPBakery/Oxygen/Bricks adapters; rich result preview; keyword suggestions; link suggestions panel; performance badges | modules/editor-panel | RMB
- [ ] RMB-04 | M04: title readability; content readability; product tests; bulk recalculate | modules/content-analysis | RMB
- [ ] RMB-05 | M05: Slack enhanced data (twitter:label/data) | modules/social | RMB
- [ ] RMB-06 | M06: extra types (Dataset, ClaimReview and more); schema builder; templates; display conditions; custom field mapping; import from URL; custom JSON-LD; carousel/ItemList; video detection with YouTube/Vimeo data; advanced and editable HowTo; TOC and related posts blocks; merchant return/shipping; AIOSRS/WP Schema Pro import; coexist mode; Elementor/Divi accordion to FAQ | modules/schema | RMB
- [ ] RMB-07 | M07: accurate lastmod; HTML sitemap; Google News sitemap; video sitemap | modules/sitemaps | RMB
- [ ] RMB-08 | M08: redirect debug screen; 404 fallback; Apache/Nginx export; bulk 410/redirect from the post list | modules/redirections | RMB
- [ ] RMB-09 | M09: advanced 404 monitor table, excludes, bot tags (partial); suggested redirect target; AI-referrer 404 tagging | modules/not-found | RMB
- [ ] RMB-10 | M10: Elementor breadcrumbs widget | modules/breadcrumbs | RMB
- [ ] RMB-11 | M11: .htaccess editor; content signals; curated llms.txt from real data | modules/robots-txt | RMB
- [ ] RMB-12 | M12: auto caption/description on upload; missing alt report and bulk alt editor | modules/image-seo | RMB
- [ ] RMB-13 | M13: link index and post list counters; link report; link suggestions with insert; orphan finder; broken link checker; bulk link update/remove; links dashboard and CSV; 3xx link health | modules/links | RMB
- [ ] RMB-14 | M14: per-URL GSC inspection with reasons and fix hints in WP (partial) | modules/instant-indexing | RMB
- [ ] RMB-15 | M15: contact info shortcode/block; multiple locations post type | modules/local-seo | RMB
- [ ] RMB-16 | M16: product OG price/availability/brand (partial); remove generator tag and shop archive schema; own GTIN/ISBN/MPN/brand incl. variations (partial); ProductGroup; noindex hidden products | modules/woocommerce | RMB
- [ ] RMB-17 | M17: GSC and GA4 overviews and per-post data (partial); GA4/GTM/Clarity tag install with Consent v2 and logged-in exclude (covers the optional Clarity tag install); index status per URL (partial); rank tracker in WP (partial); winning/losing keywords and posts; position history; ranking queries in the editor; CrUX CWV and PageSpeed per URL | new analytics module | RMB
- [ ] RMB-18 | M18: site analyzer in WP with how-to-fix (partial) | modules/tools | RMB
- [ ] RMB-19 | M19: bulk AI titles and descriptions (single exists) | modules/bulk-edit | RMB
- [ ] RMB-20 | M20: advanced bulk edit columns (partial); advanced quick edit; CSV import/export of SEO fields; AIOSEO and SEOPress import; TSF/Slim/Squirrly/Redirection import; convert legacy blocks; post list bulk actions; focus keyword CSV; Rank Math locations import | modules/importer, modules/bulk-edit | RMB
- [ ] RMB-21 | M22: status screen and error log (partial); version rollback, beta channel, auto-update toggle; admin bar menu and SEO controls; WP-CLI; headless REST and WPGraphQL; RSS before/after content; crawl cleanup; new tab for image links (partial); Rank Math getHead alias | modules/tools, lib | RMB
- [ ] RMB-22 | M23: Elementor; builder analysis beyond classic (partial); ACF; WPML/Polylang/TranslatePress/Weglot and hreflang (see SEO-20) | lib/Compat | RMB
- [ ] RMB-23 | M24: per-post AI visibility widget (partial); author E-E-A-T fields (partial); reviewed by / fact checked by | modules/editor-panel, schema | RMB
- [ ] RMB-24 | Decide whether to move the M04 search intent label to P1 (Rank Math free has it) | SEO-SUITE-PLAN.md | RMB

## 7. Phase C (P2), grouped by module

Source: TODO-NEXT.md "Phase C" and audit section 11.4 (101 rows). All plugin repo, batch RMC.

- [ ] RMC-01 | M01: network defaults; update emails; usage opt-in | lib/Setup | RMC
- [ ] RMC-02 | M03: social, AI and messenger previews; keyword trends; per-user hide; AI visibility panel; SERP/AI gap brief | modules/editor-panel | RMC
- [ ] RMC-03 | M04: readability group; synonyms and word forms; answer-first check; intent label | modules/content-analysis | RMC
- [ ] RMC-04 | M05: overlay icons; Facebook cache flush; watermark | modules/social | RMC
- [ ] RMC-05 | M06: newer Google types (ProfilePage only today); speakable; mentions/about and Wikidata; video key moments; schema display, key takeaways and fact/citation blocks; bbPress QAPage; multiple location schemas; brand fact sheet | modules/schema | RMC
- [ ] RMC-06 | M07: KML; per-language sitemaps | modules/sitemaps | RMC
- [ ] RMC-07 | M08: redirect categories; scheduled redirects; .htaccess sync; out-of-stock rules; redirect tracer | modules/redirections | RMC
- [ ] RMC-08 | M09: 404 log exposed to the app | modules/not-found | RMC
- [ ] RMC-09 | M11: llms-full.txt; per-page Markdown endpoint; ChatGPT readiness check | modules/robots-txt | RMC
- [ ] RMC-10 | M12: change case; find and replace; avatar alt; focus keyword in alt; AI alt; LCP hints | modules/image-seo | RMC
- [ ] RMC-11 | M13: affiliate paths as sponsored; auto-link keyword rules; link graph and click depth; pillar workouts; AI internal links apply (partial; content apply via GOAL-06 to GOAL-09) | modules/links | RMC
- [ ] RMC-12 | M14: Google Indexing API (with warning); Bing data panel | modules/instant-indexing | RMC
- [ ] RMC-13 | M15: store locator, map, directions and hours blocks; KML; GBP sync; NAP checker | modules/local-seo | RMC
- [ ] RMC-14 | M16: EDD; Merchant readiness; out-of-stock rules; faceted filter URLs | modules/woocommerce | RMC
- [ ] RMC-15 | M17: self-hosted gtag and IP anonymise; country filter; advanced post filtering; content SEO overview; click/download events; merged per-page stats; decay alerts; cannibalisation finder; refresh queue; AI bot crawl log; email reports; AI traffic per engine (partial); low-CTR view (partial); per-fix change impact (partial); white-label reports (partial) | analytics module | RMC
- [ ] RMC-16 | M18: competitor side by side; intent signal; programmatic duplicate detector | modules/tools | RMC
- [ ] RMC-17 | M19: research panel; content match; AI toolbar; AI editor and chat; language/tone targeting; MCP tools; one-click AI fixes; command center (scope needs PARAS-12) | new content-ai module | RMC
- [ ] RMC-18 | M20: tracked keywords import/export | modules/importer | RMC
- [ ] RMC-19 | M21: client role preset | lib/Capabilities.php | RMC
- [ ] RMC-20 | M22: search spam protection; slug stop words | modules/tools | RMC
- [ ] RMC-21 | M23: Divi; AMP; BuddyPress/bbPress; Web Stories; podcast; per-language templates | lib/Compat | RMC
- [ ] RMC-22 | M24: transcripts and sentiment; Copilot/Bing panel; citation gap per post (partial); entity builder (partial) | GEO panels | RMC
- [ ] RMC-23 | M25: white label; client management (partial); programmatic SEO (name and defaults need PARAS-12) | lib | RMC

## 8. Waiting on Paras

- [ ] PARAS-01 | Connect Google for parasbuilds.in and click "Allow sitemap resubmit" (unblocks GSC resubmit after apply) | My Website, Google card | PARAS
- [ ] PARAS-02 | Paste the Bing Webmaster API key | My Website, Bing card | PARAS
- [ ] PARAS-03 | Staging WP with REAL Rank Math, then Yoast (test.itzfizz.com was named) for B10-02 and RMA-33 | staging host | PARAS
- [ ] PARAS-04 | DataForSEO cap: raise it (Acenteus 50 prompts x 4 engines does not fit $10), or approve rotation (ENG-12) | ve_cost_caps | PARAS
- [ ] PARAS-05 | Connect acenteus-cca.com and share the pilot data; decide keywords per site vs per location | Acenteus WP | PARAS
- [ ] PARAS-06 | Faizan approves the Acenteus 50-prompt set | Shortlist tab | PARAS
- [ ] PARAS-07 | Copilot and UI spot checks: residential proxy, Copilot session, CAPTCHA decision (PDF-01, PDF-02) | VPS geo worker | PARAS
- [ ] PARAS-08 | Export the real Search Console generative AI report and the Bing AI Performance report, upload both, then fix the guessed column names (TODO 10.6, do last as asked) | CSV upload routes | PARAS
- [ ] PARAS-09 | Mongo Atlas network access decision | Atlas | PARAS
- [ ] PARAS-10 | Review and save the parasbuilds.in Business profile draft (never saved by a person) | My Website, Business tab | PARAS
- [ ] PARAS-11 | GTM: Google Cloud consent screen steps and DFVE_GTM_SCOPE=on; Clarity project ID and Data Export token | Google Cloud, Clarity | PARAS
- [ ] PARAS-12 | Content AI scope and monthly Claude budget (plan Q5; affects ENG-07, ENG-15, PDF-11, GOAL-07), Anthropic credit top-up if still out; confirm product name and white-label defaults | budget config, SEO-SUITE-PLAN.md | PARAS
- [ ] PARAS-13 | GEO readiness and content weights inside the new score (ENG-01): confirm the part weights, and whether any of the V1 model (30/20/15/15/10/5/5) carries over to the result trends | measure.py | PARAS
- [ ] PARAS-14 | Decisions recorded against the PDF: crawl.jsonl (PDF-10), suite automatic outputs vs per-change approval (PDF-15), port 80 (B9-04), plaintext VPS keys (B9-07) | TODO-NEXT.md | PARAS
- [x] ENG-21 | Confirm the daily Clarity pull as an exception to "free data weekly" (the export only returns 1 to 3 days) and record it in TODO-NEXT.md | engine/dfve/worker.py, TODO-NEXT.md | E5 | PARTIAL 2026-12-10: daily Clarity pull kept and recorded as an exception in worker.schedule_clarity and TODO-NEXT; CONFIRMED by Paras 2026-12-10: Clarity pulls daily, automatically
- [ ] PARAS-15 | Approve each release before it ships: 0.5.1 upload to parasbuilds.in (V051-03) and the server JSON switch from 0.4.1 | public/downloads | PARAS
- [ ] PARAS-16 | Approve commit, push and deploy of each fix batch (no agent commits or deploys on its own) | all repos | PARAS

## Deferred by the PDF (not counted)
- Elementor support for applying changes (later; Elementor UI is in RMB-03)
- GitHub pull request flow for coded sites (later)


## DEPLOYED 2026-12-10 e7df847
- Engine batch E1-E5 (ENG-01/03/04/05/10/11/13/16/19/20/22/23, GOAL-03, G14, G17 engine side): VPS /opt/dfve-engine updated, dfve-engine.service restarted 08:40:50 UTC, clean start. Backup /opt/dfve-engine-bak-20261210-083957.tgz. Next scheduled analysis writes opt-2 scores to ve_weekly_reports (no job triggered by hand).
- VPS runner engine side (VPS-03): vps_runs.py, config.py, llm_runs.py, measure.py deployed; `python -m dfve.vps_runs capabilities` = google_aio, gemini; DFVE_VPS_CLAUDE not set (Claude stays off on the VPS). VPS-01 and VPS-02 still open.
- App (Vercel prod dpl_CeeH1rw8hwZvfhawW4jbe4FwtL9T on app.doctorfizz.com): not_applicable decisions with reason (recDecision.js + decide routes), refresh allowance/state/refresh actions (refreshCore.js, refreshPolicy.js, SitesPanel), live-check crawl rules, PDF and shortlist edit fixes, first analysis waits for the plugin inventory. REF-01 to REF-04 remain open (engine refresh handling not built yet).
- Not shipped here (owned by other work): src/lib/seo/geo/** (collector.js, engineLock.js, extractors.js), scripts/geo-run-one.mjs, scripts/test-geo-extractors.mjs, scripts/fixtures/geo-extractors.

## Deploy 2026-12-14 (9876096)
- DEPLOYED 2026-12-14 9876096: admin full CRUD, refresh cost estimate fix, REF-05 per user refresh permission, REF-06 admin cost ledger (REF-06b Anthropic invoice reconciliation, REF-06c per stage costs), GEO private mode. App on Vercel (app.doctorfizz.com), engine on /opt/dfve-engine, GEO worker on /opt/drfizz. Live checks passed (admin and report APIs 401/405 signed out, engines google_aio, gemini, chatgpt, perplexity).
- Open: Atlas cluster near the 500 collection cap (clean old drfizz_paritytest databases); on a reused prompt set a deselected prompt stays approved (by D3 design).
