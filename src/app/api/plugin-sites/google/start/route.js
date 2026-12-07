// GET /api/plugin-sites/google/start?site_id=…  (logged-in user who can see the site)
// Sends the user to Google to connect Search Console + GA4 for this website.
// Google returns to the app's existing callback (/api/auth/google/callback),
// which sees the df_site_google cookie and stores the token on the website.
import { NextResponse } from "next/server";
import crypto from "crypto";
import { getOAuthClient } from "@/lib/googleOAuth";
import { getVisibleSite, sessionUser, siteLiveness } from "@/lib/plugin/access";
import { keyState } from "@/lib/plugin/apiKeys";
import { GOOGLE_SCOPES } from "@/lib/plugin/googleSite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req) {
  const back = (msg) => NextResponse.redirect(new URL(`/?mywebsite=${encodeURIComponent(siteId || "")}&google_error=${encodeURIComponent(msg)}`, req.url));
  const siteId = new URL(req.url).searchParams.get("site_id") || "";
  const user = await sessionUser(req);
  if (!user) return back("Please log in first.");
  const found = await getVisibleSite(user, siteId);
  if (!found) return back("Website not found.");
  if (keyState(found.key) !== "active") return back("Access for this website has ended.");
  if (!siteLiveness(found.site).live) return back("The plugin on this website is not connected.");

  const state = crypto.randomBytes(24).toString("hex");
  const url = getOAuthClient().generateAuthUrl({ access_type: "offline", prompt: "consent", scope: GOOGLE_SCOPES, state, include_granted_scopes: true });
  const res = NextResponse.redirect(url);
  const opts = { httpOnly: true, secure: process.env.APP_URL?.startsWith("https://"), sameSite: "lax", path: "/", maxAge: 600 };
  res.cookies.set("df_oauth_state", state, opts);
  res.cookies.set("df_site_google", JSON.stringify({ state, site_id: found.site.site_id, by: String(user.email || "").toLowerCase() }), opts);
  return res;
}
