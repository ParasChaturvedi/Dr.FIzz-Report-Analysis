// POST /api/plugin/credits   (signed by the plugin) the website owner's credit balance and the credits each paid
// action uses, for the balance chip and the "Uses N credits" labels. Never dollar amounts.
//
// CONTRACT for the plugin (Content AI, Trends, refresh):
//   Every call is signed like other /api/plugin/* calls (X-DF-Site, X-DF-Timestamp, X-DF-Nonce, X-DF-Signature over
//   the raw JSON body). All paid endpoints are POST with a JSON body (so the parameters are signed).
//   POST /api/plugin/credits                 {}  → 200 { ok, enforcing, balance:{available, allowance_left, topup_left, held, month}|null,
//                                                   prices:[{action,label,unit,credits|null,available}], out_message, not_set_message }
//   POST /api/plugin/content-ai/research     { keyword, location_name?, language_code? }
//        → 200 { ok, keyword, location_name, keywords:[{keyword, volume, cpc, difficulty, intent}], credits_used, credits:{available} }
//   POST /api/plugin/content-ai/suggest      { keyword, location_name?, language_code? }
//        → 200 { ok, keyword, questions[], related_searches[], top_results:[{title,url,rank}], links:[{url,title}], credits_used, credits }
//   POST /api/plugin/content-ai/write        { mode:"write"|"improve", keyword, heading?, text?, tone? }
//        → 200 { ok, text, credits_used, credits }   503 { code:"AI_PAUSED" } when the internal Claude limit is reached
//   POST /api/plugin/trends                  { keywords:[1..5], location_name?, time_range? }
//        → 200 { ok, keywords[], points:[{date, values:{kw: 0..100|null}}], cached, credits_used, credits }  (cache hit: credits_used 0)
//        → 404 { ok:false, error } no Google Trends data (honest empty state; credits given back)
//   POST /api/plugin/refresh                 unchanged, plus 402 { error: "Out of credits. Ask your DoctorFizz admin for more." }
//   Credit refusals on every paid endpoint:  402 { ok:false, code:"OUT_OF_CREDITS"|"PRICE_NOT_SET", error, credits_needed, credits }
//        error is the text to show as is ("Out of credits. Ask your DoctorFizz admin for more." / "Not available yet").
//   503 { code:"CREDITS_UNCHECKED" } try again later. 400 { error } bad input. 401/403 signature refused (same as other calls).
import { authErrorBody, verifySignedRequest } from "@/lib/plugin/sites";
import { costUserForSite } from "@/lib/refresh/allowance";
import { clientCredits, col } from "@/lib/credits/index";
import { pj } from "@/lib/credits/plugin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return pj(authErrorBody(v), v.status);
  const u = await costUserForSite(col, v.site).catch(() => null);
  return pj({ ok: true, ...(await clientCredits(u?.id || null)) });
}
