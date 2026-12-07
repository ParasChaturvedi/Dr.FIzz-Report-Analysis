import { NextResponse } from "next/server";
import { google } from "googleapis";
import { getOAuthClient } from "@/lib/googleOAuth";
import { setTokensCookie } from "@/lib/tokenStore";
import { saveGoogleTokens, autoConnectSite, connectUserSites } from "@/lib/plugin/googleSite";
import { sessionUser } from "@/lib/plugin/access";
import { getCollection } from "@/lib/cache/mongo";

export const runtime = "nodejs";
export const maxDuration = 60;

const STATE_COOKIE = "df_oauth_state";
const RETURN_TO_COOKIE = "df_oauth_returnTo";

function safeReturnTo(raw) {
  if (!raw) return "/settings/analytics#dashboard";
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.startsWith("/")) return decoded;
  } catch {}
  return "/settings/analytics#dashboard";
}

function addConnectedParam(pathWithQueryAndHash) {
  try {
    const [pathAndQuery, hash = ""] = pathWithQueryAndHash.split("#");
    const u = new URL(pathAndQuery, "https://local");
    u.searchParams.set("connected", "1");
    const newHash = hash || "dashboard";
    return `${u.pathname}${u.search}#${newHash}`;
  } catch {
    return "/settings/analytics?connected=1#dashboard";
  }
}

export async function GET(req) {
  const { searchParams } = new URL(req.url);

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  const err = searchParams.get("error");

  if (err) {
    let sf = null;
    try { sf = JSON.parse(req.cookies.get("df_site_google")?.value || "null"); } catch {}
    if (sf?.site_id && sf.state === state) {
      return NextResponse.redirect(`${process.env.APP_URL}/?mywebsite=${encodeURIComponent(sf.site_id)}&google_error=${encodeURIComponent("Google connection was cancelled.")}`);
    }
    return NextResponse.redirect(
      `${process.env.APP_URL}/settings/analytics?error=${encodeURIComponent(err)}#dashboard`
    );
  }

  if (!code) {
    return NextResponse.json({ error: "Missing code" }, { status: 400 });
  }

  const storedState = req.cookies.get(STATE_COOKIE)?.value;
  if (!storedState || !state || storedState !== state) {
    return NextResponse.json({ error: "Invalid state" }, { status: 400 });
  }

  const oauth2Client = getOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);

  let profile = null;
  try {
    const oauth2 = google.oauth2({ version: "v2", auth: oauth2Client });
    const me = await oauth2.userinfo.get();
    profile = me.data || null;
  } catch {}

  // "Connect Google" for one website (My Website): store the token on the site, not in a cookie.
  let siteFlow = null;
  try { siteFlow = JSON.parse(req.cookies.get("df_site_google")?.value || "null"); } catch {}
  if (siteFlow && siteFlow.state === state && siteFlow.site_id) {
    const saved = await saveGoogleTokens(siteFlow.site_id, tokens, profile?.email || null, siteFlow.by || null);
    // Pick the matching Search Console + GA4 properties when obvious and pull once.
    let auto = { gsc: null, ga4: null };
    if (saved.ok) {
      try {
        const site = await (await getCollection("plugin_sites")).findOne({ site_id: siteFlow.site_id });
        if (site) auto = await autoConnectSite(site);
      } catch {}
    }
    const q = saved.ok ? "google=connected" : `google_error=${encodeURIComponent(saved.error)}`;
    const r = NextResponse.redirect(`${process.env.APP_URL}/?mywebsite=${encodeURIComponent(siteFlow.site_id)}&${q}`);
    // The same Google sign-in also connects the main dashboard in this browser.
    if (saved.ok) {
      setTokensCookie(r, {
        refresh_token: tokens.refresh_token || null, access_token: tokens.access_token || null, expiry_date: tokens.expiry_date || null,
        scope: tokens.scope || null, token_type: tokens.token_type || null, google_email: profile?.email || null,
        ...(auto.gsc ? { gsc_site: auto.gsc } : {}), ...(auto.ga4 ? { ga4_property_id: auto.ga4 } : {}),
      });
    }
    for (const n of ["df_site_google", STATE_COOKIE]) r.cookies.set(n, "", { httpOnly: true, secure: process.env.APP_URL?.startsWith("https://"), sameSite: "lax", path: "/", maxAge: 0 });
    return r;
  }

  const payloadToStore = {
    refresh_token: tokens.refresh_token || null,
    access_token: tokens.access_token || null,
    expiry_date: tokens.expiry_date || null,
    scope: tokens.scope || null,
    token_type: tokens.token_type || null,
    google_email: profile?.email || null,
  };

  // Connecting on the dashboard also connects this user's linked websites
  // (My Website + weekly analysis) that have no Google connection yet.
  try {
    const user = await sessionUser(req);
    if (user?._id) await connectUserSites(user._id, tokens, profile?.email || null);
  } catch {}

  const returnToCookie = req.cookies.get(RETURN_TO_COOKIE)?.value || "";
  const returnTo = addConnectedParam(safeReturnTo(returnToCookie));

  const res = NextResponse.redirect(`${process.env.APP_URL}${returnTo}`);

  setTokensCookie(res, payloadToStore);

  res.cookies.set(STATE_COOKIE, "", {
    httpOnly: true,
    secure: process.env.APP_URL?.startsWith("https://"),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });

  res.cookies.set(RETURN_TO_COOKIE, "", {
    httpOnly: true,
    secure: process.env.APP_URL?.startsWith("https://"),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });

  return res;
}
