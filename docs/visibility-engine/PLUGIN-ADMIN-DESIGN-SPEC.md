# PLUGIN ADMIN DESIGN SPEC (DoctorFizz SEO suite, every wp-admin screen)

spec_version: 1.0
date: 2026-12-09
owner (design): senior-ui-ux-designer
plugin repo: /Users/paraschaturvedi/dev/doctorfizz-wp-plugin (release 0.5.2)
targets: src/admin/** (React app, built to build/), src/editor/** (block editor sidebar and classic meta box), PHP rendered term, user and fallback screens.
visual reference (do not modify): doctorfizz-visibility/assets/admin.js + assets/admin.css + includes/class-dfve-admin.php (the connector dashboard).
status: frozen for build v1.

Hard rules restated so the build is checked against them:

1. No em dash, no en dash and no ellipsis character in any UI string. Use a full stop, a comma, a colon or "to". Loading text is "Loading..." with three full stops.
2. Plain short English. One idea per sentence. Labels are nouns or verbs, never jargon without a help line.
3. Real data only. A value we did not measure is never shown as if it were real. Missing data shows the reason from the server or the words "Not measured yet" plus the action that measures it.
4. WordPress coding standards, PHP 7.4, escape all output, nonces and capability checks on every write. No outbound HTTP added by design work. No web fonts fetched from a CDN.
5. WCAG 2.2 AA: contrast audited in section 3.3, full keyboard path, visible focus, no colour only signals.
6. Responsive down to the 782 px wp-admin breakpoint (and usable at 600 px, where wp-admin itself collapses the menu).
7. Keep `@wordpress/components` for behaviour. Restyle only through a scoped token layer on `.dfve-admin`. Never touch `assets/admin.js`. Never restyle wp-admin outside our root.
8. Every existing feature, REST call and setting keeps working. Section 12 maps current components to their new home.

---

## 1. Brief (Gate D1)

**The one action.** "Make this site's SEO and GEO right, and know who is printing what." In practice: switch a module on, fix a title or description, accept a recommendation, undo a change.

**The reader.** Two readers on the same screens:
- Site owner: novice to intermediate, moving away from Rank Math, slightly anxious about breaking the site. Needs the Simple view, a plain status on every module, a preview of what Google shows, and an undo button they can trust.
- Itzfizz strategist or developer: expert, sceptical, wants density, every option, filters, regex, bulk tools and the source of every value. Needs the Advanced view, keyboard speed and search across all settings.

**Content shape.** A configuration system (many settings, grouped) plus dense data (redirects, 404 hits, change log, bulk edit grid) plus a few high stakes decisions (take over output, import, rollback). Shape = "settings tree plus data grids plus decisions". That picks: a persistent left section nav with search, card based setting groups, data tables with sticky toolbars, and confirmation dialogs only for the high stakes decisions.

**Constraints that will kill this.**
- Volume: 22 modules, 17 settings tabs in one wrapping tab row, about 400 settings once Phase B and C land. A flat tab row does not scale. Grouped navigation plus search is mandatory.
- Trust: the current Compatibility panel says "Printed by another plugin: No" next to outputs that the theme prints, and then a second table says the same output is silent. Two tables, two stories. The redesign must give one answer per output.
- Native feel: it lives inside wp-admin, beside other plugins. It must look like DoctorFizz without fighting WordPress (admin menu, notices, screen options, RTL).

**Archetype.** Application UI. Dense and systematic, micro motion only, under 200 ms.

**Dials.** Variance 3, motion 2, density 7 (Simple view drops to density 5 by hiding Advanced rows, not by adding whitespace).

**Concept (one sentence).** "Every output has one owner, and the screen always says who": each SEO output (title, description, canonical, robots, Open Graph, schema, sitemap, llms.txt, breadcrumbs) is shown with an owner chip (DoctorFizz, your theme, custom code, another SEO plugin, WordPress) wherever it appears: module cards, Compatibility, bulk edit cells, the editor preview, the change log.
- Swap test: Rank Math and Yoast assume they own every tag. Only a plugin built to sit beside other code and stay silent needs the owner chip as its spine.
- Section test: Modules (chip per module), Compatibility (owner column), Bulk edit ("Printed now" source), Editor (read only owner banner), Change log (where the write went), Wizard (detection step).

**Signature moment.** The Owner map on the Modules screen: one row per output, a single owner chip, a "why" line, and the one control that changes it. It replaces the two contradictory tables. It is reused at a smaller size as the wizard's detection step and as the editor banner.

**Asset plan.**

| Asset | Source | Fallback |
|---|---|---|
| DoctorFizz mark and wordmark | doctorfizz-visibility/assets/doctorfizz-mark.png, doctorfizz-black.png (already shipped) | text wordmark "DOCTORFIZZ" in 700 weight, letter spacing .08em |
| Menu icon | assets/menu-icon.png (already used) | none |
| Icons | `@wordpress/icons` (already a dependency of `@wordpress/components`, no new package) | text labels, icons are always decorative |
| Third party logos (Rank Math, Yoast, themes) | NOT used. Names as text only | n/a |
| Fonts | system and Poppins stack exactly as the connector dashboard. Poppins is NOT downloaded; it renders only if the site or OS already has it | system UI |

No asset the design depends on is external.

---

## 2. Brand kit sources

Read and reconciled:
- Connector dashboard, assets/admin.css (scoped to `#dfve-app`): cream page #FEFBF6, white surface, sunken #FFF5D9, ink #191A1A, muted #5C5C63, border #ECE6DC, action #C24A1F, chip #FFA615, brand gradient #CA5223 > #E5741F > #FA9D15 as a 4 px top rule, radius 8, pills with a 6 px dot, uppercase 11 px labels, the dark rail selection (ink fill, cream text, gradient underline), the `df-next` card with a 4 px amber left border, dashed empty states, dark toast bottom right.
- design/tokens.json and design/DESIGN-SPEC.md (plugin): same values, contrast pairs C-01 to C-13, spacing 4 to 48, motion 120 ms ease-out, "every number carries its receipt".
- SITES-PANEL-DESIGN-SPEC.md and src/app/components/admin/SitesPanel.module.css (app): stepper concept, status = dot plus word, amber is a fill and never text, tabular numbers, card radius 12 in the app.

Decision: the plugin follows the **connector dashboard**, because the user sees both in the same wp-admin menu and they must read as one product. The app's #C35328 and radius 12 are NOT used in wp-admin. Where the connector has no token (controls, toggles, focus on dark, info, pixel bars, diff), new tokens are derived from its palette and audited below.

---

## 3. Colour (Gate D3)

### 3.1 Token layer

Declared once on the root of every React screen and the editor panel. The PHP page wrapper gets `class="wrap dfve-admin dfve-admin-wrap"` (the old class stays as an alias so existing SCSS keeps matching until it is migrated).

```css
.dfve-admin {
  color-scheme: light;
  /* surfaces */
  --dfa-bg-page: #FEFBF6;
  --dfa-bg-surface: #FFFFFF;
  --dfa-bg-subtle: #FFFCF7;      /* table head, hover rows, side panels */
  --dfa-bg-sunken: #FFF5D9;      /* code, variables, copy boxes */
  --dfa-bg-accent-soft: #FFF1E6; /* selected nav item, selected row, active chip */
  --dfa-bg-ink: #191A1A;         /* selected segment, toast, section nav header on mobile */
  /* text */
  --dfa-text: #191A1A;
  --dfa-text-muted: #5C5C63;
  --dfa-text-on-ink: #FEFBF6;
  --dfa-text-on-ink-muted: #D6D2CA;
  /* lines */
  --dfa-border: #ECE6DC;         /* hairlines between regions only */
  --dfa-border-control: #8C8378; /* input, select, checkbox, toggle off: 3:1 boundary */
  --dfa-border-hover: #D9CFC0;
  /* action */
  --dfa-action: #C24A1F;
  --dfa-action-hover: #A63E19;
  --dfa-on-action: #FFFFFF;
  --dfa-link: #C24A1F;
  --dfa-chip: #FFA615;           /* fill only, never text, never the only signal */
  --dfa-gradient: linear-gradient(90deg, #CA5223 0%, #E5741F 45%, #FA9D15 100%);
  --dfa-focus: #C24A1F;          /* on light surfaces */
  --dfa-focus-on-ink: #FFA615;   /* on the ink surface */
  /* status: fg on bg, dot = fg */
  --dfa-ok: #1F7A4D;   --dfa-ok-bg: #EAF8F1;
  --dfa-warn: #8A5A00; --dfa-warn-bg: #FFF5D9;
  --dfa-bad: #B4232A;  --dfa-bad-bg: #FFF0F4;
  --dfa-idle: #5C5C63; --dfa-idle-bg: #F3F0EA;
  --dfa-info: #1D4ED8; --dfa-info-bg: #EFF6FF;
  /* meters */
  --dfa-meter-track: #F3F0EA;
  /* search result preview (imitates Google, used only inside .dfa-serp) */
  --dfa-serp-title: #1A0DAB;
  --dfa-serp-text: #4D5156;
  --dfa-serp-url: #202124;
  /* type, space, shape, motion */
  --dfa-font: Poppins, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Oxygen-Sans, Ubuntu, Cantarell, "Helvetica Neue", sans-serif;
  --dfa-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --dfa-s1: 4px; --dfa-s2: 8px; --dfa-s3: 12px; --dfa-s4: 16px; --dfa-s5: 24px; --dfa-s6: 32px; --dfa-s7: 48px;
  --dfa-r: 8px;          /* cards, controls, dialogs */
  --dfa-r-sm: 4px;       /* code, variable tokens, meter */
  --dfa-r-pill: 999px;
  --dfa-shadow-pop: 0 8px 24px rgba(25, 26, 26, .14); /* only popovers, dropdowns, dialogs, toasts */
  --dfa-dur: 120ms;
  --dfa-ease: cubic-bezier(.2, .7, .2, 1);
}
```

Rules:
- One accent: rust #C24A1F. Primary buttons, toggles on, checked boxes, focus, links, the selected nav marker. Nothing else is rust.
- Amber #FFA615 is a fill only: the 4 px top rule (in the gradient), the `next` card left border, the "attention" dot on dark. Never text, never the only signal.
- WordPress blue (#2271B1, #3858E9) must not appear inside `.dfve-admin`. Every `@wordpress/components` control that uses `--wp-admin-theme-color` is re-pointed (section 7).
- Status is always a dot or icon PLUS a word.
- Dark mode: out of scope. `color-scheme: light` on the root.

### 3.2 Contrast audit (computed 2026-12-09, WCAG 2.x relative luminance)

| Ref | Pair | Ratio | Verdict |
|---|---|---|---|
| P-01 | text on surface | 17.44 | PASS |
| P-02 | text on page | 16.90 | PASS |
| P-03 | muted on surface / page / subtle / sunken | 6.63 / 6.43 / 6.48 / 6.10 | PASS |
| P-04 | white on action (primary button, toggle thumb) | 4.89 | PASS |
| P-05 | white on action hover | 6.32 | PASS |
| P-06 | action as text or link on surface / page | 4.89 / 4.74 | PASS |
| P-07 | action text on accent-soft | 4.42 | FAIL for body text: the selected nav item uses ink text on accent-soft (15.76) plus a rust bar, never rust text |
| P-08 | ok / warn / bad / idle / info chips | 4.86 / 5.45 / 5.92 / 5.83 / 6.16 | PASS |
| P-09 | control border on surface / page | 3.73 / 3.61 | PASS (1.4.11, 3:1) |
| P-10 | toggle off track (#8C8378) and on track (rust) on surface | 3.73 / 4.89 | PASS |
| P-11 | focus ring rust on surface | 4.89 | PASS |
| P-12 | focus ring amber on ink | 8.90 | PASS |
| P-13 | cream text / muted cream on ink | 16.90 / 11.57 | PASS |
| P-14 | meter fills ok / bad on track | 4.68 / 5.74 | PASS |
| P-15 | meter fill "short" uses --dfa-warn on track | 4.73 (derived, warn #8A5A00 on #F3F0EA) | PASS. Amber #FFA615 on track is 1.72, so amber is NOT used for the meter |
| P-16 | ink text on amber chip | 8.90 | PASS (only for the numeric badge in nav counts) |
| P-17 | SERP title / text / url on white | 12.43 / 7.99 / 16.10 | PASS |
| P-18 | diff removed / added | 5.92 / 4.86 | PASS (plus strike through and "+" or "-" prefix, never colour only) |
| P-19 | hairline border #ECE6DC on surface | 1.2 | EXCEPTION: divides regions only; every control has --dfa-border-control |
| P-20 | disabled control text (#8C8378) | 3.73 | allowed for disabled only (1.4.3 exempt) |

---

## 4. Type, space, shape, motion

**Type.** Family `--dfa-font` (same stack as the connector, nothing downloaded). Mono `--dfa-mono` for regex, URLs in tables, variables like `%title%`, code, ids.

| Token | Size / line | Weight | Use |
|---|---|---|---|
| eyebrow | 11 / 14 | 600, uppercase, .06em | nav group labels, table heads, card kickers. The only 11 px text. |
| caption | 12 / 16 | 400 | help lines, timestamps, counters, units |
| small | 13 / 18 | 400 | table cells, chips (600) |
| body | 14 / 20 | 400 | default, inputs, buttons (600) |
| title | 16 / 22 | 600 | card titles, dialog titles |
| page | 22 / 28 | 600, -.01em | screen title in the shell header |
| kpi | 24 / 24 | 600, tabular | counts on Tools, 404, redirections summaries |

Numbers: `font-variant-numeric: tabular-nums`, right aligned in tables. Prose (help, descriptions) max 72ch.

**Space.** 4, 8, 12, 16, 24, 32, 48. Card padding 16 (24 at 1280 px and up). Gap between cards 16. Between card groups 24. Form rows 16 apart, label to control 6.

**Shape.** One radius 8 for cards, controls, dialogs. 4 for code and meter. Pills 999. Hairline 1 px. Shadow only on floating layers (popover, dropdown, dialog, toast). Cards are flat with a border, as in the connector.

**Motion.**

| Element | Trigger | Property | Duration | Easing |
|---|---|---|---|---|
| Toggle thumb | change | transform | 120 ms | --dfa-ease |
| Panel / section switch | nav change | opacity 0 to 1 | 120 ms | --dfa-ease |
| Toast | show / hide | opacity + translateY 8px | 160 ms | --dfa-ease |
| Dialog | open | opacity + scale .98 to 1 | 160 ms | --dfa-ease |
| Meter fill | value change | width | 120 ms | linear |
| Busy button | request | spinner rotate | 800 ms loop | linear |
| Save bar | dirty | translateY 100% to 0 | 160 ms | --dfa-ease |

`prefers-reduced-motion: reduce` sets every duration to 0. No skeleton shimmer.

---

## 5. Shared shell

Every React screen (`modules`, `settings`, `setup`, `changes`, `bulk-edit`, and extra screens from `dfve_admin_screens`: redirections, 404, schema, local, import, tools) renders inside one `<AdminShell>` component.

### 5.1 Frame

```
+-----------------------------------------------------------------------------------+
| 4px brand gradient rule                                                           |
+-----------------------------------------------------------------------------------+
| [mark] DOCTORFIZZ   SEO settings                  site.com   (o) Connected        |
|        caption: Search appearance > Titles and meta   [Simple | Advanced] [Search]|
+-------------------+---------------------------------------------------------------+
| SECTION NAV       |  PAGE HEADER: title, one line purpose, primary action         |
| (search box)      |                                                               |
| BASICS            |  card                                                         |
|  General          |  card                                                         |
|  Permalinks       |  card                                                         |
| SEARCH APPEARANCE |                                                               |
|  Titles and meta *|                                                               |
|  ...              |                                                               |
+-------------------+---------------------------------------------------------------+
| sticky save bar (only when there are unsaved changes)                             |
+-----------------------------------------------------------------------------------+
```

- Root: `<div class="dfve-admin dfa-shell">`. Page background `--dfa-bg-page`, outer border 1 px `--dfa-border`, radius 8, `overflow: clip` (not hidden, so sticky works), margin `16px 20px 0 0` (connector parity).
- Top rule: 4 px `--dfa-gradient`, identical to `.df-brandbar`.
- WordPress notices from other plugins stay above our shell (we render inside `.wrap` after the `h1.screen-reader-text`, so core moves notices above). Our own messages use toasts and inline notices inside the shell.

### 5.2 Brand header (`dfa-head`)

Height 64 px min, white surface, bottom hairline, padding 16 / 24.
- Left: 32 px mark image + wordmark image (height 16), then a 1 px vertical divider 24 px tall, then the screen title (page type size). Under the title, a caption breadcrumb: "SEO settings > Search appearance > Titles and meta". The screen title is the real `h1` (wp-admin's own `h1` is kept visually hidden for screen readers to avoid two visible headings).
- Right (wraps under 1100 px): site host from `home_url()` in 600 weight, then the connection pill from the connector (`Connected`, `Not connected`, `Key expired`) using the same `df-pill` look. Data: `window.dfveAdmin.site = { host, connected, plan }` localised by PHP. If `connected` is unknown, the pill is not shown (never guessed).
- Second row of the header (settings, modules, bulk edit only): the view toggle and the global search.

### 5.3 Simple / Advanced toggle (`dfa-viewswitch`)

- A two segment control, 32 px high: "Simple" and "Advanced". Selected segment = ink background, cream text (connector rail parity). Unselected = white, ink text, control border.
- `role="radiogroup"`, arrow keys move, saved to the existing General setting `view` through `api.saveGeneral({ view })` (already exists). Optimistic switch, toast on failure, revert.
- Help line under it on first visit only (dismissible, stored in user meta `dfve_seen_view_help`): "Simple shows the choices most sites need. Advanced shows every option."
- Simple view hides fields whose schema has `level: 'advanced'` (SchemaForm already receives `view`). A hidden count shows at the end of each card: "6 more options in Advanced view" as a text button that switches view and scrolls to the card. This is how "highly customisable" stays discoverable without clutter.

### 5.4 Section navigation (replaces the 17 tab row)

Left column 232 px, sticky (`top: 32px` for the admin bar, `max-height: calc(100vh - 48px)`, own scroll). White surface, right hairline.

Items come from the same tab list Settings.js builds today (General, one per active module with settings or a registered `module:<id>` panel, other registered panels, Roles). The only new data is a `group` per tab: taken from a static map below, falling back to the module's PHP `group` (`core`, `output`, `tools`, `engine`) and finally to "More".

| Nav group | Items (tab name) |
|---|---|
| Basics | General (`general`), Permalinks (`module:permalinks`), Roles and access (`roles`) |
| Search appearance | Titles and meta, Social sharing, Schema, Breadcrumbs, Local SEO, WooCommerce |
| Crawling and indexing | XML sitemaps, Robots.txt llms.txt and AI crawlers, Instant indexing |
| Links and URLs | Redirections, 404 monitor, Link rules |
| Content | Content analysis, Editor SEO panel, Image SEO |
| Tools and data | Import and migration, Tools, Cache purge, Change log |
| DoctorFizz engine | engine modules (Phase B and C), each shows "Needs a connected account" when not connected |

Item anatomy (40 px row, padding 8 / 12, radius 8 inside a 8 px inset):
- Label (14, 400; 600 when selected).
- Right side, optional: status dot + short word for modules that are off or silent ("Off", "Silent"), or a count badge (ink text on amber chip, 11 px, e.g. 404s not yet handled, from the module's existing counts endpoint). No badge if the number is not available.
- Selected: background `--dfa-bg-accent-soft`, ink text, 3 px rust bar on the inline start edge, `aria-current="page"`.
- Hover: `--dfa-bg-subtle`.
- Group label: eyebrow style, muted, margin 16 0 4, not focusable.

Behaviour:
- Each item is a link with a hash `#/titles-meta` so the browser back button, reload and shared links land on the same section (today's TabPanel loses the tab on reload). Initial section: hash, else `?section=` from PHP, else General.
- Keyboard: items are a list of links in normal tab order; `/` focuses search; Up and Down move within the nav when focus is in it (roving tabindex is NOT used; plain links are simpler and accessible).
- Unsaved changes when leaving a section: the save bar's "Save" and "Discard" are offered in a small dialog ("You have 3 unsaved changes in Titles and meta. Save, Discard, Stay").

### 5.5 Search across settings (`dfa-search`)

Field at the top of the nav (and `/` shortcut, and Ctrl or Cmd + K). Placeholder: "Search settings".

- Index: built client side from data already loaded by `api.settings()`: every tab title, every schema field label, help text and option labels, plus a keyword list per registered panel (`panel.keywords: []`, new optional field on `registerSettingsPanel`). Rank Math names are added as synonyms so migrating users find things ("noindex", "nofollow", "breadcrumbs", "local business", "knowledge graph", "OpenGraph", "Twitter card", "IndexNow", "404", "redirect", "robots", "llms", "rich snippet", "focus keyword").
- Results: a popover list under the field, max 8, each row "Field label" + caption "Group > Section", matched text in 600 weight. Results inside the Advanced view carry an "Advanced" tag and selecting them switches the view.
- Enter or click: navigates to the section, scrolls the field into view, focuses it, and flashes a 2 px rust outline for 1.2 s (static outline under reduced motion).
- No results: "No setting matches "xyz". Try a shorter word." Never an empty popover.
- Accessible pattern: combobox with `aria-expanded`, `aria-controls`, `aria-activedescendant`.

### 5.6 Page header inside the content column

Title (16, 600) + one line purpose (muted, 13) + right aligned actions (primary button at most one). Optional owner chip (section 6.6) when the section's output is printed by someone else, with a link to the Owner map. Example: "Titles and meta" / "Templates for the title and description Google shows." / chip "Silent: your theme prints the title".

### 5.7 Save model and sticky save bar

- Forms keep their per card Save today. The redesign moves to one save per section: changes are tracked across all cards in the section and a sticky bar appears at the bottom of the content column: white, top hairline, `--dfa-shadow-pop`, 56 px: "3 unsaved changes" + "Discard" (secondary) + "Save changes" (primary). Ctrl or Cmd + S saves.
- After save, update local state from the response (fixes QA SEO-05: never reload stale values), toast "Saved. Titles and meta." and, when the write goes through the change log, the toast has an "Undo" action (calls rollback for that batch).
- Errors: the bar turns into an error row ("Not saved. <server message>") with "Try again". Field level errors show under the field.

---

## 6. Components

All are thin wrappers over `@wordpress/components` (behaviour, a11y, RTL) with classes from our token layer. File: `src/admin/ui/` (new). Names below are the React components to build.

### 6.1 Buttons (`Button` restyled through classes)

| Variant | Look | Use |
|---|---|---|
| primary | rust fill, white text 600, radius 8, 36 px (32 in tables) | one per region |
| secondary | white, ink text, control border, hover subtle bg | most actions |
| tertiary | no border, rust text, underline on hover | inline "Edit", "View" |
| danger | white, bad text, border #F0C7CC; danger confirm in dialogs = bad fill, white text (5.92 ratio inverse check: white on #B4232A = 6.36 PASS) | delete, rollback batch |
| icon | 32 x 32, label in `aria-label` and tooltip | row actions |

Busy: `aria-busy="true"` + spinner after the label (connector parity), label stays ("Saving..."). Disabled: 55 percent opacity and the reason in a tooltip or help line, never silent.

### 6.2 Card (`DfaCard`)

White, 1 px border, radius 8, no shadow. Header row: title (16, 600), optional kicker eyebrow above, optional status chip and actions on the right. Body padding 16 / 24. Footer optional (hidden Advanced count, link to docs). Variant `next`: 4 px amber left border (connector `df-next`) for the single most important call to action on a screen. Variant `danger-zone`: bad hairline on top, used once at the end of Tools.

### 6.3 Toggle (`DfaToggle` on `ToggleControl`)

- Track 36 x 20, radius 999. Off: white track, 1.5 px `--dfa-border-control` border, thumb #8C8378. On: rust track, white thumb. Disabled: 55 percent, cursor not allowed, reason shown.
- Label right of the toggle (14, 600 for module names, 400 for settings), help line under it (caption, muted).
- The word state is visible for module toggles: "On" / "Off" next to the switch (not colour only).
- Busy: a 12 px spinner replaces the thumb while the REST call runs; the toggle is optimistic only for settings (saved with the section), never for modules (wait for the server because dependencies may change other modules).

### 6.4 Select, radio cards, checkbox

- Select: 36 px, control border, radius 8, chevron icon, ink text. For lists over 12 options or searchable values (post types, pages, schema types) use `ComboboxControl` with the same look.
- Radio cards (for 2 to 4 important choices, e.g. Output mode, Sitemap: "WordPress core sitemap" vs "DoctorFizz sitemap"): bordered tiles with title + one line consequence; selected = rust 2 px border + accent-soft background + check icon. Plain radios for everything else.
- Checkbox: 16 px, control border, checked = rust fill white tick. Grids (roles x capabilities) keep the screen reader label pattern already in admin.scss.

### 6.5 Text input, textarea, template field

- 36 px input, control border, radius 8, padding 8 12. Focus: 2 px rust ring offset 1 (section 10). Error: bad border + message under with an icon.
- Character counter: right aligned caption under the field, "54 characters". Never a verdict by itself.
- **Pixel meter** (title and description, everywhere they are edited: templates, editor, bulk edit, wizard): a 4 px track under the input, full width of the field, fill width = measured px / limit. Measurement uses the existing `src/editor/lib/snippet.js` (`measure`, `LIMITS`: title 600 px, description 920 px desktop and 680 px mobile, `status()` short / good / long). Colours: short = warn fill, good = ok fill, over = bad fill, empty = no fill. Text under the meter, left: "412 of 600 px. Good length." or "Too long: Google cuts it at about 600 px." or "Short: you have room for about 180 px more." Right: the character counter. The meter is `role="meter"` with `aria-valuenow`, `aria-valuemin=0`, `aria-valuemax=<limit>`, `aria-valuetext` = the sentence. A device switch (Desktop, Mobile) in the preview changes the description limit; the meter follows it.
- Template field (`DfaTemplateField`): the input renders variables as inline tokens on sunken background in mono (`%title%`, `%sep%`, `%sitename%`). An "Insert variable" button opens a searchable popover of the variables from the titles-meta registry with a one line meaning and a live example value from the current context ("%sitename%: Itzfizz Digital"). Examples come from the REST preview endpoint; if a value cannot be computed, the example reads "Shown on the live page" and nothing is invented. Under the field: the rendered result for a real sample post (pick list of the 5 newest posts of that type), with its pixel meter.

### 6.6 Status and owner chips (`DfaChip`, `DfaOwner`)

Pill, 12 / 600, padding 2 10, 6 px dot in currentColor (connector `df-pill`).

| Chip | Colours | Word |
|---|---|---|
| on | ok | On |
| off | idle | Off |
| silent | info | Silent |
| warn | warn | Needs attention |
| error | bad | Error |
| pending | idle | Not checked yet |
| locked | idle + lock icon | Always on |

Owner chip: same pill shape, neutral subtle background, ink text, with a leading 14 px glyph per owner type: DoctorFizz (mark image 14 px), Theme (layout icon), Custom code (code icon), SEO plugin (plug icon), WordPress (WordPress icon), Nobody (dash circle). The text is always the concrete name: "DoctorFizz", "Theme: Astra", "Code: my-custom-seo (mu-plugin)", "Rank Math 1.0.230", "WordPress core", "Nobody". Names come from `Compat::report()` (`plugins[].name/version`) and `Foreign::report()` (`outputs[].sources` already resolved through `source_name()`). If the source of a foreign output is unknown, the chip says "Your theme or other code" and the "why" line says so; it never invents a name.

### 6.7 Tables (`DfaTable`)

- Wrapper card with its own horizontal scroll (`overflow-x: auto`), never the page. Header row: eyebrow style on `--dfa-bg-subtle`, sticky under the toolbar. Rows 44 px min, cell padding 10 12, hairline row dividers, hover subtle. Numeric right aligned tabular. URLs in mono 12, `word-break: break-all`, with a copy icon button on hover and focus.
- Toolbar above the table (sticky inside the card): search, filters as select chips, a result count "214 redirects", and the bulk action select + Apply when rows are selected. Selection count replaces the count: "12 selected. Clear".
- Row actions: visible on hover and on focus within the row, and always visible below 1100 px (no hover on touch).
- Sorting: header buttons with `aria-sort`. Pagination: "Previous", page x of y, "Next", per page select (20, 50, 100), matching the REST limits already implemented.
- Density switch in the toolbar (Advanced view only): Comfortable 44 px / Compact 32 px rows, saved per user.
- Column visibility menu (Advanced view only) for wide tables (bulk edit, redirections).

### 6.8 Empty, loading, error

- Loading: static skeleton blocks in the shape of the final layout (cards: 3 lines; tables: 5 rows), `--dfa-meter-track` colour, no shimmer. Screen reader text "Loading..." via `aria-busy` on the region. A spinner is only used inside buttons.
- Empty: dashed border card (connector `df-empty`): title (what is empty), one line why, and the action that fills it. Examples: "No redirects yet. Add one, or import from Rank Math." / "No 404 hits logged. Logging starts when the 404 monitor is on." / "Not checked yet. Run the duplicate tag check to see who prints each tag."
- Error: bad-bg row with the server message verbatim, a "Try again" button, and the request that failed in caption for Advanced view. A failed fetch never renders as zero or as an empty table.
- Partial: when one widget fails, only that card shows the error; the rest of the screen works.

### 6.9 Toasts (`DfaToast`, on `SnackbarList` from `@wordpress/notices`)

Bottom right (bottom centre under 782 px), ink background, cream text, radius 8, max 420 px, `--dfa-shadow-pop`. Optional single action button in amber underlined text ("Undo", "View change"). Auto hide 6 s, paused on hover and focus, never auto hides when it has an Undo for a destructive or bulk action (it waits 10 s). `role="status"` (errors use an inline notice instead, not a toast, so they are not missed).

### 6.10 Confirmation dialog (`DfaConfirm`, on `Modal`)

Used only for: turning a module off when others depend on it, choosing "Print ours" or "Take over" on an output somebody else prints, deleting redirects or 404 logs in bulk, rollback of a batch, import, Tools database actions, resetting settings.
- 480 px wide, radius 8, title (16, 600) as a question ("Print our title on every page?"), a plain consequence list (what changes, what stays, how to undo), and for destructive ones the exact count ("Delete 37 redirects. This cannot be undone.").
- Buttons: Cancel (secondary, receives initial focus for destructive dialogs) and the verb (primary or danger) that repeats the action ("Delete 37 redirects", never "OK").
- Typed confirmation only for whole database resets in Tools ("Type RESET to confirm").

### 6.11 Preview cards

`DfaSerpPreview` (Google): reuses `src/editor/components/SnippetPreview.js` logic, restyled. White card, 600 px max, Arial 14 / 20 like Google. Rows: favicon circle (site icon from `get_site_icon_url()`, else a monogram), site name and breadcrumb URL (`--dfa-serp-url`, 12 px), title in `--dfa-serp-title` 20 px truncated with `truncate()` at the pixel limit, description `--dfa-serp-text` 14 px truncated. Desktop / Mobile segmented switch. Optional rows when real: date (post date if the template prints it), rating stars only if real review schema exists for the post. A caption under the card: "Preview. Google may rewrite titles and descriptions." Never shows a fake rating, price or date.

`DfaSocialPreview`: Facebook card (1.91:1 image, domain caps, title, description) and X card (summary large image). Image from the resolved og:image of the Social module; if none, a hatched placeholder labelled "No image. Pages without an image share as a text link." (a labelled state, not a fake image).

Both previews show the owner chip when another owner prints the tag: "Rank Math prints this title. Preview uses Rank Math's value." and use that owner's live value (read through `Changes::get_field` / the adapter), not ours.

### 6.12 Help and disclosure

- `?` icon button after a label opens a popover with 1 to 3 sentences and an optional "Learn more" link to our docs. No external links in tooltips.
- Advanced rows inside a card can also be grouped in a disclosure "More options for X" (Advanced view only).
- Developer hints (filter names, constants) appear in Advanced view only, in mono caption: "Filter: dfve_title".

---

## 7. Restyling @wordpress/components (implementation layer)

Create `src/admin/styles/` with partials, imported by `admin.scss` and by `src/editor/editor.scss`:

```
styles/_tokens.scss      the :root-less token block on .dfve-admin (section 3.1)
styles/_wp-overrides.scss re-skin of components inside .dfve-admin only
styles/_shell.scss       header, nav, search, save bar
styles/_components.scss  card, chip, owner, meter, table, empty, dialog, toast, previews
styles/_screens.scss     per screen layout (modules, compat, wizard, changelog, bulk, redirects, 404, schema, local, import, tools)
```

Key overrides (all nested under `.dfve-admin`, plus `.dfve-admin-modal` and `.dfve-admin-popover` classes passed to `Modal` `overlayClassName` and `Popover` `className`, because those render in a portal outside the root):

- `--wp-admin-theme-color: var(--dfa-action); --wp-admin-theme-color-darker-10: var(--dfa-action-hover); --wp-admin-theme-color-darker-20: #8E3515; --wp-components-color-accent: var(--dfa-action);` set on `.dfve-admin`, `.dfve-admin-modal`, `.dfve-admin-popover`. This turns ToggleControl, CheckboxControl, RadioControl, focus rings, primary Buttons and TabPanel indicators rust without touching their markup.
- `.components-toggle-control .components-form-toggle__track` border color `--dfa-border-control`.
- `.components-text-control__input, .components-select-control__input, .components-textarea-control__input, .components-input-control__backdrop`: border color control, radius 8, min height 36.
- `.components-card`: border `--dfa-border`, radius 8, box shadow none.
- `.components-notice`: radius 8, left border 4 px status colour, background the status bg. (Inline notices only.)
- `.components-button.is-primary`: rust; `.is-secondary`: ink text, control border (no blue box shadow).
- `TabPanel` is no longer used for settings navigation. It stays for small in-card switches (editor panel General, Social, Schema, Advanced) with a rust 2 px indicator.
- Font: `font-family: var(--dfa-font)` on the root and on portals.
- Scope guard: a stylelint or grep check in CI that every selector in `admin.scss` starts with `.dfve-admin` or the portal classes.

Editor: the block editor sidebar root gets `className="dfve-admin dfve-editor"`; classic meta box wraps in the same classes. The Gutenberg chrome outside our panel is untouched.

PHP rendered screens (term edit, user profile, no JS fallback) get a small static stylesheet `assets/seo-admin-static.css` (new, not admin.css) with the same tokens for inputs, pixel meter (server side char counts only) and chips.

Do not modify `assets/admin.js` or `assets/admin.css`. The connector dashboard keeps its own `#dfve-app` scope. When the shared header (5.2) is needed on the connector screen in Phase B, it will be done by moving the dashboard into React, as SEO-SUITE-PLAN 3.4 already plans.

---

## 8. Screens

Every screen below uses the shell (section 5). Widths: content column max 1240 px at large sizes; two column layouts use `minmax(0, 3fr) minmax(320px, 2fr)` and stack under 1100 px.

### 8.1 SEO modules (`screen=modules`)

Layout: page header "SEO modules" / "Turn features on or off. Everything works without an account." Primary action: "Run the setup wizard" (secondary if setup already done). Right of the header: "22 modules, 14 on".

Top band (full width): **Owner map** card (8.2). It is first because the one story of who prints what decides everything else.

Below: filter row: segmented "All / On / Off / Silent / Needs attention" with counts, a text filter, and "Group by: Area / A to Z". Then module groups as card grids (3 columns at 1280 px+, 2 at 1100 px, 1 under 782 px):

Groups (from PHP `group`, with these titles): Core; On-page SEO (free); Links and URLs; Tools; DoctorFizz engine (needs a connected account).

Module card (min height 148, padding 16):
```
+-------------------------------------------------+
| [icon chip]  Titles and meta          [toggle] On|
| Templates for titles and descriptions.          |
| (o) Silent for: Title. Your theme prints it.    |
| Needs: Core.                                    |
| Settings >                      Learn more      |
+-------------------------------------------------+
```
- Icon chip: 32 px, radius 8, accent-soft background, rust glyph (from `@wordpress/icons`). Decorative.
- Status line, one of (derived, never contradictory):
  - On: module active and `Compat.report.modules[id].silent` empty, or it has no outputs. Chip "On".
  - Silent: module active but some outputs silent. Chip "Silent" + text "Silent for: Title, Canonical. <owner sentence>" where the owner sentence comes from the Owner map row of the first silent output ("Your theme prints it.", "Rank Math prints it.", "Custom code prints it: <name>."). Link "Change" jumps to that row in the Owner map.
  - Off: not active. Chip "Off".
  - Needs attention: enabled but `missing.length` (waiting for a dependency), or needs an account and not connected. Text says exactly why.
  - Always on: locked.
- Footer: "Settings" link to the module's section in SEO settings (only if it has settings), "Learn more" to docs.
- Toggle: confirmation dialog only if turning off will also turn off dependants (`api.toggleModule` returns `changed`; we pre-compute from `requires` to warn before: "Turning off Schema also turns off Local SEO and WooCommerce schema. Turn off 3 modules?"). After the call, the toast lists modules changed with them (existing info text, moved to a toast).

Environment strip (bottom of the screen, caption size, muted): "PHP 8.2. WordPress 6.7. Settings 12.4 KB of 30 KB." Each failing check becomes a warn chip with its sentence (existing texts from CompatPanel). This moves the environment line out of the Compatibility card.

### 8.2 Owner map (the Compatibility panel, one story)

Replaces in CompatPanel: the "Who prints what" table, the "Output modes" select list, the ForeignPanel table, and the CheckResult block. Data is merged client side from `report.outputs` (known SEO plugin owners per output), `report.modules` (mode, silent per module), `report.foreign.outputs` (theme and custom code detection, reason, choice, sources) and `report.last_check`.

Card header: eyebrow "Compatibility", title "Who prints each SEO tag", right: last check chip ("Checked 2 hours ago" ok / "Problems found" warn / "Not checked yet" idle) and button "Check again" (existing `api.runCheck`). Under the header one summary sentence, computed:
- No other owner: "DoctorFizz prints every SEO tag on your site. No duplicates."
- Others: "DoctorFizz prints 9 tags. Your theme prints 2 and Rank Math prints 4, so DoctorFizz stays silent for those. No duplicates." (counts from the rows; "No duplicates" only when `last_check.clean`; otherwise "Duplicates found on 2 tags. See below.")

Table (one row per output, in this order: Title, Meta description, Canonical, Robots meta, Open Graph, X card, Schema (JSON-LD), Breadcrumb schema, XML sitemap, robots.txt, llms.txt, Breadcrumb trail, Verification tags; the actual list is whatever `report.outputs` and `foreign.outputs` contain):

| Column | Content |
|---|---|
| Tag | label, plus a mono caption of the real tag (`<title>`, `<meta name="description">`, `/sitemap_index.xml`) |
| Printed by | ONE owner chip: the owner that actually prints it on the live page. Rule: if a known SEO plugin owns it and our mode is auto, owner = that plugin. Else if foreign detection says `silent` (theme or code), owner = theme or code (named from `sources`). Else if our module for that output is active and not silent, owner = DoctorFizz. Else if WordPress core prints it (title-tag support, core canonical, wp-sitemap, core robots.txt), owner = WordPress core. Else "Nobody". |
| Why | one sentence: "Rank Math is active and prints it." / "Found on your pages: printed by Theme: Astra." / "You chose to print ours." / "You chose to keep ours silent." / "Module is off." / "Waiting for the first check." (maps the existing `reasonText()` values; never "No") |
| Duplicate | only when the last check found more than one of this tag: bad chip "2 found" with the page URL in caption. Otherwise empty cell with a visually hidden "None". |
| Control | one select per row: "Automatic" (default), "Print ours", "Stay silent". For outputs owned by a known SEO plugin the select offers "Automatic" and "Take over (after import)" mapped to the module mode (`api.setMode`), disabled with the reason when `take_over_ready` is false ("Import from Rank Math first."). Choosing "Print ours" or "Take over" opens the confirmation dialog (existing copy: "Yes, print ours" / "Cancel") with the consequence: "Your theme also prints a title. Turn off the theme's title or you will have two." |

A row whose owner is DoctorFizz shows the module name under the chip in caption ("Titles and meta module") with a link to its settings.

Under the table, if other SEO plugins are active, the hand-over card (variant `next`): "Rank Math is active. Import its settings, then let DoctorFizz take over. Your pages keep the same titles." Buttons: "Import from Rank Math" (to Import screen) and "Compare tags" (runs the check). This is the single path from coexistence to replacement.

There is no other compatibility table. The per module "Output modes" become the per row control above (a module with several outputs shares one mode; changing it from any of its rows updates all its rows and says so in the dialog: "This also applies to Canonical and Robots, which the same module prints.").

### 8.3 SEO settings (`screen=settings`)

Shell with section nav (5.4). Content column per section:
- Page header (5.6) with the owner chip when relevant.
- Cards grouping the schema fields. Group cards by the schema's existing `section` key if present; otherwise one card per module form (front / admin). New optional schema keys used by the design (PHP `settings_schema()` per field): `section`, `level` ('simple' | 'advanced'), `help`, `example`, `keywords`. Missing keys fall back to today's behaviour.
- Right rail (at 1280 px+, 300 px, sticky): live preview relevant to the section: Titles and meta = SERP preview for a chosen sample post; Social = Facebook and X previews; Schema = JSON-LD of the sample post (collapsed, mono, "Copy" and "Test in Rich Results" link that opens Google's tool with the URL, not the code); Breadcrumbs = rendered trail; Robots = the live robots.txt text; Sitemaps = list of sitemap URLs with item counts. Each preview has a "Sample: <post title>" picker. Previews are real outputs from REST preview endpoints; if an endpoint is not built yet, the rail is not rendered (no mock).

Section specific notes (only what changes visually):
- General: site name, separator picker as a row of 8 large tappable tiles showing the actual character, knowledge graph (Person or Organisation radio cards), logo picker with media modal, Simple/Advanced default.
- Titles and meta: one sub nav row of anchor chips inside the content: "Home page, Posts, Pages, <each public post type>, Categories, Tags, <taxonomies>, Authors, Dates, Search, 404". Each content type card: title template, description template, robots defaults (Index / Noindex radio cards + Advanced robots checkboxes), "Show SEO panel for this type" toggle, schema default type (link to Schema). LIVE-02 rule visible: non public or builder template types (elementor_library etc.) are not listed.
- XML sitemaps: radio cards "Keep the WordPress core sitemap" vs "Use the DoctorFizz sitemap" with the consequence "If you switch, resubmit /sitemap_index.xml in Search Console." (LIVE-03). Include / exclude lists as token inputs. Live list of sitemap files with counts.
- Robots.txt, llms.txt and AI crawlers: code editor style textarea (mono, line numbers via CSS counters, 2 px rust focus), a "Generated" vs "Custom" radio card, and the owner chip if a physical file or other code serves the file (LIVE-01: "A robots.txt file on your server is served instead. DoctorFizz stays silent."). AI crawler table: one row per bot with Allow / Block segmented control, source of the bot list in caption.
- Redirections and 404 monitor sections hold settings only; the data screens are 8.8 and 8.9, linked from the section header.
- Roles and access: the existing RolesPanel grid restyled as a table: rows = capabilities in plain words, columns = roles, checkboxes with screen reader labels, sticky first column.

### 8.4 SEO setup wizard (`screen=setup`)

Full width inside the shell but WITHOUT the section nav. Steps stay as built: Start, Your site, Social profiles, Modules, AI crawlers, Done.

Layout:
```
+---------------------------------------------------------------+
| (1)----(2)----(3)----(4)----(5)----(6)   step rail            |
+------------------------------------+--------------------------+
| Step content (max 640 px)          | What we found (320 px)   |
|                                    | detection card           |
+------------------------------------+--------------------------+
| Back                        Skip this step     Continue (pri) |
+---------------------------------------------------------------+
```
- Step rail: connector stage rail look reduced: numbered nodes joined by a 2 px track filled with the brand gradient up to the current step. Current node ink fill + cream number; done node ok tick; future node control border. Each node is a button to go back to a finished step. `aria-current="step"`. Under 782 px: "Step 2 of 6. Your site" text plus a thin progress bar.
- Pre-filled from real detection (setup-logic.js): every pre-filled field shows a caption "Found in your site settings" / "Found in Rank Math" / "Found in your theme". Empty when not found, never guessed.
- **What we found** card (right, sticky) reflects real detection: active SEO plugins with versions, theme name, whether the theme prints the title (from Foreign report), existing sitemap owner, robots.txt file present, llms.txt present, WooCommerce active, connection state. Each line has an owner chip. If detection has not run, the card shows "Checking your site..." skeleton then the result; on failure "Could not check. You can still continue." with retry.
- Start step: two radio cards: "Easy: use the recommended settings" (sets Simple view, all free modules in Auto mode) and "Advanced: let me choose every step" (sets Advanced view). If another SEO plugin is found, a `next` card: "Rank Math is active. Import its settings first?" with "Import now" opening the Import flow inline as a sub step, and "Later".
- Modules step: the same module cards as 8.1 in a compact list, pre-toggled from detection, each with a reason ("On: nobody else prints sitemaps." / "Silent: Rank Math prints titles. Turn on after import."). Never a toggle that will print a duplicate without the confirmation dialog.
- AI crawlers step: table of bots with Allow / Block, recommendation chip from DoctorFizz only if connected and the engine provided one; otherwise defaults with "Default" caption.
- Done step: summary list of what changed (each line linked to its section) and "What next" cards: "Check who prints each tag", "Fix missing descriptions in Bulk edit (37 posts)" (count from the bulk edit `no_description` filter, real), "Connect DoctorFizz for AI visibility" (only if not connected).
- Every step saves on Continue; "Skip this step" never loses already saved data. Leaving the wizard mid way keeps progress (existing behaviour) and the Modules screen shows a `next` card "Finish setup (step 3 of 6)".

### 8.5 Change log (`screen=changes`)

Timeline, newest first, grouped by day headers (eyebrow: "Today", "Yesterday", "3 December 2026").

Toolbar: search (post title or URL), filters as select chips: Source (DoctorFizz recommendation, Bulk edit, Import, Edited by hand, Automatic, Rollback: the existing labels), Field (SEO title, Meta description, Focus keyword, Robots, Advanced robots, Canonical, Breadcrumb title), Who (users), Date range. Count "128 changes".

Entry (timeline item, left 24 px rail with a 10 px node coloured by source: rust for DoctorFizz recommendation, ink for hand edits, info for bulk and import, idle for automatic, warn for rollback):
```
o 14:32  Meta description  on  "Pricing"                       [Undo]
|        by Paras via Bulk edit   saved to Rank Math field   batch of 24 [Undo batch]
|        - Old: Our plans start at...        (strike, bad-bg)
|        + New: See prices for every plan... (ok-bg)
|        412 px > 598 px (meters for both)
```
- Diff: word level diff from the existing `wordDiff()` with "-" / "+" prefixes and strike through for removed words (never colour only). Empty values say "(empty)" from `before_empty` / `after_empty`.
- Title and description changes show before and after pixel meters.
- "Saved to" line: which storage received the write ("DoctorFizz field", "Rank Math field", "Yoast field") from the change record's adapter. This is the owner story again.
- Batch entries collapse: "Bulk edit changed 24 posts" with an expand control; the expanded list uses compact rows.
- Undo: tertiary button per entry (`can_rollback`), "Undo batch" danger secondary per batch (`can.rollback`), both with a confirmation dialog showing what will be restored ("Restore the old description on Pricing?"). After rollback the new Rollback entry appears at the top with a highlight for 1.2 s, and the toast has "View".
- Undo disabled states explain: "A newer change to this field exists. Undo that first." / "You need permission to edit advanced fields." (SEO-14).
- Empty: "No changes yet. Every SEO edit made by DoctorFizz, bulk edit or by hand is recorded here, with one click undo."
- Detail drawer (Advanced view): clicking the entry time opens a side drawer with raw meta key, adapter, user, request source, change id.

### 8.6 Bulk edit (`screen=bulk-edit`)

Purpose line (existing copy, shortened): "Edit SEO fields for many posts at once. Every save is logged and can be undone."

Toolbar: Type select, Status select, Show filter (All, Missing title, Missing description, Missing focus keyword: existing `no_title`, `no_description`, `no_keyword`), Search, per page. Above the grid, one owner line: "Saving to: Rank Math fields. Rank Math prints your titles now." (from the REST `adapter` label already returned) with the owner chip.

Grid (one row per post; Comfortable density default):

| Column | Content |
|---|---|
| Post | title (link to edit), type and status caption, "View" icon link |
| SEO title | **Printed now** line on top in caption: the value the live page prints and its source chip (see contract below). Under it the editable input (placeholder = the printed value, never a fake value) with the pixel meter and status word. |
| Description | same pattern, textarea 2 lines auto growing to 4 |
| Focus keyword | input, caption "Used in 3 of 5 checks" only if content analysis ran for this post |
| Robots | Index / Noindex compact segmented control, Advanced view adds nofollow etc. |
| Preview | icon button that expands an inline row under the post with the Google preview (desktop and mobile side by side) for the current edited values |

"Printed now" contract (new REST fields, required for this design, backend task): each item returns
```
printed: {
  title:       { value: string, source: 'field'|'template'|'adapter'|'theme'|'code'|'core'|'unknown', source_label: string, measured_at?: int },
  description: { ... }
}
```
- `field`: our or the active adapter's per post value is set. `template`: no per post value; value = the titles-meta template rendered for this post. `adapter`: Rank Math or Yoast value or template. `theme` / `code`: the head scan saw a value for this URL (value and time from the last HeadScanner result for that URL). `core`: WordPress default (`wp_get_document_title()` equivalent rendered for the post). `unknown`: nothing measured; the cell shows "Not measured yet" with a "Check this page" button (runs the existing local head scan for that one URL) and NO value.
- The source chip text: "Your field", "Template", "Rank Math", "Theme: Astra", "Code", "WordPress", "Not measured".

Editing: edited cells get an accent-soft background and a 3 px rust inline start bar. The sticky save bar (5.7) shows "24 unsaved changes in 9 posts". Save posts only changed values (existing `changedItems()`). Result toast: "24 fields saved. Undo" (rolls back the batch). Per row errors stay on the row in bad text.

Keyboard: Tab moves between editable cells; Enter in a title cell moves to the same column next row (spreadsheet feel); Escape reverts the cell to the saved value; Ctrl or Cmd + S saves.

Advanced extras (Advanced view): find and replace across the visible page (preview of matches before apply), "Fill from template" for empty rows, column visibility, CSV export of the current filter (CSV import lives in Import).

### 8.7 Editor SEO panel (block editor sidebar and classic meta box)

Block editor: `PluginSidebar` "SEO (DoctorFizz)" with the mark as icon, plus a `PluginDocumentSettingPanel` summary (score chip + "Open SEO panel"). Root `className="dfve-admin dfve-editor"`, so all tokens apply inside the 280 px sidebar.

Sidebar layout (top to bottom):
1. Owner banner (only if another owner prints title or description): info background, "Rank Math prints this page's title and description. Edits here are saved to Rank Math's fields." or, when the theme prints it: "Your theme prints the title. DoctorFizz is silent for it." with link "Change in Owner map". This fixes SEO-06 visually: fields edit the real owner's value, or are read only with the reason.
2. Score row: two chips "SEO 82" and "GEO 64" (GEO checks only once SEO-13 is built; until then only SEO), each with the word ("Good", "Needs work") and opening the analysis tab.
3. In-panel tabs (small TabPanel, rust indicator): General, Social, Schema, Advanced. Icons above labels at 280 px.
4. General: Google preview (compact, desktop / mobile), focus keyword (+ "Add more keywords" in Advanced view), SEO title and description template fields with variable tokens and pixel meters, slug field with a meter of URL length, then the analysis list grouped "Problems / Improvements / Good" with a count per group; each check is one line + a "Show" link that highlights the relevant block when possible.
5. Social: Facebook and X previews, override fields, image picker (media modal).
6. Schema: current schema type chip, "Change type" combobox (all types once SEO-11 lands), form generated from the template with required properties marked, and a "Missing required: price" warn list. JSON view in Advanced.
7. Advanced: robots (radio cards Index / Noindex + advanced checkboxes), canonical URL input with "Default: <permalink>" caption, breadcrumb title, redirect this post (opens the redirect form with the source URL filled).

Classic editor meta box: the same React panel at full width; tabs become a left vertical list at 960 px+. Term and user screens (PHP): the same fields with the static stylesheet, character counter plus a static pixel estimate from the PHP Arial width table, and a link "Open full preview" (opens a small React mount if the admin bundle is present).

### 8.8 Redirections (`screen=redirections`)

Header: "Redirections" / "Send old URLs to new ones." Primary "Add redirect". Summary strip (kpi tiles, real counts only): Active, Inactive, Hits in 30 days (only if hit counting is on; otherwise the tile says "Hit counting is off" with a link to turn it on).

Add / edit: a side drawer (480 px, full screen under 782 px) instead of an inline form: Source URLs (multiple, each with a match type select: Exact, Contains, Starts with, Ends with, Regex), Destination (URL input with post search combobox), Type radio cards (301 Permanent, 302 Temporary, 307, 410 Gone, 451 Unavailable for legal reasons) each with a one line meaning, Category (Advanced), Status toggle, Schedule (Advanced, Phase B). A live "Test a URL" field at the bottom: type a URL and see "Matches this rule. Goes to /new-page (301)." using the existing matcher logic via REST. Regex sources show a mono field with validation error from the server.

Table columns: checkbox, Source (mono), Destination (mono), Type chip, Hits, Last hit (relative, absolute in title attribute), Status toggle, row actions (Edit, Test, Duplicate, Delete). Filters: type, status, category, auto created vs manual (auto redirects from slug changes get an "Auto" chip). Bulk: Activate, Deactivate, Delete (confirm with count), Export CSV. Import CSV and "Import from Rank Math / Redirection plugin" live in Import (linked).

Loop and chain warnings: a warn chip on the row "Chain: 2 hops" / "Loop" when the server reports it.

### 8.9 404 log (`screen=404`)

Header: "404 monitor" / "Pages people asked for that do not exist." Summary tiles: 404 hits in 7 days, unique URLs, URLs already redirected. Each from the log; a tile with no data says "No hits logged".

Table: URL (mono), Hits, Last seen, Referrer (top one, mono caption), User agent class (Browser, Bot, AI crawler), Status chip ("Redirected" ok with destination in caption, or "Open"). Row action "Redirect" opens the Redirections drawer with the source filled and a suggested destination (closest existing URL by slug similarity, labelled "Suggested", never auto applied). Bulk: Redirect selected to one URL, Ignore, Delete (confirm). Filters: Open / Redirected / Ignored, bots on or off, date range. Retention and logging mode settings link to the settings section. Empty state per 6.8.

### 8.10 Schema editor (`screen=schema`)

Two areas: **Templates** (site wide defaults per post type) and **Per post overview**.
- Templates: list of cards, one per post type: assigned type chip (Article, Product, Service...), "Edit template". The template editor is a two pane layout: left a property form generated from the type definition (required properties marked with an ink asterisk and "Required by Google" caption; recommended with "Recommended"), variable tokens allowed in text fields; right a live JSON-LD preview for a chosen sample post (mono, syntax colours: keys ink 600, strings ok, numbers info, never colour only meaning) with "Copy" and validation list ("Missing required: offers.price on 3 products"). A missing value from a real post is listed, never filled with a placeholder.
- Site graph: Organization or Person, WebSite, logo, sameAs profiles, shown as a small node list "Organization > WebSite > WebPage > Article" so users understand the graph.
- Per post overview: table of posts with their schema types and validation status (from the server validator), filter by type and by "Has errors".
- Custom schema (Advanced): JSON code field with server side validation; never applied if invalid.

### 8.11 Local SEO (`screen=local` or the Local SEO settings section)

Business card form in sections: Business type (combobox over schema LocalBusiness subtypes), Name, Address (structured fields), Geo coordinates (two inputs + "Find from address" only if a geocoder is configured; otherwise not shown), Phone numbers (repeatable rows), Opening hours (a week grid: 7 rows, each with Open / Closed toggle and one or more time ranges, "Copy Monday to weekdays" helper, 24 hours option), Price range, Areas served (token input), Payment methods. Multiple locations (Phase B) as a list of location cards with the same form in a drawer.

Right rail: rendered output preview: the Contact info block as it will print, and the LocalBusiness JSON-LD. A `next` card if the DoctorFizz app has a Google Business Profile record for this site and the values differ: "Your Google Business Profile lists different hours. Use the profile's hours?" (only with real GBP data from the connector; hidden otherwise).

### 8.12 Import (`screen=import`)

Wizard style flow in one card:
1. Choose source: radio cards for each detected source from the importer registry (Rank Math, Yoast, AIOSEO, SEOPress, Redirection plugin, CSV), each with "Found: 412 posts with SEO data, 37 redirects" (real counts from `Rest.php` `sources`), undetected sources disabled with "Not found on this site".
2. Choose what: checkboxes per data type (Settings, Post meta, Term meta, Redirects, Schema, Local business) with counts.
3. Preview: a sample of 5 posts: before (empty or ours) and after values, with the source field name in mono caption.
4. Run: a progress bar with "Imported 180 of 412 posts" from the batch endpoint, pausable, with a live error list. Never shows 100 percent until the server says done.
5. Result: counts imported, skipped (with reasons), failed; buttons "Check who prints each tag" and "Let DoctorFizz take over" (the take over dialog from 8.2). Imports are change log batches, so the result offers "Undo import".

Export: a separate card "Export DoctorFizz settings" (JSON download) and "Import DoctorFizz settings" (file upload, preview diff before apply).

### 8.13 Tools (`screen=tools`)

Card grid, each tool one card with: title, one line purpose, last run time and result chip, and one action button. Tools present today in `modules/tools` (Checks, Database, Verification) plus cache purge:
- Site checks: list of checks with ok / warn / bad chips and a "Fix" link per problem (to the section that fixes it).
- Verification tags: Google, Bing, Yandex, Baidu, Pinterest, Norton inputs (token values, mono), with owner chip if another plugin or the theme already prints a verification tag.
- Cache purge: "Purge page cache for SEO changes" with detected cache plugin names.
- Database: "Remove old data" actions (404 log older than, change log older than), each confirm dialog with counts.
- Danger zone card at the end: "Reset all SEO settings" (typed confirmation), "Delete all DoctorFizz SEO data on uninstall" toggle with a clear consequence.
- System info (Advanced): copyable text block of PHP, WP, theme, active plugins, our module states. "Copy" button.

### 8.14 Other sections using the generic pattern

Sitemaps, Instant indexing, Image SEO, Link rules, Breadcrumbs, Content analysis, Editor SEO panel, WooCommerce, Permalinks, Cache purge, Social: generic SchemaForm cards in the shell, with the owner chip in the header and the relevant preview in the right rail. Instant indexing adds a "Submission log" table (URL, engine, status chip, time) and a "Submit URLs" textarea. Permalinks shows the collision list (SEO-10) as a warn card when present.

---

## 9. Rank Math parity and beyond (UX view)

The feature parity itself is owned by SEO-SUITE-PLAN.md section 2 and PLUGIN-REQUIREMENTS-AUDIT.md (32 Phase A rows still missing or partial). This table is the UX parity: every Rank Math admin affordance and where it lives here.

| Rank Math UX | Here |
|---|---|
| Dashboard module grid with on / off toggles | 8.1 module cards with status, dependency handling and owner line |
| Easy / Advanced mode | 5.3 Simple / Advanced, persisted, with "N more options" disclosure |
| Setup wizard with import | 8.4, with real detection and inline import |
| General settings, Titles and meta, Sitemap settings as long tab pages | 5.4 grouped nav + 5.5 search across every setting (Rank Math has no settings search) |
| Snippet preview with desktop / mobile | 6.11, plus pixel meters everywhere, not only in the editor |
| Content AI and score in the editor | 8.7 score chips; GEO score added (beyond RM) |
| Schema generator and templates | 8.10 with live JSON-LD and required property validation |
| Redirections with categories, regex, import / export | 8.8, plus "Test a URL" and chain / loop warnings |
| 404 monitor | 8.9, plus bot vs human split and one click redirect with a suggestion |
| Role manager | 8.3 Roles grid |
| Bulk editing in post list | 8.6 dedicated grid with "Printed now" and inline preview |
| Status and tools, database tools | 8.13 |
| Import and export settings | 8.12 |
| Local SEO with opening hours | 8.11 week grid |

Beyond Rank Math (each visible in the UI, not just in code):
1. Owner map: one table that tells who prints every tag, including the theme and custom code, with one control per tag (8.2). Rank Math assumes it owns everything.
2. Auto silent coexistence: modules show "Silent" instead of printing duplicates, with the reason (8.1).
3. Change log with word diff, "saved to" storage, per change and per batch undo, for every source including bulk edit and imports (8.5). Rank Math has no per field undo.
4. "Printed now" in bulk edit: the live value and its source, measured, not guessed (8.6).
5. Search across all settings with Rank Math synonyms (5.5).
6. Sticky save bar with unsaved change count and keyboard save (5.7).
7. GEO: llms.txt and AI crawler controls with an owner chip, GEO checks in the editor, AI crawler class in the 404 log.
8. Engine recommendations from DoctorFizz (connected sites) shown as `next` cards that link to the exact field, with evidence from the app.
9. Import preview before writing, and undo import.

---

## 10. Accessibility and keyboard

- Focus: `:focus-visible { outline: 2px solid var(--dfa-focus); outline-offset: 2px; }` on light surfaces; on ink surfaces (selected segment, toast) the ring is `--dfa-focus-on-ink`. Never `outline: none` without a replacement. Inputs: 2 px ring replaces the border colour.
- Landmarks: header `role="banner"` is NOT used (wp-admin has one); our header is a `div` with the `h1`. Nav is `<nav aria-label="SEO settings sections">`. Content is a `section` with `aria-labelledby` the page title.
- Headings: one `h1` per screen (shell title), `h2` per card, `h3` inside cards.
- Every icon button has an `aria-label` and a tooltip. Every chip has its word. Meters have `role="meter"` and text equivalents. Tables use `th scope`, `aria-sort`, and a caption (visually hidden when the card title says it).
- Dialogs: focus trapped, Escape closes (except during a running import), focus returns to the opener.
- Live regions: toasts `role="status"`; save bar count changes `aria-live="polite"`; errors `role="alert"` once.
- Target size: interactive targets at least 24 x 24 px (2.5.8), 32 px in tables, 36 px for primary controls.
- Shortcuts (all listed in a "Keyboard shortcuts" popover from `?` in the header, and none override typing in inputs): `/` search, Ctrl or Cmd + K search, Ctrl or Cmd + S save, Escape closes popovers and drawers.
- RTL: use logical properties (`margin-inline-start`, `inset-inline-start`, `border-inline-start`) everywhere; the nav moves to the right in RTL automatically.
- Reduced motion: section 4.
- Contrast: section 3.2, re-run the audit if any token changes.

---

## 11. Responsive

| Width | Behaviour |
|---|---|
| 1280 px and up | shell nav 232 px + content + right rail 300 px (settings previews, wizard detection). Module grid 3 columns. |
| 1100 to 1279 | right rail moves under the content as a collapsible "Preview" card. Module grid 2 columns. Header meta wraps under the title. |
| 783 to 1099 | no icon rail (icons do not identify 20 sections reliably). The nav becomes a "Sections" select button at the top of the content (opens the same grouped list in a popover with search). Tables scroll inside their cards. Row actions always visible. |
| 782 px and down (wp-admin mobile) | shell margin 10px 10px 0 0. Header: mark only (no wordmark), title, site host under it, view toggle full width. Section picker full width. Cards single column, padding 16. Drawers full screen. Save bar full width, buttons 44 px high. Bulk edit switches from grid to one card per post with the same fields stacked. Toasts bottom centre, full width minus 16. Dialog full width minus 24. |
| 600 px and down | wp-admin hides the admin menu. Same as 782 with step rail as text in the wizard. No horizontal page scroll at 360 px. |

---

## 12. Mapping current code to the new design (nothing is dropped)

| Current | New home |
|---|---|
| App.js screen switch | unchanged; each screen now renders inside `<AdminShell screen title>` |
| Settings.js `TabPanel` of tabs | `<SectionNav>` with the same tab list + groups + hash routing |
| Settings.js `size_ok` warning | warn chip in the environment strip and a Notice at the top of General |
| SchemaForm (front / admin forms, `view`) | rendered in `DfaCard`s, Simple / Advanced via the shell toggle, saves through the section save bar, local state merged from the response |
| panels.js `registerSettingsPanel` and `dfve.settings.panels` filter | unchanged API; new optional `group`, `keywords`, `icon` fields |
| Modules.js ModuleCard + groups | 8.1 module card grid; info notice becomes a toast |
| CompatPanel environment text | 8.1 environment strip |
| CompatPanel "Who prints what" + "Output modes" + ForeignPanel + CheckResult | 8.2 Owner map (one table), same REST calls: `api.compat`, `api.setMode`, `api.runCheck`, foreign choice endpoint |
| RolesPanel | 8.3 Roles section |
| Setup.js steps and setup-logic.js | 8.4 with step rail and What we found card |
| Changes.js + changes-logic.js (`wordDiff`, rollback, rollbackBatch) | 8.5 timeline |
| BulkEdit.js + changedItems | 8.6 grid (+ new `printed` REST field) |
| modules/redirections.js, not-found.js | 8.8, 8.9 screens (settings stay in their sections) |
| modules/titles-meta.js, sitemaps.js, robots-txt.js, instant-indexing.js, importer.js, tools.js panels | their sections in 8.3, 8.12, 8.13, 8.14 |
| src/editor sidebar, SeoPanel, AnalysisPanel, SnippetPreview, classic.js | 8.7 |
| assets/admin.js, admin.css (connector) | untouched |

---

## 13. Build order and acceptance

Build order (each step shippable, tests stay green):
1. Token layer + WP overrides + scope guard (sections 3, 7). Visible result: every existing screen turns brand coloured with no layout change. Snapshot test: no `#2271b1` / `#3858e9` computed colour inside `.dfve-admin`.
2. AdminShell: header, view toggle, section nav with hash routing, search, save bar (section 5). Settings migrates first.
3. Shared components (section 6): chip, owner chip, meter, template field, table, empty / error, toast, confirm, previews.
4. Modules screen + Owner map (8.1, 8.2).
5. Bulk edit + `printed` REST field (8.6), Change log timeline (8.5).
6. Wizard (8.4), editor sidebar (8.7).
7. Redirections, 404, Schema, Local, Import, Tools screens (8.8 to 8.13).

Acceptance checklist (the build is scored against this):
- [ ] No em dash, en dash or ellipsis character in any string (grep for code points U+2013, U+2014 and U+2026 in src/ and PHP `__()` calls returns nothing).
- [ ] No WordPress blue inside `.dfve-admin`; toggles and checkboxes are rust.
- [ ] Settings: grouped nav, hash deep links survive reload, search finds every schema field label and the Rank Math synonyms.
- [ ] Simple / Advanced persists and the "N more options" count is correct.
- [ ] Owner map shows exactly one owner per output, never the word "No" as an owner, and agrees with module "Silent" lines and the editor banner for the same output.
- [ ] Bulk edit "Printed now" is measured or says "Not measured yet"; no placeholder value is shown as real.
- [ ] Pixel meters use `snippet.js` limits and expose `role="meter"` with text.
- [ ] Change log shows diff, saved to storage, undo per change and per batch with confirmation.
- [ ] Every destructive action has a dialog with an exact count and a verb button.
- [ ] Contrast pairs in 3.2 hold; focus visible on every control; full keyboard path through every screen.
- [ ] Usable at 782 px and 360 px with no horizontal page scroll.
- [ ] assets/admin.js unchanged (`git diff --quiet doctorfizz-visibility/assets/admin.js`).
- [ ] Existing PHP and JS tests pass; new JS tests: owner resolution (8.2 rule), settings search index, meter status text, nav grouping fallback.

Self score (spec): Design 8.5, Usability 9, Creativity 7.5, Content 9.
