// src/app/api/onboarding/bootstrap/route.js
import { NextResponse } from "next/server";
import { getSiteProfile, getKeywordsFromProfile, getCompetitorsFromProfile } from "@/lib/claude/pipeline";
import { normalizeHost } from "@/lib/perplexity/utils";
import { cacheGet, cacheSet } from "@/lib/perplexity/cache";
import { isClaudeCapError } from "@/lib/cost/claudeCap";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull

export const runtime     = "nodejs";
import { withCredits } from "@/lib/credits/index";
export const maxDuration = 120; // Vercel: Claude bootstrap can take ~60-90s

function makeKey(domain, industry, location) {
  return [domain || "", industry || "", location || ""]
    .map((x) => String(x || "").trim().toLowerCase())
    .join("|");
}

async function POST_handler(req) {
  try {
    const body = await req.json().catch(() => ({}));
    const domain = normalizeHost(body.domain || body.site || body.url || "");
    const industry = String(body.industry || "").trim();
    const location = String(body.location || "").trim();
    const language = String(body.language || "").trim();

    if (!domain) return NextResponse.json({ error: "Missing domain" }, { status: 400 });

    const cacheKey = makeKey(domain, industry, location);
    const cached = cacheGet(`bootstrap:${cacheKey}`);
    if (cached) return NextResponse.json(cached);

    const { profile, signals } = await getSiteProfile({ input: domain, industry, location, cacheKey });
    const keywords = await getKeywordsFromProfile({ profile, signals, location, cacheKey });
    const competitors = await getCompetitorsFromProfile({
      profile,
      signals,
      seedKeywords: keywords.keywords || [],
      cacheKey,
    });

    const payload = {
      cacheKey,
      domain,
      industry,
      location,
      language,
      profile,
      keywords,
      competitors,
      generatedAt: new Date().toISOString(),
    };

    cacheSet(`bootstrap:${cacheKey}`, payload);
    return NextResponse.json(payload);
  } catch (e) {
    // Monthly Claude limit reached: say so plainly (the UI shows this message), never a made up answer.
    if (isClaudeCapError(e)) return NextResponse.json({ ok: false, error: e.message, ai_paused: true }, { status: 503 });
    // Perplexity / upstream fetches may be aborted in dev (Fast Refresh / server restart) or by timeouts.
    // Treat AbortError as a retriable timeout instead of an internal server error.
    const msg = String(e?.message || "");
    const name = String(e?.name || "");

    if (name === "AbortError" || /aborted/i.test(msg)) {
      console.warn("[onboarding/bootstrap] upstream request aborted:", e);
      return NextResponse.json(
        { error: "Upstream request timed out. Please retry." },
        { status: 504 }
      );
    }

    console.error("[onboarding/bootstrap] failed:", e);
    // Don't expose internal env var names to the client
    const clientMsg = /ANTHROPIC_API_KEY|configuration error/i.test(msg)
      ? "AI service is not configured. Please contact support."
      : msg || "Bootstrap error";
    return NextResponse.json({ error: clientMsg }, { status: 500 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withReportCost(withCredits("onboarding_bootstrap", POST_handler));
