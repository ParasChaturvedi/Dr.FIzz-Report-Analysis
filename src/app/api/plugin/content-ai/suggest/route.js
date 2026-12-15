// POST /api/plugin/content-ai/suggest   (signed by the plugin; contract in src/app/api/plugin/credits/route.js)
// Body: { keyword, location_name?, language_code?, by? }. Charged content_ai_suggest credits; released when no data comes back.
import { paidPluginCall } from "@/lib/credits/plugin";
import { suggest } from "@/lib/plugin/contentAi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  return paidPluginCall(req, "content_ai_suggest", async (site, b) => {
    const r = await suggest({ site, keyword: b.keyword, location_name: b.location_name || undefined, language_code: b.language_code || undefined });
    return r.error ? { error: r.error, status: r.error.startsWith("Add") ? 400 : 502 } : { data: r };
  });
}
