// src/app/api/seo/competitor-audit/route.js
// Runs website crawl + GMB check for each competitor domain.
// Returns structured comparison data against the target domain.

import { NextResponse } from "next/server";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull
import { currentScope } from "@/lib/cost/context";
import { withLogin } from "@/lib/auth/requireUser";

export const runtime    = "nodejs";
export const maxDuration = 120;

const MAX_COMPETITORS = 5;

// A competitor entry can be a domain ("acme.com") OR a business name ("Acme Corp").
function looksLikeDomain(s) {
  return /^([a-z0-9-]+\.)+[a-z]{2,}(\/.*)?$/i.test(String(s || "").replace(/^https?:\/\//, "").trim());
}

// ── Audit one competitor (crawl + GMB) via internal HTTP calls ───────────────
// Works whether the competitor is a domain or a plain business name: the GMB
// lookup is searched by businessName so Step-4 business competitors (often
// entered as names) are GMB-analysed in real time just like the client.
async function auditOneDomain(competitor, keywords = [], location = "India", baseUrl = "", fwd = {}) {
  const isDomain = looksLikeDomain(competitor);
  const domain   = isDomain ? String(competitor).replace(/^https?:\/\//, "").trim() : "";
  const name     = isDomain ? "" : String(competitor).trim();

  // skipDirectories: competitors don't need the ~14-call directory SERP fan-out
  // (not shown in the comparison) — saves DataForSEO credits per competitor.
  const gmbBody = isDomain
    ? { domain, location, skipDirectories: true }
    : { domain: "", businessName: name, location, skipDirectories: true };

  // REF-06: the internal calls carry this request's pull (x-df-pull) and session, so the competitor spend is
  // ledgered under the same user and pull, not as a new unauthenticated pull.
  const scope = currentScope();
  // REF-06c: they also carry the stage, so the admin view books them under the competitor audit, not crawl / GMB.
  const headers = { "Content-Type": "application/json", "x-df-stage": "competitor_audit", ...(scope?.pull_id ? { "x-df-pull": scope.pull_id } : {}), ...(scope?.host ? { "x-df-host": scope.host } : {}), ...(fwd.cookie ? { cookie: fwd.cookie } : {}) };

  const [crawlResult, gmbResult] = await Promise.allSettled([
    // Crawl only makes sense for a real domain.
    isDomain
      ? fetch(`${baseUrl}/api/seo/website-crawl`, {
          method: "POST",
          headers,
          body: JSON.stringify({ domain, keywords }),
          signal: AbortSignal.timeout(85000),
        }).then(r => r.ok ? r.json() : Promise.reject(new Error(`crawl ${r.status}`)))
      : Promise.resolve({ skipped: "no domain — business name only" }),
    fetch(`${baseUrl}/api/seo/gmb`, {
      method: "POST",
      headers,
      body: JSON.stringify(gmbBody),
      signal: AbortSignal.timeout(55000),
    }).then(r => r.ok ? r.json() : Promise.reject(new Error(`gmb ${r.status}`))),
  ]);

  return {
    domain: domain || competitor,
    name:   name || domain || competitor,
    crawl:  crawlResult.status === "fulfilled" ? crawlResult.value : { error: crawlResult.reason?.message },
    gmb:    gmbResult.status   === "fulfilled" ? gmbResult.value   : { error: gmbResult.reason?.message },
  };
}

// ── Build a comparative insight ────────────────────────────────────────────────
// Average a crawl-derived percentage across competitors that actually have crawl
// data (domain entries). Business-name-only competitors have no crawl → excluded.
// Returns null when no competitor has the data so callers can show "—".
function avgCompetitorPct(competitors, pctFn) {
  const vals = competitors
    .map((c) => (c.crawl?.pageCount ? pctFn(c.crawl) : null))
    .filter((v) => v != null && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function avgCompetitorCount(competitors, countFn) {
  const vals = competitors
    .map((c) => (c.crawl?.pageCount ? countFn(c.crawl) : null))
    .filter((v) => v != null && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
}

function compareAudit(target, competitors) {
  // For each SEO signal, compare target vs competitors
  const signals = [];

  // Schema adoption
  const targetHasSchema = (target.crawl?.summary?.pagesWithSchemaTypes?.length || 0) > 0;
  const compWithSchema  = competitors.filter((c) => (c.crawl?.summary?.pagesWithSchemaTypes?.length || 0) > 0).length;
  signals.push({
    signal:  "Structured Data (Schema)",
    target:  targetHasSchema ? "✓ Present" : "✗ Missing",
    competitors: `${compWithSchema}/${competitors.length} have it`,
    gap: !targetHasSchema && compWithSchema > 0 ? "high" : "none",
  });

  // GMB rating
  const targetRating = target.gmb?.gmb?.rating ?? null;
  const compRatings  = competitors.map((c) => c.gmb?.gmb?.rating).filter((r) => r != null);
  const avgCompRating = compRatings.length ? (compRatings.reduce((a, b) => a + b, 0) / compRatings.length).toFixed(1) : null;
  signals.push({
    signal:  "GMB Rating",
    target:  targetRating ? `${targetRating}★` : "No GMB",
    competitors: avgCompRating ? `avg ${avgCompRating}★` : "No data",
    gap: targetRating && avgCompRating && targetRating < avgCompRating ? "medium" : "none",
  });

  // Missing meta descriptions
  const targetMissingDesc = target.crawl?.summary?.pagesMissingMetaDesc || 0;
  const targetTotal       = target.crawl?.pageCount || 1;
  const targetDescPct     = Math.round((targetMissingDesc / targetTotal) * 100);
  const compDescPct       = avgCompetitorPct(competitors, (c) =>
    Math.round(((c.crawl?.summary?.pagesMissingMetaDesc || 0) / (c.crawl?.pageCount || 1)) * 100));
  signals.push({
    signal:  "Pages Missing Meta Description",
    target:  `${targetMissingDesc}/${targetTotal} pages (${targetDescPct}%)`,
    competitors: compDescPct != null ? `avg ${compDescPct}%` : "—",
    gap: targetDescPct > 30 ? "high" : targetDescPct > 10 ? "medium" : "none",
  });

  // Missing H1s
  const targetMissingH1 = target.crawl?.summary?.pagesMissingH1 || 0;
  const targetH1Pct     = Math.round((targetMissingH1 / targetTotal) * 100);
  const compH1Pct       = avgCompetitorPct(competitors, (c) =>
    Math.round(((c.crawl?.summary?.pagesMissingH1 || 0) / (c.crawl?.pageCount || 1)) * 100));
  signals.push({
    signal:  "Pages Missing H1",
    target:  `${targetMissingH1}/${targetTotal} pages (${targetH1Pct}%)`,
    competitors: compH1Pct != null ? `avg ${compH1Pct}%` : "—",
    gap: targetH1Pct > 20 ? "high" : "none",
  });

  // Alt text issues
  const targetAltIssues = target.crawl?.summary?.totalImgsWithoutAlt || 0;
  const compAltIssues   = avgCompetitorCount(competitors, (c) => c.summary?.totalImgsWithoutAlt || 0);
  signals.push({
    signal:  "Images Without Alt Text",
    target:  `${targetAltIssues} images`,
    competitors: compAltIssues != null ? `avg ${compAltIssues} images` : "—",
    gap: targetAltIssues > 5 ? "medium" : "none",
  });

  return signals;
}

// ── Route handler ─────────────────────────────────────────────────────────────
async function POST_handler(request) {
  try {
    const body = await request.json();
    const {
      targetDomain,
      competitors = [],
      keywords    = [],
      location    = "India",
    } = body;

    if (!targetDomain) {
      return NextResponse.json({ error: "targetDomain is required" }, { status: 400 });
    }

    const baseUrl = request.nextUrl.origin; // e.g. "https://drfizz.vercel.app"

    const allDomains = [
      targetDomain,
      ...competitors.slice(0, MAX_COMPETITORS - 1),
    ];

    // Run all audits in parallel (target + up to 4 competitors)
    const results = await Promise.all(
      allDomains.map((d) => auditOneDomain(d, keywords, location, baseUrl, { cookie: request.headers.get("cookie") }))
    );

    const [targetAudit, ...competitorAudits] = results;

    const comparison = compareAudit(targetAudit, competitorAudits);

    return NextResponse.json({
      target:      targetAudit,
      competitors: competitorAudits,
      comparison,
      auditedAt:   new Date().toISOString(),
    });
  } catch (err) {
    console.error("[competitor-audit] Error:", err);
    return NextResponse.json({ error: err?.message || "audit failed" }, { status: 500 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withLogin(withReportCost(POST_handler));