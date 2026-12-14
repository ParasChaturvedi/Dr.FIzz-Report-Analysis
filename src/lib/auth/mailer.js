// src/lib/auth/mailer.js
// Optional account notices (login email changed, set-password link).
// DoctorFizz has no mail sender wired yet, so this stays OFF until both
// RESEND_API_KEY and AUTH_MAIL_FROM are set in the environment (the same hook
// the forgot-password route reserves). When it is off nothing is sent, the
// caller gets { sent: false, reason: "not_configured" } and the admin console
// says so. Never throws.

export function mailConfigured() {
  return !!(String(process.env.RESEND_API_KEY || "").trim() && String(process.env.AUTH_MAIL_FROM || "").trim());
}

// { sent: true } | { sent: false, reason: "not_configured" | "failed" }
export async function sendMail({ to, subject, text }) {
  if (!mailConfigured()) return { sent: false, reason: "not_configured" };
  const list = (Array.isArray(to) ? to : [to]).map((x) => String(x || "").trim()).filter(Boolean);
  if (!list.length) return { sent: false, reason: "failed" };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: process.env.AUTH_MAIL_FROM, to: list, subject: String(subject || "").slice(0, 200), text: String(text || "") }),
      signal: AbortSignal.timeout(10000),
    });
    return r.ok ? { sent: true } : { sent: false, reason: "failed" };
  } catch {
    return { sent: false, reason: "failed" };
  }
}
