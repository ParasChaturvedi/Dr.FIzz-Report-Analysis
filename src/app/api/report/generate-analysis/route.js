// src/app/api/report/generate-analysis/route.js
import { NextResponse } from "next/server";
import { writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";
import { getCached, putCached, cacheConfigured } from "@/lib/cache/mongo";
import { scoreCompleteness } from "@/lib/cache/usage";
import { reportCacheType } from "@/lib/cache/report-key";

import { claudeChatStream } from "@/lib/claude/client";
import { CAP_MESSAGE, isClaudeCapError } from "@/lib/cost/claudeCap";
import {
  fetchDomainRankOverview,
  fetchCompetitorDomains,
  fetchRankedKeywords,
  fetchDataForSeo,
  fetchDataForSeoBacklinkStats,
} from "@/lib/seo/dataforseo";
import { fetchPsiForStrategy } from "@/lib/seo/psi";
import { fetchMozMetrics } from "@/lib/seo/moz/client";
import { runBusinessLogic, deriveCompetitorBrands, isListicleQuery, isOverBroadHead, isOffTopicTheory, extractGeography, classifyEntityType } from "@/lib/seo/doctor-fizz-logic";
import { runQaGate } from "@/lib/seo/doctor-fizz-qa";
import { locationNameForCountry } from "@/lib/seo/market";
import { getSiteProfile } from "@/lib/claude/pipeline";
import { fmtNum, fmtInt, deDash, deDashDeep } from "@/lib/seo/report-format";
import { checkExistingPage } from "@/lib/seo/report-evidence";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull
import { currentScope } from "@/lib/cost/context";
import { closePull } from "@/lib/cost/events";
import { stripReportCost } from "@/lib/cost/clientSafe";
import { withCredits } from "@/lib/credits/index";

export const runtime     = "nodejs";
export const maxDuration = 300; // PSI alone can take 90-120 s; Claude adds another 30-60 s

// ─── helpers ───────────────────────────────────────────────────────────────────

function ensureHttpUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  return raw.includes("://") ? raw : `https://${raw}`;
}

function getDomain(url) {
  try {
    const u = new URL(ensureHttpUrl(url));
    return u.hostname.replace(/^www\./, "");
  } catch {
    return String(url || "")
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0];
  }
}

function isPageUrl(url) {
  try {
    const u = new URL(ensureHttpUrl(url));
    return u.pathname && u.pathname !== "/" && u.pathname !== "";
  } catch {
    return false;
  }
}

async function safeCall(fn) {
  try {
    return await fn();
  } catch {
    return null;
  }
}

function fmt(n, fallback = "—") {
  if (n == null) return fallback;
  // 0 is a valid DataForSEO result, show "0" rather than "—"
  if (n === 0) return "0";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "K";
  return String(n);
}

// ─── Claude helper: generate structured JSON sections ─────────────────────────

// systemPrompt: a string, or [{ content, cache }] blocks (a cached stable prefix and an uncached per-site tail).
// When the monthly Claude limit refuses the call, the empty fallback comes back marked _aiPaused: the report is still
// built from the real data, and the write-up shows "AI write-up paused: monthly AI budget reached" (never filler text).
async function generateWithAI(systemPrompt, userPrompt, fallback = {}, meta = {}) {
  try {
    const sys = Array.isArray(systemPrompt) ? systemPrompt.map((b) => ({ role: "system", content: b.content, cache: b.cache })) : [{ role: "system", content: systemPrompt }];
    const { content } = await claudeChatStream({
      messages: [
        ...sys,
        { role: "user", content: userPrompt },
      ],
      model: "claude-opus-4-8", // Opus 4.8 = deepest, most-accurate analysis (user: max accuracy). Cached per site, so paid once per 30 days.
      max_tokens: 16000,  // large strategy JSON + adaptive-thinking tokens; 7000 truncated mid-JSON and silently blanked sections
      timeoutMs: 280000,
      meta,
    });

    let parsed = null;
    try {
      parsed = JSON.parse(content);
    } catch {
      const m = content.match(/\{[\s\S]*\}/);
      try { parsed = m ? JSON.parse(m[0]) : null; } catch { parsed = null; }
    }
    if (!parsed) {
      // Almost always a truncated/over-long response, make it VISIBLE in logs instead
      // of silently returning empty strategy sections on a paid report.
      console.error(`[generate-analysis] AI JSON parse FAILED (likely truncation), len=${(content || "").length}, tail=${JSON.stringify(String(content || "").slice(-160))}`);
    }
    return parsed || fallback;
  } catch (e) {
    if (isClaudeCapError(e)) {
      console.warn("[generate-analysis] Claude skipped:", e.message);
      return { ...fallback, _aiPaused: true };
    }
    console.error("[generate-analysis] AI error:", e?.message);
    return fallback;
  }
}

// ─── Real-data builders (no AI needed, derived from collected metrics) ────────

function buildTechnicalPrioritiesFromCrawl(crawlData) {
  if (!crawlData) return [];
  const s = crawlData.summary || {};
  const issues = [];
  // Each issue carries the full detail the deck renders: the fix (action), why it matters,
  // the expected unlock/goal, and the affected count — so the diagnosis + technical slides
  // show real, specific evidence rather than a bare issue string.
  const add = (priority, issue, action, why_it_matters, expected_unlock, affected_count) =>
    issues.push({ priority, issue, action, why_it_matters, expected_unlock, affected_count: affected_count != null ? affected_count : null });
  const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? "" : "s"}`;

  if (crawlData.crawlBlockedByRobots)
    add("CRITICAL", "Googlebot blocked by robots.txt", "Remove 'Disallow: /' from robots.txt immediately, Google cannot index any page until this is fixed.", "Google cannot index a single page while this rule is live.", "An indexable site", 1);

  if (!crawlData.hasSitemap)
    add("HIGH", "XML sitemap is missing", "Create /sitemap.xml listing all important URLs and submit it in Google Search Console → Sitemaps.", "Crawlers have no map of your URLs to discover and prioritise.", "Faster, complete indexing", 1);

  if (!(s.pagesWithSchemaTypes || []).length)
    add("HIGH", "Zero structured data (schema) on any page", "Add LocalBusiness + WebSite JSON-LD to homepage, Service schema to service pages, FAQ schema to FAQ sections. Critical for AI Overview (GEO) inclusion.", "Engines and AI answers can't reliably parse what you offer.", "AI Overview eligibility", 1);

  if ((s.pagesMissingMetaTitle || 0) > 0)
    add("HIGH", `${plural(s.pagesMissingMetaTitle, "page")} missing a title tag`, `Write unique 50–60 character titles formatted "Primary Keyword | Brand". Start with highest-traffic pages.`, "Without a title, Google can't read the topic of the page.", "Pages become rankable", s.pagesMissingMetaTitle);

  if ((s.pagesMissingH1 || 0) > 0)
    add("HIGH", `${s.pagesMissingH1} of ${crawlData.pageCount} pages have no H1 heading`, "Add exactly one keyword-rich H1 per page. This is the clearest on-page relevance signal for Google.", "Google can't tell what the page is about.", "+1 clear relevance signal", s.pagesMissingH1);

  if ((s.pagesMissingMetaDesc || 0) > 0)
    add("MEDIUM", `${plural(s.pagesMissingMetaDesc, "page")} missing meta descriptions`, "Write 150–160 character descriptions with a CTA. Good meta descriptions improve click-through rate by 5–10%.", "Weaker snippets lose clicks even when you rank.", "+5–10% click-through", s.pagesMissingMetaDesc);

  const dupTitles = (crawlData.duplicates || []).filter(d => d.type === "title").length;
  if (dupTitles > 0)
    add("MEDIUM", `${plural(dupTitles, "set")} of duplicate meta title tags`, "Duplicate titles force Google to choose which URL to rank arbitrarily, make every title unique.", "Google ranks one of the duplicates arbitrarily.", "Cleaner ranking signals", dupTitles);

  if ((crawlData.brokenLinks || []).length > 0)
    add("MEDIUM", `${plural(crawlData.brokenLinks.length, "broken internal link")} found`, `Fix or 301-redirect each broken URL. First: ${crawlData.brokenLinks.slice(0, 2).map(b => b.url).join(", ")}`, "Crawlers hit dead ends and waste crawl budget.", "A crawlable, trusted site", crawlData.brokenLinks.length);

  if ((s.thinContentCount || 0) > 0)
    add("MEDIUM", `${plural(s.thinContentCount, "page")} with thin content (<200 words)`, "Expand to 600+ words with FAQs and local context. Thin pages drag down the entire site's quality signal.", "Thin pages drag down the whole site's quality score.", "A stronger quality signal", s.thinContentCount);

  if ((s.totalImgsWithoutAlt || 0) > 5)
    add("MEDIUM", `${plural(s.totalImgsWithoutAlt, "image")} missing alt text`, "Add descriptive alt text to every image using keywords naturally. Affects accessibility score and image search visibility.", "Lost image-search and accessibility signals.", "Image search + accessibility", s.totalImgsWithoutAlt);

  if ((s.pagesMultipleH1 || 0) > 0)
    add("LOW", `${plural(s.pagesMultipleH1, "page")} with multiple H1 tags`, "Each page should have exactly one H1. Demote extra H1s to H2 or H3.", "Multiple H1s send mixed signals about the main topic.", "Clearer topic focus", s.pagesMultipleH1);

  if (!crawlData.hasRobots)
    add("LOW", "robots.txt file not found", "Create /robots.txt and include: Sitemap: https://yourdomain.com/sitemap.xml", "No crawl guidance for search bots.", "Guided crawling", 1);

  return issues.slice(0, 8);
}

function buildLocalSearchFromGmb(gmbData) {
  if (!gmbData) return null;
  const gmb = gmbData.gmb || {};
  const checklist = [];

  if (!gmb.found) {
    checklist.push("Create Google Business Profile at business.google.com, the single highest-ROI local SEO action");
    checklist.push("Verify within 5 days via phone or postcard, unverified listings are invisible");
    checklist.push("Fill NAP (Name, Address, Phone) to exactly match your website footer");
    checklist.push("Choose the most specific primary category + 2 secondary categories");
    checklist.push("Upload 10+ photos: exterior, interior, team, products, before/after");
    checklist.push("Write 750-character business description, put primary keywords in first 250 chars");
    checklist.push("Set accurate hours including special/holiday hours");
    checklist.push("Submit consistent NAP to the top local and industry directories for your market (Google Business, Trustpilot, and your sector's trade listings)");
  } else {
    if (!gmb.isVerified)     checklist.push("URGENT: Verify your GMB listing, unverified profiles rank far below verified ones");
    if (!gmb.phone)          checklist.push("Add local phone number, missing contact info reduces conversions by ~30%");
    if (!gmb.address)        checklist.push("Add full street address, required for Local Pack (map pack) ranking");
    if (!gmb.hoursAvailable) checklist.push("Set business hours including holiday hours, affects when you appear in 'open now' searches");
    if (!gmb.hasPhotos)      checklist.push("Upload 10+ photos, GMB listings with photos get 42% more direction requests");
    const reviews = gmb.reviewCount || 0;
    if (reviews < 25)        checklist.push(`Get to 25 reviews: WhatsApp each recent customer with a direct review link (need ${25 - reviews} more)`);
    if ((gmbData.unrepliedReviewCount || 0) > 0) checklist.push(`Reply to all ${gmbData.unrepliedReviewCount} unanswered reviews within 24h, Google tracks owner response rate`);
    if ((gmbData.listedDirectoryCount || 0) < 3)  checklist.push("Build 5+ directory citations on the directories that matter in your market (Google Business, Trustpilot, Facebook, and your industry's listings) for NAP consistency");
    checklist.push("Post 1–2 Google Business updates per week (offers, news, new services, team highlights)");
    const unansweredQA = (gmbData.qa || []).filter(q => !q.hasAnswer).length;
    if (unansweredQA > 0)    checklist.push(`Answer ${unansweredQA} unanswered Q&As, each answered question adds free long-tail content`);
  }

  const reviews = gmb.reviewCount || 0;
  const rating = gmb.rating;
  const reviewTarget = rating
    ? `Target: ${Math.max(50, reviews + 25)} reviews at ${rating >= 4.5 ? "4.5★+" : "4.8★"} within 6 months (currently ${reviews} at ${rating}★). Use WhatsApp automation after each job. Template: "Hi [Name], thanks for choosing us! Your honest Google review takes 30 seconds: [link]"`
    : "First milestone: 25 reviews at 4.8★ within 90 days. Send a post-service WhatsApp with a short Google review link.";

  return { gbpChecklist: checklist.slice(0, 8), reviewTarget };
}

// Relevance vocabulary, the strongest signals of what the business ACTUALLY is:
// the user-selected keywords, declared services, and the real homepage title. Used to
// drop off-topic gap keywords (e.g. "live location", "good colleges in pune for mba")
// that a competitor happens to rank for but have nothing to do with the client.
function buildNicheVocab({ businessData, userKeywords, crawlRaw }) {
  const STOP = new Set("the a an of for in on to and or with your you our we is are this that best top near me services service company companies agency agencies india usa uk 2023 2024 2025 2026 how what why which can do does cost price guide list".split(/\s+/));
  const homepageTitle = crawlRaw?.pages?.[0]?.metaTitle || crawlRaw?.pages?.[0]?.title || crawlRaw?.homepage?.title || "";
  const src = [
    ...(Array.isArray(userKeywords) ? userKeywords : []),
    businessData?.category, businessData?.specificService, businessData?.offeringType,
    businessData?.offering, businessData?.industry, businessData?.industrySector,
    ...(Array.isArray(businessData?.coreServices) ? businessData.coreServices : []),
    homepageTitle,
  ].filter(Boolean).join(" ").toLowerCase();
  const vocab = new Set();
  for (const w of src.replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)) {
    if (w.length >= 3 && !STOP.has(w)) vocab.add(w);
  }
  return vocab;
}
function _kwRelevant(keyword, vocab, exclusions) {
  const kw = String(keyword || "").toLowerCase();
  if (!kw) return false;
  for (const ex of (exclusions || [])) { const e = String(ex || "").toLowerCase().trim(); if (e && kw.includes(e)) return false; }
  if (!vocab || !vocab.size) return true;                       // no signal → don't over-filter
  const words = kw.replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  return words.some((w) => vocab.has(w));                       // share ≥1 meaningful token
}

// Tier 1 = PRIMARY COMMERCIAL keywords only (real Service/Landing-Page intent). Every
// tier is relevance-filtered, competitor-brand-filtered (#4, no "social beat" etc.),
// demand-gated, and de-duped across tiers (so Tier 2 never just repeats Tier 1).
function buildKeywordTiersFromGap(keywordGapData, vocab, exclusions, brands = []) {
  if (!keywordGapData) return null;
  const fmtVol = (v) => v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, "")}K/mo` : v > 0 ? `${v}/mo` : "<100/mo";
  const brandList = (brands || []).map(b => String(b || "").toLowerCase().trim()).filter(b => b.length >= 3);
  const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const GENERIC = new Set("social media web digital marketing seo online india agency agencies services service company companies tech technologies technology solutions solution group studio studios labs lab design designs creative consulting consultancy global world best top hub pro new".split(/\s+/));
  // a keyword that contains a competitor brand is dropped, the FULL brand as a word, or
  // a single-word brand's distinctive token; never a generic word like "social"/"media".
  const isBrand = (kw) => {
    const k = ` ${String(kw || "").toLowerCase()} `;
    return brandList.some(b => {
      if (new RegExp(`\\b${esc(b)}\\b`).test(k)) return true;
      const toks = b.split(/[\s.\-/]+/).filter(Boolean);
      return toks.length === 1 && toks[0].length >= 5 && !GENERIC.has(toks[0]) && new RegExp(`\\b${esc(toks[0])}\\b`).test(k);
    });
  };
  // "local" is deliberately NOT commercial: place-based keywords ("... in malad", "near me")
  // belong in the Tier-2 hyper-local bucket, not Tier-1 primary commercial.
  const isCommercial = (intent) => ["transactional", "commercial", "navigational"].includes(String(intent || "").toLowerCase());
  const seen = new Set();
  const fresh = (s) => { const n = String(s || "").toLowerCase().trim(); if (!n || seen.has(n)) return false; seen.add(n); return true; };
  // A buildable page target must be: relevant + non-brand + real demand + NOT a listicle
  // head ("top/best/…companies"), NOT an unwinnable bare category head ("digital marketing
  // agency"), and NOT off-topic theory ("benefits of societal marketing"). These gates
  // mirror buildContentArchitecture so slides 10/17/18 tell one consistent story (#3, #6).
  const okPage = (k) => _kwRelevant(k?.keyword, vocab, exclusions) && !isBrand(k?.keyword) && Number(k?.volume ?? 0) > 0
    && !isListicleQuery(k?.keyword) && !isOverBroadHead(k?.keyword) && !isOffTopicTheory(k?.keyword);

  const tier1 = (keywordGapData.easyWins || [])
    .filter(k => isCommercial(k.intent) && okPage(k))
    .filter(k => fresh(k.keyword))
    .slice(0, 8)
    .map(k => ({ keyword: k.keyword, volume: fmtVol(k.volume), targetPageType: "Service/Landing Page", kd: k.kd ?? null }));

  // Tier 2 = LOCAL only. Country-scope terms ("… in india") are national commercial, not
  // place-based — gate to city/region scope so the "Local / Place-based" pillar is honest.
  // Item 4/5 — include the demand-gated, generated place-based candidates (service × city/region, each
  // validated with REAL DataForSEO volume) so the Local tier populates the SAME way geography_pages do,
  // even when the site's organic gap keywords carry no city/region scope (which left Tier 2 empty).
  const localKws = [...(keywordGapData.placeBasedKeywords || []), ...(keywordGapData.gapKeywords || [])]
    .filter(k => (k.intent === "local" || k.intent === "transactional" || k.generated) && okPage(k))
    .filter(k => { const s = extractGeography(k.keyword).scope; return s === "city" || s === "region"; })
    .filter(k => fresh(k.keyword))
    .slice(0, 6)
    .map(k => k.keyword);

  // Tier 3 = informational blog questions (relevant, non-brand, on-topic). PAA carries no
  // volume, so it is not demand-gated — these are topic ideas, not pages to build.
  const infoKws = (keywordGapData.paaQuestions || [])
    .map(q => q?.question ?? q)
    .filter(q => _kwRelevant(q, vocab, exclusions) && !isBrand(q) && !isListicleQuery(q) && !isOffTopicTheory(q))
    .filter(q => fresh(q))
    .slice(0, 6);

  if (!tier1.length && !localKws.length && !infoKws.length) return null;
  return { tier1, tier2Neighborhood: localKws, tier3Informational: infoKws };
}

function buildMeasuringSuccessRows(baselineMetrics, crawlData, gmbData) {
  const toNum = (v) => {
    if (!v || v === "—") return null;
    const s = String(v).replace(/[,\s]/g, "");
    const m = s.match(/^([0-9.]+)([KkMm]?)$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    const mult = m[2]?.toLowerCase() === "k" ? 1000 : m[2]?.toLowerCase() === "m" ? 1000000 : 1;
    return Math.round(n * mult);
  };
  // (fmtN removed — the whole forecast table now uses the shared fmtNum so every compact
  // number matches the deck's format everywhere, e.g. "1.25K", never a second "1.3K" style.)

  const bm = baselineMetrics || {};
  const drN = toNum(bm.domainRating);
  const tN  = toNum(bm.organicTraffic);
  const kN  = toNum(bm.organicKeywords);
  const rN  = toNum(bm.referringDomains);

  // #17, the CURRENT column is formatted (no raw "1248.774014055729"): compact for
  // traffic, thousands-separated integers for counts. Site Health 6-month target is
  // clamped to never read below the current score (a target must be an improvement).
  const healthNow = crawlData?.healthScore;
  const health6 = healthNow != null ? Math.max(Number(healthNow), 75) : 75;
  const health12 = healthNow != null ? Math.max(Number(healthNow) + 3, 90) : 90;
  return [
    { metric: "Domain Rating",     now: drN != null ? fmtInt(drN) : (bm.domainRating || "—"), s6: drN != null ? String(Math.min(100, drN + 5))      : "Growing", s12: drN != null ? String(Math.min(100, drN + 15)) : "20+" },
    { metric: "Organic Keywords",  now: kN  != null ? fmtInt(kN)  : "—",                      s6: kN  != null ? fmtNum(Math.round(kN * 1.6))        : "+60%",    s12: kN  != null ? fmtNum(kN * 3)                 : "+200%" },
    { metric: "Organic Traffic",   now: tN  != null ? `${fmtNum(tN)}/mo` : "—",               s6: tN  != null ? `${fmtNum(Math.round(tN * 1.8))}/mo`: "+80%",    s12: tN  != null ? `${fmtNum(tN * 4)}/mo`         : "+300%" },
    { metric: "Referring Domains", now: rN  != null ? fmtInt(rN)  : "—",                      s6: rN  != null ? String(rN + 15)                     : "+15",     s12: rN  != null ? String(rN + 40)                : "+40" },
    { metric: "Site Health Score", now: healthNow != null ? `${healthNow}/100` : "—",         s6: `${health6}/100`,  s12: `${health12}/100` },
    { metric: "GMB Completeness",  now: gmbData?.completeness?.score != null ? `${gmbData.completeness.score}/100` : "—", s6: "80/100", s12: "95/100" },
  ];
}

// Distil ALL the collected data into concise, analysis-ready findings so Claude analyses
// the real signals (review sentiment, exact problem pages, who owns the AI Overview /
// snippet, the backlink gap, competitor technical gaps) instead of giving generic advice.
function buildDeepSignals({ gmb, crawl, kwGap, competitorAudit }) {
  const out = [];
  const s = gmb?.sentiment;
  if (s?.topPraises?.length) out.push(`Customers praise: ${s.topPraises.slice(0, 5).join(", ")}.`);
  if (s?.topComplaints?.length) out.push(`Customers complain about: ${s.topComplaints.slice(0, 5).join(", ")}.`);
  if (s?.urgentIssues?.length) out.push(`Urgent issues in reviews: ${s.urgentIssues.slice(0, 3).join(", ")}.`);
  if (gmb?.unrepliedReviewCount) out.push(`${gmb.unrepliedReviewCount} customer reviews are unanswered.`);
  if (gmb?.reviewVelocity != null) out.push(`Review velocity: ~${gmb.reviewVelocity}/month.`);
  const notListed = (gmb?.directories || []).filter((d) => !d.listed).map((d) => d.name);
  if (notListed.length) out.push(`NOT listed on these citation directories: ${notListed.slice(0, 6).join(", ")}.`);
  const cs = crawl?.summary || {};
  const tech = [];
  if (cs.pagesMissingH1) tech.push(`${cs.pagesMissingH1} pages missing H1`);
  if (cs.pagesMissingMetaDesc) tech.push(`${cs.pagesMissingMetaDesc} pages missing meta description`);
  if ((crawl?.brokenLinks || []).length) tech.push(`${crawl.brokenLinks.length} broken links`);
  if ((crawl?.orphanPages || []).length) tech.push(`${crawl.orphanPages.length} orphan pages`);
  if (cs.totalImgsWithoutAlt) tech.push(`${cs.totalImgsWithoutAlt} images without alt text`);
  if (tech.length) out.push(`Technical issues from the crawl: ${tech.join("; ")}.`);
  const exH1 = (crawl?.pages || []).filter((p) => !(p.h1s || []).length).slice(0, 3).map((p) => p.url);
  if (exH1.length) out.push(`Example pages missing an H1: ${exH1.join(", ")}.`);
  const serp = kwGap?.serpIntel || {};
  const aioKws = Object.entries(serp).filter(([, v]) => v?.features?.has_ai_overview || v?.ai_overview?.present);
  if (aioKws.length) out.push(`Google shows an AI Overview for ${aioKws.length} priority keywords, e.g. ${aioKws.slice(0, 3).map(([kw, v]) => `"${kw}" (AI cites ${(v.ai_overview?.sources || []).slice(0, 3).join(", ") || "various"})`).join("; ")}.`);
  const snip = Object.entries(serp).filter(([, v]) => v?.features?.featured_snippet).slice(0, 3).map(([kw, v]) => `"${kw}" owned by ${v.features.featured_snippet}`);
  if (snip.length) out.push(`Featured snippets currently owned by: ${snip.join("; ")}.`);
  const bl = (kwGap?.backlinkGap || []).slice(0, 5).map((g) => g.referring_domain);
  if (bl.length) out.push(`Referring domains linking to competitors but NOT you: ${bl.join(", ")}.`);
  const gaps = (kwGap?.gapKeywords || []).slice(0, 5).map((k) => `"${k.keyword}" (${k.volume}/mo, KD ${k.kd ?? "?"}, ${(k.foundIn || [])[0] || "a competitor"} ranks)`);
  if (gaps.length) out.push(`Top gap keywords: ${gaps.join("; ")}.`);
  const cmp = (competitorAudit?.comparison || []).filter((c) => c.gap === "high" || c.gap === "medium").map((c) => `${c.signal}, you: ${c.target}, competitors: ${c.competitors}`);
  if (cmp.length) out.push(`Technical gaps vs competitors: ${cmp.slice(0, 4).join("; ")}.`);
  return out.join("\n");
}

// ─── Website-level AI analysis ────────────────────────────────────────────────

// ── Report text sanitizer (items 4 + 5) ─────────────────────────────────────
// Deterministic cleanup applied to the Claude narrative BEFORE it ships: (a) strip any leftover
// internal/OCR markers that must never reach a client ("Start of OCR for page 1", etc.); (b) fix
// domain misspellings — Claude sometimes writes near-variants (itrfizz/itfizz/itsfizz) of the real
// domain, so any domain-like token within edit-distance 2 of the canonical domain is normalised.
function _lev(a, b) {
  a = String(a); b = String(b);
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
function sanitizeReportText(obj, canonicalDomain) {
  const base = String(canonicalDomain || "").split(".")[0].toLowerCase();
  const walk = (v) => {
    if (typeof v === "string") {
      let s = v;
      // (5) strip OCR / internal markers.
      s = s.replace(/\b(start|end)\s+of\s+ocr(\s+for)?(\s+page)?\s*\d*\b[:.\s-]*/gi, "").replace(/\bocr\s+(text|output|result)\b[:.\s-]*/gi, "");
      // (4) normalise domain-like tokens that are a near-variant of the canonical domain.
      if (base.length >= 4) {
        s = s.replace(/\b([a-z][a-z0-9-]{1,24})(\.(?:com|co\.uk|in|net|org|io|ai))\b/gi, (m, name) => {
          const n = name.toLowerCase();
          if (n !== base && Math.abs(n.length - base.length) <= 2 && _lev(n, base) <= 2) return canonicalDomain;
          return m;
        });
      }
      // human-writing hygiene: no em/en dashes in client-facing copy.
      s = deDash(s);
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
    return v;
  };
  return walk(obj);
}

async function generateWebsiteAnalysis({ domain, keywords, competitors, businessData, seoData, crawlData, gmbData, keywordGapData, negativeExclusions, deepSignals = "", fixInstructions = "" }) {
  const primaryKw = (keywords || []).slice(0, 5).join(", ") || domain;
  const competitorList = (competitors || []).slice(0, 5).join(", ") || "major industry players";
  const industry = businessData?.industrySector || businessData?.industry || "business";
  // Terms the user explicitly wants excluded, never let Claude surface them in any section.
  const exclusions = (Array.isArray(negativeExclusions) ? negativeExclusions : [])
    .map((t) => String(t || "").trim())
    .filter(Boolean);
  const exclusionRule = exclusions.length
    ? `\n- NEVER recommend, mention, or target these excluded terms (the user has explicitly excluded them from this business): ${exclusions.join(", ")}. Do not surface them in any keyword, competitor, content blueprint, uncontested page, or recommendation.`
    : "";

  const systemStable = `You are DoctorFizz Intelligence, an elite SEO & GEO strategy engine.
You produce ruthlessly specific, data-backed strategy for real businesses. Every item must reference the client's actual data, industry, keywords, competitors, domain metrics.
Rules:
- ANALYZE FIRST: before writing anything, deeply read ALL the metrics provided below (domain rating, organic traffic & keywords, mobile/desktop PSI, site-health/crawl, schema coverage, GMB rating/reviews/completeness, and the real keyword-gap data). Identify THIS site's specific weaknesses and opportunities, then make every recommendation address a concrete finding and cite the actual number/fact from the data. Never give a recommendation the data does not justify, and never output generic boilerplate.
- AUDIENCE & STYLE: write for a NON-TECHNICAL small-business owner with ZERO SEO knowledge. Use plain, everyday English. The FIRST time you use any SEO term (schema, canonical, backlink, crawl, indexing, SoV, E-E-A-T, etc.), add a 2 to 4 word plain explanation in parentheses. Be CONCISE and SHORT, punchy, scannable, no filler, no repetition; the reader must NOT get bored. Make each recommendation a tiny guide: WHAT to do, WHY it matters (tie it to their actual number), and HOW (one concrete step). Encouraging and clear, never intimidating or jargon-heavy.
- WRITING QUALITY (critical): every sentence must read as if a skilled human marketer wrote it. Use correct British/American-neutral spelling, correct grammar, and clean punctuation. NEVER use em dashes or en dashes ("—" or "–"); use commas, colons, or two short sentences instead. Do not use markdown symbols, asterisks, or stray formatting inside values. No double spaces, no trailing spaces, no sentence fragments. Vary sentence length so it reads naturally, not robotic. Proofread every line before returning it.
- Return STRICT JSON matching the exact schema below.
- Keyword volumes: use realistic industry estimates (format: "2K–5K/mo", "800/mo"). Never use "—" for volumes.
- Content blueprint vol/pos: realistic estimates like "1.2K/mo", "Top 5".
- NUMBER CONSISTENCY (critical): whenever you restate the site's organic-traffic figure, write it EXACTLY as it appears in the data above (same compact form, e.g. "1.25K") — never reformat or re-round it to a different value like "1.3K". Pick the value from the data and reuse that identical string everywhere.
- LOAD-TIME FORMAT: always express page load / LCP time in SECONDS to one decimal (e.g. "16.1s"), never in milliseconds. Use one unit consistently across the whole report.
- Do NOT mention Claude, Anthropic, or any AI tool by name.
- Describe the client and its competitors by their ACTUAL category from the data. NEVER invent size/type descriptors like "boutique", "small", "startup", or "niche" unless the data explicitly supports them.
- The provided "Industry" hint can be WRONG (it is a manual dropdown). Determine the client's REAL industry from the homepage title/content provided and use THAT throughout, never describe the business as something the website clearly is not.
- contentArchitecture.siteStructure must list ONLY NEW pages the site should BUILD to capture keyword gaps / uncovered services, do NOT list pages that already exist (Homepage, About, Contact, existing service pages). Each entry maps to a real keyword opportunity.
- competitorLandscape.localCompetitors AND nationalPlatforms must BOTH be REAL businesses that DIRECTLY compete with the client (same offering, comparable tier), draw them from the "Competitors listed" above. localCompetitors = local/regional rivals; nationalPlatforms = the same kind of direct competitor operating at national scale. NEVER list search aggregators, directories, marketplaces, review sites, or listing platforms (e.g. Justdial, Sulekha, Clutch, GoodFirms, Techreviewer, Yelp), those are search intermediaries, NOT business competitors, and must never appear here.
- Every keyword, competitor, and recommendation MUST be genuinely relevant to what THIS business actually offers. If a data point looks irrelevant to the business, DROP it, do not include it just to fill the list.
- DEEP ANALYSIS (critical): the "DEEP SIGNALS" block in the data below contains REAL findings, the customer's own review sentiment (what they praise / complain about), the exact pages with technical problems, who currently owns the Google AI Overview / featured snippet for their keywords, the referring domains linking to competitors but not them, and their technical gaps vs competitors. You MUST analyse these specific signals and weave the concrete fact into the relevant section: cite the actual praise/complaint, name the exact competitor domain or AI-Overview source, reference the specific gap keyword + its difficulty, point to the exact problem page. Never give generic advice where a specific signal exists.
- CMS / DUPLICATE-TAG CAUSE (item 11): if a "Platform / CMS detected" line appears in the data, and the site has duplicate/multiple <title> or <head> tag issues, NAME that platform as the likely cause and, where a plugin is given, name it (e.g. "Your WordPress site's duplicate title tags are typically caused by the Yoast SEO plugin outputting a title while the theme also renders one — set the theme to defer titles to the plugin"). Only name a platform/plugin that is in the data — never guess one that is not detected.
- Do NOT give generic advice. Every sentence must be specific to THIS business.`;
  // Prompt caching: the rules above are the same for every report, so they are the cached prefix; the per-site tail
  // (exclusions, QA fix list) is a second, uncached block. The QA re-analysis then reads the prefix from the cache.
  const systemTail = `${exclusionRule}${fixInstructions ? `\n\nCRITICAL — a quality evaluator REJECTED your previous output. You MUST fix EVERY issue listed below and keep everything else correct and specific. Do not reintroduce any of these problems:\n${fixInstructions}` : ""}`;

  const domainCtx = seoData ? `
DOMAIN AUTHORITY & TRAFFIC (live data):
  Domain Rating:      ${seoData.dr || "—"}
  Referring Domains:  ${seoData.referringDomains || "—"}
  Organic Keywords:   ${seoData.organicKeywords || "—"}
  Monthly Traffic:    ${seoData.organicTraffic || "—"}
  Mobile PSI:         ${seoData.performanceMobile || "—"}
  Desktop PSI:        ${seoData.performanceDesktop || "—"}
  Core Web Vitals, LCP: ${seoData.lcp != null ? `${(Number(seoData.lcp) / 1000).toFixed(1)} s` : "—"} | CLS: ${seoData.cls != null ? seoData.cls : "—"}` : "";

  const crawlCtx = crawlData ? `

SITE HEALTH (crawl audit):
  Health Score: ${crawlData.healthScore ?? "N/A"}/100  |  Pages: ${crawlData.pageCount || 0}  |  Avg word count: ${crawlData.summary?.avgWordCount ?? 0}
  Schema types found: ${(crawlData.summary?.pagesWithSchemaTypes || []).join(", ") || "NONE"}
  Sitemap: ${crawlData.hasSitemap ? "Present" : "MISSING"}  |  Crawl blocked: ${crawlData.crawlBlockedByRobots ? "YES" : "No"}${businessData?.cms ? `
  Platform / CMS detected: ${businessData.cms}${businessData.cmsPlugin ? ` · likely SEO/title plugin: ${businessData.cmsPlugin}` : ""}${businessData.cmsEvidence ? ` (evidence: ${businessData.cmsEvidence})` : ""}` : ""}` : "";

  const gmbCtx = gmbData ? `

GMB STATUS:
  Found: ${gmbData.gmb?.found ? "Yes" : "NO"}  |  Rating: ${gmbData.gmb?.rating ? `${gmbData.gmb.rating}★ (${gmbData.gmb.reviewCount} reviews)` : "N/A"}
  Completeness: ${gmbData.completeness?.score ?? 0}/100  |  Directories listed: ${gmbData.listedDirectoryCount ?? 0}/10` : "";

  const kwCtx = keywordGapData ? `

KEYWORD GAP (real competitor data):
  Gap keywords: ${keywordGapData.summary?.totalGapKeywords ?? 0} found
  Easy wins: ${(keywordGapData.easyWins || []).slice(0, 6).map(k => `"${k.keyword}" (vol:${k.volume})`).join(", ")}
  Top gaps: ${(keywordGapData.gapKeywords || []).slice(0, 6).map(k => `"${k.keyword}" (vol:${k.volume})`).join(", ")}
  People Also Ask: ${(keywordGapData.paaQuestions || []).slice(0, 4).map(q => q.question).join(" | ")}` : "";

  const deepCtx = deepSignals ? `

DEEP SIGNALS (analyse these specifically and reference them in the relevant sections):
${deepSignals}` : "";

  const userPrompt = `Generate a deep, data-specific SEO & GEO strategy for this business. Every recommendation must reference the real numbers below.

BUSINESS PROFILE:
  Domain:    ${domain}
  Industry hint (MAY BE WRONG, verify from the homepage title): ${industry}
  Homepage title (the REAL business, use this to determine the true industry): ${crawlData?.pages?.[0]?.metaTitle || crawlData?.pages?.[0]?.title || "(not captured)"}
  Offering:  ${businessData?.offeringType || "services"}
  Keywords:  ${primaryKw}
  Competitors listed: ${competitorList}
  Location:  ${businessData?.location || "India"}
${domainCtx}${crawlCtx}${gmbCtx}${kwCtx}${deepCtx}

NOTE: Technical SEO issues and GMB checklist are computed separately from real crawl data. You handle only the strategic and creative sections below.

Return ONLY this JSON (no markdown, no commentary):
{
  "competitorLandscape": {
    "localCompetitors": [
      {"name": "...", "domain": "...", "description": "what makes them strong vs ${domain}", "door": "the specific high-value corner THIS rival leaves open for ${domain} (e.g. a location, an intent, an AI-answer query they never built for) — 3 to 6 words", "strength": "High/Medium/Low"},
      {"name": "...", "domain": "...", "description": "...", "door": "...", "strength": "..."},
      {"name": "...", "domain": "...", "description": "...", "door": "...", "strength": "..."}
    ],
    "nationalPlatforms": [
      {"name": "real national-scale competitor (NOT an aggregator/directory)", "domain": "...", "description": "why this national competitor is a threat to ${domain}", "door": "the specific high-value corner THIS rival leaves open for ${domain} — 3 to 6 words", "threat": "High/Medium"},
      {"name": "...", "domain": "...", "description": "...", "door": "...", "threat": "..."}
    ],
    "localOpening": "2–3 sentences on the specific local opportunity for ${domain} given the competitor landscape"
  },
  "contentArchitecture": {
    "siteStructure": [
      {"page": "New page to build (must NOT already exist)", "url": "/new-page-slug", "purpose": "the keyword gap / uncovered service this NEW page captures"},
      {"page": "...", "url": "/slug", "purpose": "..."},
      {"page": "...", "url": "/slug", "purpose": "..."},
      {"page": "...", "url": "/slug", "purpose": "..."},
      {"page": "...", "url": "/slug", "purpose": "..."},
      {"page": "...", "url": "/slug", "purpose": "..."}
    ],
    "checklist": [
      "specific checklist item for ${domain}",
      "specific checklist item",
      "specific checklist item",
      "specific checklist item",
      "specific checklist item"
    ]
  },
  "competitiveIntelligence": {
    "whatWorksForThem": [
      "specific tactic competitor uses, reference real keyword or content type",
      "...", "...", "..."
    ],
    "gapsYouCanExploit": [
      "specific gap ${domain} can fill, reference keyword or page type",
      "...", "...", "..."
    ]
  },
  "linkBuilding": {
    "citationBuilding": ["specific directory or citation source for this industry", "...", "...", "..."],
    "contentDrivenLinks": ["specific linkable asset idea with target audience", "...", "...", "..."],
    "competitorLinkGap": ["specific site or domain type competitor has links from that ${domain} doesn't", "...", "...", "..."]
  },
  "roadmap": [
    {"phase": 1, "title": "Quick Wins", "duration": "Week 1–2", "actions": ["specific action 1", "specific action 2", "specific action 3"]},
    {"phase": 2, "title": "On-Page & Content", "duration": "Week 3–4", "actions": ["...", "...", "..."]},
    {"phase": 3, "title": "Authority & GEO", "duration": "Month 2", "actions": ["...", "...", "..."]},
    {"phase": 4, "title": "Scale & Compound", "duration": "Month 3–6", "actions": ["...", "...", "..."]}
  ],
  "contentBlueprint": [
    {"blogPost": "specific title using a real PAA question or gap keyword", "topKeyword": "exact keyword", "vol": "est volume", "pos": "expected position"},
    {"blogPost": "...", "topKeyword": "...", "vol": "...", "pos": "..."},
    {"blogPost": "...", "topKeyword": "...", "vol": "...", "pos": "..."},
    {"blogPost": "...", "topKeyword": "...", "vol": "...", "pos": "..."},
    {"blogPost": "...", "topKeyword": "...", "vol": "...", "pos": "..."}
  ],
  "uncontested": [
    {"page": "specific page name for ${domain}", "keyword": "a LOW-COMPETITION niche or service+location long-tail the leaders do NOT already rank for, NEVER a broad head term", "volume": "realistic est monthly volume (uncontested niches are typically 100–2,000/mo, not high-volume head terms)"},
    {"page": "...", "keyword": "...", "volume": "..."},
    {"page": "...", "keyword": "...", "volume": "..."},
    {"page": "...", "keyword": "...", "volume": "..."}
  ],
  "geoFrontier": {
    "domainAICitations": "realistic current estimate for ${domain}",
    "competitorAICitations": "realistic estimate for top competitor",
    "howToEarnCitations": [
      "specific step for ${industry} business to earn AI citations",
      "...", "...", "...", "..."
    ]
  },
  "quickWins180": [
    {"week": "Week 1–2", "actions": ["specific action 1 with metric or outcome", "...", "..."]},
    {"week": "Week 3–4", "actions": ["...", "...", "..."]},
    {"week": "Month 2",  "actions": ["...", "...", "..."]},
    {"week": "Month 3–6","actions": ["...", "...", "..."]}
  ],
  "strategicPriorities": [
    {"priority": "01", "title": "Specific Priority for ${domain}", "description": "2 sentences on why this is the #1 lever based on the data"},
    {"priority": "02", "title": "...", "description": "..."},
    {"priority": "03", "title": "...", "description": "..."}
  ]
}`;

  const systemPrompt = [{ content: systemStable, cache: true }, { content: systemTail.trim() || " ", cache: false }].filter((b) => b.content.trim());
  const analysis = await generateWithAI(systemPrompt, userPrompt, {
    competitorLandscape: { localCompetitors: [], nationalPlatforms: [], localOpening: "" },
    contentArchitecture: { siteStructure: [], checklist: [] },
    competitiveIntelligence: { whatWorksForThem: [], gapsYouCanExploit: [] },
    linkBuilding: { citationBuilding: [], contentDrivenLinks: [], competitorLinkGap: [] },
    roadmap: [],
    contentBlueprint: [],
    uncontested: [],
    geoFrontier: { domainAICitations: "—", competitorAICitations: "—", howToEarnCitations: [] },
    quickWins180: [],
    strategicPriorities: [],
  }, { domain, api: "claude", label: "website-analysis" });

  // Guard: "uncontested territory" must be genuinely low-competition. The model sometimes
  // mislabels a broad head term (e.g. "internet marketing services", 9,000/mo) as
  // uncontested, by definition impossible. Drop entries whose volume is clearly head-term
  // scale; keep unknowns (volume 0/unparseable) and genuine niches.
  if (analysis && Array.isArray(analysis.uncontested)) {
    const volNum = (v) => { const n = Number(String(v ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : 0; };
    analysis.uncontested = analysis.uncontested.filter((u) => volNum(u?.volume) <= 5000);
  }
  return analysis;
}

// ─── Page-level AI analysis ───────────────────────────────────────────────────

async function generatePageAnalysis({ url, domain, keyword, businessData, psiData, pageData }) {
  const targetKeyword = keyword || domain;
  const industry = businessData?.industrySector || businessData?.industry || "business";
  const _lcpRaw = psiData?.coreWebVitals?.LCP || psiData?.coreWebVitals?.lcp;
  // item 12 — express LCP in SECONDS to one decimal (ms values are >50), never raw milliseconds.
  const lcp = _lcpRaw == null ? null : (Number(_lcpRaw) > 50 ? `${(Number(_lcpRaw) / 1000).toFixed(1)}s` : `${Number(_lcpRaw).toFixed(1)}s`);
  const cls = psiData?.coreWebVitals?.CLS || psiData?.coreWebVitals?.cls;
  const perfScore = psiData?.performanceScoreMobile || psiData?.performanceScore;

  // REAL crawled values for THIS page (so Claude never fabricates the current state).
  // crawl page shape: { metaTitle, metaDesc, h1s[], content: { wordCount } }
  const curTitle    = pageData?.metaTitle || "—";
  const curMetaDesc = pageData?.metaDesc || "—";
  const curH1       = (Array.isArray(pageData?.h1s) ? pageData.h1s.filter(Boolean) : []).join(" | ") || "—";
  const curWordCount = pageData?.content?.wordCount != null ? String(pageData.content.wordCount) : "—";

  const systemPrompt = `You are DoctorFizz Intelligence, an expert on-page SEO analyst.
You analyze individual web pages and produce specific, actionable optimization recommendations.
Always return STRICT JSON. Never mention Claude, Anthropic, or DataForSEO.
Use "DoctorFizz Intelligence" as the analysis source label.
CRITICAL: The CURRENT page values (title, meta description, H1, word count) are PROVIDED below from a live crawl. Use the PROVIDED current values EXACTLY as given, NEVER invent, guess, or fabricate them. Only generate the recommended/optimized versions yourself. If a current value is given as "—" it was genuinely empty/missing on the page, so treat it as missing (do not make one up).
LOAD-TIME FORMAT (item 12): always express page load / LCP time in SECONDS to one decimal (e.g. "2.5s"), never in milliseconds, using one unit consistently.
WRITING QUALITY: write like a skilled human marketer. Correct spelling and grammar, clean punctuation. NEVER use em or en dashes ("—"/"–"); use commas, colons, or short sentences. No markdown symbols or stray formatting inside values, no double spaces. Proofread every line.`;

  const userPrompt = `Analyze this page and produce a complete on-page SEO optimization report.

URL: ${url}
Domain: ${domain}
Target Keyword: ${targetKeyword}
Industry: ${industry}
LCP: ${lcp || "—"} | CLS: ${cls || "—"} | Performance Score: ${perfScore || "—"}

CURRENT PAGE CONTENT (live crawl, use these EXACT values for every "current" field; do NOT invent):
  Current Title:       ${curTitle}
  Current Meta Desc:   ${curMetaDesc}
  Current H1:          ${curH1}
  Current Word Count:  ${curWordCount}
Use the values above verbatim wherever the schema asks for a "current" title/meta/H1/word-count (e.g. metadata.titleTag.current, metadata.metaDescription.current, heroExecution.h1.current). Generate ONLY the "recommended"/optimized versions yourself.

Return JSON with exactly these keys:
{
  "executiveSummary": {
    "diagnosis": {
      "titleTagScore": "score like 3/10",
      "keywordDensity": "percentage like 0.8%",
      "metaDescription": "score like 2/10",
      "h1Present": true
    },
    "prescription": ["action1", "action2", "action3", "action4"],
    "headline": "one powerful sentence summarizing the opportunity"
  },
  "priorityActionPlan": [
    {"rank": 1, "label": "CRITICAL", "action": "...", "timeEstimate": "2 hours"},
    {"rank": 2, "label": "HIGH", "action": "...", "timeEstimate": "1 hour"},
    {"rank": 3, "label": "HIGH", "action": "...", "timeEstimate": "30 min"},
    {"rank": 4, "label": "MEDIUM", "action": "...", "timeEstimate": "1 hour"},
    {"rank": 5, "label": "QUICK", "action": "...", "timeEstimate": "15 min"}
  ],
  "keywordStrategy": {
    "primary": [
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."},
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."},
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."}
    ],
    "bestOpportunity": "one sentence about best keyword opportunity",
    "secondary": [
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."},
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."},
      {"keyword": "...", "monthlySearches": "...", "difficulty": "..."}
    ]
  },
  "metadata": {
    "titleTag": {
      "problem": "...",
      "current": "...",
      "recommended": "..."
    },
    "metaDescription": {
      "problem": "...",
      "current": "...",
      "recommended": "..."
    }
  },
  "heroExecution": {
    "h1": {"current": "...", "recommended": "..."},
    "subheading": {"current": "...", "recommended": "..."},
    "body": {"current": "...", "recommended": "..."}
  },
  "contentPositioning": {
    "currentHeading": "...",
    "recommendedHeading": "...",
    "bodyRewrites": [{"area": "...", "current": "...", "recommended": "..."}]
  },
  "workflowLayer": [
    {"area": "...", "currentLabel": "...", "recommendedLabel": "..."},
    {"area": "...", "currentLabel": "...", "recommendedLabel": "..."},
    {"area": "...", "currentLabel": "...", "recommendedLabel": "..."}
  ],
  "aiVisibility": {
    "dashboardFeatures": ["feature1", "feature2", "feature3"],
    "useCases": [
      {"useCase": "...", "targetUser": "...", "keyword": "..."},
      {"useCase": "...", "targetUser": "...", "keyword": "..."}
    ]
  },
  "geoLayer": {
    "faqAnalysis": "one paragraph about FAQ opportunity for this page",
    "faqs": [
      {"question": "...", "answer": "..."},
      {"question": "...", "answer": "..."},
      {"question": "...", "answer": "..."}
    ],
    "faqJsonLd": "{\\"@context\\": \\"https://schema.org\\", \\"@type\\": \\"FAQPage\\", \\"mainEntity\\": []}",
    "principles": [
      {"title": "...", "description": "..."},
      {"title": "...", "description": "..."},
      {"title": "...", "description": "..."},
      {"title": "...", "description": "..."}
    ]
  },
  "implementation": {
    "sprint1": {"title": "Technical Fixes", "duration": "Week 1", "tasks": ["...", "...", "..."]},
    "sprint2": {"title": "Content Optimization", "duration": "Week 2", "tasks": ["...", "...", "..."]},
    "sprint3": {"title": "GEO & Authority", "duration": "Week 3–4", "tasks": ["...", "...", "..."]},
    "measurementChecklist": ["metric1", "metric2", "metric3", "metric4"]
  }
}`;

  return generateWithAI(systemPrompt, userPrompt, {
    executiveSummary: { diagnosis: {}, prescription: [], headline: "" },
    priorityActionPlan: [],
    keywordStrategy: { primary: [], bestOpportunity: "", secondary: [] },
    metadata: { titleTag: {}, metaDescription: {} },
    heroExecution: { h1: {}, subheading: {}, body: {} },
    contentPositioning: { currentHeading: "", recommendedHeading: "", bodyRewrites: [] },
    workflowLayer: [],
    aiVisibility: { dashboardFeatures: [], useCases: [] },
    geoLayer: { faqAnalysis: "", faqs: [], faqJsonLd: "", principles: [] },
    implementation: { sprint1: {}, sprint2: {}, sprint3: {}, measurementChecklist: [] },
  }, { domain, api: "claude", label: "page-analysis" });
}

// ─── Per-competitor benchmark (real DR / traffic / keywords / referring domains) ──
// Fills the deck's "Gap In Numbers" table. DR = Moz Domain Authority; traffic/keywords
// from DataForSEO (market-correct via countryCode); refDomains from Moz. One fetch pair
// per competitor domain, all cached per-domain + fully soft-failing (a miss → null cells,
// never a thrown error / blank report). Keyed by normalized domain.
const _normDom = (d) => String(d || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].trim();
async function buildCompetitorBenchmark(competitors = [], countryCode = "in") {
  const seen = new Set(), domains = [];
  for (const c of competitors) { const dom = _normDom(c?.domain || c?.name); if (dom && dom.includes(".") && !seen.has(dom)) { seen.add(dom); domains.push(dom); } }
  const out = {};
  await Promise.all(domains.slice(0, 5).map(async (dom) => {
    try {
      const [moz, rank, dfsBl] = await Promise.all([
        fetchMozMetrics(dom).catch(() => null),
        fetchDomainRankOverview(dom, { countryCode }).catch(() => null),
        fetchDataForSeoBacklinkStats(dom).catch(() => null),
      ]);
      out[dom] = {
        // 3.4 — DA: Moz DA (best) → DataForSEO backlinks-summary rank. Mirrors the client DR + Info
        // panel Moz-down fallback so the benchmark populates when Moz is 403 (no more wall of N/A).
        dr: moz?.domainAuthority ?? dfsBl?.rank ?? null,
        refDomains: moz?.backlinksSummary?.referring_domains ?? dfsBl?.referringDomains ?? null,
        // A DataForSEO "no coverage" domain returns 0, not a measured zero. Coalesce 0 -> null
        // so the deck renders an honest "N/A" instead of a false "0 traffic / 0 keywords" for a
        // real competitor (e.g. an agency domain not in their DB). Real non-zero values survive.
        traffic: rank?.organicTraffic || null,
        keywords: rank?.organicKeywords || null,
      };
    } catch { out[dom] = {}; }
  }));
  return out;
}

// ─── Deck storytelling: the reference-deck NARRATIVE voice, from real data ────
// Produces every storytelling slot (titles, framing subs, the spine paragraphs,
// the so-what callouts, the priority cards) in the EXACT tone / style / logic of
// the approved premium deck, woven from REAL numbers only (no invented facts).
// Cached per site (30 days) like the rest of the Claude analysis.
const DECK_VOICE_SYSTEM = `You are the lead strategist + copywriter for DOCTOR FIZZ, writing the NARRATIVE for a premium SEO & GEO strategy deck. Your only job is the STORYTELLING, the voice that carries a busy business OWNER (not an SEO) through the plan. Match this voice exactly.

VOICE
- Calm, confident, declarative. Short sentences. Second person ("you", "your").
- Owner-friendly: zero SEO jargon-dumps; explain in plain English a smart non-expert follows on the first read.
- Specific: weave the REAL numbers from the DATA into the sentences. Never a vague claim where a number exists.
- ONE connected spine across the deck: the leaders won by being broad at national scale, and that scale is exactly why they leave the high-intent, LOCAL, and AI-ANSWER corners undefended. The client takes that undefended ground, in order, fastest.
- Rhetorical pivots welcome ("That sounds like a problem. It is a blank canvas."). Confident verbs: take, own, win, capture. The rhythm of each "so what": evidence, then what it costs, then what to do first.
- WRITING QUALITY: flawless human copywriting. Correct spelling and grammar, clean punctuation. NEVER use em dashes or en dashes ("—"/"–"); use commas, colons, or two short sentences. No markdown, no stray symbols, no double spaces. Read every line back as if it will be printed and handed to the client.

STYLE EXEMPLARS (the exact register, match it; adapt to THIS business's data, never copy literally):
- story_title_a/b: "<Name> is invisible today." / "That is the opportunity."
- story_paragraphs: "Search Google for a partner, and <Name> does not appear. Ask an AI for a recommendation, and it is not named." / "That sounds like a problem. It is a blank canvas. The firms that rank won by owning broad, generic terms at national scale. That scale is also their blind spot." / "Their template pages have no answer for a local search, and no edge inside AI answers. That undefended ground is what this plan takes."
- story_thesis: "The thesis: the broad terms are taken. The high-intent, local, and AI-answer corners are not. <Name> can own them, and this deck is the order to do it."
- diagnosis_cost: "What this costs you today: with <traffic> organic visits, the roughly <volume> monthly searches in your market all go to competitors. Fixing these turns the site from invisible into found, and unlocks every later move in this plan."
- opening_move: "The move: don't fight the leaders head-on. Take the things they won't defend, the easy commercial terms, the local angle, and the specific AI answers, before they notice."
- priorities[i]: { title: "Switch the lights on", body: "Fix the load time and the missing H1. This alone explains the zero traffic.", result: "the site becomes indexable." }
- closing: "The whole story: <Name> starts invisible but unpenalised, in a market where the leaders are too big to defend the corners that convert. Fix the foundation, take the wins, build the trust, and the ground is yours."

HARD RULES
- REALITY ONLY. Use ONLY the facts/numbers in the DATA block. Never invent a metric, competitor, keyword, or claim. Where a number is "—" (unknown), write around it, do not guess.
- If the business is NOT invisible (has real traffic/keywords), adapt the framing honestly (e.g. "winning the easy terms but losing the ones that convert"), never force the "invisible" story onto a site that isn't.
- GEO/AI: describe the opportunity + how we measure it. NEVER state a share-of-voice / mention / citation NUMBER (those are measured live elsewhere).
- Tight slots: titles ≤ 9 words; subs ≤ 28 words; each paragraph ≤ 42 words; callouts ≤ 45 words; priority body ≤ 28 words; result ≤ 10 words.
- NEVER use an em dash (—) or en dash (–). Use a comma, a colon, a full stop, or the word "to" for ranges ("Days 31 to 60", never "Days 31–60"). This is strict.
- NEVER write "KD" or a raw keyword-difficulty score. Say "low difficulty" / "high difficulty" in plain English.
- Describe the AI-visibility prompt set as reverse-engineered from website scraping, competitor analysis, and intent tests. Do NOT commit to a specific number in this copy — the deck fills in the ACTUAL prompt count that ran (or "25 to 100" only when no scan has run yet). So write it generically, e.g. "a focused set of buyer prompts", never a hard "30" or a "25 to 100" range in your text.
- Where it fits, make every recommendation answer the founder's four questions plainly: what is broken, what it costs in growth, what to do first, and what result to expect (a rounded estimate). The "result" on a priority is that expected outcome.
- UK/market terms only: never reference US-only or off-market geography or terms for a non-US client.

Return ONLY this JSON (no markdown, no commentary):
{
  "cover_lede": "one sentence: a data-led plan to make <Name> visible where buyers search, across Google and the new AI answer engines",
  "story_title_a": "", "story_title_b": "",
  "story_paragraphs": ["", "", ""],
  "story_thesis": "",
  "outcome_sub": "",
  "outcome_cards": [{"title":"Search visibility","body":""},{"title":"Local dominance","body":""},{"title":"AI presence","body":""}],
  "audit_sub": "",
  "diagnosis_sub": "", "diagnosis_cost": "",
  "technical_sub": "",
  "opening_title": "", "opening_sub": "", "opening_move": "",
  "keywords_title": "", "keywords_sub": "",
  "gap_sub": "",
  "build_sub": "",
  "contentmap_sub": "",
  "gbp_sub": "", "gbp_goal": "",
  "backlinks_sub": "",
  "actions_sub": "",
  "plan_sub": "",
  "prove_sub": "",
  "geo_intro": "",
  "honest_title": "", "honest_sub": "",
  "priorities": [{"title":"","body":"","result":""},{"title":"","body":"","result":""},{"title":"","body":"","result":""}],
  "closing": ""
}`;

async function generateDeckNarrative({ name, domain, industry, location, bm = {}, story = {}, competitors = [], opp = {}, topIssues = [], topCommercial = null, geoMeasured = false }) {
  const n = (v) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : v);
  // item 6 — use the SAME shared fmtNum the deck renders with, so the narrative never prints a
  // second style ("1.2K") next to the deck's "1.25K". One formatter across the whole report.
  const fmtK = (v) => (v == null ? "—" : fmtNum(v));
  const spine = [story.the_situation, story.whats_blocking_growth, story.the_opportunity, story.what_good_looks_like]
    .filter(Boolean).map((a) => "- " + (Array.isArray(a) ? a.join(" ") : a)).join("\n");
  const DATA = `DATA, weave ONLY these facts (in the deck voice):
BUSINESS: ${name} (${domain})${industry ? `, ${industry}` : ""}${location ? ` · market: ${location}` : ""}
MEASURED METRICS ("—" = unknown, write around it):
- Organic visits/month: ${n(bm.traffic) ?? "—"} | Ranking keywords: ${n(bm.keywords) ?? "—"}
- Domain Rating: ${n(bm.dr) ?? "—"} | Referring domains: ${n(bm.rd) ?? "—"}
- Load (LCP): ${bm.lcp != null ? (bm.lcp / 1000).toFixed(1) + "s" : "—"} | Mobile speed: ${n(bm.mob) ?? "—"}/100 | Site health: ${n(bm.health) ?? "—"}/100
- Google rating: ${bm.rating ? bm.rating + "★" : "—"} (${n(bm.reviews) ?? 0} reviews) | GBP completeness: ${n(bm.gbp) ?? "—"}/100
OPPORTUNITY: ~${fmtK(opp.totalVol)} monthly searches in play · ${opp.commCount ?? "—"} commercial terms mapped · est. uplift ~${fmtK(opp.up6)} (6mo) / ~${fmtK(opp.up12)} (12mo)
TOP COMMERCIAL KEYWORD: ${topCommercial ? `"${topCommercial.kw}" (${fmtK(topCommercial.vol)}/mo${topCommercial.kd != null ? `, difficulty ${topCommercial.kd}` : ""})` : "—"}
TOP TECHNICAL ISSUES: ${(topIssues || []).map((t) => t.issue || t).slice(0, 3).join(" · ") || "—"}
COMPETITORS: ${(competitors || []).slice(0, 4).map((c) => (c.name || c.domain) + (c.strength ? ` (${c.strength})` : "")).join(", ") || "—"}
GEO/AI STATE: ${geoMeasured ? "live scan complete (numbers shown elsewhere)" : "AI-visibility scan pending, describe the opportunity + method only, NO share-of-voice/mention/citation number"}
GROUNDING (the data spine, paraphrase in the deck voice, keep the facts):
${spine || "- (none captured; build from the metrics above)"}`;
  return generateWithAI(DECK_VOICE_SYSTEM, DATA, {}, { domain, api: "claude", label: "deck-narrative" });
}

// ─── Main POST handler ─────────────────────────────────────────────────────────

async function POST_handler(request) {
  // Wall-clock start of this invocation. Vercel HARD-KILLS the function at maxDuration (300s); the
  // heavy Claude steps (main analysis + a possible QA re-analysis + the deck narrative) are sequential,
  // so we gate the optional ones on how much of that 300s budget is left — a report that ships slightly
  // less polished but PERSISTS + redirects always beats a 504 that loses the whole run.
  const _reqStart = Date.now();
  const _elapsedMs = () => Date.now() - _reqStart;
  try {
    const body = await request.json().catch(() => ({}));
    const {
      url, keyword,
      countryCode = "in", languageCode = "en",
      businessData, keywordData, competitorData,
      reportMode, negativeExclusions,          // V3 Part 3.1 / 3.4 setup-flow inputs
      seoData: prefetchedSeoData, // pre-fetched from Step 5 SSE (avoids double API call)
    } = body || {};

    if (!url) {
      return NextResponse.json({ error: "Missing url" }, { status: 400 });
    }

    const safeUrl = ensureHttpUrl(url);
    const domain = getDomain(safeUrl);
    const reportType = isPageUrl(safeUrl) ? "page" : "website";

    // ── 30-day REPORT cache, keyed by domain + the inputs that change the report ──
    // On a fresh hit we return the SAVED report (no fetches, no Claude). The id is
    // regenerated so each view has its own id; the data comes from the cache.
    const reportDataType = reportCacheType({ reportType, businessData, competitorData, reportMode, keyword, countryCode, negativeExclusions });
    const _cachedReport = await getCached({ domain, dataType: reportDataType, ttlDays: 30 });
    if (_cachedReport) {
      console.log(`[cache HIT] report:${domain}, returning saved report (no fetch, no Claude)`);
      const _hitId = randomUUID();
      // DURABLE on the cache-hit path too: persist report-by-id under this fresh id so /report/{id} opens
      // even when the per-tab sessionStorage is missing (a new tab / restored fullscreen tab). Without this
      // a regenerated (cache-hit) report 404s "Report Not Found" the moment it's not the exact tab that made it.
      try { await putCached({ domain: _hitId, dataType: "report-by-id", payload: { id: _hitId, reportType, data: stripReportCost(_cachedReport) }, source: "report-by-id", forClientDomain: domain }); } catch (e) { console.warn("[generate-analysis] cache-hit report-by-id persist failed:", e?.message); }
      { const _s = currentScope(); if (_s?.pull_id) await closePull(_s.pull_id, { report_id: reportDataType, report_doc_id: _hitId, host: _s.host || domain, served_from_cache: true }); }
      return NextResponse.json({ id: _hitId, reportType, data: stripReportCost(_cachedReport) });
    }

    // ── Authoritative industry from the LIVE site ────────────────────────────────
    // The onboarding industry is a manual dropdown that's frequently wrong (e.g.
    // "Technology & Software" for a digital-marketing agency). A wrong industry poisons
    // the GEO prompts and the whole narrative, so detect the REAL one from the site and
    // override it for everything downstream (report framing + GEO prompts).
    if (reportType === "website" && businessData && typeof businessData === "object") {
      try {
        const { profile } = await getSiteProfile({ input: domain, industry: businessData?.industry || "", location: businessData?.location || "" });
        if (profile?.industry) {
          if (businessData.industry && profile.industry.toLowerCase() !== String(businessData.industry).toLowerCase())
            console.log(`[generate-analysis] industry corrected: "${businessData.industry}" → "${profile.industry}"`);
          businessData.industry = profile.industry;
          businessData.industrySector = profile.industry;
          if (profile.primaryOffering && !businessData.offering) businessData.offering = profile.primaryOffering;
        }
        // item 11 — carry the detected CMS / builder + likely SEO plugin onto businessData so
        // both the Claude narrative and the deterministic technical issues can name the probable
        // cause of duplicate title/head tags (evidence-based, never a guess).
        if (profile?.cms) { businessData.cms = profile.cms; businessData.cmsPlugin = profile.cmsPlugin || ""; businessData.cmsEvidence = profile.cmsEvidence || ""; }
      } catch (e) { console.warn("[generate-analysis] industry detect failed:", e?.message); }
    }

    // ── Fire the technical-SEO EVALUATOR's site audit NOW (fire, await at the end) ──
    // The teacher: an independent Playwright audit (doctorfizz-site-crawler skill) over
    // the rendered DOM. Started here so its crawl overlaps the analysis + narrative work;
    // it is graded against the report's technical claims just before the payload is built.
    // Best-effort: never blocks the report; adds only a verdict field, changes no data.
    const siteAuditPromise = (async () => {
      try {
        const { runSiteAudit } = await import("@/lib/seo/crawler/technicalEvaluator");
        return await runSiteAudit({ domain, maxUrls: Number(process.env.EVAL_MAX_URLS || 8), fetchedBy: businessData?.businessName || businessData?.name || "" });
      } catch (e) { try { console.warn("[generate-analysis] site audit failed:", e?.message); } catch {} return null; }
    })();

    const keywords = Array.isArray(keywordData)
      ? keywordData.map((k) => (typeof k === "string" ? k : k?.label)).filter(Boolean)
      : [];

    // V3 Part 4, keep business and search competitors SEPARATE so the logic layer
    // can validate them: only business competitors enter direct comparison.
    const _rawBiz = Array.isArray(competitorData?.businessCompetitors) ? competitorData.businessCompetitors : [];
    const _rawSearch = Array.isArray(competitorData?.searchCompetitors) ? competitorData.searchCompetitors : [];
    // RC4/3.2 — defensively re-apply the entity-type split in case an older/cached competitorData (or a
    // custom-typed Step-4 entry) still carries a vendor/body/publisher/directory in the business list.
    const businessCompetitors = _rawBiz.filter((c) => { const t = classifyEntityType(c); return t === "business_competitor" || t === "unresolved"; });
    const _reclassed = _rawBiz.filter((c) => !businessCompetitors.includes(c));
    const searchCompetitorsList = [..._rawSearch, ..._reclassed];
    // Merged list retained only for the free-text Claude narrative helper (not comparison).
    const competitors = [...businessCompetitors, ...searchCompetitorsList];

    // ── Resolve PSI from prefetched data (if valid values present) ───────────
    const normScore = (v) => (v != null ? Math.round(Number(v) <= 1 ? Number(v) * 100 : Number(v)) : null);

    let mobileScore = null;
    let desktopScore = null;
    let cwvLab = {};
    let issueCritical = 0;
    let issueWarning = 0;

    const prefetchPsi = prefetchedSeoData?.technicalSeo;
    if (prefetchPsi) {
      mobileScore  = normScore(prefetchPsi.performanceScoreMobile  ?? prefetchPsi.mobile?.score);
      desktopScore = normScore(prefetchPsi.performanceScoreDesktop ?? prefetchPsi.desktop?.score);
      cwvLab = prefetchPsi.coreWebVitals ?? prefetchPsi.coreWebVitalsLab ?? {};
    }

    // ── Resolve DataForSEO metrics, prefer prefetched, always fresh-fetch if missing ──
    let dr = null;
    let referringDomains = null;
    let organicKeywords = null;
    let organicTraffic = null;

    const prefetchDr = prefetchedSeoData?.domainRankOverview;
    if (prefetchDr) {
      // Accept 0 as a valid DataForSEO result (small/new sites legitimately have 0 traffic)
      dr               = prefetchDr.rank           != null ? prefetchDr.rank           : null;
      organicTraffic   = prefetchDr.organicTraffic  != null ? prefetchDr.organicTraffic  : null;
      organicKeywords  = prefetchDr.organicKeywords  != null ? prefetchDr.organicKeywords  : null;
      referringDomains = prefetchDr.referringDomains ?? null;
    }

    // Always fresh-fetch if values are still missing (handles 0 returns, parse failures, etc.)
    const needFreshDfs = organicTraffic == null || organicKeywords == null;
    const needFreshPsi = mobileScore == null && desktopScore == null;

    const [domainRankData, psiMobileRaw, psiDesktopRaw] = await Promise.all([
      needFreshDfs ? safeCall(() => fetchDomainRankOverview(domain)) : Promise.resolve(null),
      needFreshPsi ? safeCall(() => fetchPsiForStrategy(safeUrl, "mobile")) : Promise.resolve(null),
      needFreshPsi ? safeCall(() => fetchPsiForStrategy(safeUrl, "desktop")) : Promise.resolve(null),
    ]);

    if (needFreshPsi && (psiMobileRaw || psiDesktopRaw)) {
      // Use whichever succeeded, mobile preferred for CWV (most relevant)
      mobileScore  = normScore(psiMobileRaw?.performanceScore)  ?? null;
      desktopScore = normScore(psiDesktopRaw?.performanceScore) ?? null;
      cwvLab       = psiMobileRaw?.coreWebVitalsLab ?? psiDesktopRaw?.coreWebVitalsLab ?? {};
      issueCritical = (psiMobileRaw?.issueCounts?.critical ?? 0) + (psiDesktopRaw?.issueCounts?.critical ?? 0);
      issueWarning  = (psiMobileRaw?.issueCounts?.warning  ?? 0) + (psiDesktopRaw?.issueCounts?.warning  ?? 0);
    }

    if (needFreshDfs && domainRankData) {
      if (organicTraffic  == null) organicTraffic  = domainRankData.organicTraffic  ?? null;
      if (organicKeywords == null) organicKeywords = domainRankData.organicKeywords ?? null;
      if (dr              == null) dr              = domainRankData.rank             ?? null;
    }

    // ── DATA-ACCURACY GUARD (organic footprint) ──────────────────────────────
    // DataForSEO's domain_rank_overview UNDER-COUNTS small / newer domains: it returned
    // organic.count = 1 for acenteus-cca.com, yet our OWN keyword-gap analysis shows the
    // site actually ranks for 20+ real keywords (positions 4-13, real search volumes).
    // Reporting "1 keyword / ~0 traffic" understates the client's organic presence — the SEO
    // analogue of the SoV=0 false-negative. When our measured ranked-keyword evidence exceeds
    // the overview count, use it (a true LOWER BOUND) + a position-weighted traffic estimate.
    // Fires ONLY when ranked evidence > overview, so it never lowers a correct value.
    const _tgtRanked = Array.isArray(prefetchedSeoData?.keywordGap?.targetRanked) ? prefetchedSeoData.keywordGap.targetRanked : [];
    if (_tgtRanked.length > (Number(organicKeywords) || 0)) {
      organicKeywords = _tgtRanked.length;
      const _ctr = (p) => (p <= 1 ? 0.28 : p <= 2 ? 0.15 : p <= 3 ? 0.11 : p <= 5 ? 0.07 : p <= 10 ? 0.03 : 0.012);
      const _estTraffic = _tgtRanked.reduce((s, k) => s + (Number(k.volume) || 0) * _ctr(Number(k.position) || 100), 0);
      if (_estTraffic > (Number(organicTraffic) || 0)) organicTraffic = Math.round(_estTraffic);
    }

    // Domain Rating + referring domains + total backlinks come from Moz, the DataForSEO
    // domain overview does NOT carry them, which is why the report was showing them as
    // "unavailable". Same accurate source the Info panel uses (e.g. itzfizz DA 52).
    let backlinks = null;
    let mozIntel = null;
    // withList:true also returns the referring-domains list (+ per-domain DA & spam score)
    // and the site-wide spam score, surfaced in §1 (spam) and §7 (referring-domains table).
    const moz = await safeCall(() => fetchMozMetrics(domain, { withList: true }));
    if (moz) {
      if (Number.isFinite(moz.domainAuthority)) dr = moz.domainAuthority;       // 0-100 DA
      const rd = moz.backlinksSummary?.referring_domains;
      if (Number.isFinite(rd) && rd > 0) referringDomains = rd;
      const bl = moz.backlinksSummary?.backlinks;
      if (Number.isFinite(bl) && bl > 0) backlinks = bl;
      mozIntel = {
        spamScore: moz.backlinksSummary?.backlinks_spam_score ?? null,
        nofollowPages: moz.backlinksSummary?.referring_pages_nofollow ?? null,
        referringDomains: Array.isArray(moz.backlinkDomains)
          ? moz.backlinkDomains.slice(0, 15).map((dd) => ({ domain: dd.domain, da: dd.rank ?? dd.domain_rank ?? null, spam: dd.backlinks_spam_score ?? null, backlinks: dd.backlinks ?? null }))
          : [],
      };
    }

    // Item 4 / 3.1 — DataForSEO fallback when Moz is unavailable (app-wide 403 insufficient-quota):
    // the backlinks-summary carries the SAME authority rank + referring-domains + backlinks the Info
    // panel falls back to, so the report's DR / referring-domains / backlinks degrade gracefully
    // instead of rendering N/A. Only fills what Moz left null.
    if (dr == null || referringDomains == null || backlinks == null) {
      const dfsBl = await safeCall(() => fetchDataForSeoBacklinkStats(domain));
      if (dfsBl) {
        if (dr == null && Number.isFinite(dfsBl.rank)) dr = dfsBl.rank;
        if (referringDomains == null && Number.isFinite(dfsBl.referringDomains) && dfsBl.referringDomains > 0) referringDomains = dfsBl.referringDomains;
        if (backlinks == null && Number.isFinite(dfsBl.backlinks) && dfsBl.backlinks > 0) backlinks = dfsBl.backlinks;
      }
    }

    console.log("[generate-analysis] baseline:", { dr, organicTraffic, organicKeywords, referringDomains, backlinks, mobileScore, desktopScore });

    const psiData = {
      performanceScoreMobile: mobileScore,
      performanceScoreDesktop: desktopScore,
      coreWebVitals: cwvLab,
      issueCounts: { critical: issueCritical, warning: issueWarning },
    };

    // ── Build baseline metrics ────────────────────────────────────────────────
    // Metrics: store formatted strings for text fields, null for missing numbers
    // PSI scores stored as integer (0-100), NOT as strings with "/100", the report component adds that
    // Store RAW numbers (NOT formatted strings). The logic + report format them via
    // formatMetricValue. Passing "1.3K"-style strings here caused Number("1.3K") → NaN
    // in the storytelling ("draws NaN organic traffic"). Raw numbers also keep full
    // precision (1,289 instead of a lossy 1.3K).
    const baselineMetrics = {
      domainRating:     Number.isFinite(dr)               ? dr               : null,
      referringDomains: Number.isFinite(referringDomains) ? referringDomains : null,
      organicKeywords:  Number.isFinite(organicKeywords)  ? organicKeywords  : null,
      organicTraffic:   Number.isFinite(organicTraffic)   ? organicTraffic   : null,
      backlinks:        Number.isFinite(backlinks)        ? backlinks        : null, // Moz total backlinks
      errors404:        null, // requires backlink subscription
      redirectChains:   null, // requires backlink subscription
      performanceMobile:  mobileScore,   // integer 0-100 or null
      performanceDesktop: desktopScore,  // integer 0-100 or null
      lcp: (cwvLab?.lcp ?? cwvLab?.LCP) != null ? Math.round(cwvLab?.lcp ?? cwvLab?.LCP) : null, // ms, whole number
      cls: (cwvLab?.cls ?? cwvLab?.CLS) != null ? Math.round((cwvLab?.cls ?? cwvLab?.CLS) * 100) / 100 : null, // 2 decimals
      // item 7 — a CWV number must carry its evidence: WHICH url was measured and whether it is lab
      // (Lighthouse) or field (CrUX) data. We read coreWebVitalsLab, so this is lab data for safeUrl.
      cwvUrl:    ((cwvLab?.lcp ?? cwvLab?.LCP) != null || (cwvLab?.cls ?? cwvLab?.CLS) != null) ? safeUrl : null,
      cwvSource: ((cwvLab?.lcp ?? cwvLab?.LCP) != null || (cwvLab?.cls ?? cwvLab?.CLS) != null) ? "lab" : null,
    };

    // ── Compute real-data sections (no AI needed, derived from collected metrics) ──
    const crawlRaw   = prefetchedSeoData?.websiteCrawl ?? null;
    const gmbRaw     = prefetchedSeoData?.gmbCheck     ?? null;
    const kwGapRaw   = prefetchedSeoData?.keywordGap   ?? null;
    const validationRaw = prefetchedSeoData?.websiteValidation ?? null;  // Stage-1 Website Validation output

    // Real broken-page count from the crawl (status >= 400 / unreachable) → the "404
    // Errors" baseline metric. Only set when the crawl actually ran (else stays null).
    const _brokenLinks = Array.isArray(crawlRaw?.brokenLinks) ? crawlRaw.brokenLinks : null;
    if (_brokenLinks) {
      baselineMetrics.errors404 = _brokenLinks.filter((l) => {
        const s = Number(l?.status);
        return s >= 400 || /unreachable|timeout|error/i.test(String(l?.status || ""));
      }).length;
    }

    const realTechnical     = buildTechnicalPrioritiesFromCrawl(crawlRaw);
    const realLocalSearch   = buildLocalSearchFromGmb(gmbRaw);
    const _nicheVocab       = buildNicheVocab({ businessData, userKeywords: keywords, crawlRaw });
    // Competitor brand names (business + search rivals + user-listed) → keep them out of
    // the keyword tiers so no rival's brand ("social beat", "webchutney"…) is ever shown
    // as a keyword target. (#4)
    const _competitorBrands = deriveCompetitorBrands([
      ...(Array.isArray(businessCompetitors) ? businessCompetitors : []),
      ...(Array.isArray(searchCompetitorsList) ? searchCompetitorsList : []),
      ...(Array.isArray(competitors) ? competitors : []),
    ]);
    const realKwTiers       = buildKeywordTiersFromGap(kwGapRaw, _nicheVocab, negativeExclusions, _competitorBrands);
    const measuringSuccessRows = buildMeasuringSuccessRows(baselineMetrics, crawlRaw, gmbRaw);

    // ── STAGE 3: Doctor Fizz business logic layer ─────────────────────────────
    // Classifies keywords, separates content, categorizes backlinks, builds GBP
    // comparison, validates KPIs, and labels missing data, per the spec Parts 1-2.
    // This produces the canonical structured payload that drives the report.
    const rawKeywordsForLogic = [
      ...(kwGapRaw?.gapKeywords || []),
      ...(kwGapRaw?.newOpportunities || []),
      ...(kwGapRaw?.easyWins || []),
      ...(kwGapRaw?.targetRanked || []),
      // item 1.2 — generated place-based candidates (service × city/region) with REAL measured volume.
      // They flow through the same classifier (extractGeography → local-commercial) and demand-gate,
      // so the local tier + geography_pages populate even when rivals rank only nationally.
      ...(kwGapRaw?.placeBasedKeywords || []),
      ...(kwGapRaw?.paaQuestions || []).map(q => ({ keyword: q.question, volume: 0, difficulty: 0.2 })),
    ];

    const competitorGmbs = Array.isArray(prefetchedSeoData?.competitorAudit?.competitors)
      ? prefetchedSeoData.competitorAudit.competitors
          .filter(c => c?.gmb && !c.gmb.error)
          .map(c => ({ domain: c.domain, name: c.name || c.domain, gmbCheck: c.gmb }))
      : [];

    const competitorBacklinks = Array.isArray(kwGapRaw?.competitorBacklinks)
      ? kwGapRaw.competitorBacklinks
      : [];

    // Live GEO/AI-visibility scan (cached 30 days by /api/seo/geo-scan). When present,
    // Section 10 shows REAL Share-of-Voice + citation intelligence (overall + per engine)
    // instead of the "pending" placeholders. null = scan hasn't run → placeholders.
    const geoViz = await getCached({ domain, dataType: "geo-visibility", ttlDays: 30 }).catch(() => null);

    let structuredPayload = null;
    let qaResult = null;
    // item 11 — carry the detected CMS/plugin onto the crawl object so the deterministic
    // technical-issues builder can name the probable cause of duplicate title/head tags.
    if (crawlRaw && businessData?.cms) { crawlRaw.cms = businessData.cms; crawlRaw.cmsPlugin = businessData.cmsPlugin || ""; }

    try {
      structuredPayload = runBusinessLogic({
        aiVisibility: geoViz,
        domain,
        clientName: businessData?.businessName || businessData?.name || domain,
        industry:   businessData?.industrySector || businessData?.industry || businessData?.category || "",
        reportType,
        location:   businessData?.location || locationNameForCountry(countryCode),
        baselineRaw: {
          ...baselineMetrics,
          // B7 — computeHealthScore (crawler) ignores Core Web Vitals, so a 14.7s-LCP / 28-mobile
          // site can score ~71 next to a CRITICAL speed verdict. Fold a transparent CWV penalty into
          // the STORED health so the number reconciles with the speed finding everywhere the deck
          // shows it (audit map, roadmap target, scoreboard).
          crawlHealthScore:     (() => {
            const _h = crawlRaw?.healthScore;
            if (_h == null) return null;
            const _lcp = baselineMetrics.lcp, _mob = baselineMetrics.performanceMobile;
            let pen = 0;
            if (_lcp != null) pen += Number(_lcp) >= 6000 ? 18 : Number(_lcp) >= 4000 ? 12 : Number(_lcp) >= 2500 ? 6 : 0;
            if (_mob != null) pen += Number(_mob) < 30 ? 8 : Number(_mob) < 50 ? 4 : 0;
            return Math.max(0, Math.round(Number(_h) - pen));
          })(),
          gbpCompletenessScore: gmbRaw?.completeness?.score ?? null,
          gbpReviewCount:       gmbRaw?.gmb?.reviewCount ?? gmbRaw?.reviewCount ?? null,
          gbpRating:            gmbRaw?.gmb?.rating ?? null,
          // Site-audit counts, surfaced only when the crawl/audit actually provides them.
          errors404:            baselineMetrics.errors404,
          redirectChains:       crawlRaw?.redirectChains ?? crawlRaw?.summary?.redirectChains ?? null,
        },
        competitors,
        businessCompetitors,           // V3 Part 4, validated for direct comparison
        searchCompetitors: searchCompetitorsList, // V3 Part 4, SERP/search context only
        // V3 Part 3 setup-flow inputs (each with a downstream purpose)
        reportMode:    reportMode || businessData?.reportMode || "",
        businessScope: businessData?.businessScope || businessData?.scope || "",
        coreServices:  businessData?.coreServices || businessData?.services || [],
        negativeExclusions: Array.isArray(negativeExclusions) ? negativeExclusions : (businessData?.negativeExclusions || []),
        rawKeywords: rawKeywordsForLogic,
        // #3, real SERP intelligence per priority keyword (top-10 + features + AI Overview).
        serpIntel:   kwGapRaw?.serpIntel || {},
        crawlData:   crawlRaw,
        siteValidation: validationRaw,   // Stage-1 validation → SSL/redirect/reachability failures into technical issues
        clientGmb:   gmbRaw,
        competitorGmbs,
        competitorAudits: Array.isArray(prefetchedSeoData?.competitorAudit?.competitors)
          ? prefetchedSeoData.competitorAudit.competitors
          : [],
        directories: gmbRaw?.directories || [],
        competitorBacklinks,
        // Ground-truth Google data when the client has connected GSC/GA4.
        verifiedData: (prefetchedSeoData?.gsc || prefetchedSeoData?.ga4)
          ? { gsc: prefetchedSeoData?.gsc || null, ga4: prefetchedSeoData?.ga4 || null }
          : null,
        clientServiceTerms: [
          businessData?.category, businessData?.specificService,
          businessData?.offeringType, businessData?.offering,
        ].filter(Boolean),
        targetKeywords: keywords,
      });
      qaResult = runQaGate(structuredPayload);
      console.log(`[generate-analysis] business logic: ${structuredPayload.keywords.accepted.length} accepted, ${structuredPayload.keywords.excluded.length} excluded, ${structuredPayload.keywords.brand_monitoring_only.length} brand-monitoring | QA ${qaResult.passedCount}/${qaResult.total} (${qaResult.score}%)`);
    } catch (logicErr) {
      console.error("[generate-analysis] business logic failed:", logicErr?.message);
    }
    // Stage-1 Website Validation → a compact, render-ready summary on the payload so the
    // report SURFACES the SSL / redirect / canonical / reachability checks (not just a
    // silent onboarding tick). Real failures already became technical issues above.
    if (structuredPayload && validationRaw) {
      const _c = validationRaw.checks || {};
      structuredPayload.site_validation = {
        eligible_for_audit: validationRaw.eligible_for_audit !== false,
        final_url: validationRaw.finalUrl || null,
        signals: [
          { label: "HTTPS / SSL secure",                 ok: _c.sslVerification?.pass    !== false, detail: _c.sslVerification?.detail || "" },
          { label: "Clean redirects (resolves in one hop)", ok: _c.redirectAnalysis?.pass  !== false, detail: _c.redirectAnalysis?.detail || (Array.isArray(_c.redirectAnalysis?.chain) && _c.redirectAnalysis.chain.length ? `${_c.redirectAnalysis.chain.length} hop(s)` : "") },
          { label: "Canonical host set",                 ok: _c.canonicalDetection?.pass !== false, detail: _c.canonicalDetection?.canonical || _c.canonicalDetection?.detail || "" },
          { label: "Homepage live and crawlable",        ok: _c.homepageReachable?.pass  !== false, detail: _c.homepageReachable?.detail || "" },
        ],
        issues: Array.isArray(validationRaw.issues) ? validationRaw.issues.slice(0, 4) : [],
      };
    }
    // human-writing hygiene: strip em/en dashes from every deterministic string in the payload
    // (technical issues, action plan, reasons, competitor blurbs) so nothing client-facing uses them.
    if (structuredPayload) { try { structuredPayload = deDashDeep(structuredPayload); } catch { /* leave payload as-is on any failure */ } }

    // ── Generate AI sections (strategic/creative only) ────────────────────────
    let aiSections = {};
    // The monthly Claude limit refused a write-up call: the report is built from the real data without it.
    let aiPaused = false;

    if (reportType === "website") {
      const _genArgs = {
        domain,
        keywords,
        // Competitor landscape (local + national) is built from BUSINESS competitors
        // ONLY, real direct rivals, never SERP aggregators/directories. Falls back
        // to the merged list only if no business competitors were found at all.
        competitors: (Array.isArray(businessCompetitors) && businessCompetitors.length)
          ? businessCompetitors
          : competitors,
        businessData,
        seoData: {
          dr:               dr             != null ? String(dr)           : "—",
          // item 6 — use the SHARED fmtNum (same as the deck) so the traffic/keyword figures
          // Claude sees match the rendered numbers exactly (e.g. "1.25K", never a second "1.2K").
          referringDomains: referringDomains != null ? fmtNum(referringDomains) : "—",
          organicKeywords:  organicKeywords  != null ? fmtNum(organicKeywords)  : "—",
          organicTraffic:   organicTraffic   != null ? fmtNum(organicTraffic)   : "—",
          performanceMobile:  mobileScore  != null ? `${mobileScore}/100`  : "—",
          performanceDesktop: desktopScore != null ? `${desktopScore}/100` : "—",
          // Core Web Vitals (already rounded + null-safe in baselineMetrics) so Claude can cite them
          lcp: baselineMetrics.lcp,
          cls: baselineMetrics.cls,
        },
        crawlData:      crawlRaw,
        gmbData:        gmbRaw,
        keywordGapData: kwGapRaw,
        // Pass excluded terms so Claude never surfaces them in contentBlueprint/uncontested/etc.
        negativeExclusions: Array.isArray(negativeExclusions) ? negativeExclusions : (businessData?.negativeExclusions || []),
        // Deep signals so Claude analyses the REAL review/technical/SERP/backlink/competitor data.
        deepSignals: buildDeepSignals({ gmb: gmbRaw, crawl: crawlRaw, kwGap: kwGapRaw, competitorAudit: prefetchedSeoData?.competitorAudit }),
      };
      aiSections = await generateWebsiteAnalysis(_genArgs);
      if (aiSections?._aiPaused) aiPaused = true;

      // ── AUTO-CORRECT LOOP (Phase 4): evaluate the generated narrative; if the QA gate REJECTS it
      // on regeneration-fixable issues, re-analyse with Claude (feeding the exact failures as fix
      // instructions) and re-evaluate — up to 2 passes. The evaluator itself never edits the content;
      // Claude re-generates it. Wrapped so any loop error NEVER breaks generation (fallback = as-is).
      try {
        // Missing-DATA failures are NOT fixable by regeneration → they fall through to the
        // verified:false hold, never to an endless regen loop.
        const _dataFail = new Set(["Website Validation", "Performance (PSI)", "Domain Metrics", "Website Crawl", "Content Extraction", "On-Page Analysis", "Keyword Rankings", "Local SEO (GMB)", "Competitor Audit", "Keyword Gap"]);
        let _nq = runQaGate(structuredPayload, JSON.stringify(aiSections)), _p = 0;
        while (!_nq.passed && _p < 1 && !aiPaused) {   // max ONE regeneration — bounds Claude cost (none when the AI budget is used up)
          const _fix = (_nq.failures || []).filter((f) => !_dataFail.has(f.name)).map((f) => `- ${f.name}${f.detail ? `: ${f.detail}` : ""}`);
          if (!_fix.length) break;   // only missing-data failures remain → not regen-fixable
          // TIME-BUDGET GATE (the real fix for intermittent "report didn't generate / no redirect"): the
          // re-analysis is ANOTHER full Claude call. The first pass alone can take ~280s, so blindly firing
          // a second one blew Vercel's 300s cap → the function was KILLED before the persist → the report
          // was LOST and the client showed "Report did not finish" with no redirect. Only re-analyse if
          // enough of the 300s window is left for the regen + deck narrative + persist; otherwise SHIP the
          // first pass FLAGGED (verified:false → opens for review) so it always persists and redirects.
          const _regenBudget = 300000 - _elapsedMs() - 70000;   // reserve ~70s for deck narrative + persist
          if (_regenBudget < 60000) { console.warn(`[generate-analysis] QA re-analysis SKIPPED — only ${Math.round((300000 - _elapsedMs()) / 1000)}s of the 300s budget left; shipping first pass flagged`); break; }
          _p += 1;
          console.log(`[generate-analysis] QA rejected (${_nq.failures.length} issue(s)) — Claude re-analysing, pass ${_p} (≤${Math.round(_regenBudget / 1000)}s)`);
          // Cap the regen to the remaining budget — if it would run past the window, abandon it and keep
          // the first pass rather than let the whole function time out.
          const _re = await Promise.race([
            generateWebsiteAnalysis({ ..._genArgs, fixInstructions: _fix.join("\n") }),
            new Promise((r) => setTimeout(() => r(null), _regenBudget)),
          ]);
          if (_re?._aiPaused) { aiPaused = true; break; }
          if (_re && Object.keys(_re).length) { aiSections = _re; _nq = runQaGate(structuredPayload, JSON.stringify(aiSections)); } else break;
        }
        qaResult = _nq;   // narrative-aware QA → feeds reportData + the verified gate
      } catch (acErr) { console.warn("[generate-analysis] auto-correct loop skipped:", acErr?.message); }

      // (items 4 + 5) Strip OCR/internal markers + normalise domain misspellings in the narrative.
      try { aiSections = sanitizeReportText(aiSections, domain); } catch (sErr) { console.warn("[generate-analysis] sanitize skipped:", sErr?.message); }

      // Override AI placeholders with real computed sections
      if (realTechnical.length > 0)  aiSections.technicalPriorities = realTechnical;
      if (realLocalSearch)           aiSections.localSearch          = realLocalSearch;
      if (realKwTiers) {
        // Merge: prefer real tier1 (easy wins with real volumes), keep AI tier2/3 as fallback
        aiSections.keywordStrategy = {
          tier1:             realKwTiers.tier1.length     ? realKwTiers.tier1             : (aiSections.keywordStrategy?.tier1 || []),
          tier2Neighborhood: realKwTiers.tier2Neighborhood.length ? realKwTiers.tier2Neighborhood : (aiSections.keywordStrategy?.tier2Neighborhood || []),
          tier3Informational: realKwTiers.tier3Informational.length ? realKwTiers.tier3Informational : (aiSections.keywordStrategy?.tier3Informational || []),
        };
      }

      // ── #2 / #5, "What Pages To Build" from the REAL classified architecture, with an
      // existing-page guard (never recommend a page that already exists) and a pages-vs-
      // blogs split. Service/commercial + geography → pages to build; informational → blogs.
      const _ca = structuredPayload?.content_architecture || null;
      const _crawlPages = Array.isArray(crawlRaw?.pages) ? crawlRaw.pages : [];
      if (_ca) {
        const trim1 = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
        const fmtVol = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? (n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K/mo` : `${n}/mo`) : ""; };
        const toBuild = (p, kind) => ({
          page:    trim1(p.page_name || p.proposed_title || p.keyword_cluster || ""),
          url:     p.url_slug || "",
          purpose: trim1(p.commercial_reason || p.why_separate_page || p.search_intent || p.funnel_connection || ""),
          volume:  fmtVol(p.primary_volume),
          intent:  p.intent_class || (kind === "blog" ? "informational" : "commercial"),
        });
        const newOnly = (arr) => (Array.isArray(arr) ? arr : []).filter((p) => !checkExistingPage(p, _crawlPages).exists);
        const pagesToBuild = [
          ...newOnly(_ca.commercial_pages).map((p) => toBuild(p, "page")),
          ...newOnly(_ca.geography_pages || _ca.city_pages).map((p) => toBuild(p, "geo")),
        ].slice(0, 8);
        const blogsToBuild = newOnly(_ca.blog_and_guides).map((p) => toBuild(p, "blog")).slice(0, 8);
        // OPTIMISE list (reviewer #6): the EXACT existing page that already owns each cluster,
        // its URL, and what to fix on it (derived from that page's real crawl signals). This is
        // what makes "optimise vs create" concrete instead of a bare count.
        const _pathOf = (u) => { try { return new URL(u).pathname.replace(/\/+$/, "") || "/"; } catch { return u; } };
        const optimiseAction = (cp, kw) => {
          const f = [];
          if (cp && (cp.h1s || []).length === 0) f.push("add an H1");
          else if (cp && (cp.h1s || []).length > 1) f.push("fix multiple H1s");
          if (cp && !cp.metaTitle) f.push("add a title tag");
          if (cp && !cp.metaDesc) f.push("add a meta description");
          if (cp && (cp.content?.wordCount || 0) < 600) f.push("expand thin content");
          if (cp && cp.isNoindex) f.push("remove noindex");
          if (!(cp && (cp.schemas || []).length)) f.push("add schema + FAQs");
          f.push(kw ? `tighten intent for "${trim1(kw)}"` : "align intent");
          return f.slice(0, 3).join(", ");
        };
        const collectOptimise = (arr) => (Array.isArray(arr) ? arr : []).map((p) => {
          const ex = checkExistingPage(p, _crawlPages);
          if (!ex.exists) return null;
          const cp = _crawlPages.find((c) => c.url === ex.url) || null;
          return {
            page:        trim1(p.page_name || p.proposed_title || p.keyword_cluster || ""),
            matched_url: _pathOf(ex.url),
            keyword:     trim1(p.keyword_cluster || p.geo_target || ""),
            volume:      fmtVol(p.primary_volume),
            indexed:     ex.indexed !== false,
            action:      optimiseAction(cp, p.keyword_cluster),
          };
        }).filter(Boolean);
        // SPLIT service/commercial-page optimisations from blog-post optimisations so the
        // content-map slide fills BOTH left quadrants ("service pages you have · optimise"
        // and "blog posts you have · optimise") with concrete rows (reviewer #6).
        const pagesToOptimise = [
          ...collectOptimise(_ca.commercial_pages),
          ...collectOptimise(_ca.geography_pages || _ca.city_pages),
        ].slice(0, 5);
        const blogsToOptimise = collectOptimise(_ca.blog_and_guides).slice(0, 3);
        aiSections.contentArchitecture = {
          ...(aiSections.contentArchitecture || {}),
          pagesToBuild,
          blogsToBuild,
          pagesToOptimise,       // reviewer #6: concrete existing SERVICE page → keyword → fix
          blogsToOptimise,       // reviewer #6: concrete existing BLOG post → keyword → fix
          listicle_outreach: (_ca.listicle_outreach || []).slice(0, 6),  // reviewer #3
          // Count recommended pages that already exist on the site (so the report can say
          // "N pages already exist, optimise, don't rebuild"). Rederived locally from the
          // same classified arrays + existing-page guard (was sourced from evidence_plan,
          // now removed). Mirrors buildEvidencePlan's old pages_existing_flagged count.
          pagesExistingFlagged: [
            ...(Array.isArray(_ca.commercial_pages) ? _ca.commercial_pages : []),
            ...(Array.isArray(_ca.geography_pages || _ca.city_pages) ? (_ca.geography_pages || _ca.city_pages) : []),
            ...(Array.isArray(_ca.blog_and_guides) ? _ca.blog_and_guides : []),
          ].filter((p) => checkExistingPage(p, _crawlPages).exists).length,
          // keep the AI "Every Page Must Include" checklist (the on-page requirements card)
          checklist: aiSections.contentArchitecture?.checklist || [],
        };
      }

      // §7, replace the generic competitor link-gap with REAL referring domains that link
      // to competitors but not to you (DataForSEO Backlinks API), when collected.
      const _blGap = Array.isArray(kwGapRaw?.backlinkGap) ? kwGapRaw.backlinkGap : [];
      if (_blGap.length) {
        aiSections.linkBuilding = aiSections.linkBuilding || {};
        aiSections.linkBuilding.competitorLinkGap = _blGap.slice(0, 8).map((g) =>
          `${g.referring_domain}${g.rank ? ` (SERP rank ${g.rank})` : ""} links to ${(g.links_to || []).join(", ") || "a competitor"}, pitch them the same value (data, quote, resource) to earn the link.`);
      }
    } else {
      // Find the REAL crawled content for THIS page so Claude uses the actual
      // current title/meta/H1/word-count instead of inventing them. Match on the
      // normalized full URL first, then fall back to pathname (handles www / trailing
      // slash / protocol differences between safeUrl and the crawled url).
      const _normUrl = (u) => String(u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "").toLowerCase();
      const _normPath = (u) => { try { return new URL(ensureHttpUrl(u)).pathname.replace(/\/+$/, "") || "/"; } catch { return null; } };
      const _crawlPages = Array.isArray(crawlRaw?.pages) ? crawlRaw.pages : [];
      const _targetNorm = _normUrl(safeUrl);
      const _targetPath = _normPath(safeUrl);
      const pageData =
        _crawlPages.find((p) => _normUrl(p?.url) === _targetNorm) ||
        (_targetPath ? _crawlPages.find((p) => _normPath(p?.url) === _targetPath) : null) ||
        null;

      aiSections = await generatePageAnalysis({
        url: safeUrl,
        domain,
        keyword: keywords[0] || keyword || domain,
        businessData,
        psiData,
        pageData,
      });
      if (aiSections?._aiPaused) aiPaused = true;
      // item 5 — page reports must be sanitized too (OCR markers / domain typos were only
      // stripped on the website path before, so page reports could leak them to the client).
      try { aiSections = sanitizeReportText(aiSections, domain); } catch (sErr) { console.warn("[generate-analysis] page sanitize skipped:", sErr?.message); }
    }

    // ── Per-competitor benchmark → merge real DR/traffic/keywords/refdomains into the
    //    competitor landscape so the deck's "Gap In Numbers" table shows real numbers ──
    if (reportType === "website" && aiSections.competitorLandscape) {
      try {
        // RC4 — the benchmark ("how far ahead the competition is") must hold only REAL business
        // competitors. Software vendors (xero/sage), professional bodies (icaew), trade publishers
        // (accountingweb) and directories rank for the same queries but do not compete for the
        // client's revenue, so drop them here. Unresolved entities are kept (dropping a real rival
        // is worse than showing one uncertain), and a note is logged for visibility.
        const _keepBiz = (arr, bucket) => (arr || []).filter((c) => {
          const t = classifyEntityType(c);
          if (t !== "business_competitor" && t !== "unresolved") {
            console.log(`[generate-analysis] competitor filtered from ${bucket}: ${c?.name || c?.domain} → ${t}`);
            return false;
          }
          return true;
        });
        aiSections.competitorLandscape.localCompetitors = _keepBiz(aiSections.competitorLandscape.localCompetitors, "local");
        aiSections.competitorLandscape.nationalPlatforms = _keepBiz(aiSections.competitorLandscape.nationalPlatforms, "national");
        const compList = [...(aiSections.competitorLandscape.localCompetitors || []), ...(aiSections.competitorLandscape.nationalPlatforms || [])];
        const bench = await buildCompetitorBenchmark(compList, countryCode);
        const merge = (arr) => (arr || []).map((c) => { const m = bench[_normDom(c.domain || c.name)]; return m ? { ...c, ...m } : c; });
        aiSections.competitorLandscape.localCompetitors = merge(aiSections.competitorLandscape.localCompetitors);
        aiSections.competitorLandscape.nationalPlatforms = merge(aiSections.competitorLandscape.nationalPlatforms);
        const filled = Object.values(bench).filter((b) => b.dr != null || b.traffic != null).length;
        console.log(`[generate-analysis] competitor benchmark: ${filled}/${Object.keys(bench).length} domains with real metrics`);
      } catch (e) { console.error("[generate-analysis] competitor benchmark failed:", e?.message); }
    }

    // ── Deck storytelling (the reference-deck voice, from the real data above) ──
    let deckStory = null;
    // Only attempt the (optional) deck narrative when enough of the 300s window remains for it + the
    // persist; on a slow run we skip it so the report still ships (the deck uses a template narrative).
    if (reportType === "website" && (300000 - _elapsedMs()) > 45000) {
      try {
        const bmv = (k1, k2) => { const o = baselineMetrics?.[k1]; const v = o && typeof o === "object" ? o.value : o; return v != null ? v : (baselineMetrics?.[k2] ?? null); };
        const sp = structuredPayload || {};
        const oppS = sp.v2_additions?.opportunity_summary || {};
        const cp = (sp.content_architecture?.commercial_pages || aiSections.contentArchitecture?.commercial_pages || [])[0] || null;
        const comps = [...(aiSections.competitorLandscape?.localCompetitors || []), ...(aiSections.competitorLandscape?.nationalPlatforms || [])];
        deckStory = await Promise.race([ generateDeckNarrative({
          name: businessData?.businessName || businessData?.name || domain,
          domain,
          industry: businessData?.industrySector || businessData?.industry || businessData?.category || "",
          location: businessData?.location || locationNameForCountry(countryCode),
          bm: {
            traffic: bmv("organic_traffic", "organicTraffic"), keywords: bmv("organic_keywords", "organicKeywords"),
            dr: bmv("domain_rating", "domainRating"), rd: bmv("referring_domains", "referringDomains"),
            lcp: bmv("lcp", "lcp"), mob: bmv("mobile_performance_score", "performanceMobile"),
            health: crawlRaw?.healthScore ?? bmv("site_health_score", "crawlHealthScore"),
            rating: gmbRaw?.gmb?.rating ?? bmv("gbp_rating"), reviews: gmbRaw?.gmb?.reviewCount ?? bmv("gbp_review_count"),
            gbp: gmbRaw?.completeness?.score ?? bmv("gbp_completeness", "gmbCompletenessScore"),
          },
          story: sp.story || {},
          competitors: comps,
          opp: { totalVol: oppS.total_monthly_search_volume, commCount: oppS.commercial_keyword_count, up6: oppS.estimated_traffic_uplift_6m, up12: oppS.estimated_traffic_uplift_12m },
          topIssues: Array.isArray(aiSections.technicalPriorities) ? aiSections.technicalPriorities : [],
          topCommercial: cp ? { kw: cp.keyword_cluster || cp.page_name, vol: cp.primary_volume, kd: cp.difficulty } : null,
          // Was hardcoded false, so the narrative ALWAYS said "the AI scan is pending" even when
          // the scan had completed (30 prompts x 5 engines). Derive it from the real GEO state:
          // measured when the geo-visibility scan produced answers (mirrors runBusinessLogic's gate).
          geoMeasured: !!(geoViz && (geoViz.measured === true || (Array.isArray(geoViz.responses) && geoViz.responses.length > 0))),
        }),
          // Deck storytelling is optional polish (the deck fills in a template narrative when it's absent).
          // Never let it push the function past Vercel's 300s window and lose the whole report — cap it to
          // the budget left (min 20s so a fast run still gets it, never past ~persist-reserve).
          new Promise((r) => setTimeout(() => r(null), Math.min(55000, Math.max(1000, 300000 - _elapsedMs() - 20000)))),
        ]);
        if (deckStory && Object.keys(deckStory).length) console.log(`[generate-analysis] deck narrative: ${Object.keys(deckStory).length} storytelling slots generated`);
        // item 5 — the deck narrative renders on 15+ slides, so it MUST be sanitized too:
        // strip OCR markers ("Start of OCR for page 1") and normalize domain-typo tokens,
        // exactly like aiSections. Without this, internal text can leak through the story.
        if (deckStory?._aiPaused) { aiPaused = true; deckStory = null; }
        if (deckStory) { try { deckStory = sanitizeReportText(deckStory, domain); } catch (sErr) { console.warn("[generate-analysis] deckStory sanitize skipped:", sErr?.message); } }
      } catch (e) { console.error("[generate-analysis] deck narrative failed:", e?.message); }
    }

    // ── Grade the report against the live audit (teacher's verdict) ─────────────
    // Await the site audit started earlier, grade the report's technical claims against
    // it, and attach the verdict as doctorFizz.technical_evaluation. This does NOT alter
    // any report data or slide; it only adds an independent verification result.
    if (structuredPayload) {
      try {
        // The audit is triple-bounded (connect timeout + per-crawl deadline + an overall hard
        // cap in runSiteAudit) so it ALWAYS resolves within ~150s, and it is fired early and
        // runs in parallel with the analysis. So we WAIT for it here (accuracy over speed: the
        // verdict is always included, never skipped for time). Because the audit is bounded,
        // the report's total time is max(analysis_time, audit_time), always well under the 300s
        // limit. The cap is only a backstop against a truly stuck state that cannot occur now.
        const audit = await Promise.race([
          siteAuditPromise,
          // Cap the audit wait to the SMALLER of its own cap and the 300s budget left (reserve ~12s for
          // assemble + persist) so a not-yet-finished audit can never time the whole function out.
          new Promise((r) => setTimeout(() => r(null), Math.min(Number(process.env.EVAL_AWAIT_CAP_MS || 160000), Math.max(1000, 300000 - _elapsedMs() - 12000)))),
        ]);
        if (audit) {
          const { gradeReport } = await import("@/lib/seo/crawler/technicalEvaluator");
          const verdict = gradeReport(audit, structuredPayload.technical_issues || []);
          if (verdict) {
            structuredPayload.technical_evaluation = verdict;
            try { console.log(`[generate-analysis] technical evaluator: ${verdict.grade} | ${verdict.confirmed.length} confirmed, ${verdict.unconfirmed.length} unconfirmed, ${verdict.additional.length} additional (${audit.html_pages} pages).`); } catch {}
          }
        }
      } catch (e) { try { console.warn("[generate-analysis] technical evaluation skipped:", e?.message); } catch {} }
    }

    // ── Assemble final report data ────────────────────────────────────────────
    if (aiSections && "_aiPaused" in aiSections) delete aiSections._aiPaused;
    const reportData = {
      domain,
      url: safeUrl,
      reportType,
      generatedAt: new Date().toISOString(),
      deckStory,
      baselineMetrics: {
        ...baselineMetrics,
        // Add crawl health and GMB scores to baseline for display
        crawlHealthScore: crawlRaw?.healthScore ?? null,
        gmbCompletenessScore: gmbRaw?.completeness?.score ?? null,
      },
      psiData,
      keywords,
      competitors,
      businessData: businessData || {},
      ...aiSections,
      measuringSuccessRows,
      // ── Doctor Fizz Stage-3 structured payload + QA result ──
      // Canonical classified/validated data per spec Part 2. The Dashboard and
      // strategic-plan consume this for the diagnostic, separated sections.
      doctorFizz:      structuredPayload,
      qaResult,
      // Include enriched SEO data so Dashboard can read it from report cache
      websiteCrawl:    crawlRaw,
      gmbCheck:        gmbRaw,
      competitorAudit: prefetchedSeoData?.competitorAudit ?? null,
      keywordGap:      kwGapRaw,
      // §7 referring-domains table + §1 spam score (Moz, withList:true)
      mozIntel,
      strategicPlan:   prefetchedSeoData?.strategicPlan   ?? null,
      // Monthly Claude limit reached: the write-up sections are empty on purpose and the report says so.
      ...(aiPaused ? { aiStatus: { paused: true, message: CAP_MESSAGE } } : {}),
    };

    // ── Data-confidence metrics (from the data) ──
    // REF-06: no cost in the report payload. Costs live only in the admin ledger (ve_cost_events / ve_cost_pulls),
    // found there by this report's pull and report_id.
    try {
      const completeness = scoreCompleteness(reportData);
      reportData.metrics = {
        completeness, // { score, present[], missing[], confidence }
        generatedAt: new Date().toISOString(),
      };
    } catch (mErr) { console.warn("[metrics] non-fatal:", mErr?.message); }

    // Append the report to the 30-day cache AND VERIFY the write landed before we call the report
    // "verified". putCached returns true on a real write; a readback whose generatedAt matches the
    // just-written unique timestamp proves the corrected report is really persisted for the 30-day
    // window (cross-user cache correctness). Repeat reports return this instantly (no fetch, no Claude).
    const id = randomUUID();
    let _persisted = false;
    try {
      // A report built without its AI write-up (monthly AI budget reached) is not stored as the domain's 30 day report,
      // so the next run after the limit resets writes the full report instead of serving the paused one.
      _persisted = aiPaused ? true : (await putCached({ domain, dataType: reportDataType, payload: reportData, source: "report", forClientDomain: domain })) === true;
      if (_persisted && !aiPaused) {
        const _rb = await getCached({ domain, dataType: reportDataType, ttlDays: 30 });
        _persisted = !!(_rb && _rb.metrics?.generatedAt === reportData.metrics?.generatedAt);
      }
      // ALSO store the report BY ITS UUID id so /report/{id} is DURABLE — survives a refresh, a new
      // browser tab, or a shared link (not just the per-tab sessionStorage). The report page falls
      // back to fetching this when sessionStorage misses. Keyed by the id (30-day window).
      const _byId = await putCached({ domain: id, dataType: "report-by-id", payload: { id, reportType, data: reportData }, source: "report-by-id", forClientDomain: domain });
      if (aiPaused) _persisted = _byId === true;
    } catch { _persisted = false; }

    // ── Persist to /tmp/reports/{id}.json (best-effort; NOT the read path) ────
    const reportsDir = join("/tmp", "reports");
    try {
      await mkdir(reportsDir, { recursive: true });
      await writeFile(join(reportsDir, `${id}.json`), JSON.stringify({ id, reportType, data: reportData }), "utf8");
    } catch (writeErr) {
      console.error("[generate-analysis] Failed to write report file:", writeErr?.message);
    }

    // VERIFIED gate: the report is release-ready only when the QA gate passed AND the DB write is
    // confirmed. A deliberately Mongo-less deploy verifies on QA-pass alone (else it could never
    // redirect). The CORRECTED report data is in this response body, so the client's sessionStorage
    // copy is the verified one; the client gates its redirect on `verified`.
    const _qaPass = qaResult ? qaResult.passed !== false : true;
    const _verified = _qaPass && (_persisted || !cacheConfigured());
    console.log(`[generate-analysis] verified=${_verified} (qaPass=${_qaPass}, persisted=${_persisted}, mongo=${cacheConfigured()})`);
    // REF-06: the report is built; its pull is closed with the report keys (admin finds the cost by them).
    { const _s = currentScope(); if (_s?.pull_id) await closePull(_s.pull_id, { report_id: reportDataType, report_doc_id: id, host: _s.host || domain }); }
    return NextResponse.json({
      id, reportType, data: reportData,
      verified: _verified, persisted: _persisted,
      ...(aiPaused ? { ai_paused: true, ai_message: CAP_MESSAGE } : {}),
      qa: qaResult ? { pass: qaResult.pass !== false, score: qaResult.score, failures: (qaResult.failures || []).map((f) => f.name || f).slice(0, 12) } : null,
    });
  } catch (err) {
    console.error("[generate-analysis] Error:", err);
    return NextResponse.json({ error: "Failed to generate report", details: err?.message }, { status: 500 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withReportCost(withCredits("report_full", POST_handler));
