# DoctorFizz WordPress plugin: requirements audit

Written 2026-12-09 (read-only audit, no code changed).

Sources read:
- the full session transcript 63b9ec4d (owner messages from 2026-12-07 to 2026-12-09, including queued messages and question-card answers);
- transcript b2a8ad99 (parasbuilds.in revamp, no plugin requirements in it);
- memory notes (plugin connector, recs goal, real data only, scope);
- the PDF spec DF-PRODUCT-SPEC-01 (9 pages), TODO-NEXT.md, SEO-SUITE-PLAN.md, and SPEC-GAP-AUDIT-2026-12-07.txt by reference;
- code: plugin repo `~/dev/doctorfizz-wp-plugin` (HEAD c747ef7, tag v0.5.0, working tree clean), app repo `~/dev/drfizz` (HEAD d6883e5), and engine `~/dev/drfizz/engine/dfve`.

Status key:
- **DONE**: built, with evidence.
- **PARTIAL**: something is still missing; the row says what.
- **NOT STARTED**
- **BLOCKED (Paras)**: waiting on an action only Paras can take.
- **IN PROGRESS**: a workflow is running now.

Owner quotes are Paras's own words, shortened, with the date (Hinglish kept as written).

---

## 0. Current release state (read this first)

| Item | State | Evidence |
|---|---|---|
| Latest plugin build | v0.5.0, committed and tagged | plugin c747ef7, tag v0.5.0 |
| Version the server offers | **0.4.1** (the 0.5.0 release is held) | drfizz d6883e5; `public/downloads/doctorfizz-visibility.json` says "0.4.1" |
| parasbuilds.in | still runs 0.4.1 | memory note, 2026-12-07 late |
| Why 0.5.0 is held | parasbuilds.in prints its own SEO from custom theme code (title, description, canonical, OG, JSON-LD, robots.txt). 0.5.0 detects only known SEO plugins, so it would print duplicates. | assistant message 2026-12-09 09:23; memory |
| Fix: v0.5.1, which detects SEO output from foreign code | **IN PROGRESS** (workflow wf_8cac14dd-b8b). Nothing is in the plugin repo yet; the working tree is clean. | `git status` clean; only HeadScanner.php exists (slice 1, a duplicate counter) |

---

## 1. Owner instructions and decisions (chronological)

| # | Date | Owner said (short) | Requirement | Status | Evidence / what is missing |
|---|---|---|---|---|---|
| 1 | 12-07 05:51 | "esa plugin bnana hai ki kisi bhi wordpress website pe install krke ... apne tool se connect" | Installable WP plugin that connects any WP site to DoctorFizz | DONE | plugin 997977c onward; connect via key `src/app/api/plugin/connect/key` |
| 2 | 12-07 05:57 | "1. private 2. Staging test site test.itzfizz.com" | Private distribution; staging on test.itzfizz.com | DONE (private, self-hosted updater) / PARTIAL (staging) | The test.itzfizz.com staging site was **never used**. Tests ran on WordPress Playground and on the live parasbuilds.in. |
| 3 | 12-07 06:21 | "plugin pe work start kro end to end bnao as per pdf sabkuchh exact" | Build every PDF item | PARTIAL | See section 2. Blocks 9 and 10 are open, and so are the Phase 4 staging test and the acceptance runs. |
| 4 | 12-07 06:23 to 06:34 | DoctorFizz issues its own API keys; only admin (Paras) sees and generates them; plugin connects only on a matching key; "sidebar me visible hi ni hona chahiye ... kisi other user ko" | Admin-only key system, invisible to other users | DONE | `src/lib/plugin/apiKeys.js`, `PluginKeysPanel.js`, `/api/admin/plugin-keys` (403 for non-admins), env PLUGIN_KEY_ADMINS; drfizz 03a77d1 |
| 5 | 12-07 06:27 | Generate form: client name, website, access period in days, months or years (like a subscription) | Key details + expiry | DONE | apiKeys.js; extend, revoke and disconnect actions; an expired key returns 403 `code=expired` |
| 6 | 12-07 07:15 | Admin enters how many websites (1, 2, 3) with their links; one account per site; verify by website, not email | Multi-website keys, one site to one account, link by website | DONE | keyWebsites/keyHosts, hostConflict; app 1b6c7a5 |
| 7 | 12-07 07:17 | Account link code "har 30sec me change hota rhega" | Rotating link code | DONE | TOTP 30 s, single use, 5 tries then a 10 minute lock (memory); plugin 0.3.1 hides it once linked (714d921) |
| 8 | 12-07 07:12 | Ask for the primary website; if the plugin is connected, show its data | My Website flow | DONE | `src/app/api/plugin-sites`, SitesPanel |
| 9 | 12-07 07:15 | "plugin install button bhi do ki install krske wo 1 click me" | One-click install | PARTIAL (by design) | Download zip + open the site's wp-admin upload page. A true one-click install needs a WordPress.org listing, and Paras chose private. |
| 10 | 12-07 07:29 | "plugin icon bhi doctorfizz ka logo hona chahiye" | DoctorFizz logo as the menu icon | DONE | `assets/menu-icon.png`, plugin 8ccfdd8 |
| 11 | 12-07 07:01 | "use logo and brandkit of doctorfizz tool only" | Brand kit in the plugin UI | DONE for the v0.3 dashboard; PARTIAL for the suite | The React suite screens (v0.5.0) have not been reviewed against the brand kit. |
| 12 | 12-07 06:58 | "interface ui plugin dashboard ... 20years UI designer ... everything as per pdf in the dashboard only" | WP dashboard shows every PDF stage | PARTIAL | Stage dashboard in `assets/admin.js` (v0.3.0). Open: the Measure/Stage 07 fields from Block 8 are not shown in the WP dashboard (TODO 8.x). The dashboard has not been moved into the React app (plan Phase B). |
| 13 | 12-07 07:34, 09:12 | Not connected: blur everything, "pura page aana chahiye dashboard jaisa", download button + steps | Full-page install guide in My Website | DONE | SitesPanel; app commits 2026-12-07 |
| 14 | 12-07 07:37 | "agar link ki hui site ka plugin baad mein hata diya gaya, tab bhi blur aur popup" | Removal or deactivation shows the blur again | **PARTIAL, REGRESSED by decision 3b** | Deactivation no longer calls `/api/plugin/disconnect`: `DFVE_Connect::on_deactivate()` is unhooked (`includes/class-dfve-connect.php:130-142`). The app now notices only after 3 days with no check-in (STALE_DAYS). Needed: a "deactivated" ping that leaves the local connection in place. |
| 15 | 12-07 07:36, 07:37, 07:28 | "sab kuchh tested hona chahiye without any bugs ... 2-3 check and verify" | Repeated verification | PARTIAL | Many review passes ran, but the PDF acceptance runs (Block 10) and real Rank Math/Yoast tests are not done. |
| 16 | 12-07 08:52 | "$10 do abhi ke liye ... har site ka show bhi kro ki abhi tk kitna spend" | $10 per site per month cap + spend shown | DONE | `src/lib/plugin/budget.js`, 8675900 |
| 17 | 12-07 11:55 | Cost cap: "don't show it in the plugin dashboard ... show it only to admin" | Cost hidden from the plugin and from non-admins | DONE | memory 2026-12-07 evening (`limits` sent to admins only) |
| 18 | 12-07 09:23 to 09:25, 10:23, 10:28 | Analysis must run automatically when a site connects; full site audit + recs; "yeh sb automatically hona chahiye" | Auto analyze on connect + weekly | DONE | engine analyze queued on connect + scheduler (e2ca1b6) |
| 19 | 12-07 10:25, 12-09 09:29 | "recommendations ... ka motive sirf 1 hi hai site ka seo and geo 100% krna"; "hmara last goal ... seo and geo 100/100" | Every rec serves SEO/GEO 100 | **PARTIAL** | See section 5: the score formula cannot reach 100 through the plugin alone, and some rec families do not count toward either score. |
| 20 | 12-07 11:02, 11:03 | 100% of GSC/GA4 data pulled and analysed; Google connect shared both ways with the dashboard | GSC/GA4 pull + shared connection | DONE | `src/lib/plugin/googleSite.js`, b08e1eb |
| 21 | 12-07 11:05 | Sidebar My Website item fully black when active | UI | DONE | memory |
| 22 | 12-07 11:20, 11:37 | GEO; "to kro na yeh bhi" (Copilot/AIO/AI Mode, URL Inspection, Bing + CSV, shortlist editing, sitemap resubmit) | Build each item | DONE, except Copilot (PARTIAL) | Copilot browser run is OFF (needs a residential proxy and a session; CAPTCHA concern) |
| 23 | 12-07 11:55 to 12:09 | Admin sidebar item, full data on who did what, CRUD, a dropdown per client/user | Admin console | DONE | `AdminConsole.js`, `/api/admin/console` |
| 24 | 12-07 12:10 | Updates should appear under the plugin in WP Plugins; "6:15 ni abhi kro instant" | Self-updater + instant check | DONE | 0.4.0 c02a9e0, "Check again" skips the cache e5fdfc5 |
| 25 | 12-07 12:10 | "isko bhi krdo test": shortlist/prompt edit, sitemap resubmit, Bing, admin fix | Test them | PARTIAL | Shortlist and prompt edits were tested live. Sitemap resubmit is BLOCKED (Paras must click "Allow sitemap resubmit"). Bing was connected by Paras on 12-08, but the Bing crawl-issue and URL-submit paths are only mock-tested. |
| 26 | 12-07 06:42 | Faizan items "workable bnado baadme test krlenge" (Acenteus GSC/GA4, Bing key, 50-prompt approval, pilot data, keywords per site vs per location, Copilot method) | Ready for Acenteus | BLOCKED (Paras/Faizan) | Acenteus is not connected; Block 10.1 to 10.3 are open |
| 27 | 12-08 06:41 | "bing key for doctorfizz? or for every user" | Per-site-owner Bing key | DONE | `bingSite.js` |
| 28 | 12-08 06:42 | AI CSV column names: "note it and export in the end once entire plugin developed" | Verify the CSV columns at the very end | NOT STARTED (deliberately last) | TODO 10.6 |
| 29 | 12-08 08:46, 08:48 | "everything data which is paid should be monthly not weekly"; cached for a month | Paid data monthly | DONE | 756f3e1, 7423420 (`ve_paid_cache`) |
| 30 | 12-08 09:28 | "gsc, ga jaise gtm bhi connect krna hai" | GTM connect | BLOCKED (Paras) | Built (34e5135) but OFF until the Tag Manager API is enabled + consent screen scope + `DFVE_GTM_SCOPE=on` |
| 31 | 12-08 09:30 | "heatmap Microsoft clarity bhi add krna" | Clarity | PARTIAL / BLOCKED (Paras) | App pull built; needs Paras to paste the token; metric names unconfirmed. The optional "plugin installs the Clarity tag" from TODO is NOT STARTED. |
| 32 | 12-08 09:30 | "Copilot, bing and chatgpt visibility bhi" | Engine cards | PARTIAL | Cards built. Copilot data needs the Bing AI CSV or the browser run (OFF). |
| 33 | 12-09 06:01 | "rank math ke sabhi features ... basic + advance + jo useful hai ... a to z complete easy to use, highly cutomisable ... jisse rank math use na krna pde" | Full Rank Math replacement + extras | PARTIAL | Phase A (105 rows, 22 modules) built in v0.5.0 but **not released**. Phase B (108 rows) and Phase C (101 rows) are NOT STARTED. |
| 34 | 12-09 06:21 | 4 decisions (question card) | See section 3 | DONE in plan, applied in code | SEO-SUITE-PLAN.md "Decisions by Paras" |
| 35 | 12-09 07:07 | 3 later decisions (question card) | See section 3 | DONE | slice 2 791920d (role defaults), Plugin.php deactivate |
| 36 | 12-09 07:46 | UI/UX redesign, advanced, organised, brand kit (Connected websites screen) | App redesign | DONE (deployed af5c0e5) | Not yet checked with real data in every state (job failed, expired, unverified, added by URL) |
| 37 | 12-09 08:32 | "sab fixes or development krke live krdo" | Release | PARTIAL | v0.5.0 released, then held |
| 38 | 12-09 09:22, 09:26 | "test pass hone ke baad upload kro or live test kro"; "upload krdena parasbuilds pe khud hi" | Upload v0.5.1 to parasbuilds.in through the signed-in wp-admin, then live test from outside | NOT STARTED (waits for v0.5.1) | |
| 39 | 12-09 09:21 | "upload to hua ni parasbuilds pe fir test kaha kiya" | Do the live test on a real site, not only Playground | NOT STARTED | Same as 38 |
| 40 | 12-09 09:28 | "puri chat achhe se analyse krlena plugin ka kuchh bhi miss na hojaye" | This audit | DONE | this file |
| 41 | standing | Real data only (2026-10-22): "kahi bhi demo, ya dummy data ... ni hona chahiye" | No fake values | DONE in reviewed code, with caveats | No mock data shipped. Rank Math scores are deliberately not imported. Open: bulk edit shows the post title as the SEO title placeholder (it looks like a value; it is placeholder text only). Clarity metric names and the AI CSV columns are guessed until real data arrives. |
| 42 | standing | No em or en dashes in UI copy | No dashes | DONE in the plugin (scan of src/admin, assets/admin.js, includes, modules, lib: 0 hits) / PARTIAL in the app | `src/app/components/admin/PluginKeysPanel.js` lines 20, 43, 44 and 400 render "—" as the empty value (admin-only screen) |
| 43 | standing | Scope: change only what is asked | | DONE | Reviewers reverted unrequested `assets/admin.js` rewrites |
| 44 | 12-09 (today's finding) | Custom theme or plugin SEO on a live site must be detected, and no customer names in code | Generic detection of foreign head output | IN PROGRESS | v0.5.1 workflow; see section 0 |

---

## 2. PDF spec items for the plugin (DF-PRODUCT-SPEC-01)

| PDF item | Status | Evidence / gap |
|---|---|---|
| Plugin is a thin client; stores only the site key and job IDs (p.6) | PARTIAL by decision | It now also holds the whole SEO suite (decision 1) and the change log. This is fine, but the PDF's "thin client" line no longer matches. |
| Connect the site (p.6, Phase 4) | DONE | API-key connect, HMAC + nonce, encrypted secret |
| Sync: inventory of posts and pages + heartbeat | DONE | `includes/class-dfve-inventory.php`, `/api/plugin/inventory`, `/heartbeat`. Open (plan 5.4): inventory should read our own fields when the suite owns them, resolve templates, and include terms, home and archives. Check after 0.5.1. |
| Dashboard + recommendations in WP (p.6) | PARTIAL | `assets/admin.js` stages. Measure/Stage 07 fields missing (TODO 8.x). |
| Owner approves; nothing applied without approval (p.3, p.9) | DONE | `/api/plugin/changes` "check" before any write; approved recs only |
| Apply approved meta changes through Rank Math or Yoast (decision 4, Phase 4) | DONE for SEO title + meta description on posts (Rank Math, Yoast, SEOPress, own fields). PARTIAL otherwise. | The app route accepts only `seo_title`/`seo_description` (`src/app/api/plugin/changes/route.js:41`). The engine only emits those two. The plugin field registry also has focus_keyword, robots and canonical, but no app or engine path uses them. image_alt and redirect are not in `fields.json`. There are no term, home or archive targets. AIOSEO: the server side supports it, but the browser UI still refuses it (`assets/admin.js:233, 247`). |
| Rollback (Phase 4, p.9) | DONE | `lib/Changes/Changes.php` (restores only while the value is unchanged); Playground test passed |
| Purge cache after apply (p.7) | DONE | `modules/cache-purge` |
| Ping IndexNow (p.6, p.7) | DONE, with a gap | `modules/instant-indexing` (queued). Gap: the dashboard's `ajax_apply` still calls IndexNow synchronously (`includes/class-dfve-dashboard.php:230`). |
| Resubmit sitemap through the GSC API (p.7) | DONE in code, BLOCKED (Paras) live | App `applyFollowup.js` (16d536a). parasbuilds' Google connection is read-only until Paras clicks "Allow sitemap resubmit". |
| List changed URLs for manual Request Indexing (p.7) | DONE | Block 7.1 |
| Live check that the change is visible (Block 7.2) | DONE | `liveCheck.js`. Risk: on a site whose theme prints its own title or description, our applied value is not what is live, or is printed twice. v0.4.1 already prints `_dfve_description` in wp_head when there is no SEO plugin (`class-dfve-apply.php`), so an apply on parasbuilds today would duplicate the description. |
| Changes collection feeds Measure annotations (p.7) | PARTIAL | Only engine-approved applies reach the app. Edits made in the suite (editor panel, bulk edit, import, redirects) are logged locally only and never sent to DoctorFizz, so Measure cannot annotate them. The "manual change log" (E7b) is still open. |
| Non-WordPress sites: same web app + checklist CSV (decision 8) | DONE | Block 7.3 (add by URL, meta/file/DNS verify, `/api/plugin-sites/checklist`) |
| Phase 4 done-when: "Installs on a staging copy, applies one approved meta change and rolls it back" | **NOT STARTED** | TODO 10.4. Needs a staging WP **with Rank Math or Yoast** (test.itzfizz.com was named on 12-07). Playground runs used stubs, not the real plugins. |
| Phases 1 to 3 and 5 acceptance runs (Acenteus) | NOT STARTED / BLOCKED | TODO 10.1, 10.2, 10.3, 10.5 |
| Security non-negotiables relevant to the plugin | PARTIAL | Signed requests and the encrypted secret are done. Block 9 (202 + jobId, immutable snapshots, `.geo-sessions` encryption, evidence check before save, score parts link to evidence) is NOT STARTED. |
| Elementor (decision 5) | Deferred by PDF | Plan Phase B (builder adapters) |
| GitHub PR for coded sites | Deferred by PDF | |

---

## 3. SEO suite decisions

| Decision | Date | Status | Evidence |
|---|---|---|---|
| D1 One self-hosted plugin (suite + connector) | 12-09 | DONE | One plugin; updater `includes/class-dfve-updater.php` |
| D2 On-page features free for every site; engine features need a paid connected account | 12-09 | PARTIAL | Modules carry an `account` flag (Registry). There is no paid-plan check yet. "Connected" is treated as "paid", and engine-only Phase B/C features do not exist yet. |
| D3 Auto coexistence, one-click import + switch, duplicate check before suggesting deactivation | 12-09 | PARTIAL | Auto mode, importer + take over and `DuplicateCheck.php` are built. Missing: detection of **custom theme or plugin SEO** (v0.5.1 in progress); a re-check after the other plugin updates (plan 3.13); importers for AIOSEO and SEOPress (Phase B). Never tested against the real Rank Math or Yoast plugins (only stubs). |
| D4 React admin with a build step | 12-09 | DONE | `src/admin` builds into `build/` |
| Later 1: Titles and meta ON by default | 12-09 07:07 | DONE | M02 default on. Depends on 0.5.1 so it does not double up on custom-SEO sites. |
| Later 2: Editors and authors get the SEO panel | 12-09 07:07 | DONE | Role defaults in slice 2 (791920d); schema stays admin-only |
| Later 3: Deactivate keeps connection and data; uninstall deletes only if ticked | 12-09 07:07 | DONE | `lib/Plugin.php::deactivate()`, `uninstall.php`. Side effect: requirement #14 regressed (see section 1). |
| Defaults: name "DoctorFizz Visibility", white label in Phase C, Google Indexing API in Phase C, AdSense dropped, Content AI on the monthly Claude budget | 12-09 | Recorded | Not confirmed by Paras; still defaults |
| Open plan questions not answered: Content AI scope (Q5), price beyond D2 | | BLOCKED (Paras) | Anthropic credit was exhausted per the earlier memory note; check it before Content AI |

---

## 4. SEO suite scope ("all Rank Math features, free + Pro, A to Z")

| Area | Status | Evidence / gap |
|---|---|---|
| Phase A: 105 rows, 22 modules (titles-meta, editor panel, content analysis, social, schema core, sitemaps, redirects, 404, breadcrumbs, robots/llms/AI bots, image SEO, IndexNow, local single location, Woo product schema, links rules, permalinks, importer RM/Yoast, bulk edit, change log, tools, cache purge, connect) | BUILT, NOT RELEASED | plugin 654f462, 791920d, 09bfefe, 7af7e37, c747ef7 (`lib/Core/Registry.php:89-110`) |
| Phase A acceptance checks 1 to 13 (plan section 4) | PARTIAL | Playground passed: 4 (partly), 8 (no-connection part), 9, 10 (deactivate/reactivate), 11. **Not done:** 1 (output parity vs real Rank Math and Yoast on 20 URLs), 2 and 3 with the real plugins, 5 (10,000-rule redirect benchmark), 6 (front-end budgets), 7 (Rich Results Test), 12 (switch-off test), 13 (importer parity on real data), 10 (uninstall on multisite) |
| Phase B: 108 rows (schema builder, multi-location, full Woo, HTML/news/video sitemaps, link index + broken links, analytics in WP, AIOSEO/SEOPress importers, Elementor, CSV, hreflang, admin bar, CLI, dashboard into React, and more) | NOT STARTED | |
| Phase C: 101 rows (GEO panels, decay, cannibalisation, Content AI, llms-full, white label, and more) | NOT STARTED | |
| Easy to use (Simple/Advanced views, setup wizard) | DONE for Phase A | `lib/Setup/Wizard.php`. Auto-configure from crawl is Phase B. |
| Highly customisable (toggles, filters) | DONE for Phase A | module toggles, `dfve_*` filters |
| Signed update packages, beta channel, rollback to the previous version (plan 3.11) | NOT STARTED | The updater serves an unsigned zip from app.doctorfizz.com |
| Compatibility matrix WP 5.8 to latest, PHP 7.4 to 8.4 (plan 3.12) | PARTIAL | WP 7.2 on PHP 8.3 and 7.4 only |
| PHPUnit / wp-env / golden files / PHPCS (plan 3.12) | PARTIAL | Custom PHP test harness (`tests/php/*.php`, about 1000 tests) + Jest + a Playground run. No wp-env, golden files or PHPCS run. |

### Known gaps reported by build and review agents (still open in code today)

| Gap | Verified in code today | Where |
|---|---|---|
| `assets/admin.js` (connector dashboard) still says "this plugin (no SEO plugin found)" in take over mode, and blocks AIOSEO apply in the browser | Yes | `assets/admin.js:233, 247, 261` (agents were told not to touch this file) |
| AIOSEO's own cache is not cleared after a write or rollback | Yes (no cache call in `lib/Changes/Adapters/Aioseo.php`) | |
| Yoast term meta has no writer, so term writes under Yoast are refused | Yes (`Adapters/Yoast.php` header) | |
| IndexNow sent synchronously in the dashboard's `ajax_apply` | Yes | `includes/class-dfve-dashboard.php:230` |
| image_alt and redirect missing from `fields.json`; no copy in the app or engine | Yes: fields are seo_title, seo_description, focus_keyword, robots, canonical | `lib/Changes/fields.json` |
| Bulk edit shows the post title as the SEO title placeholder, not the rendered template | Yes | `src/admin/screens/BulkEdit.js:477` |
| A settings import (Transfer.php) that switches modes skips the change-log re-point | Reported, not re-checked | |
| Changes that bypass the meta API (direct SQL) are not logged | By design | |
| Take over readiness is all or nothing across sources; a Yoast import also opens take over against Rank Math | Reported | importer review |
| Category base strip only while no SEO plugin is active; may need a rewrite flush after Rank Math is removed | Reported | |
| Importer job lock can stick for 120 s if `new_job()` throws early | Reported | |
| Rank Math schema templates import, IndexNow key import, re-check after the source plugin updates | Reported open in slice 3 review | |
| Hook removal for Yoast Premium redirects and Rank Math modules is unverified against current releases | Reported | needs real-plugin test |
| Real Rank Math and Yoast never installed in a test | Yes | Playground used stubs |

---

## 5. Final goal: SEO 100/100 and GEO 100/100 (owner, 2026-12-09)

Context: parasbuilds.in shows SEO 31/100 and GEO 37/100 in the app.

### How the scores are computed today (`engine/dfve/measure.py:55-199`)

- **SEO score** = weighted mean of the parts that have data:
  - technical: weight 0.35;
  - on_page: weight 0.35;
  - rankings: weight 0.30.
- **GEO score** = weighted mean of:
  - citations: weight 0.35;
  - mentions: weight 0.25;
  - readiness: weight 0.40.
- A part with no data is dropped and the remaining weights are re-normalised. A site with no AI runs gets a GEO score from readiness alone.
- **technical** = 100 × (1 − URLs with any finding in families Technical, Indexing or Links, except `gsc.*` and `wp.*` rules ÷ pages fetched).
- **on_page** = 100 × (1 − URLs with any finding in families Titles, Meta descriptions, Content, Structured data or Accessibility ÷ pages).
- **rankings** = share of shortlisted keywords (main location) at position 10 or better (GSC position, else DataForSEO).
- **citations** = share of this month's answered AI runs in which our site is cited (all engines, all prompts, all 3 passes).
- **mentions** = share of those runs in which the brand is named.
- **readiness** = mean of 5 checks:
  1. AI bots not blocked in robots.txt;
  2. llms.txt present;
  3. Organization/LocalBusiness/Person schema present;
  4. 1 − (pages with question headings but no FAQPage schema ÷ pages);
  5. 1 − min(1, gsc.question_gap findings ÷ 10).
- Note: the V1 master architecture's GEO model (30% citation presence, 20% brand presence, 15% citation position, 15% intent match, 10% cross-engine consistency, 5% freshness, 5% topic coverage) is **not** what the engine uses. Paras should choose one.

### Component by component

| Component | Rules feeding it | Engine detects? | Plugin can fix automatically today? | Missing to reach 100 |
|---|---|---|---|---|
| Tech: `site.sitemap_missing` | Indexing | Yes | Yes, if the sitemaps module outputs (on by default; silent where another plugin prints a sitemap) | Nothing once v0.5.x is live. On custom-SEO sites, confirm the sitemap is not suppressed by safe-silent mode. |
| Tech: `page.sitemap_redirect`, `page.noindex_in_sitemap` | Indexing | Yes | Yes, indirectly: our sitemap lists only indexable, non-redirecting URLs | Only when our sitemap is the one in use. Nothing feeds this back as an "apply". |
| Tech: `canonical.other`, `gsc.canonical_mismatch` | Indexing | Yes | No. The plugin can write canonicals (`fields.json` has canonical), but the engine never emits canonical fixes and the app route rejects anything but title/description. | Engine `apply_field=canonical` + app whitelist + admin UI apply button |
| Tech: `page.http_error`, `page.unreachable`, `links.broken_internal`, `internal_links.via_redirect` | Technical / Links | Yes | No. Redirects module exists (manual). No automatic 301 for a 404 target, and no link rewrite. | Engine-proposed redirect fix (`redirect` field) + Phase B broken-link / bulk link update with preview and rollback |
| Tech: `internal_links.orphan_money_page`, `under_linked`, `missing_cluster_links`, `not_in_home_nav` | Links | Yes | No (body or menu edits) | Phase B `internal_link` field (block-aware insert, preview, rollback). Decision 4 says body edits stay manual until rollback is proven: needs Paras's OK. |
| Tech: `site.lang_missing`, `site.viewport_missing`, `page.needs_js`, `clarity.js_errors` | Technical | Yes | No (theme or front-end code) | Out of plugin reach. Flag as "theme fix". The score can never reach 100 while these exist. |
| On-page: `title.*`, `meta.*`, `meta_rules.keyword_first`, `dash_separator`, `stale_year_title`, `answer_first` | Titles / Meta descriptions | Yes | Yes for posts with a WP post_id and Claude copy: seo_title / seo_description apply flow. Global templates (M02) fix missing or duplicate titles site-wide. | Only 1 of 45 recs on parasbuilds was apply-able (needs copy + post_id). Missing: terms, home and archive targets; bulk "apply all approved"; copy for every title/meta finding (Claude budget is monthly). On custom-SEO themes our value is not output: v0.5.1 must offer take over or apply must refuse. |
| On-page: `meta_rules.unsourced_claim` | Titles | Yes | No (needs a source; human review) | Manual |
| On-page: `schema.missing`, `brand.schema_name` | Structured data | Yes | Partly: the schema module outputs one graph on every page when on (fixes "missing" site-wide). No apply path for schema values. | Phase B `schema` field; on custom-schema themes, take over or merge |
| On-page: `img.alt_missing` | Accessibility | Yes | Yes for output: image-seo auto alt (`%filename%`/`%title%` templates) | Auto alt from file names is low quality. Real alt text needs an `image_alt` apply field (not in `fields.json`) or AI alt (Phase C). |
| On-page: `content.thin`, `freshness.*`, `intent.*`, `answer_first.*`, `evidence.*` | Content | Yes | No (body edits; facts are never auto-edited by rule) | Manual by design. Content AI (Phase C) could draft, but a person must accept. 100 needs every page clean, so a human content workflow is required. |
| Not scored: `h1.missing`/`h1.multiple` (Headings), `kw.striking_distance_title` (Keywords), `gsc.*`, `bing.*`, `ga4.*`, `clarity.*` other than js_errors, `gtm.*` | | Yes | Some | These recs do not move either score, which conflicts with "every rec serves SEO/GEO 100". Decide: add them to a score part or lower their priority. |
| Rankings (30% of SEO) | outcome | Yes (GSC/DFS/rank worker) | No (outcome metric) | 100 needs **every** shortlisted keyword (30 to 50) in the top 10. That is unrealistic for most sites, and the shortlist deliberately includes positions 4 to 20. |
| Citations (35% of GEO) | outcome | Yes (DataForSEO LLM Responses + AIO/AI Mode) | No | 100 needs the site cited in every run of every prompt on every engine. Only ~6 prompts × 3 runs fit the $10 cap (open decision from Block 6). Copilot is not run. |
| Mentions (25% of GEO) | outcome | Yes | No | Same as citations. Off-site work (listings, PR, reviews) is outside the plugin. |
| Readiness 1: AI bots not blocked | GEO | Yes | Yes: robots-txt module AI crawler switches (default: nothing blocked) | Only if our robots.txt is served (a physical robots.txt file or theme output wins). No engine→plugin apply; the user toggles it. |
| Readiness 2: llms.txt | GEO | Yes | Yes: robots-txt module serves `/llms.txt` | Release v0.5.1. Confirm it is not silenced on custom-SEO sites. |
| Readiness 3: Organization/Person schema | GEO | Yes | Yes: schema graph `#organization`/`#person` (Graph.php) | Needs the business profile name/logo; silent where the theme prints schema unless taken over |
| Readiness 4: FAQPage schema on question-heading pages | GEO | Yes | No automatic fix: the FAQ block exists (`modules/schema/Blocks.php`) but must be added by hand per post. FAQ rich results are gone (AI extraction only). | Auto FAQPage from existing question headings (new feature) or an engine "add FAQ block" apply |
| Readiness 5: GSC question gaps (≤10) | GEO | Yes (needs GSC) | No (content) | Content work |

**Bottom line:** with today's formula, the plugin can lift sitemap, schema-present, title/meta (posts only), alt text, llms.txt and AI-bot checks. Rankings, citations and mentions (65% of GEO, 30% of SEO) are outcome metrics that no plugin write can force to 100. Content-family findings need human edits. An honest product either:
- (a) redefines 100 as "every fixable finding fixed + full readiness", with outcomes reported separately; or
- (b) keeps outcomes in the score and states that 100 is a ceiling, not a target.

This is a Paras decision; it also touches the PDF honesty rule.

---

## 6. Release and update flow

| Item | Status | Evidence / gap |
|---|---|---|
| Self-updater from app.doctorfizz.com JSON + zip | DONE | `class-dfve-updater.php`, `public/downloads/doctorfizz-visibility.json` |
| Instant "Check again" | DONE | e5fdfc5 |
| Version reported to the app after update | DONE | fa97345 |
| Asset cache-busting | DONE | 1193d83 |
| Release only after tests pass, then upload to parasbuilds.in myself, then live test from outside (owner 12-09) | NOT STARTED | Waits for 0.5.1 |
| Generic safe-silent mode on upgrade for sites with custom SEO | IN PROGRESS | v0.5.1 |
| Signed packages, beta channel, roll back to the previous version | NOT STARTED | plan 3.11 |
| Upgrade path 0.4.1 → 0.5.x keeps `_dfve_history` (migration) | DONE in code | `lib/Changes/Migration.php` (re-run safe after the review fix). Not yet run on a live site. |

---

## 7. GTM / Clarity / engine cards (plugin relevance)

These live in the app and engine, not in the WP plugin. The plugin shows none of them yet. Plan M17 (analytics inside WP: GSC, GA4, rank tracker, tag manager) is Phase B and NOT STARTED.
- GTM: BLOCKED (Paras: Google Cloud steps).
- Clarity: BLOCKED (Paras: token). The optional "plugin installs the Clarity tag if missing" is NOT STARTED.
- Copilot: browser run OFF (needs a residential proxy and a session, plus a CAPTCHA decision).

---

## 8. Needs Paras

1. Click "Allow sitemap resubmit" for parasbuilds.in (Google card).
2. Provide a staging WP with **real** Rank Math or Yoast installed (test.itzfizz.com was named) for the Phase 4 apply + rollback test and the Phase A checks 1, 2, 3, 12 and 13.
3. Decide the meaning of "100/100" (section 5) and which GEO model (engine 35/25/40 vs V1 30/20/15/15/10/5/5).
4. DataForSEO cap: raise it, rotate prompts, or keep ~6 prompts × 3 runs per month (Block 6 open decision).
5. Approve body or link edits beyond meta: decision 4 keeps body edits manual until rollback is proven.
6. GTM Google Cloud steps; Clarity token; residential proxy for Copilot; save the Business profile.
7. Acenteus: connect the site, Faizan's 50-prompt approval, pilot data; keywords per site vs per location.
8. Real Search Console generative AI and Bing AI Performance CSV exports (do last).
9. Content AI scope and Claude budget (plan Q5); confirm the name and white-label defaults.

---

## 9. Must do before calling the plugin complete (prioritised)

Added after sections 10 and 11. Do these alongside items 1 to 3 below:
- **Close the 32 Phase A (P0) parity defects in section 11.1.** v0.5.0 was called "Phase A done" without them. The worst: 18 schema types + form editor; schema validator; own FAQ/HowTo/TOC blocks; legacy Rank Math TOC/rich-snippet block and contact/local shortcodes (content breaks when Rank Math is switched off); Yoast add-on and Redirection imports; "redirect this post".
- **Close the PDF items listed in section 10** that are not done (also in TODO-NEXT "Pending from the PDF").

1. **Finish and test v0.5.1 (foreign SEO output detection).**
   - It must handle sites like parasbuilds.in: theme or custom-code title, description, canonical, OG, JSON-LD and robots.txt.
   - Test on Playground with a custom-SEO fixture, then upload to parasbuilds.in through the signed-in wp-admin.
   - Live test from outside: exactly one of each tag, plus sitemap_index.xml, robots.txt and llms.txt; the app shows 0.5.1.
   - Also stop v0.4.1's apply from printing `_dfve_description` on top of a theme's description.
2. **Restore requirement #14.** On deactivation, send a "deactivated" status to the app (keep the local connection) so My Website blurs straight away, not after 3 days.
3. **Phase 4 PDF acceptance (TODO 10.4).** On a staging WP with real Rank Math and then real Yoast:
   - apply one approved meta change, then roll it back;
   - run Phase A checks 1, 2, 3, 12 and 13 (output parity, duplicate check, switch-off, importer parity).
4. **Widen the apply flow toward the SEO/GEO 100 goal.**
   - Field registry shared by the app, engine and plugin: canonical, robots, focus_keyword, image_alt, redirect.
   - Terms, home and archive targets.
   - The engine emits these fixes; the app route `changes/route.js` whitelist is extended; `assets/admin.js` can apply them.
   - Make every title/meta finding apply-able (copy + target).
5. **Fix the open code gaps from the reviews:**
   - `assets/admin.js` take over / AIOSEO messages and the AIOSEO apply block;
   - IndexNow inside `ajax_apply` moved to the queue;
   - Yoast term meta writer;
   - AIOSEO cache clear;
   - bulk edit placeholder showing the rendered template;
   - Transfer.php re-point;
   - importer lock;
   - take over readiness per source;
   - re-check duplicates after the other plugin updates (`upgrader_process_complete`).
6. **Send suite-side changes to DoctorFizz** (editor panel, bulk edit, import, redirects) as change records, so Measure annotates every change (PDF "changes feed Measure"; E7b).
7. **Score definition decision (section 5)** and alignment of the rules with it:
   - put Headings and Keywords findings into a score part or drop them;
   - add an auto FAQPage-from-headings option;
   - mark theme-only findings as "theme fix".
8. **WP dashboard parity:**
   - show Block 8 Measure/Stage 07 fields (TODO 8.x) and the per-target metrics in the plugin dashboard;
   - later, move the dashboard into the React app (Phase B).
9. **Release hardening:**
   - signed update packages + rollback channel (plan 3.11);
   - compatibility matrix beyond WP 7.2 (WP 5.8 to latest, PHP 7.4 to 8.4);
   - PHPCS/WPCS and the automated dash check in CI.
10. **Phase B (108 rows), then Phase C (101 rows)** of the SEO suite: required for the "Rank Math never needed" promise. Highest value first:
    - AIOSEO/SEOPress importers;
    - broken links and the link index;
    - multi-location;
    - full WooCommerce;
    - Elementor adapter;
    - analytics in WP;
    - HTML/news/video sitemaps.
11. **Block 9 (platform and security)** and **Block 10 acceptance runs** (Acenteus Phases 1, 2, 3 and 5; the AI CSV column check last, as Paras asked).
12. **Small app cleanups:**
    - "—" empty values in `PluginKeysPanel.js`;
    - check the redesigned Connected websites screen in every real state (failed job, expired key, unverified, added by URL);
    - D2 paid-plan check for engine features.

---

## 10. PDF spec checklist (DF-PRODUCT-SPEC-01, every item)

Owner request (2026-12-09): "make sure as per the PDF everything is done; if not, put it in pending."

Status key: **DONE**, **PARTIAL**, **NOT DONE**, **BLOCKED (Paras)**, and **DONE (changed by Paras)** where Paras overruled the PDF.

The evidence is drawn from:
- TODO-NEXT.md block status;
- SPEC-GAP-AUDIT-2026-12-07.txt;
- the memory notes;
- the code checks in this audit.

### Page 1: goal and headline numbers

| # | PDF item (p.1) | Status | Evidence / gap |
|---|---|---|---|
| 1.1 | Install on any website; first build is the WordPress plugin, then any CMS or coded site | DONE (WP) / PARTIAL (others) | WP plugin live (0.4.1). Non-WP sites can be added by URL with a checklist CSV (Block 7.3). There is no per-CMS integration (by design: same web app). |
| 1.2 | Reads site + real GSC, GA4 and Bing data | DONE | googleSite.js, bingSite.js, engine crawl. Live on parasbuilds.in (Bing has no data yet). |
| 1.3 | 30 to 50 keywords per site, editable any time | DONE | Block 3.1/3.4; shortlistEdit.js |
| 1.4 | 30 to 50 prompts per site, run on every engine | PARTIAL | Prompt set 30 to 50 is done. Only about 6 prompts × 3 runs fit the $10 cap; Copilot is not run. |
| 1.5 | Prompts run from the DoctorFizz VPS | DONE (changed) | DataForSEO from the VPS engine (PDF decision 1 recommends this). The VPS browser for Copilot is OFF. |
| 1.6 | Weekly prompt runs and rank checks | DONE (changed by Paras) | Paras 2026-12-08: paid data (AI runs) monthly, 3 passes a month (one per week); ranks weekly via the rank worker (ranks.py) |
| 1.7 | Goal engines: ChatGPT, Gemini, Claude, Copilot, Perplexity, AI Overviews, AI Mode | PARTIAL | 6 of 7. Copilot only through the Bing AI CSV (no CSV uploaded yet) or the OFF browser run. |
| 1.8 | Honesty rule: never claim the algorithm; correlation stated as correlation; blocked crawl / empty API says so | DONE, with one caveat | Block 8.5 verdict wording; `missing` lists. Caveat: a "100/100" target (section 5) needs care not to imply guaranteed outcomes. |

### Page 2: workflow and the Acenteus pilot table (each row must be automated)

| # | PDF item (p.2) | Status | Evidence / gap |
|---|---|---|---|
| 2.1 | 5-stage workflow; Measure feeds back into Shortlist; every change versioned | DONE | Blocks 3, 4 and 8.6 (measure_feedback.py); versioned ve_keyword_sets / ve_prompt_sets |
| 2.2 | GSC pull for posts, by country, last 3 months, regex cuts | DONE | Block 2.1 to 2.3 (gsc_api cuts) |
| 2.3 | Check every meta title/description against rules | DONE | meta_rules family |
| 2.4 | Read pages for stale facts (NI threshold, NLW, stale year headings) | DONE (UK facts seeded) / PARTIAL | freshness + ve_facts, 11 GB facts. Other countries have no facts table (India for parasbuilds). |
| 2.5 | Query intent vs page type | DONE | intent family |
| 2.6 | Brand consistency incl. CSV-loaded tables | PARTIAL | brand family covers body, meta and schema. Data files and CSV tables loaded outside the HTML are not checked (no crawl of CSV/data files found). |
| 2.7 | URL Inspection for target pages | DONE | pullGoogle URL Inspection (max 100 pages) |
| 2.8 | Run prompts on ChatGPT, Gemini, Copilot, Claude; cited vs listed | PARTIAL | Copilot missing (see 1.7) |
| 2.9 | Competitor citation facts (price range, survey, capability page); FAQ only for AI extraction | DONE | citation_gap family; Block 5.12 FAQ wording |
| 2.10 | Add answer-first blocks, sourced tables, case study proof; resubmit URLs to Google and Bing | PARTIAL | Recs + copy exist. Body edits stay manual (decision 4). Bing SubmitUrlBatch after apply and the GSC sitemap resubmit are built. The resubmit is BLOCKED (Paras click). |
| 2.11 | Pilot numbers are the test data for Phases 1 and 2 | BLOCKED (Paras) | Acenteus not connected (TODO 10.1, 10.2) |

### Page 3: stages 01 to 04

| # | PDF item (p.3) | Status | Evidence / gap |
|---|---|---|---|
| 3.1 | Analyze inputs: site URL, sitemap, target locations, business profile (services, brands, case studies, competitors) | DONE / PARTIAL | Block 1. The parasbuilds profile has never been saved by a person (draft only): BLOCKED (Paras). |
| 3.2 | Analyze runs: crawl (doctorfizz-site-crawler, writes crawl.jsonl) | PARTIAL | The Python engine crawl writes ve_crawls in Mongo. There is no crawl.jsonl file pointer (the data model p.7 says "pointer to stored crawl.jsonl"). Equivalent, but not as specified. |
| 3.3 | GSC with regex cuts; GA4 landing pages, conversions, AI referrers; Bing query stats; DataForSEO ranked keywords | DONE | Blocks 2, B (googleSite, bingSite, dataforseo.py) |
| 3.4 | Outputs: page inventory, query to page map, regex cut tables, technical issues, index status per key URL | DONE | Analysis tab; index_status |
| 3.5 | Shortlist inputs: DataForSEO volume, difficulty, intent, SERP features per location | DONE | Block 3.2 |
| 3.6 | Keyword scoring; prompt-set-architect from GSC questions + fan-out; 3 campaigns | DONE | Block 3.5, B10 |
| 3.7 | Versioned sets; Faizan or the client can add/remove/edit keyword, prompt, location; every change a new version | DONE | Block 3.4 |
| 3.8 | Target: join against crawled inventory, optimise vs create | DONE | target.py (Block 4.1/4.2) |
| 3.9 | Cannibalisation check | DONE | Block 4.3 |
| 3.10 | Baseline prompt runs on every engine; baseline ranks from the rank checker | PARTIAL | ve_baselines frozen. Copilot is missing. The baseline is incomplete when the cap limits prompts (always the first N). |
| 3.11 | Outputs: one target URL per keyword and prompt; baseline citation/mention rate per engine, rank, CTR, position per query | DONE | ve_targets, ve_baselines |
| 3.12 | Recommend: deterministic versioned ruleset | DONE | rules/v1.yaml + hash |
| 3.13 | Skills write copy: serp-gap-analyst, citation-reverse-engineer, content-writer, linking-expert, content-evaluator | DONE (wired) / PARTIAL (budget) | Block 5.11, dfve/skills. Claude copy is limited by the monthly paid cache and the Claude credit. |
| 3.14 | Outputs: prioritised recs per URL with problem, evidence, exact fix, ready-to-paste copy | PARTIAL | On parasbuilds only 14 of 45 recs had suggested text (first run, 2026-12-07). Recheck on the next run. |
| 3.15 | Nothing applied without approval | DONE | changes route "check" + approved-only |

### Page 4: Measure + data sources

| # | PDF item (p.4) | Status | Evidence / gap |
|---|---|---|---|
| 4.1 | Measure input: approved changes with go-live dates | PARTIAL | Engine applies are recorded. Suite-side edits (editor, bulk, import, redirects) and manual body edits are not sent to the app (E7b manual change log open). |
| 4.2 | Weekly prompt runs on the VPS | DONE (changed by Paras) | Monthly 3 passes, see 1.6 |
| 4.3 | Weekly rank checks with the Itzfizz rank checker | DONE | ranks.py + rank worker env set 2026-12-08 |
| 4.4 | Weekly GSC, GA4, Bing snapshots | DONE | /api/engine/google-pull weekly |
| 4.5 | Outputs: change in citations, mentions, rank, CTR, clicks and AI referral sessions per target, annotated | PARTIAL | Block 8.3. AI referral sessions per target are missing (TODO 8.x GA4 ai_landing_pages). |
| 4.6 | GSC: clicks/impr/CTR/position by country and date; URL Inspection; sitemaps; Search Analytics API with regex, 25,000 rows paged | DONE | Block 2.1 to 2.4 |
| 4.7 | GSC generative AI report: CSV upload | DONE in code / NOT VERIFIED | Column names guessed (TODO 10.6) |
| 4.8 | GA4: landing page sessions, engagement, conversions, AI referrers (chatgpt, perplexity, gemini, copilot, claude) | DONE (site level) / PARTIAL (per target) | ve_ga4_snapshots ai_referrals. There are no conversions per target page in measure_targets.py (no conversion or key_events fields). |
| 4.9 | Bing: query stats, crawl issues, URL submission (IndexNow), AI Performance CSV | DONE in code / PARTIAL live | Bing connected 12-08 with 0 data. Crawl issues and URL submit are only mock-tested. AI Performance CSV columns are guessed. |
| 4.10 | DataForSEO: ranked keywords, ideas, volume, difficulty, intent, SERP features by location; AI Mode SERP; LLM Responses; LLM Mentions | DONE | dataforseo.py, llm_runs.py, llm_mentions.py |
| 4.11 | DataForSEO key never reaches the plugin | DONE | Key only on the VPS/app |
| 4.12 | Copilot runs stay on the VPS | NOT DONE / BLOCKED (Paras) | ui_check OFF: residential proxy + session; CAPTCHA concern (TODO 6.6) |
| 4.13 | Site crawl: every page, title, meta, headings, links, canonicals, schema, word count | DONE | crawl.py |
| 4.14 | Playwright render only when a page needs JS | DONE (code) / NOT VERIFIED | Block 2.7; never run on a real JS page |
| 4.15 | Blog inventory only from sitemap, pagination or RSS, never a model | DONE | Block 2.8 |
| 4.16 | Regex cut: Questions | DONE | gsc_api cuts aligned to the PDF (a2632e1) |

### Page 5: regex library, Target engine capture, rules engine

| # | PDF item (p.5) | Status | Evidence / gap |
|---|---|---|---|
| 5.1 | Non-branded cut via excludingRegex (no lookahead) | DONE | Block 2.1 |
| 5.2 | Commercial cut, currency per location | DONE | Block 2 (currency per country) |
| 5.3 | Service variants cut per core service | DONE | profile services stems |
| 5.4 | Comparison cut | DONE | |
| 5.5 | Local cut built from target locations | DONE | |
| 5.6 | Each prompt a new chat, location of the target market | PARTIAL | API runs are stateless. Gemini has no location parameter (llm_runs.py:73-76, "engine API has no location parameter"). |
| 5.7 | Wait until the answer stops changing; capture answer, every cited source, every brand | DONE (API) | DataForSEO returns final answers; full-answer brand extraction (Block 6.3) |
| 5.8 | Cited vs mentioned stored separately | DONE | platform runs cited / mentioned |
| 5.9 | ChatGPT +N chips expanded | DONE (API) / NOT DONE (UI) | API returns all sources. The UI spot check is OFF (TODO 6.7). |
| 5.10 | Gemini: keep only chips that resolve to a source | DONE (API) | |
| 5.11 | Copilot: expand +N, map stems to domains | NOT DONE | TODO 6.6 (OFF) |
| 5.12 | Claude: read anchors; record whether search ran | DONE | Block 6.4 web_search flag |
| 5.13 | AIO and AI Mode via DataForSEO SERP or GSC reports | DONE | google_aio, google_ai_mode in llm_runs |
| 5.14 | Store the raw answer; record engine, mode, model, location on every run | DONE | llm_runs.py:275, 345 (answer, mode, model) |
| 5.15 | Findings from Python rules in rules/v1.yaml; same input, same findings | DONE | Block 5.1 |
| 5.16 | LLM writes only the narrative and copy | DONE | narrative.py, copywriter.py |
| 5.17 | Every rec carries URL, query or prompt, numbers, winning competitor source | DONE / PARTIAL | Block 5.10. An evidence check before save is not enforced (TODO 9.5). |

### Page 6: rule families + architecture

| # | PDF item (p.6) | Status | Evidence / gap |
|---|---|---|---|
| 6.1 | Meta family (50 to 60, keyword first, pipe not dash, no stale year, no unsourced claim, description about 150 and answer first) | DONE | meta_rules.py |
| 6.2 | Freshness and facts (versioned facts table, human review, never auto-edit numbers) | DONE (GB) / PARTIAL (other countries) | facts.py, 11 GB facts |
| 6.3 | Brand family incl. tables and data files | PARTIAL | See 2.6 |
| 6.4 | Intent family | DONE | |
| 6.5 | Answer-first family | DONE | |
| 6.6 | Evidence family | DONE | |
| 6.7 | Internal links family incl. links through redirects | DONE | internal_links.via_redirect |
| 6.8 | Index family (URL Inspection for every target URL) | PARTIAL | Capped at 100 pages per pull with a 60 s budget; "every target URL" is not guaranteed on large sites |
| 6.9 | Citation gap family | DONE | |
| 6.10 | Architecture: plugin is a thin client | DONE (changed by Paras) | It is now also the SEO suite (decision D1) |
| 6.11 | Plugin connects, shows the dashboard and recs, lets the owner approve, applies approved meta, pings IndexNow, resubmits the sitemap | PARTIAL | All built. Open: Phase 4 staging test (10.4); applying on custom-SEO themes (v0.5.1); sitemap resubmit BLOCKED (Paras click); IndexNow runs inside the sync ajax_apply |
| 6.12 | Vercel: UI + API; API only enqueues jobs and returns 202 + jobId; OAuth for Google; Bing key stored | PARTIAL | OAuth and the Bing key are done. The 202 + jobId pattern is not done (TODO 9.1). |
| 6.13 | Mongo jobs collection with claim, lease, heartbeat | DONE | engine/dfve/jobs.py |
| 6.14 | All snapshots and runs immutable for delta reporting | PARTIAL | A CSV import mutates the same-day snapshot (TODO 9.2) |
| 6.15 | VPS report-worker: pulls, regex cuts, rules, Claude narrative/copy, PDF reports | DONE / changed | GSC/GA4/Bing pulls run in the app (Vercel), not on the VPS. The PDF is produced by the app (jspdf). Engine trigger via /api/engine/google-pull. |
| 6.16 | VPS crawl-worker: Python crawler, crawl.jsonl, Playwright | PARTIAL | Inside the single dfve-engine service; no crawl.jsonl (see 3.2) |
| 6.17 | VPS geo-worker: Browserless + residential proxy for Copilot and monthly UI spot checks | NOT DONE / BLOCKED (Paras) | TODO 6.6, 6.7 |

### Page 7: data model, Measure, applying changes

| # | PDF item (p.7) | Status | Evidence / gap |
|---|---|---|---|
| 7.1 | sites: domain, CMS type, plugin key, connected accounts; tokens encrypted with TOKEN_ENCRYPTION_KEY | DONE | plugin_sites, ve_connections encrypted |
| 7.2 | business_profiles: edited by people, versioned | DONE | ve_business_profiles |
| 7.3 | keyword_sets: new version on every edit | DONE | |
| 7.4 | prompts: one record per prompt, never per platform | DONE | ve_prompts |
| 7.5 | platform_runs: prompt_id, engine, mode, location, run number, cited domains/urls, brands, our position, raw answer | DONE | ve_platform_runs (Block 6) |
| 7.6 | gsc/ga4/bing snapshots weekly, immutable | PARTIAL | See 6.14 |
| 7.7 | crawls: pointer to crawl.jsonl, immutable, ruleset_version stamped | PARTIAL | Stored in Mongo, not a jsonl pointer |
| 7.8 | findings: rule hit with evidence; a finding with no evidence is a bug | PARTIAL | No save-time evidence check (TODO 9.5) |
| 7.9 | recommendations: fix, copy, priority, status proposed/approved/applied/rejected | DONE | ve_recommendations, /api/plugin/recommendations |
| 7.10 | changes: before/after, URL, applied_at, who approved; feeds Measure | PARTIAL | Engine applies only (see 4.1) |
| 7.11 | Measure prompts: same prompts, same engines, same mode and location; citation and mention rate per engine; SoV vs competitors named | DONE (monthly) | measure.py per_engine, sov_by_engine |
| 7.12 | Measure keywords: weekly ranks for 30 to 50 keywords per location | PARTIAL | measure.py ranks only the main (first) location ("ranks are measured for the main (first) location only") |
| 7.13 | Measure GSC: CTR and position per target, within the same position bucket | DONE | Block 8.2 |
| 7.14 | Measure GA4: sessions and conversions on target pages, AI referral sessions | PARTIAL | Per-target conversions and AI referral sessions are missing (see 4.5, 4.8) |
| 7.15 | Annotations: every applied change on the timeline | PARTIAL | Engine applies only (see 4.1) |
| 7.16 | Judge on at least 4 weekly runs | DONE | Block 8.5 |
| 7.17 | After apply: purge cache, ping IndexNow, resubmit the sitemap via the GSC API | DONE / BLOCKED (Paras click for resubmit scope) | cache-purge module, IndexNow, applyFollowup.js |
| 7.18 | List changed URLs for manual Request Indexing | DONE | Block 7.1 |

### Page 8: decisions for Paras + build phases

| # | PDF item (p.8) | Status | Evidence / gap |
|---|---|---|---|
| 8.1 | D1 prompts: DataForSEO for 4 engines, VPS for Copilot + monthly UI spot check | PARTIAL | The DataForSEO part is done. Copilot + the UI spot check are OFF (BLOCKED: proxy, session, CAPTCHA decision). |
| 8.2 | D2 3 runs per prompt, reported as a rate | DONE (monthly, 3 passes) | run_number, "k of n" |
| 8.3 | D3 session mode temporary or logged out, proxy at target location; mode recorded | DONE (API) | session_mode recorded. The location gap for Gemini is in 5.6. |
| 8.4 | D4 MVP read-only, then apply meta through Rank Math or Yoast; body edits manual until rollback proven | DONE | Apply covers title and description only. Rollback is proven on Playground only, not on staging with real Rank Math/Yoast (10.4). |
| 8.5 | D5 Gutenberg and classic first; Elementor later | DONE / deferred | The editor panel supports both. Elementor is Phase B. |
| 8.6 | D6 weekly ranks with the existing rank checker | DONE | ranks.py |
| 8.7 | D7 editable weights per site (relevance, volume, winnability 4 to 20, intent) | DONE | ve_shortlist_weights |
| 8.8 | D8 non-WP: same web app, checklist CSV; GitHub PR later | DONE / deferred | Block 7.3 |
| 8.9 | D9 hard monthly DataForSEO cap per site; job stops and says so | DONE | budget.py, $10 default; raising it for Acenteus is BLOCKED (Paras) |
| 8.10 | Phase 1 done when: Acenteus run reproduces the pilot regex cuts + a 50-prompt set Faizan approves | NOT DONE / BLOCKED | TODO 10.1 |
| 8.11 | Phase 2 done when: 50 prompts on 4 engines, citations per engine, matches a manual spot check of 5 | NOT DONE / BLOCKED | TODO 10.2 (the cap is too low for 50×4) |
| 8.12 | Phase 3 done when: finds every pilot issue without being told where | NOT DONE / BLOCKED | TODO 10.3 |
| 8.13 | Phase 4 done when: installs on staging, applies one approved meta change, rolls it back | NOT DONE | TODO 10.4. Needs a staging WP with real Rank Math or Yoast. |

### Page 9: Phase 5, non-negotiables, appendix

| # | PDF item (p.9) | Status | Evidence / gap |
|---|---|---|---|
| 9.1 | Phase 5 done when: two consecutive weekly reports with deltas against baseline | NOT DONE | TODO 10.5 (time-gated plus a baseline that must be complete) |
| 9.2 | Determinism: audit and scoring in Python; same input same output; ruleset_version on every output | DONE / PARTIAL | ruleset_version on findings, recs and weekly reports (measure.py:229). No repeat-run determinism test against a live site is recorded. |
| 9.3 | Evidence: every finding AND score points to a URL, selector, query or metric | PARTIAL | Score parts are not linked to evidence (TODO 9.6); no evidence gate (9.5) |
| 9.4 | No invented data: empty shown as empty, labelled with why | DONE | `missing` list. Real-data rule followed in the code reviewed. |
| 9.5 | Human approval: nothing changes without approval; every applied change can be rolled back | PARTIAL | Engine applies are approved and roll back. The suite's automatic outputs (titles/meta on by default, auto alt, auto redirects on slug change) change the live site without per-change approval. Paras approved these defaults (2026-12-09), but they sit outside the PDF's approval model. All are logged and roll back through the change log. |
| 9.6 | Security: keys and cookies only on the server, encrypted at rest; TOKEN_ENCRYPTION_KEY really encrypts .geo-sessions | PARTIAL | .geo-sessions plaintext fallback (TODO 9.3); VPS provider keys in plaintext .env (TODO 9.7) |
| 9.7 | VPS: SSH keys only, ufw 22 and 443, fail2ban, unattended upgrades; Mongo never exposed | PARTIAL | Port 80 is open (TODO 9.4). Mongo Atlas network access decision is pending (Needs Paras). SSH-keys-only, fail2ban and unattended upgrades were not re-verified in this audit. |
| 9.8 | Cost control: monthly cap per site, job stops and reports | DONE | budget.py |
| 9.9 | Terms risk: prefer official / DataForSEO APIs; UI runs only where APIs cannot | DONE | UI runs OFF |
| 9.10 | Appendix: Acenteus 50-prompt set, each with its source query and target URL | DONE (model) / BLOCKED (Acenteus run) | ve_prompts has source_query and target_url; the Acenteus set is not generated yet |

---

## 11. Rank Math parity checklist (SEO-SUITE-PLAN.md section 2, checked against plugin HEAD c747ef7)

Owner request (2026-12-09): "we are building a plugin better than Rank Math, nothing of that must be missed; proper complete QC and QA without any mistake".

How this was checked:
- Every matrix row M01 to M25 was checked against committed code only (`git grep HEAD`, `git show HEAD:`). The uncommitted v0.5.1 edits in the working tree were ignored.
- Two read-only reviewers each took half of the modules; I checked their evidence against the code where it matters.
- Status: done / partial / not built (phase).

**Headline:** v0.5.0 was released and described as "Phase A done", but **32 Phase A (P0) rows are not fully done**. Three of them are core Rank Math features: the 18 schema types with a form editor, a schema validator, and an own FAQ block. These are defects against the Phase A scope.

### 11.1 Phase A (P0) defects, listed first

| Module | Row | Status | What is missing |
|---|---|---|---|
| M01 | Setup wizard | partial | No "noindex empty archives" step. Sitemap, image SEO, 404 and redirects are only module on/off toggles, not configured in the wizard. |
| M01 | Easy and Advanced modes | partial | Global switch only; no per-module Simple/Advanced toggle |
| M01 | Contextual help and docs links | partial | Help text exists; no links to docs anywhere |
| M02 | Homepage panel | partial | No homepage OG title, description or image |
| M02 | Per post type templates | partial | No per-type OG image, meta-box visibility or primary taxonomy setting |
| M02 | Per taxonomy templates | partial | No meta-box toggle; no "remove snippet data" |
| M02 | Author archives | partial | No author base slug setting |
| M02 | Template variables (60+) | partial | About 45 named variables plus the cf_/ct_ families |
| M03 | Advanced: redirect this post | not built | No editor field that creates an M08 rule |
| M03 | Social tab | partial | No overlay, player-card or app-card fields |
| M03 | Schema tab | partial | Only an Article/BlogPosting/NewsArticle picker; the M06 form editor is not mounted |
| M03 | Pillar content flag + list filter | partial | Flag done; the post-list pillar filter is missing |
| M04 | Disable/customise tests, filters | partial | Settings done; no PHP or JS filters |
| M05 | X cards | partial | Player and app cards missing |
| M06 | 18 core types with form editor | **not built** | Only Article/Blog/News, legacy FAQ/HowTo, Woo Product and LocalBusiness. No Book, Course, Event, JobPosting, Music, Recipe, Restaurant, Review, Service, SoftwareApplication or VideoObject forms. |
| M06 | Built-in schema validator | **not built** | No rule set and no Rich Results or Schema.org test links |
| M06 | FAQ block | **partial** | Only the legacy Rank Math and Yoast FAQ blocks render; no own DoctorFizz FAQ block |
| M06 | Developer filters | partial | Graph, page and post-type filters only; no per-type or per-piece filters |
| M07 | Sitemap caching | partial | Files are rebuilt lazily on the next request; no background regeneration |
| M07 | Notify search engines | partial | IndexNow only; the plugin has no GSC resubmit trigger (the app does it after an engine apply) |
| M08 | Auto redirect on slug change and delete | partial | Slug and term change done; nothing on delete or trash, and no prompt |
| M08 | Import redirects from other plugins | partial | Rank Math and Yoast Premium only; Redirection, AIOSEO, SEOPress and .htaccess missing |
| M13 | Nofollow / external link rules | done, minor | Regex runs on every `the_content` render; the planned cache was not built (performance) |
| M15 | Single location | partial | No GBP pre-fill when connected |
| M16 | Remove product/category base and parent slugs | partial | Parent-slug removal (`wc_remove_category_parent_slugs`) missing |
| M18 | Duplicate tag check on live page | partial | WP-side scanner done; the engine/app live check does not count duplicate tags (`liveCheck.js`) |
| M20 | SEO columns + filters in post lists | partial | Title, description, keyword and noindex only; no score, schema, links or traffic columns |
| M20 | One-click Rank Math import | partial | llms.txt settings and Woo product meta (GTIN, brand) are not imported |
| M20 | One-click Yoast import | partial | Local, WooCommerce, News and Video add-on data are not imported |
| M20 | Legacy block/shortcode rendering | partial | Missing: rank-math/toc-block, the rank-math/rich-snippet block, `[rank_math_contact_info]` and `[rank_math_local]`. Content using these breaks when Rank Math is switched off. |
| M22 | Database tools | partial | No "recalculate scores" and no "rebuild link index" (the index does not exist) |
| M23 | Gutenberg blocks | partial | Only the sidebar and the breadcrumbs block exist; no own block set (FAQ, HowTo, TOC) |

Also P0 and not yet proven (see section 4): the Phase A acceptance checks 1, 2, 3, 5, 6, 7, 12 and 13 against real Rank Math and Yoast.

### 11.2 P0 rows verified done

M01: compatibility check, module manager, account connect, multisite.

M02:
- separator;
- global robots defaults;
- noindex empty archives, paginated, search, 404, password-protected;
- default OG image and X card;
- date, 404, search and attachment templates;
- WooCommerce variables;
- canonicals;
- all archive types;
- title output.

M03:
- block editor sidebar and classic meta box;
- snippet preview;
- focus keyword list;
- robots, canonical and breadcrumb title per object;
- primary term picker and primary term in permalinks;
- term panel and user panel.

M04: score, basic tests, additional tests.

M05: Open Graph, social profiles and sameAs, twitter:creator.

M06: knowledge graph with stable @id, default schema per post type, multiple schemas per post, schema shortcode with the Rank Math alias.

M07:
- sitemap index;
- include and exclude rules;
- images;
- author sitemap;
- single robots.txt Sitemap line;
- file name parity;
- private and draft content never in static files.

M08: manager (301/302/307/410/451, regex), hit counter, loop and chain detection, redirect from a 404.

M09: simple monitor, flood protection.

M10: all P0 rows.

M11: robots.txt editor, AI crawler control, llms.txt.

M12: auto alt.

M14: IndexNow.

M18: local quick checks.

M20: bulk edit, settings export/import, code scan, role mapping.

M21: role manager.

M22:
- developer hooks;
- change log + rollback;
- strip category base;
- orphan attachment redirect;
- attachment to parent;
- verification tags.

M23: cache purge.

M16: product schema.

### 11.3 Phase B (P1) rows: not built or partial

Everything below is Phase B, so not started, except where it says "partial".

- **M01:** auto-configure wizard from crawl; Pro wizard steps.
- **M02:** capitalise titles; query-param canonicals; last updated/reviewed dates.
  - Robots conflict detector: partial (home + newest post only).
- **M03:** Elementor panel; Divi/WPBakery/Oxygen/Bricks adapters; rich result preview; keyword suggestions; link suggestions panel; performance badges.
- **M04:** title readability; content readability; product tests; bulk recalculate.
- **M05:** Slack enhanced data (twitter:label/data).
- **M06:**
  - extra types (Dataset, ClaimReview and more); custom schema builder; templates library; display conditions; custom field mapping; import from URL; custom JSON-LD;
  - carousel/ItemList; automatic video detection; advanced HowTo; TOC block; related posts block; merchant return/shipping; AIOSRS/WP Schema Pro import; coexist mode in the RM/Yoast graph;
  - HowTo block: partial (legacy renderer only).
- **M07:** accurate lastmod; HTML sitemap; News sitemap; Video sitemap.
- **M08:** debug screen; fallback for unmatched 404s; Apache/Nginx export; bulk 410/redirect from the post list.
- **M09:** suggested redirect target; AI-referrer 404 tagging.
  - Advanced monitor: partial (no detail table, excludes, bot tags).
- **M10:** Elementor breadcrumb widget.
- **M11:** .htaccess editor; content signals; curated llms.txt.
- **M12:** auto caption/description on upload; missing-alt report + bulk editor.
- **M13:** link index + counters; link report; link suggestions; orphan finder; broken link checker; bulk link update; links dashboard + CSV; link health.
- **M14:** GSC resubmit + URL inspection per URL: partial (legacy dashboard list only).
- **M15:** contact info shortcode/block; multiple locations post type.
- **M16:** remove generator / shop archive schema; ProductGroup for variable products; noindex hidden products.
  - Product OG: partial (og:type only).
  - Own GTIN/brand fields: partial (read-only from Woo).
- **M17:**
  - not built: GA4/GTM/Clarity tag install + Consent v2; winning/losing; position history; queries per post in the editor; CrUX;
  - partial: GSC overview + per-post column (cuts only); GA4 overview (AI referrals only); index status per URL; rank tracker (avg rank only).
- **M18:** site analyzer in WP: partial (crawl issues list, no how-to-fix).
- **M19:** AI title/description: partial (single, no bulk).
- **M20:** advanced quick edit; CSV SEO fields; AIOSEO + SEOPress import; TSF/Slim/Squirrly/Redirection import; convert legacy blocks; post-list bulk actions; focus keyword CSV; RM locations import.
  - Advanced bulk edit: partial (noindex only).
- **M22:** status screen + error log (partial); version rollback/beta/auto-update toggle; admin bar menu; WP-CLI; headless REST/WPGraphQL; RSS content; crawl cleanup; RM getHead alias; admin bar SEO controls.
  - New tab for image links: partial.
- **M23:** Elementor; ACF; WPML/Polylang/TranslatePress/Weglot + hreflang.
  - Builder analysis: partial (classic only).
- **M24:** reviewed-by / fact-checked-by.
  - AI visibility widget: partial (no per-post view).
  - Author E-E-A-T: partial (no credentials, alumniOf, knowsAbout).

### 11.4 Phase C (P2) rows: not built

Everything below is Phase C and not started, except where it says "partial".

- **M01:** network defaults; update emails; usage opt-in.
- **M03:** social/AI previews; keyword trends; per-user hide; AI visibility panel; SERP/AI gap brief.
- **M04:** readability group; synonyms and word forms; answer-first; intent label.
- **M05:** overlay icons; Facebook cache flush; watermark.
- **M06:**
  - newer Google types: partial (ProfilePage only);
  - not built: speakable; mentions/about + Wikidata; key moments; schema display block; key takeaways block; fact/citation block; bbPress QAPage; multiple location schemas; brand fact sheet.
- **M07:** KML; per-language sitemaps.
- **M08:** categories; scheduling; .htaccess sync; out-of-stock rules; redirect tracer.
- **M09:** 404 log to app.
- **M11:** llms-full.txt; Markdown endpoint; ChatGPT readiness.
- **M12:** change case; find and replace; avatar alt; keyword alt; AI alt; LCP hints.
- **M13:** affiliate paths as sponsored; auto-link rules; link graph; pillar workouts.
  - AI internal links: partial (engine finds them; no apply).
- **M14:** Google Indexing API; Bing panel.
- **M15:** store locator blocks; KML; GBP sync; NAP checker.
- **M16:** EDD; Merchant readiness; stock rules; faceted filters.
- **M17:**
  - not built: self-hosted gtag; country filter; advanced post filtering; content overview; click events; merged per-page stats; decay; cannibalisation finder; refresh queue; AI bot crawl log; email reports;
  - AdSense: dropped;
  - partial: AI traffic tracker; low-CTR view; change impact; white-label reports.
- **M18:** competitor side by side; intent signal; programmatic duplicate detector.
- **M19:** research panel; content match; AI toolbar; AI chat/editor; language/tone; MCP tools; one-click AI fixes; command center.
- **M20:** tracked keywords import/export.
- **M21:** client role preset.
- **M22:** search spam protection; slug stop words.
- **M23:** Divi; AMP; BuddyPress/bbPress; Web Stories; podcast; per-language templates.
- **M24:** transcripts/sentiment; Copilot/Bing panel.
  - Partial: citation gap per post; entity builder.
- **M25:** white label; programmatic SEO.
  - Client management: partial.

### 11.5 Cross-check against Rank Math's official lists (fetched 2026-12-09)

Sources read:
- rankmath.com/free-vs-pro: the text does not show which column each feature sits in, so the Free/Pro labels in the plan still cannot be confirmed from it.
- wordpress.org/plugins/seo-by-rank-math.

Not read: the KB and changelog (my usage budget). An earlier reviewer agent was cut off by the usage limit.

The plan covers almost every listed feature. Gaps or weak coverage the plan should add or sharpen:

| Rank Math feature | Tier | Plan status | Suggested |
|---|---|---|---|
| 193 LocalBusiness subtypes (type picker) | Free | M15 says "type" without the full subtype list | P0 check: the M15 type list must offer all schema.org LocalBusiness subtypes |
| Elementor / Divi accordion widget to FAQ schema | Pro | Only implied under the builder adapters | P1, explicit row under M06/M23 |
| YouTube/Vimeo thumbnail + duration fetch for video schema | Pro | Implied by "automatic video detection" | P1, make it explicit (M06) |
| Track PageSpeed per post | Pro | Plan uses CrUX field data (M17) | P1: also show the PageSpeed lab score where CrUX has no data |
| Search intent analysis in the editor | Free | M04 intent label is P2 | Consider P1 (Rank Math has it in free) |
| LSI / Google keyword suggestions | Free | M03 keyword suggestions P1 | Keep P1; note it is a free Rank Math feature |
| AI image alt text generation | Free (Content AI credits) | M12 AI alt P2 | Keep P2 (Claude budget rule) |
| "One-click SEO issue fixes", RankBot help | Content AI | M19 P2 | Covered |
| Instant indexing for Yandex | Pro | M14 IndexNow covers Yandex | Covered (say so in UI copy) |
| Exclude logged-in users from GA tracking | Free | M17 tag install row | Covered (P1) |
| WP Rocket bundle (speed, CWV) | Bundle | Not an SEO plugin feature | Out of scope |

No other listed Rank Math feature is missing from the plan. All 32 P0 gaps in 11.1 are features Rank Math has today, so a site that switches off Rank Math today loses them.
