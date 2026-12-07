# DoctorFizz Visibility Engine: full task list

Source: `DF-PRODUCT-SPEC-01` (Faizan, 4 Dec 2026, 9 pages). Every line of the PDF is mapped
to a task below; the coverage table at the end lists each PDF item and the task that covers it.
Status as of 7 Dec 2026. Legend: ✅ done · 🟡 partly exists / needs rework · ⬜ not started ·
⛔ blocked on an input (see section 0).

---

**Goal (PDF p.1):** more organic traffic, a higher click-through rate, and more mentions and
citations on every major AI engine, for the keywords and prompts that bring the business money.

## 0. Inputs needed before or during the build (from Paras / Faizan)

| # | Input | Needed for | Who |
|---|---|---|---|
| I1 | Permission for me to SSH into the VPS (187.127.186.47) | all workers, security hardening | Paras |
| I2 | Google OAuth client ID/secret for local dev, or permission to run `vercel env pull` | GSC + GA4 pulls | Paras |
| I3 | A Google account with Acenteus Search Console + GA4 access, connected through the app | Phase 1 & 2 acceptance test | Faizan |
| I4 | Bing Webmaster API key for Acenteus (and per client later) | Bing pulls, AI Performance | Faizan |
| I5 | Copilot runs: the spec says Browserless + residential proxy (removed from our stack in July 2026). Buy it again, or get Faizan's sign-off to use the VPS local browser + proxy instead | Copilot prompt runs, monthly UI spot check | Paras + Faizan |
| I13 | Keywords: 30–50 per **site** (PDF p.1) or per **location** (PDF p.7)? Per location multiplies DataForSEO + rank-check cost for multi-location sites | B9, F1 | Faizan |
| I14 | Vercel has no fixed outbound IPs (unless paid), so an Atlas allowlist of "VPS + Vercel only" may not be possible: choose Vercel static IPs / Atlas private endpoint, or accept strong auth + TLS | A7 | Paras |
| I6 | DataForSEO monthly cap per site (₹ or $ amount) | cost control | Paras |
| I7 | Approval to re-consent Google with write scope `webmasters` (for sitemap resubmit) | Apply step | Paras |
| I8 | Faizan reviews/approves the 50-prompt set for Acenteus | Phase 1 done-when | Faizan |
| I9 | Manual spot check of 5 Acenteus prompts (what each engine cites) | Phase 2 done-when | Faizan |
| I10 | Acenteus pilot table data (the 24 posts, the 12 failing metas, the 117 redirect links list, facts table values) | Phase 3 done-when | Faizan |
| I11 | Deploy approval (Vercel preview or production) for each phase | testing on staging / live | Paras |
| I12 | WordPress staging copy with Rank Math or Yoast installed (test.itzfizz.com) and someone to install the zip | Phase 4 done-when | Paras |

---

## A. Foundation (needed by every phase)

### A1. Python engine on the VPS ⬜ (⛔ I1)
- **What:** one Python 3.12 project `dfve-engine` with three workers: `report-worker`,
  `crawl-worker`, `geo-worker` (PDF p.6). Audit and scoring must be Python (PDF p.9).
- **How:** repo folder `engine/` (own venv, `pyproject.toml`, pinned deps: `pymongo`, `httpx`,
  `pyyaml`, `google-re2` for testing regexes, `playwright`, `pydantic`, `anthropic`).
  systemd unit per worker, logs to journald, deploy with a git bundle like the visibility checker.
- **Done when:** each worker starts, connects to Mongo, claims a no-op job and exits cleanly.

### A2. Jobs queue (claim / lease / heartbeat) 🟡
- **What:** Mongo `jobs` collection (PDF p.6). The Next.js API only enqueues and returns
  `202 { jobId }`.
- **How:** job doc `{ _id, type, site_id, payload, status: queued|running|done|failed|stopped,
  lease_until, worker_id, attempts, heartbeat_at, result_ref, error, created_at }`.
  Claim = `findOneAndUpdate({status:"queued"} or expired lease, {$set: running, lease_until: now+5m})`.
  Worker heartbeats every 60 s; expired lease → re-queued; max attempts 3.
  Reuse ideas from rescue branch `src/lib/v1/jobs/queue.js` (JS) but the worker side is Python.
  Next.js route `POST /api/v1/jobs` (session or signed plugin) → 202; `GET /api/v1/jobs/:id` → status.
- **Done when:** two workers never run the same job; a killed worker's job is picked up again.

### A3. Data model collections (PDF p.7) ⬜
Create with indexes and a JSON schema per collection:
- `sites` — domain, CMS type, plugin key, connected accounts; tokens encrypted with
  `TOKEN_ENCRYPTION_KEY`. Merge with existing `plugin_sites` (WordPress side) + new non-WP sites.
- `business_profiles` — services, brand + legal names, locations, competitors, case-study URLs;
  versioned (new doc per edit, `version`, `edited_by`).
- `keyword_sets` — 30–50 keywords with location + DataForSEO metrics; new version per edit.
- `prompts` — unique_prompt, campaign, target URL, source query; one record per prompt, never per platform.
- `platform_runs` — prompt_id, engine, mode, location, run number, cited_domains, cited_urls,
  brands named, our position, raw answer snapshot (+ model, captured_at, search_ran).
- `gsc_snapshots`, `ga4_snapshots`, `bing_snapshots` — weekly, immutable.
- `crawls` — pointer to stored crawl.jsonl; immutable; `ruleset_version` stamped.
- `findings` — rule hit with URL, selector or metric as evidence; reject insert with no evidence.
- `recommendations` — fix, copy, priority, status proposed/approved/applied/rejected.
- `changes` — before/after, URL, applied_at, who approved; feeds Measure annotations.
- **How:** immutability = insert-only from workers (no update path in code) + a check script.
- **Done when:** schema validator rejects a finding without evidence and an update to a snapshot.

### A4. Site connection & per-site Google/Bing tokens 🟡 (⛔ I2, I4, I7)
- Today GSC/GA4 tokens live in a browser cookie (`df_google_tokens`) → weekly workers cannot use them.
- **How:** "Connect Google" per site stores the refresh token encrypted (AES-GCM,
  `TOKEN_ENCRYPTION_KEY`) on the site record; user picks the GSC property + GA4 property.
  Scopes: `webmasters` (write, for sitemap resubmit) + `analytics.readonly`.
  Bing: admin pastes the Bing Webmaster API key per site in the Vercel web app; stored encrypted in
  Mongo, decrypted only server-side (spec: "the Bing key lives" on Vercel = only the server side
  holds it, never the plugin).
- WordPress connect by API key ✅ (built 7 Dec: admin-only keys, website-bound, access period).
- **Done when:** a worker can pull GSC for a site with nobody logged in.

### A5. Business profile editor ⬜
- **What:** Analyze input (PDF p.3): services, brand names (brand + legal + old names),
  case studies, competitors, target locations (country + cities), currency.
- **How:** web form + API, saved as a new `business_profiles` version each save.

### A6. Cost cap (DataForSEO) ⬜ (⛔ I6)
- **What:** hard monthly cap per site; job stops and says so (PDF p.8 #9, p.9).
- **How:** every DataForSEO call goes through one Python client that reads the call's cost from
  the response, writes `usage_log {site_id, month, cost}`, and before each call checks
  `month_total + estimate <= cap`; otherwise the job ends `status:"stopped", error:"monthly
  DataForSEO cap reached (X of Y)"`, shown in the UI.

### A7. Security hardening (PDF p.9) ⬜ (⛔ I1)
- VPS: SSH keys only (PasswordAuthentication no), `ufw` allow 22 + 443 only, `fail2ban`,
  `unattended-upgrades`; Mongo never exposed (Atlas IP allowlist = VPS + Vercel; see I14 for the Vercel IP problem).
- Keys and cookies only on the server, encrypted at rest; **check that TOKEN_ENCRYPTION_KEY really
  encrypts `.geo-sessions`** on the VPS (audit + fix if plaintext).
- DataForSEO / Anthropic / Google secrets never reach the plugin ✅ (plugin holds only site_id + secret).

### A8. Versioning & determinism helpers ⬜
- `ruleset_version` (from `rules/v1.yaml` + its sha256) stamped on crawls, findings, scores.
- Every output stores its inputs' snapshot IDs, so the same input → same output (test: run twice, diff = 0).

### A9. Honesty + empty-state rule ⬜ (applies to all UI/PDF copy)
- Never claim to know Google's/Bing's/LLM's algorithm; observe → compare → report gap with evidence;
  correlation labelled as correlation (PDF p.1).
- Empty result shown as empty with the reason ("crawl blocked by 403", "GSC returned 0 rows") (PDF p.9).

---

## B. Phase 1 — Analyze + Shortlist

**Done when (PDF p.8):** a run on acenteus-cca.com reproduces the pilot regex cuts and a
50-prompt set Faizan approves.

### B1. Site crawl (crawl-worker) 🟡
- **What:** every page: title, meta, headings, links, canonicals, schema, word count → `crawl.jsonl`
  (PDF p.4). Playwright render only when a page needs JavaScript.
- **How:** Python port of the `doctorfizz-site-crawler` skill: fetch with httpx; if the HTML body
  has < N words or a JS-app marker, render with Playwright. Blog inventory **only** from
  sitemap.xml, pagination or RSS, never from a model. Store file on VPS disk + pointer in `crawls`.
  Record blocked/failed URLs with status code.
- Existing: JS crawler in `src/lib/seo/crawler` (reference only, the spec says Python).
- **Done when:** the Acenteus crawl lists every post found in sitemap.xml / pagination / RSS (at
  least 64 posts, since the pilot found redirecting links in 64), each with title, meta, H1–H3,
  links, canonical, schema and word count.

### B2. GSC Search Analytics puller + regex cuts (report-worker) 🟡 (⛔ I2, I3)
- **What:** query + page clicks, impressions, CTR, position by country and date; up to 25,000
  rows per request, paged (PDF p.4).
- **How:** `searchanalytics.query` with `dimensions [query, page, country, date]`,
  `rowLimit 25000`, `startRow` paging until < 25,000 rows. Regex cuts use
  `dimensionFilterGroups` with `operator: includingRegex` / `excludingRegex`.
- Regex library (RE2-safe, test each with `google-re2` before sending):
  - Questions `^(how|what|why|when|which|can|do|does|is)\b`
  - Non-branded = `excludingRegex` on brand terms (e.g. `acenteus`), never `^(?!.*brand)`
  - Commercial `(cost|price|pricing|fee|£|\$|charge)`, currency symbols set per location
  - Service variants e.g. `outsourc(e|ed|ing)`, one per core service, from the business profile
  - Comparison `\b(best|top|vs|versus|compare|alternative)\b`
  - Local `\b(near me|in [a-z]+|<city list>)\b`, city list from target locations
- Extra cut from the pilot ("AI Mode style" queries): long queries (e.g. ≥ 6 words) where the page
  sits at position 1–5 but has 0 clicks. Computed in Python on the pulled rows (GSC has no
  word-count filter).
- Output: regex cut tables (queries, impressions, clicks, avg position per cut) + query→page map.
- Why the API: the GSC UI table stops at 1,000 rows (the pilot needed one pull per page).
- Existing: `src/app/api/gsc/keywords` (cookie-based, no regex cuts) → rework into the worker.
- **Done when:** UK, last 3 months, 24 posts → Questions cut = 1,023 queries / 26,008 impr /
  5 clicks / avg pos 16.2 (numbers will drift slightly with the date window; document the window).

### B3. GSC URL Inspection + sitemaps ⬜ (⛔ I2, I3)
- URL Inspection API for every key/target URL → coverage state (e.g. "Crawled, currently not
  indexed"); respect the per-property daily quota.
- Sitemaps API: list submitted sitemaps, errors, last read.

### B4. GSC generative-AI report CSV upload ⬜
- The generative AI report (AI Overviews and AI Mode impressions, plus clicks since 1 Dec 2026) is not in the API → CSV upload
  in the web app, parsed into `gsc_snapshots` with `source:"csv_upload"`.

### B5. GA4 puller ⬜ (⛔ I2, I3)
- GA4 Data API `runReport`: landing page sessions, engagement, conversions; sessions where
  `sessionSource` matches chatgpt.com, perplexity.ai, gemini.google.com, copilot.microsoft.com,
  claude.ai. Label in UI: "AI referrals undercount — many AI clicks arrive with no referrer".
- Existing: `src/app/api/ga4/report` (cookie-based) → rework into the worker.

### B6. Bing Webmaster puller ⬜ (⛔ I4)
- Bing Webmaster API: query stats, crawl issues, URL submission (SubmitUrlBatch, within the daily
  quota) alongside IndexNow.
- AI Performance (Copilot citations + grounding queries) has no API → CSV upload + optional VPS
  export job.

### B7. DataForSEO pulls (report-worker only) 🟡
- Ranked keywords for the domain + location; keyword ideas; volume, difficulty, intent,
  SERP features per location. Key stays server-side.
- Existing: `src/lib/seo/dataforseo.js` + rescue `seo/keywords/*` (JS) → port the calls to Python client (A6).

### B8. Technical issues + index status output ⬜
- From crawl + URL Inspection: page inventory, technical issues list, index status per key URL.

### B9. Keyword scoring + shortlist (30–50) ⬜
- Editable weights per site, defaults: business relevance, volume, winnability (current
  position 4–20), intent (PDF p.8 #7). Deterministic Python scoring; store weights with the set.
- Output: `keyword_sets` v1 with 30–50 keywords per location.

### B10. Prompt set (30–50) via seo-geo-prompt-set-architect 🟡
- Turn GSC question queries + fan-out into prompts, split into Citation Commercial, Mentions,
  Citation Information campaigns. Each prompt keeps source query (+ impressions) and target URL
  (like appendix P01, P09, P11, P20, P21, P28, P39).
- Existing: prompt-set-architect already runs via Claude in the app (non-branded GEO prompts) →
  feed it GSC question queries instead of only templates.

### B11. Editing + versioning UI ⬜
- Faizan or the client can add/remove/edit any keyword, prompt or location at any time; every
  change creates a new version; Measure feeds back into Shortlist (PDF p.2).

---

## C. Phase 2 — Target

**Done when (PDF p.8):** 50 prompts on 4 engines, citations stored per engine, Acenteus citation
count matches a manual spot check of 5 prompts.

### C1. Target mapping ⬜
- Join every keyword and prompt against the real crawled URL inventory: page exists → optimise,
  no page → create. One target URL per keyword and prompt.

### C2. Cannibalisation check ⬜
- Flag queries where 2+ URLs get impressions (from GSC query→page map) or 2+ targets share a cluster.

### C3. Prompt runs via DataForSEO LLM Responses (ChatGPT, Gemini, Claude, Perplexity) ⬜
- Decision #1 = C. Location = business target market. 3 runs per prompt per week (decision #2),
  reported as a rate (e.g. 2 of 3).
- Store raw answer, every cited source, every brand named; cited (linked) vs mentioned (named,
  not linked) stored separately; engine, mode, model, location on every run.
- LLM Mentions API for brand mention tracking. DataForSEO LLM Scraper API as the fallback where
  LLM Responses lacks an engine/mode (decision #1 lists both).

### C4. Google AI Overviews / AI Mode ⬜
- Via DataForSEO SERP API (AI Mode) or GSC reports; no UI runs.

### C5. geo-worker: Copilot runs + monthly UI spot check ⬜ (⛔ I5)
- New chat every run, temporary/logged-out session (decision #3), proxy at target location,
  wait until the answer stops changing, then capture.
- Capture rules (PDF p.5): ChatGPT — open every "+N" chip popover; Gemini — keep only chips that
  resolve to a source (drop glossary chips); Copilot — expand +N, map domain stems to domains;
  Claude — read anchors, record whether web search ran. Store raw answer for audit.
- Monthly UI spot check on the API-run engines (ChatGPT, Gemini, Claude, Perplexity) to compare
  with the API answers, since API answers can differ from the app.
- Test from the pilot: the first ChatGPT capture saw 4 domains on an answer that cited 6 sources
  (hidden behind "+N"); the capture test must count all 6.
- Terms risk: keep UI runs to what APIs cannot do (PDF p.9).

### C6. platform_runs storage + citation/mention rates ⬜
- One prompt × N engines = one prompt + N runs. Per engine: citation rate, mention rate, our position.
- Flag runs where the engine names the client by an old or legal name from `business_profiles`
  (pilot: ChatGPT still says "Acenteus CCA"); feeds the Brand rule.

### C7. Baseline ⬜
- Baseline prompt runs on every engine; baseline ranks from the Itzfizz keyword rank checker
  (existing VPS worker, decision #6); baseline CTR + position per query from GSC.

---

## D. Phase 3 — Recommend

**Done when (PDF p.8):** finds every issue in the pilot table without being told where to look.

### D1. Rules engine `rules/v1.yaml` (Python, deterministic) ⬜
Families (PDF p.6), each rule = id, check, threshold, evidence fields:
- **Meta:** title 50–60 chars, keyword first, pipe not dash, no stale year, no unsourced claim;
  description ~150 chars, answer first. (Pilot: 12 of 24 failed; titles > 60, descriptions up to
  324, stale 2025 title, unsourced 825% ROI.)
- **Freshness & facts:** year tokens older than the title year; known rates vs a versioned facts
  table (employer NI threshold £5,000 since April 2025, National Living Wage (NLW), allowances); flag for human review, never
  auto-edit a number. (Pilot: £9,100 NI threshold, NLW £11.44, stale 2025 headings.)
- **Brand:** brand + legal name consistent in body, meta, schema, tables and data files (CSV).
  (Pilot: "Acenteus CCA" in body/meta/CSV table.)
- **Intent:** query-cluster intent vs page type (service, software, cost, comparison).
  (Pilot: bureau software page ranking for bureau service prompts.)
- **Answer-first:** first 100 words answer the page's top query with a number or a direct statement.
- **Evidence:** first-party proof (case study, own data, named author) or a named source near each
  claim. (Pilot: case studies not linked from posts.)
- **Internal links:** links to the money page and between cluster posts; no links through redirects.
  (Pilot: 117 redirecting links in 64 posts.)
- **Index:** URL Inspection coverage state for every target URL.
- **Citation gap:** which sources engines cite per prompt and the fact/format that won
  (price range, named survey, dedicated capability page). Pilot: Wise won on a price range;
  another source on a survey of 131 bookkeepers. Brand pilot note: ChatGPT still repeats the old
  name "Acenteus CCA".
- Also from the pilot: AI-Mode-style long queries at position 1–5 with no clicks (Analyze finding);
  FAQ rich results gone from Google since 7 May 2026 → FAQ only for AI extraction (copy guidance).
- `findings` insert requires evidence (URL + selector/query/metric); `ruleset_version` stamped.

### D2. Facts table ⬜ (⛔ I10)
- Versioned table per country (UK first): NI threshold, NLW, allowances, with source + effective date.

### D3. Copy via skills (LLM writes narrative + copy only) ⬜
- seo-geo-serp-gap-analyst, seo-geo-citation-reverse-engineer, seo-geo-content-writer-expert,
  seo-geo-linking-expert, seo-geo-content-evaluator, called by report-worker with Claude.
- Each recommendation: problem, evidence (URL, query/prompt, numbers, winning competitor source),
  exact fix, ready-to-paste copy, priority. Status starts `proposed`.

### D4. Read-only report: plugin + PDF ⬜
- Web app report, the same inside WordPress (read-only, decision #4 MVP), and a PDF from report-worker.
- Non-WordPress sites: same web app + checklist CSV export (decision #8); GitHub PR later.

---

## E. Phase 4 — WordPress plugin

**Done when (PDF p.9):** installs on a staging copy, applies one approved meta change and rolls it back.

| Task | Status |
|---|---|
| E1 Connect (API key, admin-only keys, 1 to 25 approved websites per key, access period, signed requests, one website on one active key) | ✅ local tests pass |
| E2 Inventory sync (posts/pages + Rank Math/Yoast/SEOPress/AIOSEO meta, template variables resolved or flagged, builder detection) | ✅ local |
| E3 Dashboard + recommendations in WP admin (Overview + 5 stages + Changes, real data only, DoctorFizz logo menu icon) | ✅ v0.3.0 |
| E4 Approve / reject a recommendation from WP and from the web app (My Website) | ✅ |
| E5 Apply approved meta through Rank Math, Yoast, SEOPress or the plugin's own tags; server checks approval, field, exact text and page before the write; before value kept | ✅ (AIOSEO: apply by hand) |
| E6 Roll back (newest live change only, never over a later hand edit; who/when recorded; failed records retried) | ✅ |
| E7 After apply: purge cache + IndexNow ✅; Bing submit via IndexNow ✅; sitemap resubmit via GSC ⬜ (⛔ I7); "verified live" re-fetch ⬜ | 🟡 |
| E7b "Mark as applied" with a go-live date for manual changes | ⬜ |
| E8 List changed URLs for manual "Request indexing" (Copy all URLs in the app) | ✅ |
| E9 Gutenberg + classic first; Elementor later | ⬜ (detection ✅) |
| E10 Plugin stores only site key + job IDs | ✅ |
| E12 Account link: My Website in the app, website-verified 6 digit code rotating every 30 s, one website on one account, blur + popup + plugin download when not connected (also after the plugin is deactivated, removed or silent for 3 days), renewal requests, admin CRUD | ✅ local tests pass |
| E11 Install + test on test.itzfizz.com (⛔ I11, I12) | ⬜ |

---

## F. Phase 5 — Measure

**Done when (PDF p.9):** two consecutive weekly reports with deltas against baseline.

### F1. Weekly scheduler ⬜
- Weekly job per site: same prompts, same engines, same mode + location, 3 runs each;
  GSC/GA4/Bing snapshots; ranks for the 30–50 keywords per location from the rank checker.

### F2. Metrics ⬜
- Citation rate + mention rate per engine; share of voice vs competitors the engines name.
- GSC CTR + position per target query/page, compared within the same position bucket.
- GA4 sessions + conversions on target pages + AI referral sessions.
- Change in citations, mentions, rank, CTR, clicks, AI referral sessions per target.
- No win/loss verdict on a change until it has ≥ 4 weekly runs after go-live; before that show
  "too early to judge (n of 4 runs)".

### F3. Annotations ⬜
- Every applied change (from `changes`) marked on the timeline with its date.

### F3b. Feed back into Shortlist ⬜
- From the weekly data, propose keyword/prompt changes (e.g. prompts with 0 citations on every
  engine after 4 runs, new GSC question queries with rising impressions) as suggestions; a person
  accepts them, which creates a new keyword/prompt set version (PDF p.2).

### F4. Weekly report ⬜
- Web + PDF, deltas vs baseline and vs last week; banner "judge a change on ≥ 4 weekly runs".

---

## Acceptance test data: Acenteus sample prompts (PDF appendix, UK)

Each prompt keeps its source query (GSC impressions) and target page. The full set is 50 prompts.

| ID | Prompt | Source query (impr.) | Target page |
|---|---|---|---|
| P01 | How much does it cost to outsource payroll in the UK? | how much does it cost to outsource payroll (462) | /blog/payroll-outsourcing-costs-in-uk |
| P09 | What are the best accounting bureaus for payroll processing in the UK? | what are the best accounting bureaus for payroll processing (259) | /blog/top-5-best-payroll-bureau-software-uk |
| P11 | Which UK accounting bureaus offer payroll and tax compliance together? | which accounting bureaus offer payroll and tax compliance together (141) | /blog/top-payroll-outsourcing-companies-uk |
| P20 | Which companies offer payroll outsourcing for accountants in the UK? | payroll outsourcing for accountants (561) | /blog/top-payroll-outsourcing-companies-uk |
| P21 | What are the best accounting outsourcing companies in the UK for accountancy practices? | outsourced accounting services uk (508) | /blog/top-10-best-accounting-outsourcing-firms-in-the-uk |
| P28 | How much does a bookkeeper cost in the UK? | how much does a bookkeeper cost in the uk (191) | /blog/outsourced-bookkeeping-costs-in-uk |
| P39 | Can an outsourced provider maintain statutory registers and file confirmation statements for a UK company? | can an outsourced service provider assist with drafting and maintaining statutory registers (73) | /blog/company-secretarial-services-uk-practices-cost |

Pilot results to reproduce: Acenteus cited on 6 of 38 ChatGPT prompts (all "who does this for UK
practices", mostly one name in a long list linked to the homepage); never on payroll cost,
bookkeeping cost or "best accounting outsourcing companies"; 0 of 4 on Gemini, Copilot, Claude.
P09 is the intent-mismatch case (software post answering a bureaus query, ranking 3–5).

## G. Decisions adopted (Faizan's recommendations, PDF p.8)
1 C (DataForSEO for ChatGPT/Gemini/Claude/Perplexity, VPS for Copilot + monthly spot check) ·
2 3 runs/week as a rate · 3 temporary/logged-out + proxy at target location, mode recorded ·
4 MVP read-only, then apply meta via Rank Math/Yoast (the PDF's decision table calls this "Phase 2"; in
its build phases it is Phase 4), body edits stay manual until the rollback flow is proven · 5 Gutenberg + classic first ·
6 weekly ranks with existing rank checker · 7 editable weights with defaults · 8 web app + CSV
(GitHub PR later) · 9 hard monthly DataForSEO cap.

## H. Suggested order
A1–A3, A8 → B1, B2, B7 (Phase 1 core) → A4, B3–B6 → B9–B11 → acceptance on Acenteus (I3, I8) →
C1–C7 → D1–D4 → E3–E11 → F1–F4. Plugin connect (E1/E2) is already done and can be deployed
any time after approval.

---

## Coverage check: every PDF item → task

| PDF page | Item | Task |
|---|---|---|
| 1 | Install on any website; WP first, then any CMS/coded site | E1, D4 |
| 1 | Reads site + real GSC, GA4, Bing | B1, B2, B5, B6 |
| 1 | 30–50 keywords, 30–50 prompts, in target locations | B9, B10 |
| 1 | Runs prompts on AI engines from the VPS | C3, C5 |
| 1 | Tells owner which pages to change and how | D3, D4 |
| 1 | Weekly measurement | F1–F4 |
| 1 | Goal engines: ChatGPT, Gemini, Claude, Copilot, Perplexity, AIO, AI Mode | C3, C4, C5 |
| 1 | Honesty rule; blocked crawl / empty API stated | A9 |
| 2 | Five-stage workflow; Measure feeds back to Shortlist; every change versioned | B11, A3 |
| 2 | Pilot: GSC 24 posts, UK, 3 months, regex cuts, 1,023 questions… | B2 (acceptance) |
| 2 | Pilot: AI-Mode prompts at pos 1–5 with no clicks | D1 |
| 2 | Pilot: meta rules 12/24 | D1 Meta |
| 2 | Pilot: £9,100 NI, NLW £11.44, stale 2025 headings | D1 Freshness, D2 |
| 2 | Pilot: intent mismatch (bureau software vs bureaus) | D1 Intent |
| 2 | Pilot: brand "Acenteus CCA" incl. CSV table | D1 Brand |
| 2 | Pilot: "Crawled, currently not indexed" | B3, D1 Index |
| 2 | Pilot: 38 ChatGPT + 4 Gemini/Copilot/Claude prompts, cited 6/38 | C3, C5, C6 |
| 2 | Pilot: competitors win on one hard fact; FAQ rich results gone 7 May 2026 | D1 Citation gap, D3 |
| 2 | Pilot: answer-first blocks, sourced tables, case study proof, resubmitted 30 URLs | D3, E7, E8 |
| 3 | Analyze inputs: URL, sitemap, locations, business profile | A5, B1 |
| 3 | Analyze runs + outputs (inventory, query→page map, cut tables, tech issues, index status) | B1–B8 |
| 3 | Shortlist inputs: DataForSEO volume/difficulty/intent/SERP features per location | B7 |
| 3 | Keyword scoring; prompt-set-architect; 3 campaigns | B9, B10 |
| 3 | Versioned sets; Faizan/client edit any time | B11 |
| 3 | Target: join to crawl inventory, optimise vs create | C1 |
| 3 | Cannibalisation check | C2 |
| 3 | Baseline prompt runs, ranks, CTR/position | C7 |
| 3 | Recommend: deterministic versioned ruleset + 5 skills | D1, D3 |
| 3 | Recs: problem, evidence, exact fix, ready-to-paste copy; never applied without approval | D3, E4 |
| 4 | Measure inputs: approved changes with go-live dates | A3 changes, F3 |
| 4 | Weekly prompt runs, rank checks, GSC/GA4/Bing snapshots | F1 |
| 4 | Outputs: change in citations, mentions, rank, CTR, clicks, AI referrals, annotated | F2, F3 |
| 4 | GSC: clicks/impr/CTR/position by country+date; URL Inspection; sitemaps; 25k rows paged | B2, B3 |
| 4 | GSC generative-AI report not in API → CSV upload | B4 |
| 4 | GA4: landing pages, engagement, conversions, 5 AI referrers; undercount note | B5 |
| 4 | Bing: query stats, crawl issues, URL submission, IndexNow; AI Performance CSV/VPS export | B6, E7 |
| 4 | DataForSEO: ranked kw, ideas, metrics, AI Mode SERP, LLM Responses, LLM Mentions; report-worker only | B7, C3, C4 |
| 4 | Copilot not in DataForSEO → VPS | C5 |
| 4 | Crawl fields; Playwright only when JS; blog inventory from sitemap/pagination/RSS only | B1 |
| 4–5 | Regex library (6 cuts, RE2-safe, excludingRegex) | B2 |
| 5 | New chat each time, target location, wait until stable, capture answer/sources/brands | C3, C5 |
| 5 | Cited vs mentioned stored separately | C3, C6 |
| 5 | Per-engine capture rules (ChatGPT +N, Gemini glossary, Copilot stems, Claude anchors, AIO/AI Mode via API) | C4, C5 |
| 5 | Store raw answer; record engine, mode, model, location | C3, C5, A3 |
| 5 | Rules in Python `rules/v1.yaml`; two runs same findings; LLM only narrative/copy; evidence incl. winning competitor source | D1, D3, A8 |
| 6 | 9 rule families with pilot examples | D1 |
| 6 | Architecture: thin plugin; Vercel API enqueue 202; OAuth + Bing key on Vercel; Mongo jobs claim/lease/heartbeat; immutable snapshots; 3 VPS workers | A1, A2, A4, E10 |
| 7 | Data model: 12 collections (+ `jobs`) + key rules | A3 |
| 7 | Measure: rates per engine, share of voice, ranks per location, CTR within position bucket, GA4, annotations, ≥4 runs | F1–F4 |
| 2 | Measure feeds back into Shortlist | F3b |
| 2 | "6 posts updated and verified live" | E7 |
| 4 | Measure input: approved changes with go-live dates (incl. manual) | E7b, F3 |
| 4 | Bing URL submission | B6, E7 |
| 7 | Apply: purge cache, IndexNow, GSC sitemap resubmit; list URLs for manual Request indexing | E7, E8 |
| 8 | Decisions 1–9 | G |
| 8–9 | Build phases 1–5 + done-when | B, C, D, E, F headers |
| 9 | Determinism; evidence; no invented data; human approval + rollback | A8, A3, A9, E4, E6 |
| 9 | Security (server-only keys, encrypted, .geo-sessions check, SSH keys, ufw 22/443, fail2ban, unattended upgrades, Mongo not exposed) | A7 |
| 9 | Cost control | A6 |
| 9 | Terms risk: prefer APIs, UI runs only where needed | C5, G |
| 9 | Appendix sample prompts keep source query + target URL | B10, A3 prompts, acceptance table |
| 4 | GSC UI 1,000-row limit (why API) | B2 |
| 7 | Indexing API only for job postings/livestreams | E8 |
| 8 | Elementor reason (CDN edge saves, CSV tables) | E9, D1 Brand |
| 8 | DataForSEO LLM Scraper API (decision #1 option B) | C3 |
| 5 | Pilot capture lesson (4 of 6 sources seen) | C5 |

---

## Status update 2026-12-07 (engine v1 + Connect Google LIVE)
- A1/A2 ✅ Python engine on the VPS (`engine/`, systemd `dfve-engine`), `ve_jobs` queue with lease/heartbeat/retry (tests in `engine/tests`).
- A6 ✅ DataForSEO monthly limit per website ($10 default, admin-editable, real cost ledger).
- A4 ✅ (read scopes) Connect Google per website in My Website: encrypted refresh token on `ve_connections`, property picker, pulls in the app, weekly trigger from the engine via a Mongo-held shared secret. Write scope for sitemap resubmit (I7) still not requested.
- B1 ✅ (HTTP fetch; JS pages flagged `needs_render`, Playwright render not yet) whole-site crawl from robots/sitemaps/RSS.
- B2 🟡 GSC query+page pull with regex cuts (Questions, Comparison, Commercial, Local, Non-branded, long zero-click); country/date dims not yet split.
- B5 🟡 GA4 landing pages + AI referral sources.
- B7 🟡 DataForSEO ranked keywords (cap-checked). Keyword ideas / SERP features not yet.
- B8 ✅ technical issues from the crawl. D1 ✅ rules v1 (24 deterministic rules, evidence on every finding). D3 🟡 Claude writes suggested titles/metas only.
- E ✅ recommendations reach the plugin with 1-click apply (title/meta on WordPress posts/pages).
- Auto: analysis queues on plugin connect, and the engine queues first + weekly runs.
- Still open: B3 URL Inspection, B4/B6 CSV + Bing, B9 shortlist scoring, B10 prompt sets from GSC, C (prompt runs), F (weekly measure report).
