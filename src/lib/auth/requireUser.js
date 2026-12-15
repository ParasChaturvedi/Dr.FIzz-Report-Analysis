// src/lib/auth/requireUser.js
// Server side session checks for routes. requireUser → { user, sessionId } or { error: Response 401 }.
// requireAdmin → admin (role admin or key admin) or { error: 401/403 }. optionalUser → user or null.
import { NextResponse } from "next/server";
import { getSessionUser, readSessionCookie } from "@/lib/auth/session";
import { rankOf } from "@/lib/auth/adminUsers";

const noStore = { "cache-control": "no-store" };

export async function optionalUser(req) {
  const sid = readSessionCookie(req);
  const found = sid ? await getSessionUser(sid) : null;
  return found ? { user: found.user, sessionId: sid } : null;
}

export async function requireUser(req) {
  const f = await optionalUser(req);
  if (!f) return { error: NextResponse.json({ error: "Please log in first." }, { status: 401, headers: noStore }) };
  return f;
}

export async function requireAdmin(req) {
  const f = await requireUser(req);
  if (f.error) return f;
  if (rankOf(f.user) < 1) return { error: NextResponse.json({ error: "Admins only." }, { status: 403, headers: noStore }) };
  return f;
}

// Wrap a route handler so it answers 401 without a session. Used on every route that spends paid data or Claude
// tokens, or returns a project's data, so a logged out caller never reaches the handler.
export function withLogin(handler) {
  return async function loggedIn(req, ctx) {
    const f = await optionalUser(req).catch(() => null);
    if (!f?.user) return NextResponse.json({ ok: false, error: "Please log in first." }, { status: 401, headers: noStore });
    return handler(req, ctx);
  };
}
