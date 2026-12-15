// POST /api/plugin/trends   (signed by the plugin)
// Body: { keywords: string[] (1 to 5), location_name?, time_range?: past_30_days|past_90_days|past_12_months|past_5_years, by? }
// Real DataForSEO Google Trends data, cached 24 hours: a cache hit is free (credits_used 0), a miss is charged
// "trends" credits (released when Google Trends has no data). 200 { ok, keywords, points:[{date, values}], cached }.
import { paidPluginCall } from "@/lib/credits/plugin";
import { googleTrends } from "@/lib/seo/trends";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  return paidPluginCall(req, "trends", async (site, b, { charge, refuse }) => {
    const g = await googleTrends({ keywords: b.keywords, location_name: b.location_name || null, time_range: b.time_range });
    if (g.error) return { error: g.error, status: 400 };
    if (g.cached) return { data: { ...g.data, cached: true, fetched_at: g.fetched_at } };
    const h = await charge();
    if (!h.ok) return refuse(h);
    const r = await g.fetch();
    return r.data ? { data: { ...r.data, cached: false } } : { error: r.error, status: 404 };
  }, { lazy: true });
}
