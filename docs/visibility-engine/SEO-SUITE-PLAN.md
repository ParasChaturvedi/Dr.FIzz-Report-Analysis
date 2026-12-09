# DoctorFizz SEO Suite: Master Plan

Status: plan only. No code has been changed. Nothing has been published.
Date: 2026-12-09
Scope: turn the DoctorFizz Visibility WordPress plugin (`/Users/paraschaturvedi/dev/doctorfizz-wp-plugin/doctorfizz-visibility`, v0.4.1, about 1,960 lines) into a full SEO suite. The goal is that a site never needs Rank Math: it gets every Rank Math feature (free and Pro, basic and advanced) plus the useful features Rank Math does not have.

Inputs this plan is built from:
- Rank Math inventory: about 190 features from rankmath.com/free-vs-pro, the changelog and the KB. The free vs Pro placement is partly inferred, so check it on rankmath.com/pricing before any marketing claim.
- Competitor and beyond-Rank-Math inventory: 71 features from Yoast, AIOSEO, SEOPress, TSF, Slim SEO, Squirrly, Cloudflare and the DoctorFizz engine.
- Full audit of our current plugin and its app and engine counterparts (`src/app/api/plugin`, `src/lib/plugin`, `engine/dfve`).
- Completeness review (2026-12-09) against rankmath.com/free-vs-pro, rankmath.com/pro, the wordpress.org listing and the KB category list. Rank Math has since added AI Link Genius (related posts, bulk link update, keyword auto-linking, link health), AI Visibility, MCP write tools and a credential vault. Rows added or changed by that review say so in their text; see also sections 3.13 and 3.14. The free-vs-pro page no longer marks tiers clearly in its text, so the F and Pro labels below still need a check on the live pricing table before any marketing claim.

---

## 1. Goal and principles

**Goal.** A site owner installs one plugin, answers a few questions (or lets our crawl answer them), and gets complete technical and on-page SEO. That covers titles, meta, schema, sitemaps, redirects, breadcrumbs, robots, image SEO, local, WooCommerce, indexing and analytics. They can switch Rank Math (or Yoast, AIOSEO, SEOPress) off with no loss of data and no drop in output. On top of that they get the things no WordPress SEO plugin does well: AI search (GEO) visibility, real-data content decay, cannibalisation, change impact and audited rollback.

**Principles**

| # | Principle | What it means in practice |
|---|---|---|
| 1 | Replace Rank Math fully | Every Rank Math free and Pro feature has a mapped module and priority in section 2. Nothing is silently dropped. Where we deliberately do something differently we say why. |
| 2 | Easy defaults, deep customisation | Every module works with zero configuration. Each settings screen has a Simple view (the 3 to 5 choices most sites need) and an Advanced view (every option, plus developer filters). Setup can be fully automatic from our crawl. |
| 3 | No front-end bloat | Front end output is head tags plus one JSON-LD graph. No CSS or JS on the front end unless a module that renders visible UI is used on that page (breadcrumb, FAQ, TOC or store locator block), and then only the few bytes of CSS for that block. Target: under 1 ms of PHP time and at most 1 extra DB query per page view on a cold object cache. |
| 4 | Modules switch on and off | Disabled modules are never loaded (no `require`, no hooks, no admin menu). |
| 5 | Real data only | No fake scores, no estimated traffic, no LLM-guessed metrics. Every metric widget shows an honest empty state ("Connect Search Console to see clicks") when the provider data is missing. The on-page content score is a transparent checklist of deterministic tests, never a made-up number. Paid provider data is refreshed monthly, in line with the existing rule. |
| 6 | Works with or without the app | Everything that is output (titles, meta, schema, sitemaps, redirects, robots, breadcrumbs, image SEO, local, WooCommerce, IndexNow) runs purely inside WordPress and needs no DoctorFizz account. Engine-powered features (site audit, rank tracking, GEO, content AI, decay, cannibalisation, impact) light up when the site is connected, and show a clear "Connect DoctorFizz" state when it is not. |
| 7 | Safe coexistence and migration | We detect Rank Math, Yoast, AIOSEO, SEOPress, The SEO Framework and Slim SEO. We never print a duplicate tag. Each output module has three modes: **Auto** (output only what no other plugin outputs), **Take over** (switch the other plugin's output off through its own filters, after importing its data) and **Off**. A one-click importer moves all post, term and user meta, global templates, schema, redirects, 404 logs and settings. A hand-over check fetches the live page and proves there are no duplicate tags before we suggest deactivating the old plugin. |
| 8 | Reversible | Every SEO change made by the engine, by bulk edit or by an import is logged with before and after values and can be rolled back. This extends the existing apply and rollback flow. |
| 9 | Plain English UI | Short labels, no jargon without a tooltip, no em or en dashes in UI copy. |
| 10 | Secure by default | Custom capabilities, nonces and `edit_post` checks on every save, signed update packages, no unauthenticated write endpoints. |

---

## 2. Feature matrix A to Z

**How to read the tables**

- **RM tier**: where the feature sits in Rank Math. F = free, Pro = Pro, CAI = Content AI paid add-on, New = not in Rank Math, Better = Rank Math has a weaker version.
- **Priority**: P0 = must have to replace Rank Math on a typical site. P1 = advanced or needed by a large share of sites. P2 = beyond Rank Math, or niche.
- **Size**: S = up to 2 days, M = 3 to 7 days, L = more than 7 days (one experienced developer, including tests).
- **Runs in**: WP = inside WordPress only, no account needed. App = computed by the DoctorFizz app or engine and shown in WordPress. Both = WordPress does the output or UI, the engine adds data or verification.
- **Phase** follows priority: P0 goes into Phase A, P1 into Phase B, P2 into Phase C (section 4). A few P1 items are pulled into Phase A where noted.

### M01 Core, setup and modes

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Setup wizard (site type, logo, socials, sitemap, noindex empty archives, image SEO, 404 and redirect toggles) | F | Five-step wizard. Every step is pre-filled. | P0 | M | WP |
| Auto-configure wizard from our crawl (business type, locations, socials, existing plugins, logo) | New | If connected, call engine `profile.py` and `crawl.py` results and pre-fill the wizard. The user only confirms. | P1 | M | Both |
| Easy and Advanced modes | F | Global switch plus a per-module Simple and Advanced toggle. | P0 | S | WP |
| Custom setup wizard mode for Pro modules | Pro | Extra wizard steps appear when an advanced module is enabled (local, Woo, news). | P1 | S | WP |
| Compatibility and conflict check (other SEO plugins, PHP and WP versions) | F | Compatibility service (section 3.3) runs in the wizard and on a Status screen, with module-level detail. | P0 | M | WP |
| Module manager (turn modules on and off, unused code never loads) | F | Module registry with lazy loading (section 3.1). | P0 | M | WP |
| Account connect | F | Existing API key connect, kept. Now optional. | P0 | S | Both |
| Multisite compatibility | F | Per-site settings, network activation, per-blog install and uninstall. | P0 | M | WP |
| Multisite network defaults with per-site overrides | Better | Network settings screen that pushes defaults (including robots and AI bot policy). | P2 | M | WP |
| Contextual help and docs links | F | Help tooltip on every setting, links to our docs. | P0 | S | WP |
| Update email notifications | F | Optional email when a plugin update is available. | P2 | S | WP |
| Usage tracking opt-in | F | Off by default. Only anonymous module usage, never content. | P2 | S | WP |

### M02 Titles and meta (global templates and output)

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Separator character | F | Setting plus `%sep%`. | P0 | S | WP |
| Capitalise titles | F | Title-case option. | P1 | S | WP |
| Global robots defaults (index, nofollow, noarchive, noimageindex, nosnippet, max-snippet, max-video-preview, max-image-preview) | F | Robots service with per-type defaults and per-object overrides. | P0 | M | WP |
| Noindex empty category and tag archives | F | Default on. | P0 | S | WP |
| Noindex paginated pages and subpages | F | Option. | P0 | S | WP |
| Noindex search, 404 and archive subpages | F | Default on for search and 404. | P0 | S | WP |
| Noindex password-protected posts | Pro | Default on. | P0 | S | WP |
| Default OG image and Twitter card type | F | Sitewide fallback. | P0 | S | WP |
| Homepage title, description, robots and OG (including static front page and blog index) | F | Dedicated homepage panel. | P0 | S | WP |
| Per post type templates (title, description, schema default, robots, advanced robots, OG image, meta box visibility, link suggestions, primary taxonomy, bulk edit) | F | One settings card per public post type, generated automatically. | P0 | M | WP |
| Per taxonomy templates (title, description, robots, meta box toggle, remove snippet data) | F | One card per public taxonomy. | P0 | M | WP |
| Author archives (enable or disable, base slug, templates, robots, profile fields) | F | Author card. | P0 | S | WP |
| Date archives, 404, search and attachment templates, disable date archives | F | Misc card. | P0 | S | WP |
| Template variables (60+, including custom fields and terms) with picker | F | Variable engine that accepts Rank Math's `%var%` syntax exactly, and Yoast's `%%var%%`, so imported templates work verbatim. Picker in every field. | P0 | L | WP |
| WooCommerce variables (`%wc_price%`, `%wc_sku%`, `%wc_shortdesc%`, `%wc_brand%`) | F | Part of the variable engine, loaded only with WooCommerce. | P0 | S | WP |
| Automatic self canonicals plus per-object override | F | Canonical service. | P0 | S | WP |
| Query parameter canonical rules (strip `utm_*`, `ref` and custom params) | Better | Rule list. | P1 | S | WP |
| Optimise all archive types | F | Covered by the taxonomy, author and misc cards. | P0 | S | WP |
| Title output that works reliably | Better | Hook `pre_get_document_title` and `document_title_parts` at a documented priority. The engine detects a hard-coded `<title>` in the theme and warns. | P0 | S | Both |
| Robots meta preview and conflict detector (final effective directive per URL, including theme, other plugins and `X-Robots-Tag` headers) | New | Admin tool fetches the URL server side and shows every robots source. | P1 | M | Both |
| Last updated and last reviewed date controls (real `dateModified` only on substantive change) | Better | Change-size check on save. A visible "Last reviewed" date is optional. | P1 | M | WP |

### M03 Editor panel (per post, term and user)

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Block editor sidebar | F | React panel built with `@wordpress/plugins`, `edit-post` and `data`. Fields are registered with `register_post_meta(show_in_rest)`. | P0 | L | WP |
| Classic editor meta box | F | Same React app mounted in a meta box. One codebase. | P0 | M | WP |
| Elementor panel | F | Our panel in the Elementor editor, reading content from Elementor data. | P1 | M | WP |
| Divi, WPBakery, Oxygen and Bricks support (content analysis reads builder content) | F | Content source adapters. Fixes our current word-count bug for builders. | P1 | M | WP |
| Google snippet preview (desktop and mobile, pixel width bars, editable) | F | Pixel-width measurement in the editor. | P0 | M | WP |
| Rich result preview (rating, price) | Pro | Shown when the schema has these fields. | P1 | S | WP |
| Social, AI answer and messenger previews (Facebook, X, LinkedIn, WhatsApp, Slack) | Better | Extra preview tabs. | P2 | M | WP |
| Focus keyword plus unlimited secondary keywords | F | Stored in `_dfve_focus_kw` as a list. | P0 | S | WP |
| Keyword suggestions while typing | F | Google Autocomplete through our app proxy (not from the browser) so it works without leaking the site. | P1 | S | Both |
| Keyword trends chart | Pro | From the engine's keyword data (real volumes), not Google Trends scraping. Empty state when there is no data. | P2 | M | App |
| Advanced tab: robots per object | F | Field group. | P0 | S | WP |
| Advanced tab: canonical override | F | Field. | P0 | S | WP |
| Advanced tab: breadcrumb title | F | Field. | P0 | S | WP |
| Advanced tab: redirect this post | F | Creates a rule in M08. | P0 | S | WP |
| Social tab: OG and X title, description, image, overlay, card type, player and app fields | F | Field group. | P0 | M | WP |
| Schema tab | F | Mounts the M06 schema editor. | P0 | M | WP |
| Link suggestions panel | F | From M13. | P1 | M | Both |
| Pillar content flag | F | Field plus post list filter. | P0 | S | WP |
| Primary term picker | F | Inline picker for every hierarchical taxonomy. | P0 | S | WP |
| Primary term used in permalinks (`%category%` and `%product_cat%` structures) | F | Hook `post_link_category` and `wc_product_post_type_link_product_cat` so the URL uses the primary term exactly as Rank Math and Yoast do. Without this, switching plugins silently changes post URLs on any site whose permalink contains `%category%`. | P0 | S | WP |
| Term edit screen panel (same controls) | F | Server-rendered form. Term meta `_dfve_*`. | P0 | M | WP |
| User profile panel (author title, description, robots, social profiles) | F | Profile fields. User meta `_dfve_*`. | P0 | S | WP |
| Per-user toggle to hide the panel | F | User option. | P2 | S | WP |
| Post performance badges in editor and post list (GSC position, clicks, impressions, PageSpeed) | Pro | From the app's GSC and CrUX data. Empty state if not connected. | P1 | M | App |
| AI visibility and citation gap per post in the sidebar | New | From engine `geo.py`, `llm_mentions.py` and `families/citation_gap.py`. | P2 | M | App |
| SERP and AI gap brief in the editor (subtopics competitors cover and this page misses) | New | From the engine serp-gap analysis. Real SERP data only. | P2 | L | App |

### M04 Content analysis

The on-page score is a set of transparent pass, warn and fail tests that run in the browser on the current draft. The number shown is the share of passed tests, labelled as such ("8 of 11 checks pass"). It is never presented as a ranking prediction.

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Score 0 to 100 with traffic light | F | Checklist score, real and explainable. | P0 | M | WP |
| Basic tests (keyword in title, description, URL, first paragraph, content; content length) | F | Same tests, thresholds configurable. | P0 | M | WP |
| Additional tests (keyword in subheadings and image alt, density, URL length, external links, dofollow external, internal links, keyword not used before) | F | Same tests. "Used before" uses a keyword index table. | P0 | M | WP |
| Title readability tests (keyword near start, sentiment word, power word, number) | F | Same tests, word lists translatable. | P1 | S | WP |
| Content readability tests (TOC present, short paragraphs, media) | F | Same tests. | P1 | S | WP |
| Product-specific tests (Woo and EDD) | F | Alternate test set on product pages. | P1 | S | WP |
| Disable or customise individual tests, thresholds, filters | F | Settings screen plus JS and PHP filters. | P0 | S | WP |
| Readability: sentence length, passive voice, transition words, inclusive language | Better | Extra optional test group. | P2 | M | WP |
| Synonyms and word forms (plurals, verb forms) | Better | Stemming for supported languages. | P2 | M | WP |
| Answer-first and extractability check (first 40 to 60 words answer the target question) | New | Deterministic check in the editor plus the engine's `answer_first.py` verdict when connected. | P2 | S | Both |
| Search intent label per page and mismatch warning | New | From engine `families/intent.py` using GSC queries. | P2 | M | App |
| Bulk recalculate scores | F | WP-CLI and a Tools button. | P1 | S | WP |

### M05 Social (Open Graph and X cards)

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Open Graph output (type, title, description, image with size, article published and modified, author, app ID, admins) | F | One output pass shared with M02. | P0 | M | WP |
| X (Twitter) cards (summary, large image, player, app) | F | Same pass. | P0 | S | WP |
| Social profiles and sameAs (Facebook page, X handle, additional profiles) | F | Settings. Feeds the M06 graph. | P0 | S | WP |
| Overlay icons on OG image (play, GIF) | F | Image generated once on save and cached in uploads. Never at page view. | P2 | M | WP |
| Flush Facebook thumbnail cache (ask Facebook to re-scrape after the OG image changes) | Pro | Background call to the Graph API scrape endpoint on save when an app ID and token are set. Off by default. | P2 | S | WP |
| `twitter:creator` from the author profile X handle | F | Read from the M03 user profile field. | P0 | S | WP |
| Watermark and custom overlays | Pro | Same generator, custom overlay upload. | P2 | S | WP |
| Slack enhanced data (reading time, author) | F | `twitter:label` and `twitter:data` tags. | P1 | S | WP |

### M06 Schema (structured data)

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Knowledge graph (Organization or Person, WebSite, WebPage, SearchAction) with stable `@id` | F | Single `@graph`, `@id` anchors like `home_url('/#organization')`. | P0 | M | WP |
| 18 core types (Article, Blog and News, Book, Course, Event, JobPosting, LocalBusiness, Music, Person, Product, Recipe, Restaurant, Review, Service, SoftwareApplication, VideoObject, FAQPage, HowTo) | F | Form-based editor per type with required and recommended Google fields marked. | P0 | L | WP |
| Default schema per post type | F | Setting in M02 cards. | P0 | S | WP |
| Extra types (Dataset, FactCheck and ClaimReview, PodcastEpisode, Movie) | Pro | Added to the type library. | P1 | M | WP |
| Newer Google types (ProfilePage, DiscussionForumPosting, Vehicle listing, Certification) | New | Added to the type library. | P2 | M | WP |
| Custom schema builder (any schema.org type, nested properties) | Pro | Builder driven by a bundled, trimmed schema.org vocabulary file loaded only in admin. | P1 | L | WP |
| Multiple schemas per post | Pro | Supported from the start in the data model. | P0 | S | WP |
| Schema templates library | Pro | Custom post type `dfve_schema_tpl`. | P1 | M | WP |
| Display conditions (site, post type, post, taxonomy, term, archive) | Pro | Condition engine shared with other modules. | P1 | M | WP |
| Custom field mapping (ACF or meta key to schema property) | Better | Mapping in templates. Key for programmatic sites. | P1 | M | WP |
| Import schema from any URL | Pro | Server-side fetch, parse JSON-LD, convert to an editable schema. | P1 | M | WP |
| Custom JSON-LD and microdata code | Pro | Raw code field with JSON validation. | P1 | S | WP |
| Built-in validator (required and recommended Google fields, before publish) | Better | Local rule set for the 25 types, plus test links (Rich Results, Schema.org). The engine re-checks the live page. | P0 | M | Both |
| Speakable | Pro | CSS selector field. | P2 | S | WP |
| Mentions and About entities, Wikidata and Wikipedia sameAs | Better | Entity picker. Wikidata lookup through the app. | P2 | M | Both |
| Carousel and ItemList on archives | Pro | Option per archive. | P1 | S | WP |
| Automatic video detection (YouTube, Vimeo, self-hosted) with VideoObject | Pro | On save, parse embeds. Fetch oEmbed data once and store it in post meta. | P1 | M | WP |
| Video key moments (Clip, SeekToAction) | Better | Chapter fields. | P2 | S | WP |
| Advanced HowTo (supplies, tools, cost, time, step images, sections) | Pro | Part of the HowTo type. | P1 | S | WP |
| FAQ block | F | Gutenberg block, server-rendered, outputs FAQPage into the graph. | P0 | M | WP |
| HowTo block | F | Gutenberg block. A server-side renderer for existing Rank Math and Yoast HowTo blocks is P0 (see M20 legacy block row); the new editable block is P1. | P1 | M | WP |
| Schema display block (review or recipe box) | F | Gutenberg block. | P2 | M | WP |
| Table of contents block | F | Gutenberg block, no front-end JS (anchor links only). Rendering of existing Rank Math TOC blocks is P0 via the M20 legacy block row. | P1 | M | WP |
| Related posts block and shortcode (customisable layout, count, taxonomy or link-graph based) | Pro (AI Link Genius) | Server-rendered, result cached per post in post meta and refreshed on save or by cron. No front-end JS, CSS only when the block is used. | P1 | M | WP |
| Key takeaways and TL;DR block with semantic summary | New | Gutenberg block. | P2 | S | WP |
| Fact and source citation block (stat, source URL, date, emitted as `citation`) | New | Gutenberg block. | P2 | M | WP |
| bbPress Q&A schema (QAPage) | Pro | Integration, loaded only with bbPress. | P2 | S | WP |
| Organisation-level merchant return policy and shipping details | Pro | Settings, merged into the Organization node. Rank Math has this (KB: merchant return and shipping policy for WooCommerce), so it is parity, not Better. | P1 | S | WP |
| Schema shortcode (`[rank_math_rich_snippet]` equivalent, render a schema box anywhere) | F | `[dfve_schema id=""]` plus an alias for `[rank_math_rich_snippet]` when Rank Math is inactive, so old content keeps rendering. | P0 | S | WP |
| Multiple location schemas on one page (via shortcode or block) | Pro | Locations block or shortcode accepts several location IDs and adds each LocalBusiness to the graph. | P2 | S | WP |
| Brand fact sheet page and Organization facts JSON (founding date, leaders, locations, pricing) | New | Settings plus an optional generated page. Facts pre-filled from engine `brand.py` and `facts.py` and confirmed by the user. | P2 | M | Both |
| Import from All in One Schema Rich Snippets and WP Schema Pro | F | Part of M20 importer. | P1 | M | WP |
| Developer filters (`dfve/schema/graph`, per type) | F | Filters for every piece. | P0 | S | WP |
| Coexist mode: add our pieces into Rank Math or Yoast graph instead of a second graph | New | `rank_math/json_ld` and `wpseo_schema_graph_pieces` adapters. | P1 | M | WP |

### M07 Sitemaps

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| XML sitemap index with per type, taxonomy and author sitemaps, links per file, last modified | F | Own rewrite at `/sitemap_index.xml` (Rank Math's URL, so search consoles keep working after switch). Disables core `wp-sitemap.xml`. | P0 | L | WP |
| Include and exclude by type, taxonomy, ID and empty terms | F | Settings. | P0 | S | WP |
| Image entries (content and featured images, custom field images) | F | Included. | P0 | S | WP |
| Author sitemap with role and user exclusions | F | Included. | P0 | S | WP |
| Sitemap caching and XSL stylesheet | F | Cached as static files in uploads, regenerated on content change in the background. Stylesheet for humans. | P0 | M | WP |
| Accurate lastmod (only on real content change, not comments or meta saves) | Better | Uses the M02 change-size check. | P1 | S | WP |
| Notify search engines on change | F | IndexNow (M14) and GSC resubmit through the app. Google removed the ping endpoint, so we do not fake it. | P0 | S | Both |
| HTML sitemap (shortcode, block, page; sort, hierarchy, dates) | F | Shortcode and block. | P1 | M | WP |
| Google News sitemap (48 hour window, publication, genres, stock tickers, per-post exclude, editor picks) | Pro / Better | Module, off by default. | P1 | M | WP |
| Video sitemap | Pro | Built from M06 video data. | P1 | M | WP |
| Local KML file | Pro | Built from M15 locations. | P2 | S | WP |
| Per-language sitemaps | Better | With M23 multilingual. | P2 | M | WP |
| Robots.txt `Sitemap:` line, single sitemap only | New | Compatibility service makes sure only one sitemap is listed and submitted. | P0 | S | Both |
| Sitemap file name parity (`post-sitemap.xml`, `page-sitemap2.xml`, `category-sitemap.xml`, `author-sitemap.xml`, `news-sitemap.xml`, `video-sitemap.xml`, `local-sitemap.xml`, `locations.kml`) | F | Use the exact Rank Math and Yoast child sitemap names and pagination scheme, so URLs already submitted in GSC and Bing keep resolving after the switch. 301 any old child sitemap URL we do not generate. | P0 | S | WP |
| Private, draft, password-protected and noindexed content never appears in a cached sitemap, llms.txt or Markdown file | New | Regenerate or purge affected static files on every status transition (`transition_post_status`), password set, and robots change, not only on publish. Covered by a test. | P0 | S | WP |

### M08 Redirections

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Redirect manager (301, 302, 307, 410, 451; exact, contains, starts with, ends with, regex; multiple sources) | F | Custom table with a URL hash index. Exact matches are one indexed lookup. Regex rules are compiled and cached in one option. | P0 | L | WP |
| Auto redirect on slug change and on delete (with prompt) | F / Better | Hooks on `post_updated` and term edits. | P0 | M | WP |
| Redirect debugging screen | F | Admin-only query parameter shows the matched rule instead of redirecting. | P1 | S | WP |
| Fallback for unmatched 404s (show 404, home, custom URL) | F | Setting. Default is show 404 (honest). | P1 | S | WP |
| Hit counter and last accessed | F | Batched counter writes. Use the object cache buffer only when a persistent object cache exists; otherwise sampled writes (see 3.13, a transient buffer would itself write to `wp_options` on every hit). | P0 | S | WP |
| Loop and chain detection before saving | New | Graph check on save. | P0 | S | WP |
| Categories | Pro | Simple taxonomy on rules. | P2 | S | WP |
| Scheduled redirects (start and end dates) | Pro | Date columns, checked in the lookup. | P2 | S | WP |
| CSV import and export | Pro | Included. | P1 | S | WP |
| Export to Apache and Nginx config | F | Included. | P1 | S | WP |
| Sync to `.htaccess` (server-level redirects) | Pro | Optional, Apache only, writes inside our own marked block with a backup. | P2 | M | WP |
| Import from Redirection plugin, Rank Math, Yoast Premium, AIOSEO, SEOPress, `.htaccess` | F / Better | Part of M20. | P0 | M | WP |
| Create redirect from a 404 entry | F | From M09 list. | P0 | S | WP |
| Out-of-stock and deleted product rules | New | See M16. | P2 | S | WP |
| Bulk 410 (Gone) and bulk redirect from the post list (deleted or retired content) | Pro | Post list bulk actions "Redirect to" and "Mark as 410", creating M08 rules in one step. | P1 | S | WP |
| Redirect tracer (follow a URL hop by hop, show each status, source rule and final target) | Better | Admin tool using `wp_safe_remote_head` with manual redirect following. Also flags chains created by other plugins or the server. | P2 | S | WP |

### M09 404 monitor

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Simple monitor (URI, hits, last access) | F | Capped custom table, aggregated per URI. | P0 | M | WP |
| Advanced monitor (referrer, user agent, time; excludes; limit; ignore query) | F | Optional detail table, pruned daily by cron. Bots are tagged. | P1 | S | WP |
| CSV export | Pro | Included. | P1 | S | WP |
| Suggested redirect target for each 404 | New | Closest live URL by slug similarity. | P1 | S | WP |
| Expose 404 log to the app (and to AI assistants) | Pro | Signed sync to the app. The engine turns frequent 404s into recommendations. | P2 | S | Both |
| 404s from AI referrers (ChatGPT, Perplexity, Gemini, Copilot hallucinated URLs) tagged and grouped | Better | Referrer and user agent tagging in the 404 log, with a "Redirect AI 404s" filter. Rank Math has a KB guide for this; we make it a filter. | P1 | S | WP |
| 404 logging flood protection (per-IP and per-minute cap, skip known scanners and asset extensions) | New | Prevents a bot sweep from writing thousands of rows. Required because logging writes on the request path. | P0 | S | WP |

### M10 Breadcrumbs

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Breadcrumbs with separator, home label, prefix, archive, search and 404 formats, hide title, category hierarchy, blog page | F | Breadcrumb service. | P0 | M | WP |
| BreadcrumbList schema | F | Added to the M06 graph even when the theme shows its own crumbs. | P0 | S | WP |
| Shortcode, PHP function, block | F | Plus compatibility aliases for `rank_math_the_breadcrumbs()`, `rank_math_get_breadcrumbs()` and `[rank_math_breadcrumb]` so themes keep working after the switch (only when Rank Math is inactive). Aliases must be declared late (on `plugins_loaded` at a late priority, guarded by `function_exists` and `shortcode_exists`), because our plugin loads before `seo-by-rank-math` alphabetically and an early declaration would cause a fatal "cannot redeclare" when Rank Math is reactivated. | P0 | S | WP |
| Breadcrumb options parity (show ancestor categories, hide taxonomy name, show blog page, hide current title, primary term in trail) | F | Part of the breadcrumb service settings. | P0 | S | WP |
| Elementor breadcrumb widget | Pro | Widget, loaded only with Elementor. | P1 | S | WP |

### M11 Robots, llms.txt, AI crawlers and server files

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Virtual robots.txt editor (disabled when a physical file exists) | F | Editor with a live preview and a syntax check. | P0 | S | WP |
| `.htaccess` editor with backup and confirmation | F | Admin only, `unfiltered_html` plus our capability, automatic backup. | P1 | S | WP |
| Per-bot AI crawler control (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, PerplexityBot, Google-Extended, Applebot-Extended, Bingbot, CCBot, Bytespider, Meta-ExternalAgent) split into training, search and user fetch | New | Toggle grid that writes robots.txt rules. Default: allow search and user fetch bots. Training bots follow a choice in the wizard. | P0 | M | WP |
| Content signals in robots.txt (search, ai-input, ai-train) | New | Optional lines next to the bot rules. | P1 | S | WP |
| llms.txt generator (selected types and taxonomies, limits, extra content) | F | Static file regenerated on publish. | P0 | M | WP |
| Curated llms.txt from real priority pages (GSC clicks plus engine shortlist), sections, per-post include and exclude | Better | When connected, ranking comes from real data. | P1 | M | Both |
| llms-full.txt (clean Markdown of key pages, size capped) | New | Static file built by cron. | P2 | M | WP |
| Per-page Markdown endpoint for agents (`.md` suffix or `?format=md`), opt-in per type | New | Cached Markdown per post. | P2 | M | WP |
| ChatGPT search readiness check (OAI-SearchBot allowed, Bing indexed, fast HTML) | New | Checklist using robots rules, Bing data and the engine crawl. | P2 | S | Both |

### M12 Image SEO

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Auto alt for missing alt (template: filename, title) with optional overwrite | F | Filter on render output (`wp_get_attachment_image_attributes` and content images). Cached per post. | P0 | M | WP |
| Auto title attribute | F | Same. | P1 | S | WP |
| Auto caption and description on upload | Pro | On `add_attachment`. | P1 | S | WP |
| Change case of alt, title and filenames | Pro | Option. | P2 | S | WP |
| Find and replace in alt, title and caption | Pro | Rules list. | P2 | S | WP |
| Avatar alt text | Pro | `get_avatar` filter. | P2 | S | WP |
| Add focus keyword to alt | Pro | Option, off by default (can look spammy). | P2 | S | WP |
| Missing alt report and bulk alt editor | Better | Media list screen with inline edit. | P1 | M | WP |
| AI alt text suggestions (bulk) | CAI | Vision model through the app, user approves before writing. | P2 | M | App |
| Hero image lazy-load warning and WebP hints | Better | From engine crawl (`ui_check.py`). | P2 | S | App |

### M13 Links

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Link index and counter (internal, external, incoming per post in the post list) | F | Custom table updated on save and by a background backfill. | P1 | M | WP |
| Link report | F | Screen built on the link index. | P1 | S | WP |
| Nofollow external links, external image links, include and exclude domains | F | Content filter, cached. | P0 | S | WP |
| Open external links in a new tab | F | Same filter. | P1 | S | WP |
| Treat cloaked affiliate paths as external (sponsored) | Pro | Path list. | P2 | S | WP |
| Link suggestions with insert button, pillar first | F / Better | From the link index plus focus keywords. With the app connected, from engine `internal_links.py`. | P1 | M | Both |
| Orphan page finder | Pro | From the link index. | P1 | S | WP |
| Broken link checker (internal and outbound) with fix in place | Pro | Cron batches of 20 links, HEAD requests, results table. Edit or unlink from the list. | P1 | L | WP |
| Auto-link keyword rules including keyword variations (capped per page, exclusions) | Pro (AI Link Genius "Automated Keyword Linking") | Applied on save into a cached rendered copy, never parsed per request. Tier corrected: Rank Math now has this, so it is parity, not New. | P2 | M | WP |
| Bulk link update and remove (find a URL or anchor across all content, replace or unlink, preview first) | Pro (AI Link Genius) | Built on the link index. Every edit goes through the change log so it can be rolled back. Very useful right after a migration or domain change. | P1 | M | WP |
| Single links dashboard (all internal and external links, filters by status, nofollow, sponsored, target) and link data export (CSV) | Pro (AI Link Genius) | Screen on the link index with CSV export. | P1 | S | WP |
| Link health monitoring (links that point at redirects, not just 404s) | Pro (AI Link Genius) | Broken link checker also records 3xx targets and offers "update link to final URL". | P1 | S | WP |
| Link graph and click depth report | New | From engine `crawl.py`. | P2 | M | App |
| Pillar workouts (guided tasks linking supporting posts to pillars) | Better | Task list built on the link index. | P2 | M | WP |
| AI internal linking | Pro + CAI | Engine suggestions, approved through the apply flow (section 5). | P2 | M | App |

### M14 Instant indexing

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| IndexNow on publish, update and delete per post type, manual submit, key file, history | F / Better | Extends our existing IndexNow. Queued, sent by cron in batches, log with response codes and retry. Key moves into the autoloaded settings array. | P0 | M | WP |
| Google Indexing API (service account JSON, submit, bulk, response console) | F (separate plugin) | Optional module with a clear notice that Google allows it only for JobPosting and BroadcastEvent pages. | P2 | M | WP |
| GSC sitemap resubmit and URL inspection status per URL with reasons and fix hints | Pro / Better | Already in the app (`applyFollowup.js`, URL inspection). Quota-aware batches, results shown per post. | P1 | M | App |
| Bing Webmaster data (ranks, crawl errors) in one panel | Better | From engine `bing_ranks.py`. | P2 | M | App |

### M15 Local SEO

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Single location (business type list, address, geo, hours, price range, phone, email, About and Contact pages) | F | Knowledge graph settings. Pre-filled from our GBP data when connected. | P0 | M | Both |
| Contact info shortcode and block | F | Server-rendered, no JS. | P1 | S | WP |
| Multiple locations (location post type, per-location schema, categories, slug) | Pro / Better | Location post type, holidays and special hours. | P1 | L | WP |
| Store locator, map, directions, hours blocks | Pro | Blocks. Map loads only on pages that use the block, with a click-to-load placeholder (no Maps JS until clicked). | P2 | L | WP |
| KML file | Pro | See M07. | P2 | S | WP |
| Google Business Profile sync and mismatch flags (hours, reviews) | New | From engine GBP data. Real data only. | P2 | M | App |
| NAP consistency checker (site vs GBP vs schema) | New | Engine rule. | P2 | S | App |

### M16 WooCommerce and Easy Digital Downloads

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Remove product base and category base, remove parent slugs, with redirects | F | Rewrite rules plus M08 redirects. Priority raised to P0: if the source plugin had these on, deactivating it without our equivalent changes every product URL and causes mass 404s. The importer turns them on automatically when the source had them on. | P0 | M | WP |
| Advanced Open Graph for products (`product:price:amount`, `product:price:currency`, `product:availability`, `og:type=product`, brand) | Pro | Added to the M05 output pass on product pages. | P1 | S | WP |
| Remove generator tag, remove schema on shop archives | F | Options. | P1 | S | WP |
| Product schema with offers, reviews and ratings | F | M06 Product piece reads Woo data. Replaces Woo's own JSON-LD to avoid duplicates. | P0 | M | WP |
| Brand taxonomy, GTIN, ISBN, MPN fields, global identifiers | Pro | Fields on product and variation. Reads Woo's own brand taxonomy when present. | P1 | M | WP |
| Variable products (ProductGroup with variants) | Pro | Included. | P1 | M | WP |
| Noindex hidden products | Pro | Option. | P1 | S | WP |
| EDD product SEO | Pro | Adapter. | P2 | S | WP |
| Merchant Center readiness (missing GTIN, brand, availability, price validity) | Better | Report screen. | P2 | M | WP |
| Out-of-stock and discontinued rules (keep, noindex, 301 to category) | New | Rules on stock change and delete. | P2 | S | WP |
| Faceted filter URL index control | New | Parameter rules (noindex or canonical) for filter URLs. | P2 | M | WP |

### M17 Analytics inside WordPress (from our app data)

All numbers come from the app's existing pulls (`google_pull.py`, `clarity_pull.py`, `ranks.py`, `bing_ranks.py`). Nothing is fetched from Google in WordPress, so there is no OAuth in the plugin and no extra load on the site.

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| GSC overview (impressions, clicks, CTR, position, keywords, per post) | F | Analytics screen plus post list column. | P1 | M | App |
| GA4 overview and per-post traffic | F / Pro | Same. | P1 | M | App |
| Install GA4, GTM and Clarity tags with Consent Mode v2, exclude logged-in users, no duplicate tags | F / New | Tag manager module (from existing engine `gtm.py` and `clarity.py` knowledge). Detects existing tags first. | P1 | M | WP |
| Self-hosted gtag script, IP anonymising | F | Optional. | P2 | S | WP |
| Data fetch frequency and retention | F / Pro | Set by the app (daily for free providers, monthly for paid data), not limited by plugin tier. | P1 | S | App |
| Country filter | Pro | App filter. | P2 | S | App |
| Index status per URL | Pro | See M14. | P1 | M | App |
| Keyword rank tracker (Google and Bing, real SERP positions) | Pro / Better | Engine rank tracking. Limits set by the DoctorFizz plan. | P1 | M | App |
| Winning and losing keywords and posts | Pro | App view. | P1 | S | App |
| Position history per keyword and post | Pro | App view. | P1 | S | App |
| All ranking queries per post | Pro | App view in the editor panel. | P1 | S | App |
| PageSpeed and Core Web Vitals per URL from CrUX field data | Pro / Better | Real field data only. If CrUX has no data, show "Not enough real user data", never a lab score dressed up as real. | P1 | M | App |
| Advanced post filtering (by schema, rank, index status, score) | Pro | Post list filters. | P2 | M | Both |
| AI search traffic tracker (visits referred by ChatGPT, Perplexity, Gemini, Copilot) | Pro | From GA4 referrer data in the app. | P2 | S | App |
| Advanced content SEO overview (site-wide content health: scores, missing keywords, schema coverage, index status in one view) | Pro | Dashboard card built from post meta plus app data. | P2 | S | Both |
| Outbound and affiliate link click tracking, file download tracking (GA4 events) | Better | Optional tag manager setting that adds GA4 events for outbound, affiliate path and download clicks through the existing tag, no extra script. | P2 | S | WP |
| AdSense earnings | Pro | Skipped unless asked (see open questions). | P2 | M | App |
| Merged GSC, GA4, Bing and Clarity stats per page (scroll depth, rage clicks) | Better | Editor panel and post list. | P2 | M | App |
| Low CTR title opportunities | New | Engine `meta_rules.py`, already feeds recommendations. | P2 | S | App |
| Change impact (before and after per applied fix) | New | Engine `measure.py`, already exists. | P2 | S | App |
| Content decay alerts (28 and 90 day drops, ranked by lost clicks) | New | Engine rule on GSC data. | P2 | M | App |
| Keyword cannibalisation finder with merge, redirect or canonical suggestion | New | Engine `intent.py` plus target map. | P2 | M | App |
| Stale content refresh queue weighted by traffic | New | Engine plus last reviewed date (M02). | P2 | S | Both |
| AI bot crawl log (hits per AI user agent and page) | New | Lightweight batched counter in WP, verified with reverse DNS (fake bots marked). | P2 | M | WP |
| Email performance reports (every 7, 15 or 30 days) | F / Pro | Sent by the app from real data. | P2 | M | App |
| White-labelled client reports (PDF and email) | CAI tier (Business) | Uses the existing DoctorFizz deck. | P2 | M | App |

### M18 Site audit (SEO analyzer)

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Site-wide analyzer with 30+ tests and how to fix | F | Engine crawl and rules already do far more. Shown in a WP screen. | P1 | M | App |
| Local quick checks without a connection (blog visible, permalinks, sitemap, robots, HTTPS, PHP version, conflicting plugins) | F | About 15 local tests so unconnected sites still get an audit. | P0 | M | WP |
| Competitor analysis side by side | Pro | Engine competitor data. | P2 | M | App |
| Search intent signal | F | Engine `intent.py`. | P2 | S | App |
| Duplicate tag check on the live page (title, description, canonical, robots, OG, JSON-LD types, sitemap lines) | New | Extends `liveCheck.js` into an engine rule. Core to safe hand-over. | P0 | M | Both |
| Thin and duplicate page detector for programmatic sets | New | Engine similarity scores. | P2 | M | App |

### M19 Content AI

Rank Math sells this as a separate credit subscription. Ours runs through the app with Claude, using real SERP and engine data as the research base. AI writes suggestions only. Nothing is written to the site without an editor accepting it.

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Research panel (recommended word, heading, link and media counts, related keywords, questions) | CAI | From real top-10 SERP data (engine serp-gap). | P2 | L | App |
| Content match recommendations | CAI | Term coverage vs ranking pages, shown as counts, not a fake score. | P2 | M | App |
| AI title and description generator (single and bulk) | CAI | Existing `copywriter.py`, extended to bulk. Approved through the apply flow. | P1 | M | App |
| AI tools (outline, intro, rewrite, expand, FAQ, product description, TL;DR) | CAI | Editor toolbar actions. | P2 | L | App |
| Full AI content editor and chat assistant | CAI | Assistant panel in the editor using the site's own engine data. | P2 | L | App |
| Language, country, tone, audience targeting | CAI | Settings shared with the app project. | P2 | S | App |
| MCP tools for AI assistants (404 log, sitemap status, recommendations) | Pro | App MCP server over the site data we already hold. Read-only first. Rank Math MCP also writes (set up the plugin, optimise posts); any write tool we add must go through the approve and change log flow (section 5), never a direct write. | P2 | M | App |
| AI Assistant block and one-click fix for failed analysis tests | F (Content AI credits) | Editor action that proposes a fix for a failed M04 test (for example "add keyword to first paragraph"), shown as a diff, applied only on accept. | P2 | M | App |
| Command center (prompt library, saved prompts, usage and monthly limit shown) | CAI | Part of the assistant panel. Usage shown from real metering, not estimates. | P2 | S | App |

### M20 Bulk editing, import, export and migration

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| SEO columns in post lists (score, keyword, schema, links, traffic) with filters | F | Columns read from post meta only (no extra queries per row beyond the meta cache). | P0 | M | WP |
| Bulk edit titles, descriptions and focus keywords | F | Spreadsheet screen with inline save. | P0 | M | WP |
| Advanced bulk edit (robots, schema type, primary term, canonical, alt) | Pro | Same screen, more columns. | P1 | M | WP |
| Advanced quick edit | Pro | Quick edit fields. | P1 | S | WP |
| CSV import and export for all SEO fields | Pro | Included, with a dry run preview. | P1 | M | WP |
| One-click import from Rank Math (settings, templates, post, term and user meta, schema, redirections, 404 log, local, Woo, robots, llms) | F (they import others) | Priority importer. Copies, never deletes the source data. Logged so it can be undone. | P0 | L | WP |
| One-click import from Yoast (including Premium redirects, Local, Woo, News, Video) | F | Same framework. | P0 | L | WP |
| Import from AIOSEO (custom table) and SEOPress | F | Same framework. | P1 | M | WP |
| Import from TSF, Slim SEO, Squirrly, Redirection plugin, AIO Schema, WP Schema Pro | F | Same framework. | P1 | M | WP |
| Legacy block and shortcode rendering after the switch (Rank Math `rank-math/faq-block`, `rank-math/howto-block`, `rank-math/toc-block`, `rank-math/rich-snippet`, local and contact shortcodes `[rank_math_contact_info]`, `[rank_math_local]`; Yoast `yoast/faq-block`, `yoast/how-to-block`) | F | Priority raised to P0 and split from the conversion row. When the source plugin is inactive we register server-side render callbacks for its block names and shortcodes (only if not already registered) so existing pages keep their visible content and their FAQPage and HowTo schema enters our graph. No content rewrite needed on day one. | P0 | M | WP |
| Convert Yoast and Rank Math FAQ, HowTo and TOC blocks into ours (permanent rewrite) | F | Block transform plus a bulk tool with dry run, logged in the change log. | P1 | M | WP |
| Bulk actions in the post list (index, noindex, nofollow, set schema type, remove schema, redirect, 410, submit to IndexNow) | Pro | Standard WP bulk actions, processed in batches. | P1 | S | WP |
| Import and export focus keywords (CSV) | Pro | Part of the CSV tool. | P1 | S | WP |
| Settings export and import (JSON), restore points | F | Included. | P0 | S | WP |
| Import and export tracked keywords (including Rank Math's tracked keyword list from its analytics keyword manager table) | Pro | App feature. The plugin reads Rank Math's table during import and sends the list to the app. | P2 | S | App |
| Third-party code scan for Rank Math and Yoast dependencies (active theme, child theme, mu-plugins and active plugins calling `rank_math_*` functions, `RankMath\` classes, `rank_math/` filters, `wpseo_` functions, or the `rankmath/v1/getHead` REST route) | New | Read-only scan in the hand-over check. Lists each file and line so the owner knows what will break before deactivating. | P0 | S | WP |
| Role capability mapping (Rank Math `rank_math_*` capabilities per role to our `dfve_*` capabilities) | F | Part of the importer, so editors keep exactly the access they had. | P0 | S | WP |
| Import Rank Math local SEO locations (`rank_math_locations` post type and its meta) | Pro | Importer step, needed before the multiple locations module can take over. | P1 | S | WP |
| Analytics history | Pro | Not imported from Rank Math's local analytics tables. GSC itself holds 16 months, so the app pulls real history directly. Stated so the owner is not surprised. | Drop | | |

### M21 Roles and access

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Role manager (per role: settings, titles, sitemap, 404, redirects, analysis, on-page general, advanced, schema, social, links, analytics, AI) | F | Custom capabilities (`dfve_manage_settings`, `dfve_edit_meta`, `dfve_edit_advanced_meta`, `dfve_manage_redirects`, `dfve_view_analytics`, `dfve_apply_changes` and so on), mapped to roles in a grid. | P1 (pulled into A) | M | WP |
| Client role preset (can view, cannot change robots or redirects) | Better | Preset. | P2 | S | WP |

### M22 Tools, developer and operations

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Database tools (flush sitemap cache, clear transients, clear 404 log, delete redirects, recreate tables, recalc scores, rebuild link index) | F | Tools screen. | P0 | S | WP |
| System status and error log | F | Status screen including conflicts. | P1 | S | WP |
| Version rollback, beta channel, auto-update toggle | F | Our updater gets channels and a rollback to the previous signed package. Auto-update becomes a user choice (today it is forced). | P1 | M | WP |
| Admin bar menu (quick test links, current page SEO summary) | F | Lightweight, admin only. | P1 | S | WP |
| Developer filters and actions for every output | F | Documented `dfve/*` hooks. | P0 | S | WP |
| WP-CLI (regenerate sitemaps, import, export, recalc, apply recommendations) | F / Better | `wp dfve ...` commands. | P1 | M | WP |
| Headless REST and WPGraphQL (full head, JSON-LD, redirect lookup, sitemaps per URI) | F / Better | Public read-only `GET /dfve/v1/head?url=` (opt-in), WPGraphQL fields when that plugin is active. Priority raised from P2 to P1: Rank Math free has headless support, so a headless site cannot switch without it. | P1 | M | WP |
| Change log and one-click rollback of every SEO change (engine, bulk edit, import, manual) | New | Generalises `_dfve_history` into a change log table (section 5). | P0 | M | WP |
| RSS before and after content with variables | F | Feed filter. | P1 | S | WP |
| Crawl cleanup toggles (feeds, RSD, oEmbed, emoji, REST links, shortlinks, query params, attachment pages) | Better | Granular toggles, safe defaults off. | P1 | M | WP |
| Internal site search spam protection | New | Block or noindex long, emoji or spam search queries. | P2 | S | WP |
| Strip category base with redirects | F | Rewrite plus redirects. Priority raised to P0 for the same reason as the Woo base row: a source site with category base stripped gets mass 404s on switch unless we replicate it. Turned on by the importer when the source had it on. | P0 | S | WP |
| Redirect orphan attachments (no parent) to the home page or a chosen URL | F | Part of the attachment redirect setting. | P0 | S | WP |
| Nofollow and new-tab rules for image file links | F | Part of the M13 link filter. | P1 | S | WP |
| Redirect attachment pages to parent | F | Default on. | P0 | S | WP |
| Webmaster verification tags (Google, Bing, Baidu, Yandex, Pinterest, Norton, custom) | F | Settings. Can be filled from the app's GSC and Bing connections. | P0 | S | WP |
| Show SEO score on the front end with backlink | F | Skipped on purpose (adds front-end output and a backlink nobody needs). Listed here so it is a conscious drop. | Drop | | |
| Credential vault (share hosting or plugin logins with Rank Math support) | Pro | Skipped on purpose. Storing third-party passwords is a security liability and not an SEO feature. Conscious drop. | Drop | | |
| Rank Math compatible headless route alias (`/wp-json/rankmath/v1/getHead?url=`) | F | Off by default, enabled automatically by the importer when the third-party code scan finds the route in use, so headless front ends keep working after the switch. Returns the same JSON shape (`success`, `head`). | P1 | S | WP |
| Admin bar SEO controls (index status, quick noindex toggle, links to Rich Results and PageSpeed tests for the current URL) | F | Extends the admin bar row. | P1 | S | WP |
| Remove stop words and set slug length on new posts | Better | Optional, off by default, only on first save. | P2 | S | WP |

### M23 Integrations

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| Gutenberg (sidebar and blocks) | F | Core of M03 and the block set. | P0 | L | WP |
| Elementor (panel, breadcrumb widget, accordion to FAQ schema) | F / Pro | Integration module. | P1 | M | WP |
| Divi (panel, accordion to FAQ) | F / Pro | Integration module. | P2 | M | WP |
| Classic editor, WPBakery, Oxygen, Bricks content analysis | F | Content source adapters. | P1 | M | WP |
| ACF content in analysis and field mapping | F | Adapter. | P1 | S | WP |
| AMP | F | Output on AMP templates. | P2 | S | WP |
| BuddyPress and bbPress | F | Adapters. | P2 | S | WP |
| Web Stories | F | Meta and schema. | P2 | S | WP |
| Podcast module (RSS with iTunes tags, podcast schema, episode fields) | Pro | Module, off by default. | P2 | M | WP |
| WPML, Polylang, TranslatePress, Weglot (translatable meta, hreflang with x-default and validation) | F / Better | Adapter plus hreflang validation from the engine crawl. | P1 | L | Both |
| Per-language templates and translated schema | Better | Part of the adapter. | P2 | M | WP |
| Cache purge after any change (add WP Super Cache, WP Fastest Cache, Nginx Helper, Breeze, Hummingbird, Cloudflare, host caches) | New | Extends our existing purge list. | P0 | S | WP |

### M24 GEO and AI visibility (beyond Rank Math)

Most data already exists in the engine. The plugin shows it where editors work.

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| AI visibility and share of voice widget (mentions and citations per engine, prompt and page) | Pro / CAI (Better) | Tier corrected: Rank Math now sells AI Visibility (score, ChatGPT and Gemini brand mentions, sentiment, competitor comparison, full response transcripts, per-country checks). Ours covers more engines from real scans in `geo.py`. Priority raised to P1 because it is now parity and our engine data already exists. | P1 | M | App |
| AI answer transcripts, sentiment per mention and per-country visibility | Pro / CAI (Better) | Engine already stores the raw answers. Sentiment shown only where measured, with an empty state otherwise. | P2 | M | App |
| Citation gap alerts per post with suggested fixes | New | `families/citation_gap.py`. | P2 | M | App |
| Entity and knowledge graph builder (Wikidata, Wikipedia, LinkedIn IDs) | Better | See M06. | P2 | M | Both |
| Author E-E-A-T profiles (credentials, alumniOf, knowsAbout, awards, sameAs) | Better | User profile fields feed Person schema. | P1 | M | WP |
| Reviewed by and fact checked by (with visible byline) | New | Post field, `reviewedBy` in schema. | P1 | S | WP |
| Copilot and Bing visibility panel | Better | Engine. | P2 | S | App |

### M25 Agency

| Feature | RM tier | Our approach | Pri | Size | Runs in |
|---|---|---|---|---|---|
| White label (plugin name, logo, menu, hide branding) | New | Settings, lockable by a constant in `wp-config.php`. | P2 | M | WP |
| Client management (many sites) | Business | App side (projects already exist). | P2 | M | App |
| Programmatic SEO templates with unique content guardrails | New | Template engine on top of M02 variables and M06 field mapping, plus engine thin page check. | P2 | L | Both |

### Matrix totals

| Priority | Rows | Rows that map Rank Math features | Rows that are New or Better only |
|---|---|---|---|
| P0 | 104 | 93 | 11 |
| P1 | 109 (including the role manager pulled into Phase A) | 94 | 15 |
| P2 | 101 | 54 | 47 |
| Dropped on purpose | 3 (front-end SEO score badge, credential vault, Rank Math analytics history import) | 3 | 0 |

Counts are of matrix rows. Several Rank Math inventory items share one row (for example the three noindex special page items), so every one of the roughly 190 Rank Math inventory items maps to a row above.

---

## 3. Architecture

### 3.1 Code layout and module system

- **Keep one plugin**, renamed in the UI to "DoctorFizz SEO" (name to confirm, see open questions). The existing connector becomes the `connect` module and keeps working unchanged for current sites.
- **Namespace and autoloader.** New code lives under `DoctorFizz\SEO\` with a tiny PSR-4 `spl_autoload_register` (no Composer needed on shared hosting). Existing `DFVE_*` classes stay as thin wrappers during the move. Options, meta keys, hooks and constants keep the `dfve` prefix for back compatibility.
- **Module registry.** Each module is a folder `modules/<slug>/` with a `Module.php` that declares slug, name, dependencies, default state, whether it has front-end output, and its capabilities. The bootstrap reads the enabled list from the autoloaded settings and only then requires that module. A disabled module adds zero hooks.
- **Shared services** (always loaded, small): Settings, Variables, Conditions, Output (one `wp_head` pass that prints all head tags in a fixed order), Compatibility, ChangeLog, Capabilities, Cache.
- **Front end output order** in one `wp_head` callback at priority 1: title is via filter, then description, robots, canonical, prev and next, verification tags, OG, X card, hreflang, JSON-LD graph. One pass means one place to prevent duplicates.

### 3.2 Settings and data storage

| Data | Where | Why |
|---|---|---|
| Front-end settings (module toggles, separator, templates, robots defaults, social, verification, IndexNow key, knowledge graph) | One option `dfve_settings`, autoload yes, kept under about 30 KB | One cached read per request. Fixes today's extra query for `dfve_indexnow_key`. |
| Admin-only settings per module (analysis thresholds, importer state, UI prefs) | `dfve_settings_<module>`, autoload no | Not loaded on the front end. |
| Per post, term and user SEO data | `_dfve_*` post, term and user meta, registered with `register_post_meta` and `register_term_meta`, `show_in_rest` true, `auth_callback` checking our capability plus `edit_post` | Native, cached with the object, editable from the block editor. |
| Schema per post | `_dfve_schema` (JSON array of schema objects) | Multiple schemas per post from day one. |
| Redirects | Table `{prefix}dfve_redirects` (id, source, source_hash indexed, match_type, target, code, category, starts_at, ends_at, hits, last_hit, status) | One indexed lookup for exact matches. Regex rules cached in one option. |
| 404 log | Table `{prefix}dfve_404` aggregated per URI, plus optional detail table, both capped and pruned by cron | Bounded size. |
| Link index | Table `{prefix}dfve_links` (source_id, target_id or URL, anchor, type, status) | Orphans, counts, suggestions and broken links without parsing content per request. |
| Change log | Table `{prefix}dfve_changes` (object type and id, field, storage key, before, after, source: engine, bulk, import or manual, rec_id, user, time, rolled_back) | Replaces the unbounded `_dfve_history` meta. Old history is migrated. |
| Keyword index | Table `{prefix}dfve_keywords` (post_id, keyword) | "Keyword used before" test and cannibalisation hints in WP. |
| Sitemaps, llms.txt, llms-full.txt, Markdown copies, overlay images | Static files under `uploads/dfve/` regenerated in the background | Served without PHP when the host allows, otherwise read straight from disk. |

Tables are created with `dbDelta` and a stored schema version, in a new activation hook and on version upgrade. Multisite: per blog.

### 3.3 Compatibility service and hand-over

1. **Detect** active SEO plugins and, for each, which of its modules output something: title, description, robots, canonical, OG, schema, sitemap, breadcrumbs, redirects, robots.txt lines, llms.txt. Detection uses constants and the plugins' own helpers (for example `RankMath\Helper::is_module_active('sitemap')`, Yoast `WPSEO_Options::get('enable_xml_sitemap')`).
2. **Per module mode**: Auto (default when another plugin is active: we stay silent for anything they already output, but our editor panel and data still work), Take over, Off.
3. **Take over** runs only after the importer has copied that module's data. It disables the other plugin's output through its documented filters (Rank Math `rank_math/frontend/disable_integration`, `rank_math/json_ld`, `rank_math/sitemap/enable`; Yoast `wpseo_frontend_presenters`, `wpseo_json_ld_output`, `wpseo_enable_xml_sitemap`; equivalents for AIOSEO and SEOPress), keeps the sitemap URL the same and adds 301s from any old sitemap URLs.
4. **Prove it**: the app fetches the live page (extending `liveCheck.js`) and reports counts of `<title>`, meta description, canonical, robots, `og:*`, JSON-LD `@type` and robots.txt `Sitemap:` lines. Without a connection, the plugin runs the same check with `wp_remote_get` on the home page and three sample posts.
5. **Suggest deactivation** of the old plugin only when the check is clean. We never deactivate another plugin ourselves.

### 3.4 Admin UI

| Surface | Approach |
|---|---|
| Settings, dashboard, bulk editor, redirects, 404, schema templates, importer, tools | One React app built with `@wordpress/scripts` and `@wordpress/components`, so it looks native, supports RTL and accessibility out of the box. Each screen is code-split so only the current screen's JS loads. Talks to our REST API. |
| Block editor | Sidebar plugin plus the blocks (FAQ, HowTo, TOC, breadcrumbs, key takeaways, citation, contact info, locations, HTML sitemap). Blocks are server-rendered (`render_callback`) so the front end has no JS. |
| Classic editor | The same React panel mounted in a meta box. |
| Elementor and Divi | Panel adapters that mount the same React panel inside the builder. |
| Term and user screens | Small server-rendered PHP forms (fast, no build needed). |
| Existing DoctorFizz dashboard (vanilla JS) | Kept as is in Phase A, moved into the React app in Phase B. |

This needs a build step (npm, `@wordpress/scripts`) and built files shipped in the zip. See open question 3.

### 3.5 REST API

- Namespace `dfve/v1`. All write routes require a nonce plus a capability check, and `edit_post` or `edit_term` for object-level data. Routes: settings, meta (bulk), redirects, 404, schema templates, import jobs, tools, analysis, link suggestions, compatibility check, change log and rollback.
- The existing public `/doctorfizz/v1/verify` stays and gets a rate limit.
- App to plugin traffic stays pull-only and signed (HMAC), as today. No new unauthenticated write routes.
- Optional public read-only headless route `GET /dfve/v1/head?url=`, off by default.

### 3.6 Caching and performance budget

| Rule | Budget or method |
|---|---|
| Front-end CSS and JS | Zero, except the few bytes of CSS for a visible block on pages that use it. |
| Front-end DB queries added | At most 1 on a cold object cache (the redirect lookup, only for URLs that miss WordPress routing or on `template_redirect` with an exact hash). Settings come from the autoloaded option. Post meta comes from the primed meta cache. |
| Front-end PHP time | Under 1 ms for head output on a typical post, measured in CI with a benchmark fixture. |
| Head output size | Under 6 KB HTML for a typical post, including JSON-LD. |
| Sitemaps | Static files rebuilt in the background on content change, never built during a crawler request except on first miss. |
| Heavy work (link index, broken links, image alt backfill, imports, IndexNow batches, llms-full.txt) | Action Scheduler style queue in small batches with a time budget, so it works on WP-Cron and real cron. |
| Admin | Our assets only on our screens and the editor. The inline menu icon CSS moves into a tiny cached file. No synchronous remote calls on admin page load (fixes today's 20 second heartbeat after an update and the synchronous IndexNow inside Apply). |

### 3.7 Security

- Custom capabilities and a role manager (M21). `manage_options` is no longer the only gate.
- Nonces on every form and REST write. `edit_post` checks on every meta save. Output escaped, input sanitised (current conventions kept).
- Update packages signed with Ed25519. The updater verifies with `sodium_crypto_sign_verify_detached` against a public key bundled in the plugin before installing. Auto-update becomes opt-in or opt-out per site instead of forced.
- Raw code fields (custom JSON-LD, robots.txt, `.htaccess`) need `unfiltered_html` plus our capability, and are validated.
- Secret storage: keep sodium secretbox. Warn in Status if libsodium is missing instead of silently storing plain text.
- Regex redirects are tested for catastrophic backtracking and loops before saving.
- Server-side fetches (schema import, live checks) use `wp_safe_remote_get` to block internal network targets.

### 3.8 Multisite

Network activation with per-blog setup through `wp_initialize_site`, per-blog teardown through `wp_uninitialize_site`, optional network defaults screen (P2), per-blog uninstall loop. Each site keeps its own connection, as today.

### 3.9 Internationalisation

All strings through `__()` with text domain `doctorfizz-visibility`, JS strings through `wp.i18n`, a `.pot` file generated in the build, RTL-safe admin styles, translatable word lists for analysis tests (power words, transition words, stop words) per language.

### 3.10 Deactivation and uninstall

- Deactivation keeps all settings and data. It only clears cron events and flushes rewrites. It no longer drops the API connection (a user troubleshooting a conflict should not lose it). Front-end output stops, as expected.
- Uninstall deletes data only when the "Delete all data on uninstall" option is on (off by default). It covers all blogs on multisite, all custom tables, all `dfve_*` options and transients (including today's leftovers: `dfve_reported_version`, `dfve_update_info`, `dfve_notice_*`) and `_dfve_*` meta. Data written into other plugins' fields is never touched.

### 3.11 Update channel

Keep self-hosted updates from app.doctorfizz.com with signed packages, a stable and beta channel, and rollback to the previous version. A WordPress.org listing of a free core is possible later (see open question 1).

### 3.12 Tests

| Layer | Tool | What it covers |
|---|---|---|
| PHP unit and integration | PHPUnit with the WordPress test suite in a Docker WP (wp-env) | Variables, robots, canonical, schema graph, redirect matching, importers (with real exported Rank Math and Yoast fixture databases), capabilities, uninstall. |
| JS | Jest via `@wordpress/scripts` | Analysis tests, pixel width, editor panel state. |
| End to end | Playwright against wp-env | Wizard, editor save, bulk edit, import then take over then live duplicate check, redirect and 404 flows. |
| Output golden files | Snapshot of head HTML for 20 page types | Catches accidental tag changes. |
| Performance | Query count and timing assertions per page type | Enforces section 3.6 budgets. |
| Coding standards | PHPCS with WPCS and PHPCompatibility (PHP 7.4) | Plus a check that fails on em or en dashes in UI strings. |
| Compatibility matrix | WP 5.8 to latest, PHP 7.4 to 8.4, with Rank Math, Yoast, AIOSEO, SEOPress active | Run before every release. |
| Switch-off test | wp-env with a Rank Math fixture, then Rank Math deactivated | Every fixture URL returns the same status code and final URL as before (permalinks, category base, product base, primary term), legacy blocks and shortcodes still render, and no PHP notice or fatal appears. Also reactivates Rank Math to prove there is no redeclare fatal. |

### 3.13 Architecture risks found in the completeness review

| Risk | Why it matters | Mitigation to build in |
|---|---|---|
| Compatibility function and shortcode aliases (`rank_math_the_breadcrumbs`, `[rank_math_breadcrumb]`, legacy block names) | Plugins load alphabetically, so `doctorfizz-visibility` loads before `seo-by-rank-math`. A `function_exists` check at our load time sees nothing, we declare the function, then Rank Math reactivation causes a fatal "cannot redeclare". | Declare aliases only on `plugins_loaded` at a late priority and only when `RANK_MATH_VERSION` is not defined. Register legacy block names only if `WP_Block_Type_Registry` does not already have them. Covered by the switch-off test. |
| Take over by filtering the other plugin's output | The filters we rely on (for example `rank_math/frontend/disable_integration`) are not all documented as stable and can change between Rank Math releases. Running both plugins also doubles admin load. | Treat Take over as a short migration state, not a permanent mode. Pin a tested version range per plugin, re-run the live duplicate check after every update of the other plugin (hook `upgrader_process_complete`), and fall back to Auto with an admin notice if duplicates reappear. |
| Redirect hit counter "through a transient buffer" | Without a persistent object cache, transients are rows in `wp_options`, so every redirect hit becomes a DB write, the opposite of the intent. | Count hits only when a persistent object cache exists, otherwise write a sampled count (for example 1 in 10, scaled) or append to a small log file flushed by cron. Never count known bots. |
| Redirect lookup on every request | "At most 1 query" still means a query on every page view on hosts without an object cache. | Keep a cached flag "no redirects defined" in the autoloaded settings so sites with zero rules pay nothing. Store the exact-match hash set in the object cache when available. Run the lookup on `template_redirect` for 404s and on an early `parse_request` check only for paths that match a stored prefix list. |
| Static files under `uploads/dfve/` | Some hosts mount uploads on a CDN or read-only or ephemeral storage, and caches can serve stale sitemaps or stale llms.txt that still list content made private. | Serve sitemaps through our rewrite that reads the file (fall back to building in memory if the file is missing or not writable). Purge on every status change (see M07 privacy row). Send correct `Last-Modified` and `X-Robots-Tag: noindex` headers on sitemap and llms files. |
| AI bot crawl log with reverse DNS | A DNS lookup on the request path adds hundreds of milliseconds. | Record the raw hit only. Verify by reverse DNS later in a cron batch, cached per IP. |
| Raw `.htaccess` editing and `.htaccess` redirect sync | A syntax error takes the whole site down with a 500 that the plugin cannot then fix. | Write inside our own marked block only, keep a backup, and after writing make a loopback request to the home page; if it does not return 200, restore the backup automatically. |
| One autoloaded settings array kept under 30 KB | Sites with many post types and taxonomies, each with templates, can push past the budget. | Store per post type templates in the main array only when they differ from defaults. Add a size check in the Status screen. |
| Score taken over from Rank Math | Copying `rank_math_seo_score` would show a number our checks did not produce, which breaks the real data rule. | Never import Rank Math or Yoast scores. Recalculate ours in the background after import and show "Not checked yet" until done. |
| Engine-driven internal link inserts and bulk link edits | Content edits are riskier than meta edits (block markup, builder data). | Block-aware edits only, preview diff before apply, full post content stored in the change log entry so rollback is exact. Builder pages (Elementor, Divi) are read-only for link inserts until a builder-specific writer exists. |

### 3.14 Migration field map (Rank Math to DoctorFizz)

The importer copies, never deletes. Every row below must have a fixture test. Yoast, AIOSEO and SEOPress get an equivalent table in the importer spec.

| Rank Math source | Our destination | Notes |
|---|---|---|
| Options `rank-math-options-general`, `rank-math-options-titles`, `rank-math-options-sitemap`, `rank_math_modules` | `dfve_settings` and module toggles | Templates copied verbatim (same `%var%` syntax). Modules enabled to match. |
| Post meta `rank_math_title`, `rank_math_description`, `rank_math_focus_keyword` (comma list), `rank_math_robots` (array), `rank_math_advanced_robots`, `rank_math_canonical_url`, `rank_math_breadcrumb_title`, `rank_math_pillar_content` | `_dfve_*` equivalents | Focus keyword string split into our list. |
| Post meta `rank_math_primary_category` and `rank_math_primary_<taxonomy>` | `_dfve_primary_<taxonomy>` | Required for permalink parity (M03 row). |
| Post meta `rank_math_facebook_*`, `rank_math_twitter_*` (including `rank_math_twitter_use_facebook`, overlay and card type) | `_dfve_og_*`, `_dfve_x_*` | |
| Post meta `rank_math_schema_<Type>` and the schema template post type `rank_math_schema` | `_dfve_schema` array and `dfve_schema_tpl` | Shortcode IDs used by `[rank_math_rich_snippet id=""]` are kept in a mapping so the alias resolves. |
| Video data (auto detected VideoObject in schema meta) | `_dfve_schema` VideoObject plus video sitemap data | |
| News sitemap per post settings (`rank_math_news_sitemap_*`) | `_dfve_news_*` | |
| Term meta `rank_math_*` and user meta `rank_math_*` (title, description, robots, social profiles) | `_dfve_*` term and user meta | |
| WooCommerce `rank_math_gtin_code` and variation identifiers, brand taxonomy setting | `_dfve_gtin` and friends, brand setting | |
| Tables `rank_math_redirections`, `rank_math_redirections_cache` and redirect categories | `dfve_redirects` | Cache table is not copied, it is rebuilt. Count parity check after import. |
| Table `rank_math_404_logs` | `dfve_404` | |
| Tables `rank_math_internal_links`, `rank_math_internal_meta` | Not copied | Our link index is rebuilt from content so counts are our own measurement. |
| Tracked keywords (analytics keyword manager table) | App tracked keywords | Sent to the app. |
| Local SEO settings and `rank_math_locations` posts | M15 settings and location post type | |
| Role capabilities `rank_math_*` on each role | `dfve_*` capabilities | |
| Robots.txt content and llms.txt settings | M11 settings | Physical robots.txt left untouched. |
| `rank_math_seo_score`, Content AI scores and data | Not copied | Real data rule (see 3.13). |
| Rank Math analytics tables | Not copied | App pulls GSC and GA4 history directly. |
| Permalink settings (strip category base, remove product and category base) | Same settings on | Required to keep URLs identical. |

The hand-over check (section 3.3) also runs the third-party code scan (M20) and lists Rank Math blocks and shortcodes found in content, with counts, before suggesting deactivation.

---

## 4. Phases

Effort is for one experienced WordPress developer working full time, including tests. Two developers roughly halve the calendar time for Phases B and C, less so for A because the foundation work is sequential.

### Phase A: replace Rank Math core (P0, plus role manager pulled in)

**Modules**: foundation (autoloader, module registry, settings, tables, activation, uninstall, capabilities and role manager), compatibility service, M01 core and wizard, M02 titles and meta with the variable engine, M03 editor panel (block editor, classic, term, user), M04 core analysis tests, M05 social output, M06 schema core (graph, 18 types, multiple per post, validator, FAQ block), M07 XML sitemaps, M08 redirects, M09 404 monitor, M10 breadcrumbs, M11 robots.txt, AI bot control and llms.txt, M12 auto alt, M13 external link rules, M14 IndexNow on publish, M15 single location, M16 product schema, M18 local checks and live duplicate check, M20 post list columns, bulk edit, Rank Math and Yoast importers, settings export, M22 change log, tools, verification tags, attachment redirect, cache purge, updater signing. Added by the completeness review: primary term in permalinks, category base and Woo base parity, sitemap file name parity, private content purge from static files, legacy Rank Math and Yoast block and shortcode rendering, schema shortcode alias, breadcrumb option parity, `twitter:creator`, orphan attachment redirect, 404 flood protection, third-party code scan, role capability mapping.

**Count**: 104 P0 rows plus the role manager = 105 rows (13 P0 rows added by the completeness review on 2026-12-09).

**Acceptance checks**

1. On a test site with Rank Math free and Pro data (posts, terms, users, templates, schema, 300 redirects, 404 log), import then Take over produces head output where title, description, robots, canonical, OG, X tags and JSON-LD types match Rank Math's output for 20 sample URLs, with differences listed and explained. Same for Yoast.
2. Live duplicate check reports zero duplicate tags and one sitemap after Take over, on both Rank Math and Yoast test sites.
3. With Rank Math still active in Auto mode, our plugin prints nothing that Rank Math already prints (golden file diff is empty).
4. `/sitemap_index.xml` validates against the sitemap XSD, lists only indexable URLs, and core `wp-sitemap.xml` is off.
5. Redirect lookup adds at most 1 query and under 0.3 ms per request with 10,000 rules (benchmark).
6. Front-end budgets in section 3.6 hold on the 20 page type fixtures.
7. Rich Results Test passes for Article, Product, FAQ, LocalBusiness, BreadcrumbList fixtures (manual check recorded in the release notes).
8. A site with no DoctorFizz connection gets every Phase A feature. A connected site keeps today's dashboard and apply flow working.
9. Every change from bulk edit, import or engine apply appears in the change log and can be rolled back.
10. Deactivate and reactivate keeps all settings and the connection. Uninstall with the delete option removes everything on every blog.
11. No UI string contains an em or en dash (automated check).
12. Switch-off test (section 3.12) passes on the Rank Math and Yoast fixtures: identical status codes and final URLs for every fixture URL, legacy FAQ, HowTo and TOC blocks still render with their schema, no fatal on deactivate or reactivate of Rank Math.
13. Redirect count, 404 count, schema count and focus keyword count after import equal the source counts (importer parity report).

**Rough effort**: 15 to 20 developer weeks.

### Phase B: advanced (P1)

**Modules**: schema builder, extra types, templates and conditions, URL import, custom code, video detection, HowTo and TOC blocks, carousel, merchant policy, Rank Math and Yoast graph coexist mode; M15 multiple locations and contact block; M16 full WooCommerce (bases, identifiers, brands, variable products, hidden products); M07 HTML, news and video sitemaps, accurate lastmod; M13 link index, report, suggestions, orphans, broken link checker; M17 analytics inside WP from the app (GSC, GA4, rank tracker, history, index status, CrUX, tag manager with consent); M20 advanced bulk edit, quick edit, CSV, AIOSEO, SEOPress and other importers, block conversion; M03 Elementor and builder adapters, rich result preview, keyword suggestions, performance badges; M04 readability and product tests, bulk recalc; M08 debug, fallback, CSV and server export; M09 advanced log, export, suggestions; M11 curated llms.txt, content signals, `.htaccess` editor; M12 title, caption and bulk alt editor; M14 URL inspection per URL; M18 site audit screen; M19 bulk AI titles and descriptions; M22 status, rollback channel, admin bar, CLI, RSS, crawl cleanup, category base; M23 multilingual hreflang, ACF; M24 author E-E-A-T and reviewed by; M02 capitalise, query param canonicals, robots conflict detector, last reviewed date; M01 auto-configure wizard and Pro wizard steps; move the existing dashboard into the React app. Added by the completeness review: related posts block, bulk link update and remove, links dashboard and export, link health for redirects, product Open Graph, bulk post list actions including 410, AI 404 tagging, focus keyword CSV, Rank Math locations import, Rank Math headless route alias, headless REST raised from P2, admin bar controls, image link rules, AI visibility widget raised from P2.

**Count**: 108 P1 rows (109 minus the role manager already done in Phase A).

**Acceptance checks**

1. A WooCommerce store with variable products passes Google's Merchant listing checks in the Rich Results Test (identifiers, offers, ProductGroup).
2. A 20-location test site outputs one LocalBusiness per location page with correct hours, and the KML file lists all locations.
3. Broken link checker finds all seeded broken links on a 2,000-post fixture with no front-end cost and stays within 5 percent CPU on a shared-host profile.
4. Analytics screens show the same numbers as the DoctorFizz app for the same site and date range (exact match) and show empty states when a provider is not connected.
5. Importers for AIOSEO and SEOPress pass the same output-parity check as Phase A.
6. Hreflang validation catches seeded missing return links on a WPML fixture.
7. Elementor page word count and analysis match the rendered content.

**Rough effort**: 17 to 23 developer weeks.

### Phase C: beyond Rank Math (P2)

**Modules**: M24 GEO (citation gaps, entity builder, Copilot panel), M17 decay, cannibalisation, refresh queue, CTR opportunities, impact, AI bot crawl log with fake bot verification, merged Clarity and Bing stats, AI traffic tracker, email and white-label reports; M19 Content AI research, tools and assistant; M11 llms-full.txt, Markdown endpoint, ChatGPT readiness; M13 auto-link rules, link graph, pillar workouts, AI internal links; M06 newer types, speakable, entities, key takeaways and citation blocks, brand fact sheet, schema display block, bbPress Q&A, key moments; M04 inclusive readability, word forms, answer-first, intent; M05 overlays and watermark; M15 store locator blocks, GBP sync, NAP checker, KML; M16 Merchant readiness report, stock rules, faceted filters, EDD; M14 Google Indexing API, Bing panel; M23 Divi, AMP, BuddyPress, bbPress, Web Stories, podcast, per-language templates; M25 white label, programmatic SEO; M22 search spam protection; M01 network defaults, update emails, usage opt-in; M08 categories, scheduling, `.htaccess` sync; M12 case change, find and replace, avatar alt, keyword alt, AI alt, LCP warnings; M03 extra previews, keyword trends, per-user toggle, AI panels. Added by the completeness review: multiple locations per page, Facebook re-scrape, redirect tracer, content SEO overview, click and download events, AI assistant block and one-click fixes, command center, AI transcripts and sentiment, slug stop words.

**Count**: 101 P2 rows.

**Acceptance checks**

1. Every metric widget in Phase C has a documented data source in the engine and a tested empty state. No widget shows a number that is not from a provider or a measured crawl.
2. AI bot crawl log marks spoofed bots (reverse DNS fails) and adds no more than one batched write per minute.
3. llms-full.txt and Markdown endpoints are served from cache with no measurable added load.
4. White label hides every DoctorFizz string and logo when locked by constant.
5. Content AI never writes to the site without an editor accepting the change, and each accepted change is in the change log.

**Rough effort**: 17 to 23 developer weeks. Most of the data work already exists in the engine, so much of this is UI and wiring.

### Phase summary

| Phase | Rows | Rough effort (one developer) |
|---|---|---|
| A | 105 | 15 to 20 weeks |
| B | 108 | 17 to 23 weeks |
| C | 101 | 17 to 23 weeks |
| Total | 314 rows (plus 3 deliberate drops) | 49 to 66 weeks |

---

## 5. How the existing apply and rollback flow changes

Today: the engine recommends an SEO title or description, the owner approves it, the plugin checks it with the app, writes it into Rank Math, Yoast or SEOPress post meta (or `_dfve_*` when there is no SEO plugin), records it, and can roll it back. Only those two fields, only posts.

### 5.1 Writer adapters

Replace the hard-coded key map in `DFVE_Apply::keys()` with a **writer resolver**:

| Situation | Where a change is written |
|---|---|
| Our suite owns that field (its module is in Take over mode, or no other SEO plugin is active) | Our own fields: `_dfve_title`, `_dfve_description`, `_dfve_robots`, `_dfve_canonical`, `_dfve_schema`, `_dfve_og_*`, `_dfve_focus_kw`, our redirects table, attachment alt |
| Another SEO plugin still owns that field (Auto mode) | That plugin's field, exactly as today (Rank Math, Yoast, SEOPress). AIOSEO gets a proper adapter for its `wp_aioseo_posts` table instead of being refused. |
| Field has no owner in the other plugin (for example our AI bot policy) | Our own fields |

Ownership is decided per field, not per site, because a site may be mid-migration (for example our sitemap and schema, their titles).

### 5.2 Change log replaces `_dfve_history`

- Every write goes through the ChangeLog service, which stores object type and id, field, the adapter and storage key used, before, after, source (engine, bulk, import, manual), recommendation id and user.
- Rollback keeps today's safety rule: only restore when the current value still equals what we wrote.
- **Migration on take over**: when the importer copies Rank Math or Yoast values into our fields, open change log entries that point at their keys are re-pointed at our keys, so rollback still restores the value that is actually output. If the old plugin is later removed, nothing silently rolls back into an inert field. Existing `_dfve_history` meta is migrated into the table on upgrade and the meta is deleted after a successful migration.
- The log is capped per object (keep the last 50 entries) and old entries are pruned by cron.

### 5.3 More applyable fields

Each new field needs the same five changes the audit found: engine `rules.py` (`apply_field`), engine `analyze.py`, app `changes/route.js` whitelist and text compare, admin JS `canApply` and labels, and the plugin writer. To make this cheaper, add a single shared field registry (a JSON file used by engine, app and plugin) listing field name, value type, validation and comparison rule. Rollout order:

1. Phase A: `seo_title`, `seo_description` (existing), plus `robots`, `canonical`, `focus_keyword`, `image_alt`, `redirect`. Also extend targets beyond posts to terms, the home page and the blog index.
2. Phase B: `schema` (JSON compare), `og_title`, `og_description`, `og_image`, `internal_link` (insert one link with anchor, by block-aware edit, previewed before apply), `breadcrumb_title`.
3. Phase C: content blocks (key takeaways, FAQ), llms.txt inclusion, AI bot policy.

### 5.4 Other changes to the flow

- IndexNow and the change record move out of the AJAX request into the background queue, so Apply returns fast. The offline change queue stays.
- Inventory sync reads our own fields when the suite owns them, resolves global templates so "not set" is no longer reported when a template outputs a title, includes terms, home and archives, and uses builder content for word count.
- The app keeps the approve, check, write, record and live check sequence. The live check also verifies the field actually changed in the rendered head and that no duplicate tag appeared.
- Sites that keep Rank Math or Yoast and only use the connector see no change in behaviour.

---

## 6. Open questions for Paras

Only the decisions that change the build.

1. **One plugin or two?** Option A: one plugin (suite plus connector, self-hosted updates). Option B: a free SEO suite on WordPress.org plus the connector features unlocked by a DoctorFizz account. WordPress.org brings reach and trust but forbids forced self-updates and locked features in the free plugin. Recommendation: one plugin now, self-hosted; decide on WordPress.org after Phase A.
2. **Who gets it and at what price?** Is the whole suite free for every installer, or only for connected DoctorFizz customers, or split (output features free, engine features with a plan)? This decides whether Phase A must work fully offline (the plan assumes yes).
3. **Build step for the admin UI.** The plan uses React with `@wordpress/scripts` (needs npm and shipping built files) because the block editor sidebar requires it anyway. OK to add a build pipeline to the plugin repo?
4. **Default behaviour when Rank Math or Yoast is found.** Stay in Auto (coexist quietly, prompt to migrate) or push the import and take over straight in the wizard? Recommendation: Auto plus a clear "Switch from Rank Math" button.
5. **Content AI scope and budget.** AI writing (full drafts, 40 tools, chat assistant) needs Claude credit, which is currently exhausted. Should Phase C include full AI writing, or only AI suggestions for titles, descriptions, alt text and internal links? What is the per-site monthly limit?
6. **White label.** Should agencies be able to remove the DoctorFizz brand? It helps sell to agencies but hides our brand.
7. **Name.** Keep "DoctorFizz Visibility" or rename the suite (for example "DoctorFizz SEO")? The slug and text domain stay the same either way.
8. **Two features with doubtful value.** Google Indexing API (Google limits it to job and livestream pages) and AdSense earnings. Include them for parity, or drop them? Recommendation: Indexing API in Phase C with a warning, AdSense dropped.

## Decisions by Paras (2026-12-09)
1. Distribution: ONE self-hosted plugin (suite + connector), updated from our own server like today.
2. Access: on-page SEO features free for every site; engine features (analysis, AI visibility, rank tracking, Content AI) need a connected paid account.
3. Coexistence default: Auto mode (stay silent where Rank Math/Yoast/AIOSEO/SEOPress output), offer one-click import + switch, duplicate-tag check before suggesting deactivation.
4. Admin UI: React (@wordpress/scripts) build step approved; built files ship in the zip.
Defaults until Paras says otherwise: name stays "DoctorFizz Visibility"; white label Phase C; Google Indexing API Phase C with a warning; AdSense earnings dropped; Content AI uses the existing monthly Claude budget rule.
