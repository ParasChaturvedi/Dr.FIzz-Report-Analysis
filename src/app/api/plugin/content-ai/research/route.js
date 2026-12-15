// POST /api/plugin/content-ai/research   (signed by the plugin; contract in src/app/api/plugin/credits/route.js)
// Body: { keyword, location_name?, language_code?, by? }. Real DataForSEO keyword data, cached 7 days per keyword,
// location and language: a cache hit is free (credits_used 0), a miss is charged content_ai_research credits
// (released when no data comes back).
import { getCollection } from "@/lib/cache/mongo";
import { paidPluginCall } from "@/lib/credits/plugin";
import { cleanKeyword, research } from "@/lib/plugin/contentAi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const CACHE = "ve_content_ai_cache";
const TTL_MS = 7 * 24 * 3600 * 1000;

export async function POST(req) {
  return paidPluginCall(req, "content_ai_research", async (site, b, { charge, refuse }) => {
    const kw = cleanKeyword(b.keyword).toLowerCase();
    if (!kw) return { error: "Add a focus keyword.", status: 400 };
    const loc = b.location_name || "United States", lang = b.language_code || "en";
    const key = `research::${kw}::${loc}::${lang}`;
    const c = await getCollection(CACHE);
    const hit = c ? await c.findOne({ key, fetched_at: { $gte: new Date(Date.now() - TTL_MS) } }, { sort: { fetched_at: -1 } }) : null;
    if (hit) return { data: { ...hit.data, cached: true, fetched_at: hit.fetched_at } };
    const h = await charge();
    if (!h.ok) return refuse(h);
    const r = await research({ site, keyword: kw, location_name: loc, language_code: lang });
    if (r.error) return { error: r.error, status: 502 };
    if (c && r.keywords?.length) await c.insertOne({ key, data: r, fetched_at: new Date() });
    return { data: { ...r, cached: false } };
  }, { lazy: true });
}
