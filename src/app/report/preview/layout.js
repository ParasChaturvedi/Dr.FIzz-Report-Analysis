// src/app/report/preview/layout.js — the deck preview harness is DEV-ONLY (QA F-09, 2026-12-14).
// In a production build every /report/preview request is a 404; the fixture never ships to visitors.
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

function previewAllowed(env = process.env) {
  return env.NODE_ENV !== "production";
}

export default function PreviewLayout({ children }) {
  if (!previewAllowed()) notFound();
  return children;
}
