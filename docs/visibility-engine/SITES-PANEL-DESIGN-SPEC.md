# SITES PANEL DESIGN SPEC ("Connected websites" / "My websites")

spec_version: 1.0
date: 2026-12-09
owner (design): senior-ui-ux-designer
target file: src/app/components/admin/SitesPanel.js (2474 lines, mounted from src/app/page.js "My Website" with variant="page")
status: frozen for build v1. Visual and information architecture redesign only. No logic, API, state or data binding changes.

Hard rules carried from the brief, restated so the build is checked against them:

1. Every existing feature, action, API call, state and data binding keeps working. Section 12 maps every element to its new place. Anything not in that table is a defect.
2. Real data only. No placeholder numbers, no demo rows, no illustrative charts. A missing value shows the server's own reason (`note`, `reason_if_null`, `error`) or the words "No data".
3. No em dashes or en dashes anywhere in UI copy. Also replace the ellipsis character with three full stops ("Checking..."), per the house style scan.
4. WCAG 2.2 AA contrast (audited below), full keyboard path, visible focus.
5. Responsive from 360 to 1440 px with no horizontal page scroll.
6. No new heavy dependencies. `lucide-react` is already installed and used by Dashboard.js; it is the only icon source. No chart library, no animation library.
7. Do not touch other pages. Do not commit, push or deploy.

---

## 1. Brief (Gate D1)

**The one action.** "See what needs me on this website, and act on it." In practice: approve or reject a recommendation, or fix a broken connection. Everything else is evidence for that decision.

**The reader.** Two readers, same screen:
- Site owner (client): medium attention, novice to intermediate in SEO, slightly anxious ("is my site OK, what do I do"). Needs a clear status, a short to do list, plain words.
- DoctorFizz key admin (isAdmin): high attention, expert, sceptical. Needs density, every number with its source and date, fast switching between many sites.

Both are at a desk most of the time; the owner also checks on a phone.

**Content shape.** A sequence (the five engine stages, 01 Analyze to 05 Measure) wrapped around dense data (tables of real measurements) with a small set of decisions (approve, reject, accept, dismiss, connect). Shape = "sequence plus dense data". That picks: a stepper as the spine, sectioned data views under it, a decision queue on top.

**The constraint that will kill this.** Volume. The current page is nine flat tabs and roughly 60 tables with no hierarchy; the reader cannot tell what matters. Second constraint: the file is large and logic heavy, so the redesign must be achievable by restyling and regrouping existing components, not rewriting them.

**Archetype.** Application UI. Layout dense and systematic, motion micro only and under 200 ms, must feel instant.

**Dials.** Variance 3, motion 2, density 7.

**Concept (one sentence).** "The website moves through five stages, so the page is organised as those five stages": the stepper is not a decoration above the tabs, it IS the navigation, and every section, badge and to do item points back to a stage.
- Where it appears in every section: the section nav is the stepper; every section header repeats its stage number; every Overview to do item names the stage it belongs to; the site list dot is the worst stage state.
- Swap test: this only works for the DoctorFizz Visibility Engine, whose pipeline is exactly Analyze, Shortlist, Target, Recommend, Measure. Another product's dashboard would not have this spine.

**Signature moment.** The pipeline stepper: five numbered nodes joined by a track that fills with the DoctorFizz sidebar gradient (#D45427 to #FFA615) through every completed stage, a running stage with a slow breathing ring, an attention stage with an amber node. Clicking a node opens that stage. It sits where the one action starts (directly above the "Needs you" queue), so the signature and the action share a location.

**Asset plan.**

| Asset | Source | Owner | Fallback |
|---|---|---|---|
| DoctorFizz mark | public/brand/doctorfizz-mark.png (exists) | in repo | text wordmark |
| Icons | lucide-react (installed) | in repo | none needed |
| Site favicon | NOT used (would need an external fetch per site) | n/a | monogram: first letter of host in a 32 px ink circle |
| Charts | inline SVG drawn from stored values (TimelineChart, DayBars pattern already in file) | build | section hides the chart and shows the table only when there are fewer than 2 real points |

No asset the signature moment depends on is external. If nothing arrives, the design is unchanged.

---

## 2. Brand kit (extracted from the app, not invented)

Sources read: src/app/globals.css (tokens, gradients, shadows, JUST Sans faces), src/app/components/Dashboard.js (Figma matched cards: flat #FFA615 icon chip 32 px radius 8, 24 px semibold tabular values, card radius 12, card surface var(--card) #FAF9F6, border var(--border) #E5E7EB, rust outline button #CA5223 with #D45427 text), src/app/page.js (shell: content area `bg-[var(--bg-panel)]` #F4F4F3, rounded 2xl), SitesPanel.js (RUST #C35328, gradient bar #CA5223 to #FA9D15), public/brand (doctorfizz-mark.png, doctorfizz-black.png, doctorfizz-white.png). No brand docs exist in docs/.

Fixes to the current panel that the brand kit demands:
- Font: SitesPanel forces `var(--font-inter)`. The rest of the app (body, Dashboard) is JUST Sans. The panel inherits the body font from now on.
- Selected state uses black (#111) fills for the site list and tabs. The app's selected language is rust and amber, not black. Replaced (section 6).
- #9CA3AF is used for real information text (dates, sources, units) at 2.54 to 1. It fails AA. Retired for text (section 3).

---

## 3. Colour (Gate D3)

The app is built on hex tokens, so hex stays canonical (reuse over invention). Tokens are declared once as CSS custom properties on the panel root class `.dfs` in a new CSS module `src/app/components/admin/SitesPanel.module.css`. Components reference semantic tokens only.

### 3.1 Primitives (from the app)

| Primitive | Hex | Where it comes from |
|---|---|---|
| rust-600 | #C35328 | SitesPanel RUST |
| rust-700 | #A9461F | darker step for hover / pressed |
| rust-650 | #B5481F | text use of rust (link) |
| rust-500 | #CA5223 | Dashboard outline buttons, gradients |
| orange-500 | #D45427 | --sidebar-gradient start |
| amber-400 | #FFA615 | --sidebar-gradient end, Dashboard chip |
| cream-50 | #FAF9F6 | --card |
| stone-100 | #F4F4F3 | --bg-panel |
| ice-50 | #F6F8FB | .seo-chip, Dashboard neutral chip |
| peach-50 | #FFF4E5 | current step number badge |
| ink-900 | #1F2121 | .text-brand-strong, dark panel |
| grey-600 | #4B5563 | --muted |
| grey-550 | #636A75 | new step, AA on every surface |
| grey-200 | #E5E7EB | --border |
| grey-300 | #D1D5DB | Dashboard strong border |
| green-800 / 100 | #166534 / #DCFCE7 | current Pill ok |
| amber-800 / 100 | #92400E / #FEF3C7 | current Pill warn |
| red-700 / 100 | #B91C1C / #FEE2E2 | current Pill bad |
| grey-100 | #F3F4F6 | current Pill idle |
| green-600 | #16A34A | current stage dot ok |
| red-600 | #DC2626 | new: dot bad |

### 3.2 Semantic tokens (light, the only mode in v1)

```css
.dfs {
  color-scheme: light;
  --dfs-bg-page: #F4F4F3;        /* panel background, matches page.js shell */
  --dfs-bg-surface: #FFFFFF;     /* cards, tables */
  --dfs-bg-card: #FAF9F6;        /* KPI tiles, nested cards (Dashboard parity) */
  --dfs-bg-sunken: #F6F8FB;      /* code, copy boxes, table header */
  --dfs-bg-accent-soft: #FFF4E5; /* selected row, step badge, rec highlight */
  --dfs-text: #1F2121;
  --dfs-text-2: #4B5563;
  --dfs-text-muted: #636A75;     /* replaces #6B7280 and #9CA3AF for text */
  --dfs-border: #E5E7EB;
  --dfs-border-strong: #D1D5DB;
  --dfs-action: #C35328;
  --dfs-action-hover: #A9461F;
  --dfs-on-action: #FFFFFF;
  --dfs-link: #B5481F;
  --dfs-chip: #FFA615;           /* fill only, never text */
  --dfs-gradient: linear-gradient(90deg, #D45427 0%, #FFA615 100%);
  --dfs-focus: #C35328;
  --dfs-ok-bg: #DCFCE7;   --dfs-ok-fg: #166534;   --dfs-ok-dot: #16A34A;
  --dfs-warn-bg: #FEF3C7; --dfs-warn-fg: #92400E; --dfs-warn-dot: #FFA615;
  --dfs-bad-bg: #FEE2E2;  --dfs-bad-fg: #B91C1C;  --dfs-bad-dot: #DC2626;
  --dfs-idle-bg: #F3F4F6; --dfs-idle-fg: #4B5563; --dfs-idle-dot: #9CA3AF;
  --dfs-run-fg: #1D4ED8;  --dfs-run-bg: #EFF6FF;  /* "running" state, matches ai_pass event blue family */
}
```

Dark mode: out of scope for v1. The panel already paints its own light surfaces; the root sets `color-scheme: light` (same approach as `#report-content` in globals.css). Inside `.dfs` the build must NOT use Tailwind `bg-white`, `bg-gray-*`, `text-gray-*`, `border-gray-*` classes, because globals.css remaps them with `!important` and would bleed dark values in. Use the tokens.

Rules:
- One accent: rust. Amber is the brand second colour but is used only as a fill (icon chips, the stepper track, warn dot), never as text and never as the only signal.
- Status always = dot or pill colour PLUS a text word. Never colour alone.
- Charts: SEO line ink (#1F2121), GEO line rust (#C35328) as today; change markers green-600 / red-600 dashed as today.

### 3.3 Contrast audit (script output, run 2026-12-09)

`python3 scripts/contrast_audit.py tokens.json` (token file kept in the session scratchpad, values identical to 3.2). Result: **26 pairs checked, 0 undeclared failures, exit 0.**

| Ref | Pair | Ratio | Verdict |
|---|---|---|---|
| C-01 | text on surface | 16.18 | PASS |
| C-02 | text on page | 14.70 | PASS |
| C-03 | text-2 on surface | 7.56 | PASS |
| C-04 | text-muted on surface | 5.46 | PASS |
| C-05 | text-muted on card | 5.18 | PASS |
| C-06 | text-muted on page | 4.96 | PASS (was 4.39 with #6B7280, so muted moved to #636A75) |
| C-07 | white on action #C35328 | 4.58 | PASS (#CA5223 would fail, so #C35328 stays the button colour) |
| C-08 | white on action-hover | 5.86 | PASS |
| C-09 | link on surface | 5.37 | PASS |
| C-10 | link on accent-soft | 4.94 | PASS |
| C-11 to C-14 | ok, warn, bad, idle pills | 6.49, 6.37, 5.30, 6.87 | PASS |
| C-15, C-16 | focus ring on surface, page | 4.58, 4.16 | PASS (3:1 UI) |
| C-17 | white on ink | 16.18 | PASS |
| C-18, C-19 | ok dot, bad dot on surface | 3.30, 4.83 | PASS |
| C-24 to C-26 | text and muted on sunken, text on accent-soft | 15.21, 5.13, 14.89 | PASS |
| C-20 | amber fill on surface | 1.96 | EXCEPTION: fill only, meaning in adjacent text |
| C-21 | white glyph on amber chip | 1.96 | EXCEPTION: Dashboard parity, glyph is aria-hidden decoration, card title carries meaning (1.4.11 exempt) |
| C-22 | idle dot | 2.54 | EXCEPTION: always paired with a text label |
| C-23 | #9CA3AF text | 2.54 | RETIRED for text; allowed only on disabled controls |

---

## 4. Typography

Family: JUST Sans (already loaded in globals.css, weights 400 to 800), inherited from body. Mono for codes, tokens, regex and the link code input: `ui-monospace, SFMono-Regular, Menlo, monospace`. Two families total. Neue Machina is loaded by the app but used nowhere; it stays unused here.

Scale (ratio about 1.2, fixed px because this is dense application UI; no fluid display type):

| Token | Size / line | Weight | Use |
|---|---|---|---|
| --dfs-fs-caption | 12 / 16 | 500 | captions, table meta, units, timestamps. Smallest size allowed: all 11 and 11.5 px text moves up to 12 |
| --dfs-fs-small | 13 / 18 | 400 | table cells, helper text, card descriptions |
| --dfs-fs-body | 14 / 20 | 400 | body, buttons (600), inputs |
| --dfs-fs-title | 16 / 22 | 600 | card titles, integration names |
| --dfs-fs-section | 20 / 26 | 700, tracking -0.01em | section headings (stage title) |
| --dfs-fs-host | 22 / 28 | 700, tracking -0.01em | site host in the header |
| --dfs-fs-kpi | 24 / 24 | 600, tabular-nums | KPI values (Dashboard parity) |
| --dfs-fs-eyebrow | 12 / 16 | 600, uppercase, tracking 0.06em | stage numbers "01", group labels |

Numbers in tables and KPIs: `font-variant-numeric: tabular-nums`, right aligned. Prose blocks (narratives, descriptions) capped at 72ch.

---

## 5. Space, radius, line, elevation

- Spacing scale (px): 4, 8, 12, 16, 20, 24, 32, 40. Tokens `--dfs-s-1` to `--dfs-s-8`. Card padding 16 (20 at 1280 and up). Gap between cards 16. Gap between sections 32.
- Radius: one per role, all taken from Dashboard.js: card 12, control (button, input, select) 10, chip and icon chip 8, pill 999. `--dfs-r-card`, `--dfs-r-control`, `--dfs-r-chip`, `--dfs-r-pill`.
- Hairline: 1 px `--dfs-border`. Table row dividers 1 px #F1F1F4 become `--dfs-border` at 60 percent opacity is NOT allowed (no opacity tricks); use `--dfs-border`.
- Elevation: one shadow, globals.css parity: `--dfs-shadow: 0 1px 2px rgba(0,0,0,.07), 0 1px 1px rgba(0,0,0,.06)` on cards. The connect gate popup keeps its existing large shadow `0 20px 60px rgba(0,0,0,.22)`. Nothing else casts a shadow.
- Brand bar: the existing 4 px gradient strip on top of the panel stays (it is the brand signature already in use), now using `--dfs-gradient`.

---

## 6. Layout and information architecture (Gate D2)

### 6.1 Page frame

```
+-------------------------------------------------------------------------+
| 4px brand gradient                                                       |
| Title bar: "Connected websites" / "My websites" + subtitle   [<- Back]  |  sticky (page variant)
+-------------------------------------------------------------------------+
| notice banner (if any)   error banner (if any)                          |
+-------------+-----------------------------------------------------------+
| SITE RAIL   | SITE HEADER (identity, status facts, actions)             |
| [+ Add]     | PIPELINE NAV: Overview | 01 .. 05 stepper | Setup         |  sticky under title bar
| [search]    +-----------------------------------------------------------+
| site rows   | SECTION HEADER (stage no, title, one line purpose)        |
|             | SUB NAV chips (anchors to sub sections)                   |
|             | section content (cards, lists, tables)                    |
+-------------+-----------------------------------------------------------+
```

Rail width 272 at 1280 and up, 248 from 1024 to 1279. Below 1024 the rail becomes a site switcher (6.3). Main column max width 1120, left aligned.

Distinct layout patterns used (cap 4 to 7): rail list, header bar, stepper nav, KPI grid, card grid (integrations), stacked list rows (recommendations, changes, to do), data table. Seven.

### 6.2 Site header

Left: monogram (first letter of host, 32 px ink circle, white letter, aria-hidden) + host as an external link (16 px icon `ExternalLink`, aria-label "Open {host} in a new tab") + one muted line: client name (admin), platform line (WordPress x, plugin y / Not WordPress, verified by method).

Status facts row (wraps, each a label and value, value 14/600):
- Plugin / Ownership: StatusPill (Connected / Verified date / offline label)
- Last seen (WordPress only)
- Pages: count and "synced x ago" (WordPress only)
- Access until (when set). If the date is within 14 days, the pill turns warn with "Access ends {date}" (computed from the real expires_at only).

Actions (right, wraps under on mobile): `Download PDF` (secondary, icon FileDown, keeps the existing title tooltip AND shows the same text as a caption under the button on hover-less devices is NOT required; move the tooltip text into the button's `aria-describedby` hidden description so it is not hover only), `Refresh` (ghost, icon RefreshCw, spins only while loading, reduced motion: no spin), `Remove` (ghost danger, non admin only, keeps window.confirm).

### 6.3 Site rail (list)

- Top: `+ Add website` button (secondary, full width). It toggles the AddWebsite panel, which renders at the top of the main column (it has multi step flows that need width). Pressing it again or linking a site closes it. The AddWebsite flow itself is unchanged.
- Search input (shown when there are more than 5 sites, always for admin): filters by host, client name and linked email, client side only. Empty result: "No website matches {query}."
- Row (button, full width, min height 56):
  - status dot + host (14/600, truncates with full host in `title` and in the accessible name)
  - sub line (12, muted): existing text exactly (needs renewal, offline label, access state, "Added by URL, verified", "{n} pages, {when}")
  - admin line (12, muted): client name, linked email or "not linked"
  - Dot state: ok = live and access active; warn = needs renewal, access not active, or waiting for verification; bad = offline (deactivated, silent, disconnected, replaced). Dot is redundant with the sub line text, never alone.
  - Selected: background `--dfs-bg-accent-soft`, 3 px rust bar on the left edge, host weight 700, `aria-current="true"`. Replaces the black fill.
  - Hover: background `--dfs-bg-card`. Focus: ring.
- Order: unchanged (connected first, then most recent).
- Below 1024: the rail collapses into a "Website" switcher bar above the header: current host + dot + chevron; it opens a sheet (same rows, same search) as a disclosure panel in flow, not a modal. Escape closes it and returns focus to the switcher.

### 6.4 Pipeline nav (the signature moment, and the section switcher)

Seven tabs in one `role="tablist"`: `Overview`, `01 Analyze`, `02 Shortlist`, `03 Target`, `04 Recommend`, `05 Measure`, `Setup`. Overview and Setup are plain tabs at either end; the five stages render as a stepper between them.

Stage node anatomy: number eyebrow ("01"), label ("Analyze"), state word ("Done", "Running", "Needs you", "Not started"), and on 1024 px and up the existing `stageLines(d)` caption (2 lines max, full text in the accessible name). Node marker: 24 px circle.

| State | Derived from (existing data, no new logic beyond reading it) | Marker | Word |
|---|---|---|---|
| done | stageLines tone "ok" | filled green-600 disc with Check icon (white) | Done |
| running | Analyze only: engine.job.status queued or running | white disc, 2 px run-blue ring, breathing ring (motion M4) | Running / Queued |
| attention | stageLines tone "warn" (e.g. recommendations waiting) | amber disc, ink "!" glyph | Needs you |
| failed | Analyze only: engine.job.status "failed" | red-600 disc, white X | Failed |
| idle | stageLines tone "idle" | white disc, 1.5 px grey-300 border, grey number | Not started |

Track: a 2 px line behind the markers. The segment between two nodes is `--dfs-gradient` when the left node is done, grey-300 otherwise. This is the only gradient inside the content area.

Selected tab (any of the seven): 2 px rust underline under the node or label, label weight 700, `aria-selected="true"`. Badges (pill, 12 px):
- 04 Recommend: count of proposed recommendations (same number as stageLines), warn tone. When zero, show total count in idle tone.
- 05 Measure: "Suggestions" warn pill when the existing condition (a suggestion with status "suggested" and something to add or drop) is true. Same condition as the current tab label.
- 03 Target: target map count (same as the current "Targets (n)").
- Setup: count of integrations not connected (Google, Tag Manager, Bing, Clarity), idle tone; hidden when zero.

Keyboard: roving tabindex; Left and Right move focus, Home and End jump, Enter or Space activates (manual activation, because each section mounts heavy tables). Each tab `aria-controls` its panel (`role="tabpanel"`, `aria-labelledby`).

Sticky: the header compresses on scroll? No. Only the pipeline nav is sticky (top offset = title bar height) at 768 px and up, background `--dfs-bg-page`, bottom hairline when stuck.

### 6.5 Sections (regrouped from 9 tabs into 7 sections, 5 of them the stages)

Every section starts with a SectionHeader: eyebrow ("Stage 02" or "Overview" / "Setup"), title (20/700), one line purpose (13, muted, max 72ch), and a SubNav of anchor chips to its sub sections (only for sections with 3 or more sub sections). Sub sections all render (nothing hidden behind sub tabs, so find in page still works); chips scroll to `id` targets with `scroll-margin-top` equal to the sticky nav height. Chips show counts where the current UI shows counts.

**Overview** (new default tab, replaces "analysis" as the initial tab)
1. KPI row (5 tiles, Dashboard parity: 32 px flat #FFA615 icon chip, label, 24 px value, caption with source and date, optional sparkline):
   - SEO score: `measure.weeks[0].seo_score` "/100"; caption "Week of {date}"; sparkline from `measure.weeks[].seo_score` (oldest to newest) when 2 or more numeric points.
   - GEO score: same with `geo_score`.
   - Waiting for approval: count of `recommend.items` with status "proposed"; caption "{total} recommendations in total"; tile is a button that opens 04 Recommend.
   - Cited by AI this month: sum of `target.engines_latest[k].cited` over `runs` for MEASURED engines (same numbers the AI answers table shows), as "{cited} of {runs}"; caption = AiPeriodLine label (month, cached flag). No runs: "No data" + "AI answer checks start after the shortlist."
   - Search Console clicks: `google_data.gsc.totals.clicks`, caption = `gsc.window`. Not connected: "Not connected" + link button "Connect in Setup".
   - Null value rule: the value slot shows "No data" (16/600 muted, not 24 px) and the caption shows the server reason. Never 0 for a missing value.
2. "Needs you" queue (stacked list rows, each: stage eyebrow, one sentence from real data, one button that navigates). Items appear only when their condition is true:
   - "{n} recommendations are waiting for your approval." -> 04 Recommend
   - "Analysis failed: {job.error}" -> 01 Analyze (Run analysis there)
   - Google not connected, or choose_property -> Setup, Google card
   - Tag Manager needs_reconnect or choose_container -> Setup
   - Shortlist suggestion waiting for a decision -> 05 Measure, Suggestions
   - "{n} pages to request indexing for" (after_apply.indexing without requested_at) -> 04 Recommend, After apply
   - Access ends within 14 days -> header (no action button for owner; admin sees date)
   - Empty: one row "Nothing needs you right now. The engine runs every week on its own." (true statement already used in copy).
3. Score breakdown: the two existing ScoreCards (parts bars) side by side, then the existing week line ("Week of..., updated..., Not in the score yet: ...").
4. Written summary: existing NarrativeCard or its Empty.
5. Latest analysis: compact one line from the job status (same text as the Analyze card) + "Open Analyze" link.

**01 Analyze** (from: Analysis tab minus connection cards, plus Pages tab, plus Google/Clarity data views)
Sub nav: Run analysis | What the crawl found | Search Console and GA4 | Index status | Sitemaps | Ranked keywords | Visitor behaviour | Pages (WordPress only)
- Run analysis: existing Full site analysis card unchanged in content (country select, Run analysis now, job state line, notes, DataForSEO error / cached line). Job state uses StatusPill with the running treatment.
- What the crawl found: existing summary table; Priority becomes PriorityBadge (P1 bad, P2 warn, P3 idle) and the row is clickable to nothing new. "See the recommendations" link keeps calling onGo, now mapped to section "recommend".
- Search Console and GA4: the data part of GoogleCard (current lines 516 to 548: totals line, cuts table, GscSplits, top queries, GA4 totals with AI referrals, landing pages) moves here as a pure render `GoogleData({ d })`. When Google is not connected: Empty "Search Console is not connected" + button "Connect in Setup". GscSplits DayBars become 48 px tall with a visible axis caption; colours rust (clicks) and grey-550 (impressions).
- Index status, Sitemaps, Ranked keywords: existing blocks, restyled.
- Visitor behaviour: the Clarity data block (window line, devices, pages table with Open heatmap, footer note) as pure render `ClarityData({ d })`. Not connected: Empty + "Connect in Setup".
- Pages: existing Pages tab (filter, count line, table). Hidden for websites added by URL, exactly as today.

**02 Shortlist** (from: SEO & GEO tab shortlist parts, Stages tab shortlist line)
Sub nav: Keyword shortlist | Scoring weights | Prompt set
- Keyword shortlist: existing notes and metrics line, table, inline Edit / Remove, add keywords form, msg line (now `aria-live="polite"`).
- Scoring weights: existing WeightsPanel, unchanged behaviour.
- Prompt set: existing table with inline edit (campaign select, textarea, target url), Remove, add prompt form with campaign select.
- Header facts line (replaces the Stages tab shortlist line): "{k} keywords (set v{x}), {p} prompts (set v{y})."

**03 Target** (from: Targets tab, SEO & GEO tab AI parts, Stages tab AI engine baseline)
Sub nav: Baseline | Target pages ({n}) | Rank checker | AI answers | Share of voice | Engines | Spot checks | Answer log
- Baseline: BaselineCard; directly under it the Stages tab "AI engine baseline" table (Engine, Runs, Cited, Mentioned, Last run) with its note Empty, titled "All time runs by engine".
- Target pages: existing filter select, counts line, table.
- Rank checker: existing table.
- AI answers: heading (this month or cached), AiPeriodLine, engine table, rates line, Prompt by prompt table, tracked competitors line, "Who AI answers name instead" table.
- Share of voice: SovByEngine, LlmMentions.
- Engines: EngineCards (ChatGPT, Bing, Copilot) as three stacked cards.
- Spot checks: UiChecks.
- Answer log: "Latest AI answers" table.

**04 Recommend** (from: Recommendations tab, Changes tab)
Sub nav: Recommendations ({n}) | Page summaries | After apply | Change log ({n})
- Toolbar: segmented control All ({n}) / Citation gaps ({g}) (same state `recView`), plus a status filter chip group Waiting / Approved / Rejected (new, client side only, additive), `Download checklist (CSV)` secondary button. Capability note line under the toolbar (existing copy).
- Recommendations become a list of RecRow (6.6) instead of a 9 column table.
- Page summaries: existing table.
- After apply: AfterApplyCard content restyled (sitemap line, Allow sitemap resubmit, live checks pending, Request Indexing with Copy all URLs, Mark all requested, per row Copy, Open URL Inspection, Mark requested).
- Change log: ChangeRow list (6.6).
- The written summary that sits on top of today's Recommendations tab stays here too, collapsed into a Disclosure "Written summary" (open by default when there are no recommendations).

**05 Measure** (from: Measure tab, SEO & GEO "Week by week", Stages "Measure" table)
Sub nav: Trend | What changed | CTR by position | Per target | Timeline | Did it work | Suggestions
- Trend: TimelineChart (existing SVG, restyled per 7.4) above the merged Week by week table (Week, SEO, GEO, Cited, Named, Share of voice, Avg rank, Clicks, AI visits). The Stages tab table showed the same fields as raw fractions; it is a subset, so it is merged and its raw view is dropped as a duplicate. Mapping row M-07 records this.
- What changed: DeltasTable, but the Now column gets a 24 px value and the two delta columns render DeltaChip (pill: up or down arrow icon + value + "better"/"worse" word, ok or bad tone; "no change" idle; unavailable shows the reason in muted text). Baseline footnote unchanged.
- CTR by position: existing two selects + table; above the table a paired bar per bucket (CTR now rust, CTR before grey-550) drawn from the same `ctr_current` / `ctr_previous` values, hidden when either is null.
- Per target, Timeline (chart already shown in Trend, so here the event list only), Did it work (VerdictsTable), Suggestions (intro line + SuggestionCards, Accept selected, Dismiss with confirm). The measure note Empty and measure_errors banner sit at the top of the section.

**Setup** (from: the four connection cards in Analysis, Business tab, Stages tab data sources)
Sub nav: Data sources | Connections | Business profile | Website
- Data sources: existing table (Source, Status pill, Last pulled, Rows, Note) + paid data policy line. Rendered as a compact health list on 768 px and up is NOT required; the table stays.
- Connections: IntegrationCard grid (6.6), 2 columns when the main column is 720 px or wider, 1 column below. Order: Google Search Console and GA4, Google Tag Manager, Bing Webmaster Tools, Microsoft Clarity. Four cards, so no orphan at 2 columns.
- Business profile: existing BusinessTab form, restyled; groups (Where you sell, Names, What you sell, Competitors) become fieldsets with legends; the save bar is sticky at the bottom of the form on mobile.
- Website: the Remove button repeated here in a quiet "Remove this website" row (same unlink handler, same confirm), for users who look for it in settings.

### 6.6 Key list and card patterns

**IntegrationCard** (wraps GoogleCard, GtmCard, BingCard, ClarityCard; their state and handlers stay inside them unchanged)
- Head: 32 px flat amber icon chip (lucide: Search for Google, Tags for GTM, Globe for Bing, MousePointerClick for Clarity, all aria-hidden), name (16/600), "read only" tag for GTM, StatusPill on the right: Connected (ok) / Choose property or container (warn) / Needs reconnect (warn) / Error (bad) / Not connected (idle) / Not available (idle, GTM "unavailable").
- Body: the existing status sentence (13, muted, max 3 lines then Disclosure "More").
- Actions row: exactly one primary per state (Connect Google, Pull data now, Read now, Connect Bing, Connect Clarity, Save and pull data, Save and read container, Connect Google again). All other existing actions are secondary or ghost (Resubmit sitemap / Allow sitemap resubmit, Change properties, Change container, Stop reading, Open Clarity, Cancel). Disconnect is ghost danger, always last, keeps window.confirm.
- Forms (Bing key, Clarity project id + token, property pickers, container picker) render inside the card body, full width of the card, labels visible above inputs (today some inputs rely on placeholder only: add visible labels "Bing Webmaster API key", "Clarity project ID", "Clarity Data Export API token").
- Details: a Disclosure "Details" at the bottom holds the deeper read outs that are not the main data: Google sitemap last sent line and last pull errors; GTM on site tag check, live version snapshot, unpublished changes, tags table, Tag Manager issues; Bing CSV uploads, AI reports uploads and lines, crawl issues, URLs sent to Bing; Clarity tag check, last read error, Clarity issues. Errors (any red line) are NOT hidden: they render above the Details disclosure in a Notice (bad).
- Message line `msg` stays, in a Notice with `role="status"`.

**RecRow** (one recommendation)
- Line 1: PriorityBadge (P1/P2/P3), problem (14/600), right side status pill (proposed shown as "Waiting", approved, applied, rejected as their words) and, when allowed by the existing condition (`status === "proposed" && d.live && key_state active && capabilities.apply !== false`), Approve (primary sm) and Reject (secondary sm). Approve keeps window.confirm.
- Line 2 (13, muted): page link (or "No page yet: create one" in warn text), Citation gap pill when set.
- Disclosure "Evidence and fix" (closed by default, open by default for P1): Query, Prompt, Winning source (link when URL), Evidence metrics + ruleset, Exact fix (14, ink, in a sunken box), Suggested text (in a sunken box, with written date or "Written with the monthly update on {date}"), decided by.
- At 1280 and up the evidence opens as a 2 column grid; below, stacked.

**ChangeRow** (one change)
- Date (12, muted) and Applied / Rolled back pill, field name, page link.
- Before -> After block: two sunken boxes side by side at 768 and up (stacked below), labelled "Before" and "After", "(empty)" kept.
- Live on the page: LiveCheckCell content as a pill + caption.
- Applied by / Approved by caption.

**Needs you row**: icon (AlertTriangle for attention, Link2 for connect, Clock3 for waiting), stage eyebrow, sentence, button. Rows separated by hairlines inside one card.

---

## 7. Components (build list)

All in `src/app/components/admin/sites/ui.js` (new file, plain React, no dependency) + `SitesPanel.module.css`. Existing domain components in SitesPanel.js are restyled to use them; their props, state and handlers do not change.

| Component | Replaces | Spec |
|---|---|---|
| Card | the repeated `rounded-xl p-4 bg #fff border #ECECEF` divs | surface, border, radius 12, shadow, padding 16/20. Variants: default, card (cream), sunken, accent |
| SectionHeader | `H` | eyebrow, h2 title 20/700, purpose line. Sub headings inside sections use h3 16/600 (H becomes h3). Heading order h1 (panel title) > h2 (section) > h3 (sub section) |
| SubNav | none | anchor chips, horizontally scrollable on mobile, `nav aria-label="{section} sections"` |
| PipelineNav | stage strip + tab buttons | section 6.4 |
| Button | `btn(primary)` | variants primary (rust), secondary (white, border-strong), ghost (no border), danger-ghost (bad fg). Sizes sm 32 px, md 36 px; 44 px min on `(pointer: coarse)`. Disabled: opacity 0.55, cursor not-allowed, keeps label. Busy: label changes as today ("Pulling...") and `aria-busy="true"` |
| LinkButton | inline underlined buttons ("Add a site by URL", Edit/Remove in tables, "Show all") | rust link colour, underline, 44 px hit area via padding on coarse pointers |
| StatusPill | Pill | dot + word, tones ok, warn, bad, idle, run. 12/600. Text unchanged from current pills |
| PriorityBadge | `P{n}` pills | 24 px square-ish chip radius 8: P1 bad, P2 warn, P3 idle, "P?" idle |
| IconChip | none in panel | 32 px, radius 8, flat #FFA615, white 16 px lucide icon, aria-hidden |
| KpiTile | none | Overview tiles, section 6.5 |
| Sparkline | none | inline SVG 96 x 28, 1.5 px stroke, last point dot, no axes, `aria-hidden` (the value is in the tile text). Drawn only from 2 or more real numeric points |
| DeltaChip | DeltaCell display | keeps DeltaCell logic, new visual |
| DataTable | Table | sticky header (sunken bg), 13 px cells, 40 px min row, row hover cream, numeric columns right aligned tabular, horizontal scroll inside the card with a right edge fade when overflowing, first column sticky below 768. `min-width` rule kept. Optional `caption` prop rendered visually hidden for screen readers |
| Disclosure | `<details>` usages | native details/summary, chevron icon rotates 90 degrees (motion M2), summary 13/600 |
| Notice | inline coloured divs and `msg` lines | tones info, ok, warn, bad; icon + text; `role="status"` for messages, `role="alert"` for errors |
| EmptyState | Empty | sunken card, dashed border kept (it is recognisable), optional icon, title 14/600, why 13 muted, optional action (only an existing action) |
| Skeleton | "Loading..." text | grey-100 blocks with shimmer (M5); wrapper `aria-busy="true"` + visually hidden "Loading {thing}" |
| Field, Input, Select, Textarea | inputStyle | 36 px, radius 10, border-strong, focus ring, visible label always, error text under field in bad fg |
| CopyBox | CopyBox | restyle only |
| SiteRail, SiteRow, SiteSwitcher | site list buttons | section 6.3 |
| IntegrationCard, RecRow, ChangeRow, NeedsYouRow | section 6.6 | |

Focus: `.dfs :focus-visible { outline: 2px solid var(--dfs-focus); outline-offset: 2px; border-radius: inherit; }`. Never `outline: none` without this replacement.

---

## 8. States

| Where | Loading | Empty | Error | Limit / special |
|---|---|---|---|---|
| Site list | 3 SiteRow skeletons | (gate shows instead) | Notice bad with the existing message | admin with many sites: search |
| Site detail | header skeleton + 7 tab skeleton + 5 KPI skeletons + 2 card skeletons | n/a | Notice bad + "Try again" (existing load) | expired access card, unverified VerifyPanel, not connected gate (all kept, restyled) |
| Overview KPIs | skeleton tiles | "No data" + server reason | n/a | cached month label in caption |
| Analyze job | Running pill + step label, auto refresh every 8 s (kept) | "No analysis has run yet..." | Failed pill + error | "Analysis running" disables the button (kept) |
| Integrations | "Loading your properties..." inline skeleton in the picker slot | Not connected copy | red Notice above Details | Clarity "Already read today" shown as warn Notice; Bing quota line kept |
| Tables | n/a (data arrives with the site) | EmptyState with existing copy | server error text in bad Notice | existing slices (top 50, 25, 40, 30, 15, 10) kept with their "first n shown" captions |
| Business profile | Skeleton form | draft state copy kept | EmptyState "could not be loaded" kept | access ended: read only copy kept |
| Paid data | n/a | n/a | n/a | every paid number keeps its month label and "refreshes on the 1st" caption; prompt edits keep the "new paid check" sentence |
| PDF / CSV download | button label "Building PDF..." (kept) | n/a | error goes to the detail error banner (kept) | n/a |

Copy changes allowed: replace the ellipsis character with "...", "Pages the plugin sent" becomes the sub section "Pages", tab names become section names. All server provided sentences render verbatim.

---

## 9. Motion (Gate D4)

Tokens: `--dfs-dur-fast: 120ms`, `--dfs-dur-base: 180ms`, `--dfs-ease-out: cubic-bezier(0.2, 0, 0, 1)`. No ease-in on interactions. Nothing enters from scale(0). CSS only.

| Id | Element | Trigger | Property | Duration | Easing | Stagger | Cleanup owner |
|---|---|---|---|---|---|---|---|
| M1 | Section panel on tab change | tab activate | opacity 0 to 1, translateY 4px to 0 | base | ease-out | none | CSS animation on mount, none needed |
| M2 | Disclosure chevron | toggle | rotate 0 to 90deg | fast | ease-out | none | CSS transition |
| M3 | Buttons, rows, chips | hover, focus | background-color, border-color | fast | ease-out | none | CSS transition |
| M4 | Running stage ring | job queued/running | box-shadow ring opacity 0.35 to 0.8, 1.6 s loop | 1600ms loop | ease-in-out (ambient, not an interaction) | none | removed when the state class is removed |
| M5 | Skeleton shimmer | loading | background-position, 1.2 s loop | 1200ms loop | linear | none | unmounted with skeleton |
| M6 | Stepper track segment | stage becomes done after a reload | background-size 0 to 100% | base | ease-out | none | CSS transition |
| M7 | Refresh icon | load in flight | rotate 360deg loop | 800ms loop | linear | none | class removed when done |

Each one answers "what changed" (M1, M2, M6) or "is the system still working" (M4, M5, M7); M3 is feedback. Reduced motion (`@media (prefers-reduced-motion: reduce)`): M1 becomes opacity only, M4 becomes a static ring, M5 a static grey, M6 instant, M7 no rotation (label "Refreshing" instead). No content is hidden waiting for JS beyond what the client component already requires.

---

## 10. Responsive behaviour (designed at 360 first)

| Width | Rail | Header | Pipeline nav | KPI grid | Integrations | Tables |
|---|---|---|---|---|---|---|
| 360 to 767 | SiteSwitcher bar + disclosure sheet | stacked: identity, facts wrap 2 per row, actions full width row | horizontal scroll with scroll-snap, nodes show number + label + state dot only, active node caption shown once under the bar | 2 columns, 5th tile spans both | 1 column | in card horizontal scroll, sticky first column, edge fade |
| 768 to 1023 | SiteSwitcher | one row, actions right | full width, no captions, state words shown | container query: 6 col grid, tiles 1 to 3 span 2, tiles 4 to 5 span 3 | 2 columns if main >= 720 | in card scroll |
| 1024 to 1279 | rail 248 | one row | captions clamp 2 lines | same 6 col rule, or 5 columns when main >= 960 | 2 columns | in card scroll |
| 1280 to 1440 | rail 272 | one row | full captions | 5 columns | 2 columns | most fit without scroll |

Use CSS container queries on the main column (`container-type: inline-size`), because the shell sidebar width changes (page.js mainOffsetClass 48 to 424 px), so viewport breakpoints alone lie about available width. Touch targets 44 x 44 minimum under `(pointer: coarse)`. No horizontal page scroll at 360, 390, 768, 1024, 1440. The modal variant (`variant="modal"`) keeps its 1180 px max and gets the same internals.

---

## 11. Accessibility checklist

- Landmarks: panel root keeps `role="region"` (page) or `role="dialog" aria-modal` (modal); rail is `nav aria-label="Websites"`; pipeline is `tablist` with panels.
- Escape closes the modal (kept). Focus returns to the opener of any sheet or disclosure.
- Every input has a visible label. The 6 digit code input keeps `autocomplete="one-time-code"` and inputMode numeric.
- Live regions: action messages `role="status"`, errors `role="alert"`, auto refresh does not announce (avoid noise every 8 s); only the job state change announces.
- Charts: `role="img"` + aria-label (kept) plus the table next to them carries the values.
- `title` attributes that carry information (Score parts on keyword score, web search evidence, PDF button) also get a visible or `aria-describedby` text path; hover only information is not allowed.
- Colour never alone: every dot and pill has a word.

---

## 12. Element mapping (nothing lost)

Legend: Old = where it is in SitesPanel.js today. New = section and component.

| # | Old location | Element / action / binding | New location |
|---|---|---|---|
| P-01 | Panel shell | 4 px gradient bar | same, token gradient |
| P-02 | Panel shell | Title "Connected websites"/"My websites" + subtitle (isAdmin) | same title bar, h1 |
| P-03 | Panel shell | Back button (page) / Close x (modal), Escape key | same |
| P-04 | Panel shell | notice banner (ok/bad) | Notice under title bar |
| P-05 | Panel shell | list error banner, Loading text | Notice bad; rail skeleton |
| P-06 | Panel | NotConnectedGate (blurred shapes backdrop, popup, mark, offline text, Download plugin link, 5 steps, AddWebsite inGate) | unchanged structure, restyled with tokens (step badges peach-50 + rust, primary button) |
| P-07 | Panel top | AddWebsite (input, Check website, Add a site by URL, error, Install plugin, check again, code input, Link website, Open WordPress, other states message) | toggled by "+ Add website" in the rail, rendered at top of main column; all flows identical |
| P-08 | Left list | site buttons: host, status sub line, admin line, select | SiteRail rows + status dot + selected accent; SiteSwitcher below 1024; search added |
| D-01 | SiteDetail | error + Try again | Notice bad + Try again |
| D-02 | SiteDetail | Loading | detail skeleton |
| D-03 | SiteDetail | expired card: Request renewal / Renewal requested pill / Remove from my account | same card, restyled (warn border), Notice tone warn |
| D-04 | SiteDetail | VerifyPanel: meta / file / DNS steps, CopyBoxes, last checks pills, Verify, Remove | same, restyled; steps as numbered list with peach badges |
| D-05 | SiteDetail | not_connected gate with offline reason | same as P-06 |
| D-06 | Header | host link, client name, platform line | SiteHeader identity |
| D-07 | Header | Plugin/Ownership pill, Last seen, Pages + synced, Access until | SiteHeader facts |
| D-08 | Header | Refresh, Download PDF (title text), Remove (non admin) | SiteHeader actions; Remove also in Setup > Website |
| D-09 | Stage strip | 5 stages with stageLines text and tone dots | PipelineNav nodes (same text as captions / accessible names) |
| D-10 | Tabs | 9 tabs with counts | 7 sections; counts as badges (6.4) |
| D-11 | Effect | 8 s auto refresh while job open | unchanged |
| D-12 | State | `tab` initial "analysis" | initial "overview"; `onGo("recommend")` still works |
| A-01 | Analysis | Full site analysis card: description, country select, Run analysis now, job queued/running/done/failed, notes, DataForSEO error, cached line | 01 Analyze > Run analysis; job summary also on Overview |
| A-02 | Analysis | GoogleCard connection: Connect Google, Pull data now, Resubmit sitemap / Allow sitemap resubmit, Change properties, Disconnect, property pickers, Save and pull data, errors, msg | Setup > Connections > Google IntegrationCard |
| A-03 | Analysis | GoogleCard sitemap last sent line, last pull errors | Google card (errors above Details, sitemap line in Details) |
| A-04 | Analysis | GSC totals, cuts table (method pills, api_error, truncated), GscSplits (by day bars, top countries), top queries, GA4 totals, AI referrals, ai_note, landing pages | 01 Analyze > Search Console and GA4 (GoogleData) |
| A-05 | Analysis | GtmCard: status text, Connect Google again, Read now, Change container, Stop reading, container picker, suggested, Cancel, msg | Setup > Connections > GTM card |
| A-06 | Analysis | GTM on site ids and coverage pill, snapshot (live version, tags count, paused, triggers, variables), GA4 ID comparison, unpublished changes, tags table, Tag Manager issues (FamilyRecs) | GTM card Details (failed read error above Details) |
| A-07 | Analysis | BingCard: status, Pull Bing data now, Disconnect, API key form | Setup > Connections > Bing card |
| A-08 | Analysis | Bing card CSV uploads (Search Console CSV, Bing CSV), csv_google line, AI report uploads (GSC AI, Bing AI) and their lines, crawl issues, URLs sent to Bing | Bing card Details |
| A-09 | Analysis | ClarityCard: status, Read now, Open Clarity, Disconnect, connect form (project id, token), msg, last read error | Setup > Connections > Clarity card |
| A-10 | Analysis | Clarity tag check, Clarity issues (FamilyRecs) | Clarity card Details |
| A-11 | Analysis | Clarity data: window, devices, pages table, Open heatmap, footer note, no data Empty | 01 Analyze > Visitor behaviour (ClarityData) |
| A-12 | Analysis | What the crawl found (+ See the recommendations) | 01 Analyze > What the crawl found |
| A-13 | Analysis | Google index status | 01 Analyze > Index status |
| A-14 | Analysis | Sitemaps in Search Console | 01 Analyze > Sitemaps |
| A-15 | Analysis | Keywords you rank for | 01 Analyze > Ranked keywords |
| B-01 | Business | profile form, draft sources, locations add/remove, language, names, services, case studies, competitors add/remove, Save, msg, history, read only when access ended, load error, loading | Setup > Business profile (fieldsets) |
| G-01 | SEO & GEO | SEO and GEO ScoreCards | Overview > Score breakdown (+ KPI tiles) |
| G-02 | SEO & GEO | week line, No scores Empty | Overview |
| G-03 | SEO & GEO | Written summary / Empty | Overview (and Disclosure in 04 Recommend) |
| G-04 | SEO & GEO | AI answers this month, AiPeriodLine, engine table, rates line | 03 Target > AI answers |
| G-05 | SEO & GEO | Share of voice by engine | 03 Target > Share of voice |
| G-06 | SEO & GEO | Prompt by prompt | 03 Target > AI answers |
| G-07 | SEO & GEO | tracked competitors line, Who AI answers name instead | 03 Target > AI answers |
| G-08 | SEO & GEO | LLM Mentions | 03 Target > Share of voice |
| G-09 | SEO & GEO | Copilot and web UI spot checks | 03 Target > Spot checks |
| G-10 | SEO & GEO | Engine cards ChatGPT, Bing, Copilot | 03 Target > Engines |
| G-11 | SEO & GEO | Keyword shortlist: notes, metrics line, table, Edit (inline form Save/Cancel), Remove, Add keywords | 02 Shortlist > Keyword shortlist |
| G-12 | SEO & GEO | WeightsPanel | 02 Shortlist > Scoring weights |
| G-13 | SEO & GEO | Prompt set: table, Edit (campaign, prompt, target url, Save/Cancel), Remove, Add prompt + campaign | 02 Shortlist > Prompt set |
| G-14 | SEO & GEO | Latest AI answers | 03 Target > Answer log |
| G-15 | SEO & GEO | Week by week | 05 Measure > Trend |
| M-01 | Measure | measure note Empty, measure_errors line | 05 Measure top |
| M-02 | Measure | What changed (DeltasTable + baseline footnote) | 05 Measure > What changed (DeltaChip) |
| M-03 | Measure | CTR buckets (queries/pages select, vs select, table, moved/new/gone line, method) | 05 Measure > CTR by position (+ paired bars) |
| M-04 | Measure | Per target (filter select, table) | 05 Measure > Per target |
| M-05 | Measure | Timeline chart + list (Show all) | chart in Trend, list in Timeline |
| M-06 | Measure | Did the changes work (VerdictsTable, note, method) | 05 Measure > Did it work |
| M-07 | Stages | Measure weekly table (raw rates) | merged into 05 Measure > Trend table (same fields, shown as percentages) |
| M-08 | Measure | Shortlist suggestions intro, SuggestionCards (checkboxes, Accept selected, Dismiss confirm, status lines) | 05 Measure > Suggestions; waiting state also in Overview Needs you |
| T-01 | Targets | BaselineCard | 03 Target > Baseline |
| T-02 | Targets | Target pages (filter, counts, table, cannibal pills) | 03 Target > Target pages |
| T-03 | Targets | Rank checker | 03 Target > Rank checker |
| S-01 | Stages | paid data policy line, Data sources table | Setup > Data sources |
| S-02 | Stages | AI engine baseline table + no runs Empty | 03 Target > Baseline ("All time runs by engine") |
| S-03 | Stages | Shortlist line | 02 Shortlist header facts line |
| R-01 | Recommend | NarrativeCard | 04 Recommend Disclosure (and Overview) |
| R-02 | Recommend | capability note, ruleset, copy note | 04 Recommend toolbar note |
| R-03 | Recommend | view select All / Citation gaps, gaps Empty | segmented control (same state) |
| R-04 | Recommend | Download checklist (CSV) | toolbar secondary button |
| R-05 | Recommend | table: priority, gap pill, page, problem, query/prompt, winning source, evidence, fix, suggested text, status, Approve (confirm), Reject, decided by | RecRow list |
| R-06 | Recommend | Page summaries | 04 Recommend > Page summaries |
| C-01 | Changes | AfterApplyCard (all actions) | 04 Recommend > After apply |
| C-02 | Changes | changes table with LiveCheckCell, empty copy for byUrl | 04 Recommend > Change log (ChangeRow) |
| W-01 | Pages | filter, count line, table (SeoCell, noindex pill); hidden for byUrl | 01 Analyze > Pages |

Count check for the build: every row above must be reachable in the new UI. The engineer ticks each row in the PR description (not committed by this spec).

---

## 13. Build notes for the engineer

1. Do not change: `act`, `load`, `decide`, `analyze`, `downloadPdf`, `downloadChecklist`, `renew`, `unlink`, every component's `useState` / `useEffect`, every payload shape, every `window.confirm` text.
2. Allowed refactors: extract pure render blocks (`GoogleData`, `ClarityData`) out of GoogleCard and ClarityCard; add `section` state replacing `tab` with a map `{ analysis: "analyze", recommend: "recommend", ... }` so `onGo` keeps working; add client side filters (site search, recommendation status) that do not touch requests.
3. Order of work (lowest risk first): tokens + CSS module + primitives; restyle Table, Pill, Empty, btn, inputs (instant whole page lift with zero IA change); then header + rail; then PipelineNav and section regrouping; then Overview (pure derived view); then RecRow / ChangeRow / IntegrationCard; then charts.
4. Verify against a real linked site at 1440 and 390, reduced motion on, and force each state (job running, failed, Google not connected, expired, unverified, byUrl site). A screen that cannot be rendered is scored unverified.
5. Before delivery run, per the design skill: `contrast_audit.py` (done for tokens, exit 0), `style_scan.py` on the changed files, `layout_audit.py` on a rendered page snapshot (zero BLOCKERs).

---

## 14. Self score (Gate D4c)

Design 8.0, Usability 8.5, Creativity 7.0, Content 9.0 (real data rules kept everywhere). Lowest is Creativity: the stepper as navigation is the one original idea; everything else is deliberately quiet because this is an application UI.

Inevitability checks:
- Why not keep tabs plus a separate stage strip? Because today the strip and the tabs say different things in different orders, and the reader has to map them. One spine removes that mapping.
- Why an Overview at all? Because the one action (decide on what needs you) currently has no place; it is spread across five tabs.
- Remove the Overview and the page loses its answer to "is my site OK". Remove the stepper and sections lose their order. Shuffle the stage sections and the argument (analyze before recommend before measure) breaks. The structure is load bearing.

## 15. Open questions and assumptions

1. Dark mode for this panel: deferred. Tokens are scoped so a `html.dark .dfs { ... }` block can be added later as its own design pass.
2. Should the selected section persist in the URL (for example `?section=recommend`)? Not specified here because page.js owns routing; current behaviour (in memory state) is kept.
3. The 14 day "access ends soon" threshold is a design choice; confirm with Paras.
4. The project memory file (DESIGN.md at repo root) that the design method normally emits was not written, because this task is scoped to the spec file only.

## 16. Freeze record

Frozen as v1.0 on 2026-12-09. Contrast audit: 26 pairs, 0 undeclared failures. Style scan run on this file before handover. Layout audit pending a rendered build.
