// Shared layout for the public legal pages (privacy policy, terms of service).
export default function LegalPage({ title, updated, children }) {
  return (
    <main style={{ minHeight: "100vh", background: "#FFFBF5", color: "#1F2937", fontFamily: "inherit" }}>
      <div style={{ height: 4, background: "linear-gradient(90deg,#C35328,#FFA615)" }} />
      <article style={{ maxWidth: 760, margin: "0 auto", padding: "48px 24px 80px", lineHeight: 1.65, fontSize: 16 }}>
        <a href="https://app.doctorfizz.com" style={{ fontWeight: 800, letterSpacing: 1, color: "#111827", textDecoration: "none" }}>DOCTORFIZZ</a>
        <h1 style={{ fontSize: 34, lineHeight: 1.2, margin: "28px 0 6px" }}>{title}</h1>
        <p style={{ color: "#6B7280", marginTop: 0 }}>Last updated: {updated}</p>
        <div className="legal-body">{children}</div>
        <p style={{ marginTop: 48, color: "#6B7280", fontSize: 14 }}>
          <a href="/privacy" style={{ color: "#C35328" }}>Privacy policy</a> · <a href="/terms" style={{ color: "#C35328" }}>Terms of service</a>
        </p>
      </article>
    </main>
  );
}
