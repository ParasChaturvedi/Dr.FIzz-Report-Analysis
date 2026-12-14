// src/proxy.js — Next 16 request proxy (formerly middleware). QA F-09 re-test 2 (2026-12-14):
// the dev-only deck harness /report/preview must answer a real HTTP 404 in production. The layout's
// notFound() renders the 404 page but streams it with status 200, so the status is set here, before rendering.
// Outside production the request passes through and the harness works as before.
export function previewBlocked(env = process.env) {
  return env.NODE_ENV === "production";
}

export function proxy() {
  if (!previewBlocked()) return undefined; // pass through
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" } });
}

export const config = { matcher: ["/report/preview", "/report/preview/:path*"] };
