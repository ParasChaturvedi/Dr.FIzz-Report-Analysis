// src/app/api/seo/info-stats/route.js
// ─────────────────────────────────────────────────────────────────────────────
// Lightweight, 30-day-cached stats for the left Info panel: Domain Authority (Moz),
// Organic Traffic + Organic Keywords (DataForSEO domain overview). Same cache logic
// as the rest of the app — 1st time fetches live + stores in MongoDB, then every
// request within 30 days is served from MongoDB (no re-fetch). Fail-safe: any error
// returns infoPanel:null so the panel falls back to its placeholder.
// ─────────────────────────────────────────────────────────────────────────────
import { getOrFetch } from "@/lib/cache/mongo";
import { fetchDomainRankOverview, fetchDataForSeoBacklinkStats } from "@/lib/seo/dataforseo";
import { fetchMozMetrics } from "@/lib/seo/moz/client";
import { withReportCost } from "@/lib/cost/reportScope"; // REF-06: paid calls run in the user's report pull
import { withLogin } from "@/lib/auth/requireUser";

export const runtime = "nodejs";
export const maxDuration = 60;

const normDomain = (u) =>
  String(u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].toLowerCase().trim();

async function POST_handler(req) {
  let body = {};
  try { body = await req.json(); } catch { /* empty body */ }
  const domain = normDomain(body.url || body.domain);
  if (!domain) return Response.json({ infoPanel: null }, { status: 400 });

  try {
    const { data, cached } = await getOrFetch({
      domain,
      dataType: "info-stats",
      ttlDays: 30,
      source: "info-panel",
      fetchFn: async () => {
        // DA from Moz (accurate); traffic + keywords from DataForSEO. Both are also
        // independently cached by their own layers, so this is cheap on repeats.
        const [rank, moz] = await Promise.all([
          fetchDomainRankOverview(domain).catch(() => null),
          fetchMozMetrics(domain, { withList: false }).catch(() => null),
        ]);
        // 3.1 — use the EXACT authority chain the report uses (generate-analysis: moz.domainAuthority
        // ?? fetchDataForSeoBacklinkStats().rank), so the panel's DA and the report's DR are derived
        // the same way from the same providers and cannot disagree by construction. (Dropped the old
        // Moz-backlinks-summary middle step + the different fetchDataForSeoDomainRank endpoint, which
        // were a different scale than the report and caused the two surfaces to diverge.)
        let domainAuthority = Number.isFinite(moz?.domainAuthority) ? Math.round(moz.domainAuthority) : null;
        if (domainAuthority == null) {
          const dfsBl = await fetchDataForSeoBacklinkStats(domain).catch(() => null);
          if (Number.isFinite(dfsBl?.rank)) domainAuthority = Math.round(dfsBl.rank);
        }
        const organicTraffic = Number.isFinite(rank?.organicTraffic) ? Math.round(rank.organicTraffic) : null;
        const organicKeyword = Number.isFinite(rank?.organicKeywords) ? Math.round(rank.organicKeywords) : null;
        // Derive the badge from the real DA / organic-traffic signals (was hardcoded "Good").
        const da = Number.isFinite(domainAuthority) ? domainAuthority : null;
        const traffic = Number.isFinite(organicTraffic) ? organicTraffic : null;
        let badge;
        if ((da != null && da >= 40) || (traffic != null && traffic >= 5000)) {
          badge = { label: "Good", tone: "success" };
        } else if ((da != null && da >= 20) || (traffic != null && traffic >= 500)) {
          badge = { label: "Fair", tone: "warning" };
        } else {
          badge = { label: "Needs work", tone: "danger" };
        }
        return { domainAuthority, organicTraffic, organicKeyword, badge };
      },
    });
    return Response.json({ infoPanel: data, cached: Boolean(cached) });
  } catch (e) {
    return Response.json({ infoPanel: null, error: String(e?.message || e).slice(0, 160) }, { status: 200 });
  }
}

// REF-06: every paid call of this route is written to the cost ledger under the user's report pull.
export const POST = withLogin(withReportCost(POST_handler));