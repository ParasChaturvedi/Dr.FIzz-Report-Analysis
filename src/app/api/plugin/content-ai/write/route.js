// POST /api/plugin/content-ai/write   (signed by the plugin)
// Body: { mode: "write"|"improve", keyword, heading?, text?, tone?, by? }. Claude through the app only: inside the
// monthly Claude limit (503 AI_PAUSED when reached) and charged content_ai_write credits (released on any failure).
import { paidPluginCall } from "@/lib/credits/plugin";
import { write } from "@/lib/plugin/contentAi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  return paidPluginCall(req, "content_ai_write", async (site, b) => {
    const r = await write({ site, mode: b.mode, keyword: b.keyword, heading: b.heading, text: b.text, tone: b.tone });
    return r.error ? { error: r.error, status: /^(Choose|Select|Add)/.test(r.error) ? 400 : 502 } : { data: r };
  });
}
