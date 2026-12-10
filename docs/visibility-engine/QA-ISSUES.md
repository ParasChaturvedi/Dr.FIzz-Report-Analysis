# DoctorFizz Visibility Engine: QA issues (2026-12-09)

**Goal (owner, final):** using our tool and our plugin, a connected site's SEO and GEO both reach 100/100.

What this review covered: the WP plugin at HEAD c747ef7 (the uncommitted 0.5.1 Compat work was left out), the Next.js app's plugin and site connect code, and the Python engine (`engine/dfve`). It was read-only. The engine suite passed on its own (220 passed, 303 s). Ten duplicate findings were merged into the findings they repeat (G01 into ENG-01, G07 into ENG-10, G09 into ENG-03, G11 and G12 into CONN-04, G13 into CONN-05, G15 into ENG-15, G16 into ENG-05, G19 into SEO-02 and SEO-03, G20 into ENG-23). False positives were dropped.

Owner rules applied: real data only, monthly cache for paid data, weekly for free data, no em or en dashes in UI copy, production db `drfizz` is read-only.

## Counts

### By severity

| Severity | Count |
|---|---|
| critical | 1 |
| high | 22 |
| medium | 26 |
| low | 21 |
| improvement | 5 |
| **total** | **75** |

### By area

| Area | critical | high | medium | low | improvement | total |
|---|---|---|---|---|---|---|
| Engine scoring, data and cost (ENG) | 1 | 8 | 7 | 7 | 0 | 23 |
| Plugin SEO suite (SEO) | 0 | 4 | 6 | 6 | 4 | 20 |
| Connector, app and apply flow (CONN) | 0 | 5 | 10 | 7 | 0 | 22 |
| Cross-cutting goal gaps (G) | 0 | 5 | 3 | 1 | 1 | 10 |

## All findings

Sorted by severity, then by how much each one blocks the 100/100 goal.

| ID | Severity | Area | Issue | Evidence | Fix | Effort |
|---|---|---|---|---|---|---|
| ENG-01 | critical | score definition | GEO and SEO scores are defined so that 100/100 cannot be reached | measure.py:57-58: SEO_W rankings 0.30, GEO_W citations 0.35 + mentions 0.25. These are outcome rates that competitors and AI engines control. SitesPanel.js:1174 promises "both scores to 100". | Owner decision. Split into an Optimisation score (technical, on-page, readiness, applied recs; reaches 100 when every fixable check passes) as the 100/100 target, and a Visibility index (rankings, citations, mentions, SoV) shown against baseline and the best competitor. Store both in ve_weekly_reports, show two rows in ScoreCard, fix the copy. | M |
| ENG-03 | high | score honesty | A score built from one part is shown as a full score, and missing GSC counts as a pass | measure.py:61-66 `_score` renormalises over the parts present. Readiness check 5 is 1.0 when there is no GSC snapshot. GEO can read 85 to 100 with zero AI answers. | Check 5 returns None without a GSC snapshot under 8 days old. Store score_complete and coverage. Do not publish a headline score when more than 30% of the weight is missing, and show "partial: readiness only" in KpiTile, the plugin dashboard and the PDF. | S |
| ENG-04 | high | SEO score coverage | Several rule families never affect the SEO score | TECH and ONPAGE sets omit Headings, Keywords, Search Console, Bing and others. gsc.* and wp.* are excluded from bad_tech. A site can score 100 while unindexed and with no H1. | Add Headings to ONPAGE. Count gsc.not_indexed, gsc.canonical_mismatch and wp.not_crawlable when that source was checked this run. Add a test that maps every v1.yaml family to one part or to an explicit NOT_SCORED set. | S |
| ENG-05 | high | score reachability | Rejected or intentional findings count against the score forever | measure.py counts all ve_findings of the latest crawl and never reads rec status. | Add a "not_applicable" decision with a required reason. Exclude those (rule_id, url) pairs from numerator and denominator, list them as accepted exceptions, and re-raise when the evidence hash changes. Apply utility_url_pattern to content.thin and title.too_short. | S |
| G03 | high | engine crawl / on_page | img.alt_missing counts noscript tracking pixels and decorative alt="" | crawl.py:360-361 collects every img before noscript is stripped and counts empty alt as missing. A Meta Pixel fallback flags every page. | Skip img inside noscript, 1x1, role=presentation, aria-hidden and hidden images. Count only a missing alt attribute. Store offending src in evidence. Add a Meta Pixel regression test. | S |
| G08 | high | GEO readiness / FAQ | FAQ readiness treats normal service headings as questions | v1.yaml:214 question_pattern matches "What we do" and "Why choose us". signals.py:104-106 fires geo.faq_schema_missing at 2 or more. | Count only headings ending in "?" or interrogative plus auxiliary, excluding we/us/our. Add a plugin faq_schema field that builds FAQPage from real Q and A blocks, with preview and rollback. | M |
| G06 | high | rec lifecycle | Applied recs are re-created when the finding still fires; approved recs are never resolved | analyze.py existing = [proposed, approved, rejected], so applied is excluded and duplicates are inserted. Resolution needs status proposed. | Include applied in existing. Each crawl sets applied recs to verified or applied_not_fixed with new evidence. Resolve approved recs that no longer fire. liveCheck.classify runs the length and keyword rules on the rendered title. | M |
| G05 | high | copy convergence | Approved title copy is checked by a looser rule than the crawl rule | copywriter.py:171 `_keyword_ok(within=0.4)` against v1.yaml:439 keyword_first offset of 3 characters. Several recs can target seo_title on one URL. | copywriter.check() runs the same predicates as the crawl rules (min/max, keyword offset, separator, stale year). Merge all seo_title and seo_description findings per URL into one rec. | M |
| CONN-04 | high | apply field contract | App and engine accept only seo_title and seo_description; AIOSEO apply is hidden | changes/route.js:41 returns 400 "bad field" for robots, canonical, focus_keyword and rolled_back notices. assets/admin.js:233 excludes aioseo though Adapters/Aioseo.php exists. | Vendor one fields.json into app and engine and validate from it (always accept rolled_back). Engine emits robots noindex for page.noindex_in_sitemap and thin utility URLs, and canonical for mismatches. Drop the aioseo guard. Gate new fields on plugin_version >= 0.5.0. | M |
| CONN-05 | high | automation | No server-to-plugin channel; nothing applies, syncs or configures unless an admin clicks | Only the public /verify route exists. Every action starts in wp-admin AJAX (ajax_apply with a confirm per rec). | Signed pull on heartbeat and a 15 minute dfve_poll cron: POST /api/plugin/queue returns approved auto_apply recs, sync_now and a settings bundle (modules, llms, AI crawler policy, Organization, local business). Apply via Changes with rollback. Opt-in auto apply, "Approve and apply", bulk "Apply all approved", module deep links in fix text. | L |
| G02 | high | plugin release | Production serves plugin 0.4.1, which has none of the score-fixing modules | public/downloads/doctorfizz-visibility.json is 0.4.1; the zip has 19 connector files only. 0.5.0 is held on purpose. | Ship 0.5.1 after the PHP suite and the Rank Math/Yoast staging test, with signing (CONN-03) and version gating (CONN-18). Until then, mark recs needing 0.5.x as "needs plugin update" in SitesPanel. | M |
| ENG-02 | high | GEO measurement | Brand mentioned and cited use substring regex with no word boundaries | llm_runs.py brand_re has no boundaries; brand_terms includes the bare host label (3+ chars) and site_name; cited is true when any cited title matches. | Add (?<![\w]) and (?![\w]). Drop host labels under 4 chars or common words unless in profile names. Stop auto-using site_name. SERP engines: cited means domain match only. Re-score on drfizz_paritytest, then backfill. | S |
| ENG-08 | high | rec resolution | kw.* recs are auto-resolved when the DataForSEO pull did not happen | When ranked_keywords is skipped, capped or errors, no kw rule fires, and the resolve loop does not treat kw. as a data rule. | Add "kw." to the data-rule prefixes and mark it checked only when dfs status is ok. Add a capped-pull test. | S |
| ENG-09 | high | baseline comparability | New keyword set versions appear almost weekly and reset the baseline | geo.run rebuilds the shortlist weekly; shortlist.py:442-444 saves a new version on any signature change; target.py:434 keys the baseline on versions. | Rebuild only on the month's first geo job or after a manual edit. Carry the baseline across versions and compute deltas on the keyword and prompt intersection. Flag version changes in the report. | M |
| SEO-01 | high | sitemaps / llms.txt / IndexNow | Noindex is read only from _dfve_robots, but in auto mode robots writes go to Rank Math/Yoast/SEOPress meta | lib/Crawl/Indexable.php:172 queries only _dfve_robots. instant-indexing/Watcher.php:85-88 same, and ignores pt defaults and post_password. Writers.php:121-142 routes to the foreign adapter. | Add Indexable::is_noindex() via Changes::get_field('robots') plus type, taxonomy, author, global defaults and post_password. Union the known storage keys in noindex_ids() SQL. Add the keys to Invalidation::META_KEYS. Test with Rank Math sitemap off. | M |
| SEO-02 | high | Changes/Writers | Writers picks the adapter by which SEO plugin is installed, not by who prints the output | Writers.php:95-112 and class-dfve-inventory.php:151-165 know only 4 plugins. SEOPress with Titles off: we print _dfve_* but write _seopress_*. TSF or Slim SEO: we write _dfve_* while titles-meta is silent. | Resolve per field from the output owner via Compat::should_output and Compat::owners. Return WP_Error dfve_no_writer for owners without an adapter, telling the user to turn on take over. Use the same resolver in DFVE_Apply::keys() and inventory. Add SEOPress and TSF tests. | M |
| SEO-03 | high | connector fallback | Connector own_title/own_description print raw _dfve values next to TSF/Slim SEO tags and ignore off mode and variables | class-dfve-apply.php:34-35 always hooks; 274-290 gate only on seo_plugin none, with no Variables::replace. Removed only in Frontend.php:97,105 when the module prints. | When TitlesMeta\Module exists, remove both hooks in Module::boot(). Without the suite, gate on empty(Compat::owners()) and skip values containing "%". | S |
| SEO-04 | high | titles-meta / social / schema (Woo) | Shop page title, description, robots, canonical and OG are ignored | titles-meta/Context.php:162-167 treats the Shop page as a post type archive with no object; no is_shop or wc_get_page_id anywhere. | In Context::from_query, attach get_post(wc_get_page_id('shop')) as object when is_shop(), keeping kind pta and subtype product. Same in social and schema collectors. Add a Woo stub test. | S |
| CONN-02 | high | apply retry queue | Queued "applied" records undo live, approved changes on any non-5xx reply | class-dfve-dashboard.php:146-150 network error only for 0 or 5xx; flush_pending (158-185) rolls back on 401 clock, 403 expired, 404, 409. Queue silently cut to 100. clear() keeps dfve_pending_changes. | Undo only on explicit refusal codes (not_approved, text_mismatch, wrong_page added to 409 replies). Keep the rest queued with backoff and last_error. Clear or rebind PENDING on clear() and reconnect. Dropped-entries counter with a notice. App accepts a late applied on a resolved rec when the text matches. | S |
| CONN-01 | high | plugin identity | Cloned staging sites impersonate the production connection | DFVE_Store::save_connection stores site_url (store.php:30-41) but nothing reads it. verifySignedRequest (sites.js:248-299) checks only id, key and signature. | Plugin compares home_url() with the stored site_url before each signed call and shows a copy/moved notice on mismatch. Send home_url in heartbeat and inventory. App returns url_mismatch, stores it, shows it in SitesPanel. | M |
| ENG-06 | high | paid data loss | AI answer runs are saved only after the whole pass, so a crash pays again | llm_runs.py runs all calls, extracts brands, then one insert_many. Cost is ledgered per call. | Upsert each run doc as it returns (status pending) under a unique index on site, versions, month, prompt, engine, run number. Extract brands afterwards. Compute todo from stored docs. | M |
| ENG-07 | high | Claude cost caps | Claude spend has no cap, and unpriced models are not recorded | budget check/reserve is DataForSEO-only. record_claude skips when claude_usd returns None (only two models priced). | Add provider anthropic per-site and global caps in ve_cost_caps. Wrap every messages.create in a reserve. Price unknown models at the Opus rate with a warning. Show Claude spend in SitesPanel. | M |
| CONN-03 | high | updater | Self-updater installs an unsigned zip from a mutable URL and forces auto-update everywhere | class-dfve-updater.php info() trusts download_url with no pin, hash or signature. auto() returns true regardless of the owner toggle. Unversioned zip name. | Ed25519-sign each zip, embed the public key, put sha256 and signature in the JSON, verify in upgrader_pre_download. Pin to the DFVE_APP_URL host. Versioned zips. Respect opt-in. Rollout percentage by hash(site_id). | M |
| ENG-10 | medium | rankings data source | Rankings part ignores the weekly rank checker and uses frozen positions | measure.py uses gpos.get(keyword) or the shortlist build-time position; GSC snapshot has no age limit; ve_rank_checks only feeds rank_summary. | Per keyword: this week's ve_rank_checks, then GSC under 8 days, else "not measured" (out of the denominator). Never use the build-time position. Store the source. Use rank_group, not rank_absolute. | S |
| G14 | medium | scoring granularity | Per-URL binary scoring: site-wide blockers barely count, one template defect zeroes a part | technical/on_page = 1 - URLs with any finding / pages. site.sitemap_missing is one URL. | Score each part as a weighted checklist: fixed weights for site checks, per-rule pass share for page rules. Normalise URLs and count only crawled URLs. | M |
| G10 | medium | GEO readiness / AI crawlers | Plugin offers "block training crawlers", then the engine fails readiness for it | Bots.php marks GPTBot, ClaudeBot, Google-Extended, Applebot-Extended as training. crawl.py:664 and signals.py:93-96 fail on any blocked bot. Costs about 8 GEO points. | Fail check 1 only for search and user-fetch agents. Report training blocks as informational, with Google-Extended as a warning (Gemini grounding). Share one bot classification JSON between plugin and engine. | S |
| G04 | medium | GEO readiness / schema | LocalBusiness subtypes our plugin outputs (Dentist, Plumber) fail geo.org_schema_missing | v1.yaml:217 has 9 fixed types; signals.py:101 set check. local-seo Business.php replaces the @type with the subtype. | Engine accepts any Organization or LocalBusiness descendant (ship the list, including Business::TYPES). Plugin outputs @type [subtype, "Organization"]. Add a test on the plugin's graph. | S |
| ENG-11 | medium | data freshness | Weekly report reads GSC, GA4, Bing and crawl snapshots of any age | measure.py find_one sorted by created_at with no age filter. | 8-day window for GSC, GA4, Bing; 14 days for the crawl. Otherwise None, add to missing with the date, store *_snapshot_at. | S |
| ENG-13 | medium | share of voice | Headline SoV uses every brand named, not tracked competitors | measure.py sov = ours / (ours + all other brands); engine_sov uses tracked competitors; _is_us is a substring test. | Headline SoV uses the tracked-competitor definition summed over engines; expose the all-brands share as its own metric. Word-boundary _is_us. | S |
| ENG-12 | medium | budget vs prompt set | USD 10 cap cannot fit the prompt set; the same tail prompts are always dropped | PER_PROMPT sums to 0.123; month_plan takes prompts[:n] in code order. | Rotate by month, stratified by campaign, or size the set to the budget. Show "N of M prompts measured". | S |
| ENG-16 | medium | score latency | Applied fixes do not move the score until the next weekly crawl | measure.py reads only the latest ok crawl. | After a confirmed live check, re-crawl only the changed URLs, re-run rules into delta findings, publish a provisional score labelled as such. | M |
| CONN-06 | medium | first analysis | First analysis is queued before the inventory exists; those recs never get post_id or apply | connect/key/route.js:49 enqueues analyze at connect; backfill only covers proposed recs without copy. | Requeue analyze with delay (10 min, up to 6 times) when last_inventory.completed_at is missing. Backfill post_id and apply on open recs whose URL is now in the inventory. | S |
| CONN-10 | medium | apply coverage | Homepage (latest posts), terms, author and archive pages cannot be applied | DFVE_Apply::apply accepts only published posts; inventory covers public post types only. | Add term and home items to the inventory. Extend ajax_apply and the app check to object_type/object_id via Changes::set_field('term'). Add a site_option adapter for the home title and description. | L |
| CONN-07 | medium | inventory reporting | Inventory reports the foreign plugin's fields after take-over; Compat and module state are never reported | class-dfve-inventory.php builds item['seo'] by seo_plugin() keys. | Build item['seo'] from Changes::get_field() with owner. Add active modules, Compat::report(), sitemap URL, llms status and IndexNow owner to the heartbeat. Store them in sanitizeMeta and use them in engine families. | M |
| ENG-15 | medium | monthly copy throughput | Suggested copy capped at 60 meta and 20 long items a month | copywriter.py:45-46 MAX_META=60, MAX_LONG=20, monthly gate in analyze. | Size by Claude budget (after ENG-07), chunk, prioritise by score impact, allow a second run when budget remains. | S |
| SEO-07 | medium | instant-indexing | Meta-only SEO changes (bulk edit, rollback, editor meta) never queue IndexNow | Queue::add only from Watcher.php status transitions and Rest.php manual. | Fire dfve_change_applied from Changes::set_field and rollback; queue IndexNow when the module serves it, blog_public=1 and the post is indexable (SEO-01 resolver). Replace the synchronous ping in ajax_apply. | S |
| SEO-05 | medium | React admin Settings | Saving a module form and switching tabs reloads stale values; the next save reverts the change | src/admin/screens/Settings.js:44 and :53 call api.saveModule without updating state. | Merge res.values into settings after save, as the General tab does. SchemaForm posts only changed keys. | S |
| SEO-06 | medium | editor panel | Editor panel writes _dfve_* and previews our templates while Rank Math/Yoast print and the engine writes their fields | Writers.php:121-142 routes engine and bulk writes to the foreign adapter; editor-panel Meta.php registers _dfve_* directly. | While another owner holds title/description, show General and Social read-only with the owner's live values, or route saves through Changes::set_field. Add a "Switch to DoctorFizz" link. | M |
| SEO-08 | medium | schema cache / cache purge | Schema object cache and page cache purge miss meta-only and foreign-adapter writes | schema/Module.php cache_key() uses ID + post_modified_gmt + settings; cache-purge seo_key() matches only _dfve_ keys. | Per-post schema_gen counter bumped by dfve_change_applied and _dfve_ updates, included in cache_key. seo_key() recognises every adapter's keys. Route bulk edit and rollback through Purger::post. | S |
| ENG-14 | medium | pipeline robustness | A failed crawl skips the week's geo and measure; retries have no backoff | analyze enqueues geo only on crawl ok; geo.run has no try/except. | Enqueue geo even on crawl failure; wrap llm_runs.run so measure.build always runs; next_attempt_at backoff in jobs.fail; re-queue failed analyze after 24 h; job-scoped crawl ids. | M |
| CONN-09 | medium | inventory sync | Daily full re-sync stored forever; offset paging can skip items; a failed sync waits a day | inventory.php daily() always calls start(); inventory/route.js insertOne per batch with no cleanup. | Keyset paging, retry backoff, delta sync with a weekly full sync, push single posts on save. App deletes older sync_ids per site (keep 2). | M |
| CONN-11 | medium | liveness / WP-cron | Heartbeat relies on one WP-cron event that is never re-created | schedule() only at connect and activation; access.js STALE_DAYS = 3. | Re-schedule on admin_init when missing; heartbeat from ajax_data when older than 20 h; warn on DISABLE_WP_CRON; app probes /verify before marking silent. | S |
| CONN-12 | medium | apply ordering / IndexNow | Apply pings IndexNow and purges before recording; timeouts leave live but unlogged changes; IndexNow ignores blog_public | ajax_apply: check (20 s), write, purge, indexnow (15 s), then record_change (20 s). | Queue the applied record before the write and mark sent after success. Move purge and IndexNow to the async hook (SEO-07), skip when blog_public=0 or another owner. set_time_limit(90). | S |
| SEO-09 | medium | redirections | Auto redirects cover only the edited object, not child pages or %category% post URLs | AutoRedirect.php has no child or descendant handling. | Snapshot descendant permalinks (cap 500) and, for %category% structures, posts in the term. Diff after save, batch Rules::auto, log overflow. | M |
| SEO-10 | medium | permalinks | Category-base stripping hijacks a page whose slug equals a category path | CategoryBase.php:58 adds literal rules ahead of page rules with no collision check. | Detect collisions on enable and on category create/edit; exclude colliding categories; list them in the Permalinks panel and Tools. | S |
| CONN-08 | medium | app site identity | Sites keyed by host only; a second WordPress on the same host hijacks or revokes the first | sites.js issueSiteCredentials findOne({key_id, host}); revokeSites matches bare host. | Identify by normalizeSiteUrl (host plus path) in lookup and revocation; keep key approval on the host; migrate with site_url_norm. | S |
| CONN-13 | medium | connect robustness | Ownership callback re-enters the site while connect holds a PHP worker; errors are flattened | connect.php:40-52 synchronous; sites.js verifyPluginHoldsCode uses redirect manual. | Two-phase connect with a polled finish. App follows one same-domain redirect and returns specific codes (redirect, rest_blocked, timeout, dns) with tailored help text. | M |
| CONN-14 | medium | secret storage | Rotating WordPress salts silently disconnects the site | store.php key from wp_salt('auth'); decrypt null makes is_connected() false with no notice. | Show a "credentials need a refresh" notice with reconnect that reuses site_id. Prefer a DFVE_SECRET_KEY constant. | S |
| CONN-15 | medium | account link code | 6-digit code, 3 windows and a 10 per 10 min cap is brute-forceable over months | access.js MAX_SITE_TRIES=10, LOCK_MINUTES=10, steps -1/0/+1: about 0.43% a day. | 8+ alphanumeric characters, now and now-1 only, escalating lockout (1 h then 24 h), WP admin notices on link attempts. | S |
| G18 | low | plugin vs engine thresholds | Plugin passes 30-60 char titles; the engine flags under 50 | ARCHITECTURE.md:258 and src/editor/lib/analysis.js:14 titleMin 30 vs v1.yaml:19-20 title_min 50. | Set plugin defaults to 50-60 and 120-160, or send the engine thresholds in the dashboard payload. | S |
| ENG-19 | low | readiness formula | FAQ and question-gap checks are diluted toward 1.0 | check 4 divides by all crawled pages; check 5 divides by a fixed 10. | FAQ denominator = eligible pages with 2+ real question headings; check 5 = gap queries over question queries. Store denominators. | S |
| ENG-20 | low | crawl coverage | Scores use at most 500 crawled URLs with no disclosure | config.py:41 MAX_PAGES 500. | Store discovered_urls, show "scored on N of M pages", rotate pages weekly above the cap. | S |
| ENG-17 | low | LLM Mentions gate | A month where every LLM Mentions call errored still counts as done | llm_mentions.py:98-100 returns cached when any doc exists; error docs inserted at :132. | Gate on status ok or empty per target; retry errored targets on later weekly jobs within budget. | S |
| ENG-18 | low | prompt set creation | Prompt set row written before its prompts; a crash leaves an empty active set | shortlist.py:611 then :613; geo.py builds only when no active set exists. | Insert prompts first or insert the set as pending and flip; treat an active set with 0 prompts as missing. | S |
| SEO-18 | low | image-seo | Automatic alt text overwrites intentional alt="" on decorative images | image-seo/Attributes.php:121-123 missing() true for null or "". | missing() true only for null; fill "" only with overwrite_alt on. Fix with G03. | S |
| SEO-16 | low | Woo Product schema | priceValidUntil is invented when there is no sale end date | woocommerce/Reader.php:131 falls back to end of next year. | Use only get_date_on_sale_to(), otherwise omit. | S |
| SEO-15 | low | schema author / Article | Author schema uses Gravatar placeholder and maybe-redirected archive URLs; wordCount breaks on non-Latin scripts | schema/Collector.php:325 get_avatar_url(); :259 str_word_count(). | get_avatar_data with default 404 and omit when not found; use user_url or first sameAs when archives are off; Unicode word split. | S |
| SEO-17 | low | take-over / Compat | take_over prints duplicates next to AIOSEO, SEOPress, TSF or Slim SEO | Compat::decide returns true for take_over; TakeOver.php:12, 93-116 handles only rankmath and yoast. | take_over_ready requires every owner to be suppressible; otherwise report "deactivate <plugin>" in Compat::report. | S |
| CONN-18 | low | version reporting | No minimum or latest plugin version logic in the app | Release JSON 0.4.1 vs HEAD 0.5.0; no route compares versions. | Read LATEST from the JSON, define MIN_PLUGIN_VERSION, return update_required/available, SitesPanel badge, gate features by version. | S |
| CONN-16 | low | clock skew | Sites with skewed clocks fail every signed call | sites.js:256 returns 401 with no code. | App returns code clock; plugin stores an offset from the Date header and retries once. | S |
| CONN-17 | low | deactivate / uninstall | Deactivation and uninstall no longer notify the app; paid jobs keep running up to 3 days | Plugin.php deactivate_blog only unschedules; DFVE_Connect::on_deactivate (connect.php:136) is not hooked. | Non-blocking signed heartbeat state deactivated; app pauses the site and live_sites skips it; uninstall calls /disconnect. | S |
| SEO-14 | low | change-log rollback | Rollback skips dfve_edit_advanced_meta for robots, canonical and schema | change-log/Rest.php can_change() checks only apply and edit caps. | Require dfve_edit_advanced_meta for advanced-level fields in can_change and can_rollback; add a test. | S |
| CONN-22 | low | change-log notify | Rollback notifications can be dropped by WP-cron de-duplication | wp_schedule_single_event with an identical payload is rejected within 10 min. | Add event_id and event_at to the payload; send once immediately, cron as fallback. | S |
| CONN-20 | low | capabilities | Connector AJAX requires manage_options, ignoring dfve_* caps | class-dfve-dashboard.php:44-49 guard(). | dfve_apply_changes for apply, rollback, decide; dfve_manage_connection for connect, sync, link code. | S |
| CONN-21 | low | app SSRF guard | assertPublicHost is check-then-fetch and misses some mapped ranges | sites.js isPrivateIp misses ::ffff:172.16/12, 169.254, 100.64, 64:ff9b::/96; lookup separate from fetch. | Normalise mapped addresses, block 64:ff9b::/96 and 2002::/16, pin the resolved IP with an undici Agent lookup. | S |
| SEO-19 | low | redirections performance | Above 5,000 exact redirects every uncached request runs a DB query | Matcher.php:33 BLOOM_MAX 5000; :406 drops the filter above it. | Store the bitset in a non-autoloaded option, raise the cap to about 50k. | S |
| CONN-19 | low | tests | No automated tests for connector classes | tests/php does not load class-dfve-{connect,client,store,dashboard,updater}.php. | tests/php/connector.php with stubbed wp_remote_post: shared signature vector with Node, flush_pending status matrix, ajax_apply refusal, updater inject. | M |
| ENG-22 | low | worker throughput | One sequential FIFO worker stalls as sites grow | budget._held is in-process (budget.py:66). | Allow several workers, move the hold to Mongo, add a priority field for manual and first-connect jobs. | M |
| ENG-23 | low | test infrastructure | Engine tests share drfizz_paritytest with fixed site ids, so parallel runs interfere | Solo run: 220 passed. Failures came from parallel sessions, not test order. | Per-session db (drfizz_paritytest_<pid>, dropped at end) or uuid-suffixed site ids in conftest. | S |
| ENG-21 | low | cadence rule | Clarity is pulled daily although free data is weekly | worker.schedule_clarity queues daily. The Clarity export only returns 1 to 3 days, so this may be deliberate. | Confirm with the owner and record the daily exception in TODO-NEXT. Do not switch to weekly unless data loss is accepted. | S |
| G17 | improvement | SitesPanel UX | No path-to-100 view | measure.py stores only part aggregates; readiness checks are discarded. | Store readiness_checks and per-part blocker counts by rule. Show blockers per part in ScoreCard and points plus apply mode in RecRow, sorted by points. | M |
| SEO-12 | improvement | llms.txt (GEO) | llms.txt lists newest posts by date and ignores pillar flags and key pages | robots-txt/LlmsSource.php:98 ORDER BY post_date_gmt DESC. | Front page, pillar posts, pages by menu_order and depth, then recent posts. Optionally take an engine-ranked list via CONN-05. | S |
| SEO-13 | improvement | editor analysis (GEO) | No GEO checks, and pages without a focus keyword score high | content-analysis/Rest.php candidates() reads only our focus_kw key with LIMIT before filtering. | Add GEO checks (answer-first intro, question H2/H3, list or table, FAQ, updated date, author box, outbound citation). Missing keyword fails one check. Read via Changes::get_field, LIMIT after filtering. | M |
| SEO-11 | improvement | schema per-post types | Per-post schema picker allows only Article types | schema/Editor.php:264 restricts to ARTICLE_TYPES. | Form templates for Service, Product, Event, Course, Recipe, VideoObject, Person, JobPosting, SoftwareApplication with required-property checks. Expose a schema Changes field after CONN-04. | L |
| SEO-20 | improvement | multilingual | No WPML or Polylang integration | No wpml, polylang or pll_ references at HEAD. | Compat/Multilingual helper: per-language sitemaps, hreflang alternates, llms.txt language filter, template string translation. | L |

## Goal 100/100 gap map

What stands between a connected site and 100/100, by score part. "Blocks" means no plugin action can close the gap until the fix lands.

**1. The target itself (blocks everything)**
- ENG-01: 30% of SEO and 60% of GEO are outcome metrics. Until the owner picks a definition, 100/100 is not reachable by any site. Every other fix below improves accuracy and progress, but not reachability.

**2. Score honesty (the number must mean something before chasing it)**
- ENG-03, ENG-11, ENG-20: partial, stale or sampled data presented as a full, current score.
- ENG-02, ENG-13: GEO citation, mention and SoV inflated or inconsistent.
- ENG-10: rankings use frozen positions, so the part barely moves.

**3. Score parts a site cannot reach 100 on today**
- Technical and on-page: ENG-04 (families not scored), ENG-05 (exceptions count forever), G03 (pixel and decorative alt), G14 (binary per-URL scoring), G18 (editor says pass, engine says fail), G05 and G06 (applied fixes re-fire or come back).
- GEO readiness: G08 (FAQ false positives), G10 (our own bot option fails readiness), G04 (our own LocalBusiness subtype fails), ENG-19 (diluted checks).
- Rankings and visibility: ENG-09 (baseline resets), ENG-12 (tail prompts never measured).

**4. Fixes the tool finds but the plugin cannot apply**
- G02: production plugin is 0.4.1, so schema, sitemaps, llms.txt, alt text and bot rules have no plugin path.
- CONN-04: only title and description are accepted; AIOSEO sites cannot apply at all.
- CONN-10, CONN-06: homepage, terms and first-batch recs have no apply.
- ENG-15: copy for large sites takes months.

**5. Fixes applied but not effective on the live page**
- SEO-02, SEO-03, SEO-06, SEO-17: writes go to fields nobody prints, or duplicates are printed.
- SEO-01, SEO-07, SEO-08: noindex, IndexNow and caches do not follow the change.
- SEO-04: WooCommerce Shop page meta ignored.
- CONN-02: queued records undo live fixes.

**6. "All automatic on plugin connect"**
- CONN-05: no server-to-plugin channel, so nothing applies or configures without a click.
- CONN-07, CONN-11, CONN-14, CONN-17: the app does not know the plugin's real state or loses the site silently.
- ENG-16: applied fixes show no score movement for up to a week.
- G17: users cannot see what blocks 100.

**7. Cost and reliability (keeps the monthly data flowing)**
- ENG-06, ENG-07, ENG-14, ENG-17, ENG-18, ENG-22.

**8. Safety and trust (not score-moving, but must hold before wide rollout)**
- CONN-01, CONN-03, CONN-08, CONN-13, CONN-15, CONN-16, CONN-21, SEO-14.

## Fix plan

Batches are grouped so that no two batches in the same wave edit the same file. Where a file is shared, the batch notes which one must go first. The 0.5.1 Compat work in progress touches `lib/Compat` and modules: Batches P1 and P2 must start from that agent's commit, not from c747ef7.

### Wave 1 (engine, independent of the plugin)

| Batch | IDs | Files |
|---|---|---|
| E1 Score definition and honesty | ENG-01 (needs owner decision first), ENG-03, ENG-04, ENG-05, ENG-10, ENG-11, ENG-13, ENG-19, ENG-20, G14, G17 | engine/dfve/measure.py, engine/rules/v1.yaml (family to part mapping only), engine tests, app ve_weekly_reports readers, SitesPanel.js ScoreCard/KpiTile/RecRow, rec decide route (not_applicable) |
| E2 Crawl signals and readiness rules | G03, G04 (engine part), G08 (engine part), G10 (engine part) | engine/dfve/crawl.py, engine/dfve/signals.py, engine/rules/v1.yaml readiness section (merge after E1 if both touch v1.yaml), shared bot classification JSON |
| E3 Rec lifecycle and copy | G05, G06, ENG-08, ENG-15, CONN-06 | engine/dfve/analyze.py, engine/dfve/copywriter.py, recommend/families, app liveCheck, connect/key/route.js |
| E4 GEO runs, budget and pipeline | ENG-02, ENG-06, ENG-07, ENG-09, ENG-12, ENG-14, ENG-17, ENG-18 | engine/dfve/llm_runs.py, budget.py, shortlist.py, target.py, geo.py, llm_mentions.py, paid_cache.py, jobs; SitesPanel Claude spend tile (after E1) |
| E5 Worker and tests | ENG-16, ENG-21, ENG-22, ENG-23 | engine worker.py, jobs, budget.py hold (after E4), tests/conftest.py, TODO-NEXT.md note for ENG-21 |

### Wave 2 (plugin suite)

| Batch | IDs | Files |
|---|---|---|
| P1 Writer resolution and output ownership | SEO-02, SEO-03, SEO-06, SEO-17, CONN-07 (plugin part) | lib/Changes/Writers.php, includes/class-dfve-apply.php, includes/class-dfve-inventory.php, modules/titles-meta/Module.php and Frontend.php, lib/Compat (after the 0.5.1 agent), modules/importer TakeOver.php, modules/editor-panel, tests/php/changes.php |
| P2 Noindex, change events, caches, IndexNow | SEO-01, SEO-07, SEO-08, SEO-14, CONN-22 | lib/Crawl/Indexable.php, lib/Crawl/Invalidation.php, lib/Changes (dfve_change_applied hook, after P1), modules/instant-indexing, modules/schema/Module.php, modules/cache-purge, modules/change-log/Rest.php |
| P3 Schema, Woo and GEO output | SEO-04, SEO-15, SEO-16, G04 (plugin part), G08 (faq_schema field), SEO-12, SEO-11 | modules/titles-meta/Context.php, modules/social, modules/schema/Collector.php and Editor.php, modules/woocommerce/Reader.php, modules/local-seo/Business.php, modules/robots-txt/LlmsSource.php |
| P4 Admin and editor UX | SEO-05, SEO-13, G18, SEO-18, G10 (plugin part) | src/admin/screens/Settings.js, SchemaForm, src/editor/lib/analysis.js, modules/content-analysis/Rest.php, ARCHITECTURE.md, modules/image-seo/Attributes.php, Bots.php (shared JSON from E2) |
| P5 URLs and redirects | SEO-09, SEO-10, SEO-19 | modules/redirections (AutoRedirect.php, Matcher.php), modules/permalinks/CategoryBase.php |
| P6 Multilingual | SEO-20 | new lib/Compat/Multilingual, sitemap and llms touch points (after P2 and P3) |

### Wave 3 (connector and app)

| Batch | IDs | Files |
|---|---|---|
| C1 Connector reliability (plugin side) | CONN-02, CONN-11, CONN-12, CONN-14, CONN-16 (plugin part), CONN-17, CONN-20, CONN-19 | includes/class-dfve-dashboard.php, class-dfve-store.php, class-dfve-client.php, class-dfve-connect.php, lib/Plugin.php, tests/php/connector.php. CONN-12 needs the P2 hook. |
| C2 Site identity and auth (app side) | CONN-01, CONN-08, CONN-13, CONN-15, CONN-16 (app part), CONN-21 | src/lib/plugin/sites.js, access.js, src/app/api/plugin*/connect routes, SitesPanel identity notice; CONN-01 plugin check goes in C1's files, so run after C1 |
| C3 Apply field contract and coverage | CONN-04, CONN-10, CONN-09, CONN-07 (app part) | fields.json (vendored to app and engine), src/app/api/plugin*/changes/route.js, inventory/route.js, assets/admin.js, inventory.php, engine families (after E3) |
| C4 Automation channel | CONN-05 | new /api/plugin/queue route, plugin dfve_poll cron and settings apply, SitesPanel "Approve and apply" and bulk apply (after C1 and C3) |

### Wave 4 (release)

| Batch | IDs | Files |
|---|---|---|
| R1 Signed release and version gating | CONN-03, CONN-18, G02 | includes/class-dfve-updater.php, release build script, public/downloads/doctorfizz-visibility.json and versioned zips, app version checks, SitesPanel update badge. Ship 0.5.1 only after P1 to P2, C1 and the PHP suite plus the Rank Math/Yoast staging test pass. |

## Status 2026-12-10 (wave after e7df847, reviewed READY, uncommitted, not deployed)

The full line per ID is in MASTER-PENDING.md. "Fixed, pending deploy" means the code and tests are done in ~/dev/drfizz and ship with the next engine (VPS) and app (Vercel) deploy.

| ID | Status |
|---|---|
| ENG-02 | Fixed, DEPLOYED 2026-12-10 00958be (engine). Production backfill (llm_runs.rescore_runs) is for the owner |
| ENG-07 | Fixed, DEPLOYED 2026-12-10 00958be (engine caps already deployed; Claude spend in SitesPanel, admin only) |
| ENG-09 | Fixed, DEPLOYED 2026-12-10 00958be (both sides of the deltas on the shared baseline prompts) |
| ENG-16 | Engine deployed; SitesPanel, PDF and admin console display fixed, DEPLOYED 2026-12-10 00958be. Open: plugin dashboard |
| G10 | Engine deployed; SitesPanel and PDF display fixed, DEPLOYED 2026-12-10 00958be. Open: Bots.php + plugin UI (P4) |
| CONN-08 | Fixed, DEPLOYED 2026-12-10 00958be |
| CONN-09 | App part fixed, DEPLOYED 2026-12-10 00958be. Open: plugin part (C3) |
| CONN-13 | App part fixed, DEPLOYED 2026-12-10 00958be. Open: plugin part |
| CONN-15 | App part fixed, DEPLOYED 2026-12-10 00958be (escalating lock). Open: 8 character code in the plugin |
| CONN-16 | App part fixed, DEPLOYED 2026-12-10 00958be (code clock + server_time). Open: plugin offset (C1) |
| CONN-18 | App part fixed, DEPLOYED 2026-12-10 00958be. Open: G02 release (0.5.1, PARAS-15) |
| CONN-21 | Fixed, DEPLOYED 2026-12-10 00958be |
