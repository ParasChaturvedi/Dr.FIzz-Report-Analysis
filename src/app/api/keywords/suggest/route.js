import { NextResponse } from "next/server";
import { getSiteProfile, getKeywordsFromProfile } from "@/lib/claude/pipeline";
import { normalizeHost } from "@/lib/perplexity/utils";
import { isClaudeCapError } from "@/lib/cost/claudeCap";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull

export const runtime = "nodejs";
import { withCredits } from "@/lib/credits/index";

function buildLocation({ location, city, state, country }) {
  const direct = String(location || "").trim();
  if (direct) return direct;
  return [city, state, country].map((x) => String(x || "").trim()).filter(Boolean).join(", ");
}

function makeKey(domain, industry, location) {
  return [domain || "", industry || "", location || ""]
    .map((x) => String(x || "").trim().toLowerCase())
    .join("|");
}

async function POST_handler(req) {
  try {
    const body = await req.json().catch(() => ({}));

    const domain = normalizeHost(body?.domain || body?.site || body?.url || "");
    if (!domain) return NextResponse.json({ error: "Missing domain" }, { status: 400 });

    const industry = String(body?.industry || "").trim();
    const location = buildLocation({
      location: body?.location,
      city: body?.city,
      state: body?.state,
      country: body?.country,
    });

    const cacheKey = makeKey(domain, industry, location);

    const { profile, signals } = await getSiteProfile({
      input: domain,
      industry,
      location,
      cacheKey,
    });

    const kw = await getKeywordsFromProfile({
      profile,
      signals,
      location,
      cacheKey,
    });

    return NextResponse.json(
      {
        domain: profile.domain,
        keywords: kw.keywords || [],
        clusters: kw.clusters || [],
        profile: {
          businessType: profile.businessType,
          industry: profile.industry,
          primaryOffering: profile.primaryOffering,
          geoFocus: profile.geoFocus,
        },
      },
      { status: 200 }
    );
  } catch (e) {
    // Monthly Claude limit reached: say so plainly (the UI shows this message), never a made up answer.
    if (isClaudeCapError(e)) return NextResponse.json({ ok: false, error: e.message, ai_paused: true }, { status: 503 });
    return NextResponse.json({ error: e?.message || "Keyword suggest failed" }, { status: 500 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withReportCost(withCredits("keywords_suggest", POST_handler));
