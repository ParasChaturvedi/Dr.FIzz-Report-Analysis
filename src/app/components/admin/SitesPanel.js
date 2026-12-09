// src/app/components/admin/SitesPanel.js
// "My websites": a user adds their website, DoctorFizz checks whether the
// WordPress plugin is connected there, and the user proves the site is theirs
// with the 6 digit code shown in WordPress (new every 30 s). Linked websites
// show everything the plugin sent plus the five Visibility Engine stages.
// The key admin sees every connected website here.
// Real data only: an empty section says why it is empty.
"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const FONT = "var(--font-inter), ui-sans-serif, system-ui, -apple-system, sans-serif";
const RUST = "#C35328";
const inputStyle = { fontSize: 14, border: "1px solid #E5E7EB", borderRadius: 10, padding: "9px 12px", background: "#fff", color: "#111" };
const btn = (primary) => ({ background: primary ? RUST : "#fff", color: primary ? "#fff" : "#111", border: primary ? "none" : "1px solid #E5E7EB", borderRadius: 10, padding: "9px 16px", fontSize: 13.5, fontWeight: 600 });
const PLUGIN_ZIP = "/downloads/doctorfizz-visibility.zip";
const ENGINE_NAMES = { chatgpt: "ChatGPT", gemini: "Gemini", claude: "Claude", perplexity: "Perplexity", copilot: "Copilot", google_aio: "Google AI Overviews", google_ai_mode: "Google AI Mode" };
const SOURCE_NAMES = { wordpress: "WordPress page sync", gsc: "Google Search Console", ga4: "GA4", bing: "Bing Webmaster Tools", dataforseo: "DataForSEO (keywords, SERP)", crawl: "DoctorFizz site crawl" };

// Evidence values can be lists or objects (target recs); show them as plain text.
function evVal(v) {
  if (Array.isArray(v)) return v.slice(0, 8).map((x) => (x && typeof x === "object" ? x.keyword || x.prompt || x.url || JSON.stringify(x) : String(x))).join("; ") + (v.length > 8 ? ` and ${v.length - 8} more` : "");
  if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${k} ${x && typeof x === "object" ? JSON.stringify(x) : x}`).join(", ");
  return String(v);
}

// Query, prompt and winning source of a rec (spec 5.10). Top level fields
// first; older recs kept them under evidence. All optional.
function recRefs(r) {
  const pid = r?.prompt_id != null ? String(r.prompt_id) : null;
  return {
    query: r?.query ?? r?.evidence?.query ?? null,
    prompt: r?.prompt ?? r?.evidence?.prompt ?? (pid ? `prompt id ${pid} (not in the current set)` : null),
    source: r?.competitor_source ?? r?.evidence?.competitor_source ?? null,
  };
}
const isUrl = (v) => /^https?:\/\//i.test(String(v || ""));

// Written summary from the engine (Claude narrative layer). Narrative only, never numbers.
function NarrativeCard({ n, title = "Written summary" }) {
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontWeight: 700, fontSize: 14, color: "#111" }}>{title}</div>
      <div style={{ fontSize: 13.5, color: "#374151", marginTop: 6, whiteSpace: "pre-wrap", maxWidth: "80ch" }}>{n.text}</div>
      <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 6 }}>Written {when(n.created_at)}{n.week_start ? ` from the report of the week of ${date(n.week_start)}` : ""}{n.ruleset_version ? `, ruleset ${n.ruleset_version}` : ""}. {n.is_latest_week === false ? "The numbers it describes are that week's, not the latest week's. " : ""}{n.paid?.label ? `Written once a month. ${n.paid.label} ` : ""}Numbers come from the measurements, not from this text.</div>
    </div>
  );
}

// Checklist CSV of open recommendations (for edits made by hand or on non-WordPress
// sites), built on the server: UTF-8 with BOM so Excel reads it correctly.
async function downloadChecklist(siteId) {
  const r = await fetch(`/api/plugin-sites/checklist?site_id=${encodeURIComponent(siteId)}`, { cache: "no-store" });
  if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || "Could not build the checklist."); }
  const blob = await r.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (r.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || "doctorfizz-checklist.csv";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function when(d) {
  if (!d) return "never";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)} days ago`;
  return date(d);
}
function date(d) { try { return new Date(d).toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" }); } catch { return ""; } }
// Paid data (DataForSEO, Claude) is fetched once a month and cached: "Data from December 2026, refreshes on the 1st."
const paidLine = (p) => (p?.label ? p.label : "");

function Pill({ tone = "idle", children }) {
  const c = { ok: ["#DCFCE7", "#166534"], warn: ["#FEF3C7", "#92400E"], bad: ["#FEE2E2", "#B91C1C"], idle: ["#F3F4F6", "#4B5563"] }[tone];
  return <span className="rounded-full px-2.5 py-0.5 whitespace-nowrap" style={{ fontSize: 11.5, fontWeight: 600, background: c[0], color: c[1] }}>{children}</span>;
}
function Empty({ title, why }) {
  return (
    <div className="rounded-xl px-4 py-4" style={{ border: "1px dashed #E5DCCD", background: "#FFFCF7" }}>
      <div style={{ fontWeight: 600, fontSize: 14, color: "#111" }}>{title}</div>
      <div style={{ fontSize: 13, color: "#6B7280", marginTop: 4, maxWidth: "75ch" }}>{why}</div>
    </div>
  );
}
function Table({ head, rows }) {
  return (
    <div className="overflow-x-auto rounded-xl" style={{ border: "1px solid #ECECEF", background: "#fff" }}>
      <table className="w-full" style={{ fontSize: 13, borderCollapse: "collapse", minWidth: Math.max(640, head.length * 130) }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left", background: "#FAFAFB" }}>{head.map((h) => <th key={h} className="px-3 py-2 font-medium whitespace-nowrap">{h}</th>)}</tr></thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}
// Search Console split by country (top 30) and by day, same window as the cuts.
function DayBars({ days, field, color }) {
  const max = Math.max(0, ...days.map((x) => x[field] || 0));
  return (
    <div className="flex items-end gap-px" style={{ height: 36 }} aria-hidden="true">
      {days.map((x) => <div key={x.date} title={`${x.date}: ${x[field]} ${field}`} style={{ flex: 1, minWidth: 2, height: max ? `${Math.max(2, Math.round(((x[field] || 0) / max) * 36))}px` : "2px", background: max ? color : "#E5E7EB", borderRadius: 1 }} />)}
    </div>
  );
}
function GscSplits({ gsc }) {
  const days = gsc.by_date || [];
  const countries = gsc.by_country || [];
  if (!gsc.by_date && !gsc.by_country && !gsc.by_date_error && !gsc.by_country_error) return null;
  return (
    <div className="mt-3 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
      <div className="rounded-xl p-3" style={{ border: "1px solid #ECECEF" }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "#111", marginBottom: 6 }}>By day</div>
        {gsc.by_date_error ? <div style={{ fontSize: 12.5, color: "#9A3412" }}>{gsc.by_date_error}</div>
          : !days.length ? <div style={{ fontSize: 12.5, color: "#6B7280" }}>Search Console returned no daily rows for this window.</div> : <>
            <div style={{ fontSize: 12, color: "#6B7280" }}>Clicks, {days[0].date} to {days[days.length - 1].date} (peak {Math.max(...days.map((x) => x.clicks))})</div>
            <DayBars days={days} field="clicks" color={RUST} />
            <div style={{ fontSize: 12, color: "#6B7280", marginTop: 6 }}>Impressions (peak {Math.max(...days.map((x) => x.impressions))})</div>
            <DayBars days={days} field="impressions" color="#9CA3AF" />
          </>}
      </div>
      <div className="rounded-xl p-3" style={{ border: "1px solid #ECECEF" }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "#111", marginBottom: 6 }}>Top countries</div>
        {gsc.by_country_error ? <div style={{ fontSize: 12.5, color: "#9A3412" }}>{gsc.by_country_error}</div>
          : !countries.length ? <div style={{ fontSize: 12.5, color: "#6B7280" }}>Search Console returned no country rows for this window.</div> : (
            <div style={{ maxHeight: 220, overflowY: "auto" }}>
              <table className="w-full" style={{ fontSize: 12.5, borderCollapse: "collapse" }}>
                <thead><tr style={{ color: "#6B7280", textAlign: "left" }}><th className="py-1 font-medium">Country</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Impressions</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Clicks</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Position</th></tr></thead>
                <tbody>{countries.map((c) => (
                  <tr key={c.country} style={{ borderTop: "1px solid #F1F1F4" }}>
                    <td className="py-1">{String(c.country || "").toUpperCase()}</td><td className="py-1" style={{ textAlign: "right" }}>{c.impressions}</td>
                    <td className="py-1" style={{ textAlign: "right" }}>{c.clicks}</td><td className="py-1" style={{ textAlign: "right" }}>{c.position ?? ""}</td>
                  </tr>))}</tbody>
              </table>
            </div>)}
      </div>
    </div>
  );
}
// Lengths only for resolved text; templates and unreadable stores are labelled.
function SeoCell({ it, v, templated }) {
  const muted = { color: "#9CA3AF" };
  if (it.seo_read === false) return <span style={muted}>not readable from the SEO plugin</span>;
  if (!v) return <span style={muted}>not set ({!it.seo_plugin || it.seo_plugin === "none" ? "WordPress" : "SEO plugin"} default used)</span>;
  if (templated) return <>{v} <span style={muted}>(template, length not measured)</span></>;
  return <>{v} <span style={muted}>({v.length})</span></>;
}
const td = "px-3 py-2 align-top";
const H = ({ children }) => <div style={{ fontWeight: 700, fontSize: 15, color: "#111", margin: "20px 0 8px" }}>{children}</div>;

/* ---------------- add a website ---------------- */
function AddWebsite({ onLinked, inGate = false }) {
  const [website, setWebsite] = useState("");
  const [check, setCheck] = useState(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const act = async (payload) => {
    const r = await fetch("/api/plugin-sites/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Request failed.");
    return d;
  };
  const doCheck = async (e) => {
    e?.preventDefault();
    setBusy(true); setError(""); setCheck(null); setCode("");
    try {
      const d = await act({ action: "check", website });
      if (d.state === "linked_you") { onLinked(d.site_id); setWebsite(""); } else setCheck(d);
    } catch (err) { setError(err.message); }
    setBusy(false);
  };
  const doLink = async (e) => {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const d = await act({ action: "link", website, code });
      setCheck(null); setWebsite(""); setCode("");
      onLinked(d.site_id);
    } catch (err) { setError(err.message); }
    setBusy(false);
  };
  // Not on WordPress (spec decision 8): add the site by URL, then verify it with a meta tag, file or DNS TXT record.
  const doAddUrl = async () => {
    if (!website.trim()) { setError("Enter your website address first."); return; }
    setBusy(true); setError("");
    try {
      const d = await act({ action: "add_url", website });
      setCheck(null); setWebsite("");
      onLinked(d.site_id);
    } catch (err) { setError(err.message); }
    setBusy(false);
  };
  const install = () => {
    const a = document.createElement("a");
    a.href = PLUGIN_ZIP; a.download = "doctorfizz-visibility.zip";
    document.body.appendChild(a); a.click(); a.remove();
    window.open(`https://${check.host}/wp-admin/plugin-install.php?tab=upload`, "_blank", "noopener,noreferrer");
  };

  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <form onSubmit={doCheck} className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1" style={{ flex: "1 1 260px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
          What is your website?
          <input required maxLength={300} value={website} onChange={(e) => { setWebsite(e.target.value); setCheck(null); }} placeholder="example.com" style={inputStyle} />
        </label>
        <button type="submit" disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy && !check ? "Checking…" : "Check website"}</button>
      </form>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 8 }}>
        Not on WordPress?{" "}
        <button type="button" onClick={doAddUrl} disabled={busy} style={{ color: RUST, fontWeight: 600, textDecoration: "underline", background: "none", border: "none", padding: 0, fontSize: 12.5 }}>Add a site by URL</button>
        {" "}and verify it with a meta tag, a file or a DNS record. Recommendations come as a checklist you apply by hand.
      </div>
      {error && <div className="rounded-lg px-3 py-2 mt-3" style={{ background: "#FEF2F2", color: "#B91C1C", fontSize: 13 }}>{error}</div>}

      {check?.state === "not_connected" && (
        <div className="mt-4">
          <div style={{ fontSize: 13.5, color: "#111" }}>{check.message}</div>
          {!inGate && <ol style={{ fontSize: 13, color: "#4B5563", margin: "10px 0 12px 18px", listStyle: "decimal" }}>
            <li>Click Install plugin: the plugin file downloads and your WordPress upload page opens.</li>
            <li>Choose the downloaded file, click Install Now, then Activate.</li>
            <li>Open DoctorFizz in the WordPress menu and paste your API key.</li>
            <li>Come back here and check the website again.</li>
          </ol>}
          <div className="flex gap-2 flex-wrap" style={{ marginTop: inGate ? 10 : 0 }}>
            <button type="button" onClick={install} style={btn(true)}>Install plugin</button>
            <button type="button" onClick={doCheck} style={btn(false)}>I have connected it, check again</button>
          </div>
        </div>
      )}

      {check?.state === "code_needed" && (
        <form onSubmit={doLink} className="mt-4">
          <div style={{ fontSize: 13.5, color: "#111" }}>The plugin is connected on <b>{check.host}</b>. Prove it is yours: {check.message.replace(/^Open/, "open")}</div>
          <div className="flex flex-wrap items-end gap-3 mt-3">
            <label className="flex flex-col gap-1" style={{ fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
              Account link code
              <input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)}
                placeholder="123 456" style={{ ...inputStyle, width: 150, fontFamily: "ui-monospace, monospace", fontSize: 18, letterSpacing: "0.15em" }} />
            </label>
            <button type="submit" disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy ? "Linking…" : "Link website"}</button>
            <a href={`https://${check.host}/wp-admin/admin.php?page=doctorfizz`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: RUST, fontWeight: 600 }}>Open WordPress</a>
          </div>
        </form>
      )}

      {check && !["not_connected", "code_needed"].includes(check.state) && (
        <div className="rounded-lg px-3 py-2 mt-3" style={{ background: "#FFF7ED", color: "#9A3412", fontSize: 13 }}>{check.message}</div>
      )}
    </div>
  );
}

/* ---------------- verify a website added by URL ---------------- */
const VERIFY_METHOD = { meta: "Meta tag", file: "File", dns: "DNS TXT record" };

function CopyBox({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* select by hand */ } };
  return (
    <div className="mt-2">
      {label && <div style={{ fontSize: 12, color: "#6B7280", marginBottom: 3 }}>{label}</div>}
      <div className="flex gap-2 items-start">
        <code style={{ flex: 1, minWidth: 0, fontSize: 12.5, background: "#F7F7F9", border: "1px solid #ECECEF", borderRadius: 8, padding: "7px 10px", wordBreak: "break-all", color: "#111" }}>{value}</code>
        <button type="button" onClick={copy} style={{ ...btn(false), padding: "6px 10px", fontSize: 12.5 }}>{copied ? "Copied" : "Copy"}</button>
      </div>
    </div>
  );
}

function VerifyPanel({ res, siteId, onVerified, onRemove }) {
  const v = res.verification || {};
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checks, setChecks] = useState(v.last_verify?.checks || null);
  const verify = async () => {
    setBusy(true); setError("");
    try {
      const r = await fetch("/api/plugin-sites/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "verify", site_id: siteId }) });
      const d = await r.json().catch(() => ({}));
      if (d.checks) setChecks(d.checks);
      if (!r.ok) throw new Error(d.error || "Request failed.");
      onVerified();
    } catch (e) { setError(e.message); }
    setBusy(false);
  };
  const step = (n, title, body) => (
    <li className="flex gap-3 mt-4">
      <span className="grid place-items-center shrink-0" style={{ width: 26, height: 26, borderRadius: 999, background: "#FFF4E5", color: RUST, fontWeight: 700, fontSize: 13 }}>{n}</span>
      <div className="min-w-0 flex-1"><div style={{ fontWeight: 600, fontSize: 14, color: "#111" }}>{title}</div>{body}</div>
    </li>
  );
  return (
    <div className="rounded-xl p-5" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontWeight: 700, fontSize: 17, color: "#111" }}>Verify that {res.host} is yours</div>
      <div style={{ fontSize: 13.5, color: "#4B5563", marginTop: 4 }}>This website is not on WordPress, so DoctorFizz checks ownership instead of a plugin. Do any one of the three below, then click Verify. Analysis starts on its own once it is verified.</div>
      <ol>
        {step(1, "Meta tag on your home page", <><div style={{ fontSize: 13, color: "#4B5563" }}>Paste this inside the &lt;head&gt; of {v.home_url}.</div><CopyBox value={v.meta_tag} /></>)}
        {step(2, "Or a file on your website", <><div style={{ fontSize: 13, color: "#4B5563" }}>Create a text file named <b>{v.file_name}</b> at the root of the website, containing only the token, so that it opens at the address below.</div><CopyBox label="File address" value={v.file_url} /><CopyBox label="File content" value={v.file_content} /></>)}
        {step(3, "Or a DNS TXT record", <><div style={{ fontSize: 13, color: "#4B5563" }}>At your domain provider add a TXT record on <b>{v.dns_name}</b> (host @). DNS changes can take a few hours to show.</div><CopyBox label="TXT value" value={v.dns_value} /></>)}
      </ol>
      {error && <div className="rounded-lg px-3 py-2 mt-4" style={{ background: "#FEF2F2", color: "#B91C1C", fontSize: 13 }}>{error}</div>}
      {checks?.length ? (
        <div className="mt-3" style={{ fontSize: 12.5, color: "#4B5563" }}>
          <div style={{ fontWeight: 600, color: "#111" }}>Last check{v.last_verify?.at && !error ? ` ${when(v.last_verify.at)}` : ""}</div>
          {checks.map((c) => <div key={c.method}><Pill tone={c.ok ? "ok" : "bad"}>{c.ok ? "found" : "not found"}</Pill> {VERIFY_METHOD[c.method] || c.method}: {c.detail}</div>)}
        </div>
      ) : null}
      <div className="flex gap-2 mt-4 flex-wrap">
        <button onClick={verify} disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy ? "Checking…" : "Verify"}</button>
        <button onClick={onRemove} disabled={busy} style={btn(false)}>Remove</button>
      </div>
    </div>
  );
}

/* ---------------- one website's data ---------------- */
function stageLines(d) {
  const s = d.sources, rc = d.recommend;
  const runs = Object.values(d.target.engines || {}).reduce((n, e) => n + (e.runs || 0), 0);
  const proposed = rc.items.filter((r) => r.status === "proposed").length;
  return [
    ["Analyze", s.crawl.status === "ok" ? "ok" : ["queued", "running"].includes(d.engine?.job?.status) ? "warn" : d.inventory.total ? "warn" : "idle",
      s.crawl.status === "ok"
        ? `${d.analyze.crawl?.pages ?? s.crawl.rows ?? 0} pages crawled, ${d.analyze.technical_issues.length} issues. ${s.gsc.status === "ok" ? "Search Console in." : "Search Console not connected."}`
        : ["queued", "running"].includes(d.engine?.job?.status) ? "Analysis running." : `${d.inventory.total ? `${d.inventory.total} pages synced. ` : ""}Not analysed yet.`],
    ["Shortlist", d.shortlist.keyword_set || d.shortlist.prompt_set ? "ok" : "idle",
      d.shortlist.keyword_set || d.shortlist.prompt_set ? `${kwCount(d.shortlist.keyword_set)} keywords, ${d.shortlist.prompts.length} prompts.` : "Waiting for Analyze data."],
    ["Target", runs ? "ok" : "idle", runs ? `${runs} AI answers checked.${d.target.ai_period ? ` Runs ${d.target.ai_period.label ? `for ${d.target.ai_period.label}` : "this month"}: ${d.target.ai_period.passes_done} of ${d.target.ai_period.runs_planned} done.` : ""}` : "AI answer checks start after the shortlist."],
    ["Recommend", rc.items.length ? (proposed ? "warn" : "ok") : "idle", rc.items.length ? `${proposed} waiting for approval, ${rc.items.length} in total.` : "No recommendations yet."],
    ["Measure", d.measure.weeks.length ? "ok" : "idle", d.measure.weeks.length ? `SEO ${d.measure.weeks[0].seo_score ?? "no data"}/100, GEO ${d.measure.weeks[0].geo_score ?? "no data"}/100 this week.` : "Starts after the first analysis."],
  ];
}

/* ---------------- Connect Google (Search Console + GA4) for one website ---------------- */
function BingCard({ d, siteId, act, reload, canRun }) {
  const b = d.bing || { status: "not_connected" };
  const [key, setKey] = useState("");
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);
  const run = async (payload, done) => {
    setWorking(true); setMsg("");
    try { const r = await act({ site_id: siteId, ...payload }); setMsg(done(r)); reload(); } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const upload = (engine) => (e) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    if (f.size > 5_000_000) { setMsg("The file is too large (5 MB at most)."); return; }
    const label = { google: "Search Console", bing: "Bing", google_ai: "Search Console AI report", bing_ai: "Bing AI Performance" }[engine];
    f.text().then((csv) => run({ action: "csv_import", engine, csv }, (r) => `${label} ${r.kind} file read: ${r.rows} rows.${engine.endsWith("_ai") ? " Saved as a new snapshot." : " It is used in the next analysis."}`));
  };
  const link = { color: "#111", fontWeight: 600, textDecoration: "underline", cursor: "pointer", marginRight: 12 };
  const n = (v) => (v == null ? "not in file" : Number(v).toLocaleString());
  const FEAT = { ai_overview: "AI Overviews", ai_mode: "AI Mode" };
  const ga = d.csv_google_ai, ba = d.csv_bing_ai, bc = d.bing_crawl, subs = d.bing_submissions || [];
  const pullText = (r) => (r.pull?.status === "ok" ? `Bing: ${r.pull.rows} searches pulled.` : r.pull?.error || "Saved.");
  const bd = d.bing_data;
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Bing Webmaster Tools</div>
      <div style={{ fontSize: 12.5, color: "#6B7280" }}>
        {b.status === "connected"
          ? `Connected: ${b.site_url}. Last pull ${when(b.last_pull_at)}.${bd?.totals ? ` ${bd.totals.clicks} clicks, ${bd.totals.impressions} impressions, ${bd.totals.queries} searches.` : ""} Pulled again every week. Bing results also feed Copilot and ChatGPT search.`
          : "Paste your Bing Webmaster API key (Bing Webmaster Tools, Settings, API access). DoctorFizz pulls Bing searches every week and sends your sitemap to Bing when pages change."}
      </div>
      {canRun && (
        <div className="flex gap-2 flex-wrap items-center mt-3">
          {b.status === "connected" ? <>
            <button disabled={working} onClick={() => run({ action: "bing_pull" }, pullText)} style={btn(true)}>{working ? "Pulling…" : "Pull Bing data now"}</button>
            <button disabled={working} onClick={() => window.confirm("Disconnect Bing from this website? Stored Bing data stays; new pulls stop.") && run({ action: "bing_disconnect" }, () => "Bing disconnected.")} style={btn(false)}>Disconnect</button>
          </> : (
            <form className="flex gap-2 flex-wrap items-center" onSubmit={(e) => { e.preventDefault(); run({ action: "bing_connect", api_key: key }, (r) => { setKey(""); return `Bing connected (${r.site_url}). ${pullText(r)}`; }); }}>
              <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Bing Webmaster API key" style={{ ...inputStyle, minWidth: 280 }} />
              <button type="submit" disabled={working || key.trim().length < 16} style={btn(true)}>{working ? "Connecting…" : "Connect Bing"}</button>
            </form>
          )}
        </div>
      )}
      {canRun && (
        <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
          No account to connect? Upload a CSV export instead (Queries or Pages):{" "}
          {d.google?.status !== "connected" && <label style={{ color: "#111", fontWeight: 600, textDecoration: "underline", cursor: "pointer", marginRight: 12 }}>Search Console CSV<input type="file" accept=".csv,text/csv" onChange={upload("google")} style={{ display: "none" }} /></label>}
          {b.status !== "connected" && <label style={{ color: "#111", fontWeight: 600, textDecoration: "underline", cursor: "pointer" }}>Bing CSV<input type="file" accept=".csv,text/csv" onChange={upload("bing")} style={{ display: "none" }} /></label>}
          {d.google?.status === "connected" && b.status === "connected" && <span>not needed, both are connected.</span>}
          {d.csv_google && <div>Search Console CSV in use: {d.csv_google.queries} searches, {d.csv_google.pages} pages, uploaded {when(d.csv_google.created_at)}.</div>}
        </div>
      )}
      <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>AI reports (CSV only, not in the APIs yet)</div>
        {canRun && (
          <div>
            Upload:{" "}
            <label style={link}>Search Console generative AI report CSV<input type="file" accept=".csv,text/csv" onChange={upload("google_ai")} style={{ display: "none" }} /></label>
            <label style={link}>Bing AI Performance CSV<input type="file" accept=".csv,text/csv" onChange={upload("bing_ai")} style={{ display: "none" }} /></label>
          </div>
        )}
        {ga ? (
          <div>
            Search Console AI report, uploaded {date(ga.created_at)}: {n(ga.totals?.impressions)} impressions, {n(ga.totals?.clicks)} clicks, {ga.row_count} {ga.kind}.
            {ga.by_feature && <> {Object.entries(ga.by_feature).map(([k, v]) => `${FEAT[k] || k}: ${n(v.impressions)} impressions, ${n(v.clicks)} clicks`).join("; ")}.</>}
          </div>
        ) : <div>No Search Console AI report uploaded yet, so no AI Overviews or AI Mode numbers are shown.</div>}
        {ba ? (
          <div>
            Bing AI Performance, uploaded {date(ba.created_at)}: {n(ba.totals?.citations)} citations{ba.totals?.impressions != null ? `, ${n(ba.totals.impressions)} impressions` : ""}{ba.totals?.clicks != null ? `, ${n(ba.totals.clicks)} clicks` : ""}{ba.totals?.queries != null ? `, ${ba.totals.queries} grounding queries` : ""}{ba.totals?.pages != null ? `, ${ba.totals.pages} cited pages` : ""}.
          </div>
        ) : <div>No Bing AI Performance file uploaded yet, so no Copilot citation numbers are shown.</div>}
      </div>
      {bc && (
        <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
          <div style={{ fontWeight: 600, color: "#111" }}>Bing crawl issues ({when(bc.created_at)})</div>
          {bc.error ? <div>{bc.error}</div> : bc.total === 0 ? <div>Bing reports no crawl issues.</div> : (
            <details>
              <summary style={{ cursor: "pointer" }}>{bc.total} URLs with crawl issues{bc.total > bc.items.length ? ` (first ${bc.items.length} shown)` : ""}</summary>
              <ul className="mt-1" style={{ listStyle: "none", padding: 0 }}>
                {bc.items.map((x) => (
                  <li key={x.url} style={{ wordBreak: "break-all" }}>{x.url}: {x.issues.length ? x.issues.join(", ") : "no issue type given"}{x.http_code ? `, HTTP ${x.http_code}` : ""}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {subs.length > 0 && (
        <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
          <div style={{ fontWeight: 600, color: "#111" }}>URLs sent to Bing</div>
          {subs.slice(0, 5).map((x, i) => (
            <div key={i} style={{ wordBreak: "break-all" }}>
              {when(x.created_at)}{x.reason === "applied" ? ", after an applied change" : ""}: {x.ok ? `${x.submitted.length} submitted (${x.submitted.join(", ")})` : `not submitted. ${x.error || ""}`}
              {x.quota_before?.daily != null ? ` Daily quota left before: ${x.quota_before.daily}.` : ""}
            </div>
          ))}
        </div>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
    </div>
  );
}

function GoogleCard({ d, siteId, act, reload, canRun }) {
  const g = d.google || { status: "not_connected" };
  const [props, setProps] = useState(null);
  const [pick, setPick] = useState({ gsc: "", ga4: "" });
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);
  const choosing = g.status === "choose_property" || props;
  const asked = useRef(false);
  useEffect(() => {
    if (g.status !== "choose_property" || props || asked.current) return;
    asked.current = true;
    act({ action: "google_properties", site_id: siteId }).then((p) => {
      setProps(p); setPick({ gsc: p.suggested_gsc || "", ga4: p.ga4?.length === 1 ? p.ga4[0].id : "" });
    }).catch((e) => setMsg(e.message));
  }, [g.status, props, act, siteId]);
  const run = async (payload, done) => {
    setWorking(true); setMsg("");
    try { const r = await act(payload); setMsg(done(r)); setProps(null); reload(); } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const pullText = (r) => [r.pull?.gsc && (r.pull.gsc.status === "ok" ? `Search Console: ${r.pull.gsc.rows} rows.` : r.pull.gsc.error), r.pull?.ga4 && (r.pull.ga4.status === "ok" ? `GA4: ${r.pull.ga4.rows} landing pages.` : r.pull.ga4.error)].filter(Boolean).join(" ") || "Saved.";
  const gd = d.google_data || {};
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="min-w-0">
          <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Google Search Console and GA4</div>
          <div style={{ fontSize: 12.5, color: "#6B7280" }}>
            {g.status === "not_connected" ? "Connect the Google account that has this website in Search Console and GA4. DoctorFizz reads the data every week, and resubmits your sitemap to Google when pages change." :
              g.status === "choose_property" ? `Connected as ${g.email || "your Google account"}. Choose this website's properties.` :
              `Connected as ${g.email || "Google"}. Search Console: ${g.gsc_property || "not chosen"}. GA4: ${g.ga4_name || g.ga4_property || "not chosen"}. Last pull ${when(g.last_pull_at)}.`}
          </div>
        </div>
        {canRun && (
          <div className="flex gap-2 flex-wrap">
            {g.status === "not_connected" && <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={{ ...btn(true), textDecoration: "none" }}>Connect Google</a>}
            {g.status === "connected" && !props && <>
              <button disabled={working} onClick={() => run({ action: "google_pull", site_id: siteId }, pullText)} style={btn(true)}>{working ? "Pulling…" : "Pull data now"}</button>
              {g.can_manage
                ? <button disabled={working || !g.gsc_property} onClick={() => run({ action: "google_sitemaps", site_id: siteId }, (r) => `Sitemap sent to Google: ${(r.results || []).map((x) => `${x.path} ${x.ok ? "accepted" : `failed (${x.error})`}`).join(", ")}.`)} style={btn(false)}>Resubmit sitemap</button>
                : <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={{ ...btn(false), textDecoration: "none" }} title="One Google click so DoctorFizz can resubmit your sitemap when pages change">Allow sitemap resubmit</a>}
              <button disabled={working} onClick={() => act({ action: "google_properties", site_id: siteId }).then((p) => { setProps(p); setPick({ gsc: g.gsc_property || "", ga4: g.ga4_property || "" }); }).catch((e) => setMsg(e.message))} style={btn(false)}>Change properties</button>
            </>}
            {g.status !== "not_connected" && <button disabled={working} onClick={() => window.confirm("Disconnect Google from this website? Stored Google data stays; new pulls stop.") && run({ action: "google_disconnect", site_id: siteId }, () => "Google disconnected.")} style={btn(false)}>Disconnect</button>}
          </div>
        )}
      </div>
      {choosing && canRun && (
        <div className="mt-3 flex flex-wrap gap-2 items-end">
          {!props ? <span style={{ fontSize: 13, color: "#6B7280" }}>Loading your properties…</span> : <>
            <label style={{ fontSize: 12.5, color: "#374151" }}>Search Console<br />
              <select value={pick.gsc} onChange={(e) => setPick({ ...pick, gsc: e.target.value })} style={{ ...inputStyle, minWidth: 240 }}>
                <option value="">{props.gsc ? "Not this account" : "Could not load"}</option>
                {(props.gsc || []).map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
              </select></label>
            <label style={{ fontSize: 12.5, color: "#374151" }}>GA4<br />
              <select value={pick.ga4} onChange={(e) => setPick({ ...pick, ga4: e.target.value })} style={{ ...inputStyle, minWidth: 240 }}>
                <option value="">{props.ga4 ? "Not this account" : "Could not load"}</option>
                {(props.ga4 || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></label>
            <button disabled={working || (!pick.gsc && !pick.ga4)} onClick={() => run({ action: "google_select", site_id: siteId, gsc_property: pick.gsc || null, ga4_property: pick.ga4 || null }, pullText)} style={btn(true)}>{working ? "Saving and pulling…" : "Save and pull data"}</button>
            {(props.errors || []).map((e, i) => <div key={i} style={{ fontSize: 12, color: "#9A3412", width: "100%" }}>{e}</div>)}
          </>}
        </div>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      {g.last_sitemap_submit && !msg && <div className="mt-2" style={{ fontSize: 12.5, color: "#6B7280" }}>
        Sitemap last sent to Google {when(g.last_sitemap_submit.at)} ({g.last_sitemap_submit.reason === "auto" ? "automatically, after pages changed" : g.last_sitemap_submit.reason === "after_apply" ? "automatically, after an approved change" : "by hand"}): {(g.last_sitemap_submit.results || []).map((x) => `${x.path} ${x.ok ? "accepted" : "failed"}`).join(", ")}.
      </div>}
      {g.last_pull && !msg && [g.last_pull.gsc, g.last_pull.ga4].filter((x) => x && x.status !== "ok").map((x, i) => <div key={i} className="mt-2" style={{ fontSize: 12.5, color: "#9A3412" }}>{x.error}</div>)}

      {gd.gsc && (
        <div className="mt-4">
          <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 6 }}>Search Console, {gd.gsc.window}: {gd.gsc.totals?.clicks ?? 0} clicks, {gd.gsc.totals?.impressions ?? 0} impressions, {gd.gsc.totals?.queries ?? 0} queries.</div>
          {d.analyze.cuts.length > 0 && <Table head={["Cut", "Rule", "Counted by", "Queries", "Impressions", "Clicks", "Avg position"]} rows={d.analyze.cuts.map((c) => (
            <tr key={c.name} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td}>{c.name}{c.from ? <div style={{ fontSize: 11.5, color: "#9CA3AF" }}>From {c.from}</div> : null}</td>
              <td className={td} style={{ fontSize: 12 }}><code>{c.regex}</code>{c.mode === "exclude" ? " (excluded)" : ""}</td>
              <td className={td} style={{ fontSize: 12 }}>
                {c.method === "gsc_api" ? <Pill tone="ok">Search Console regex</Pill> : c.method === "local_fallback" ? <Pill tone="warn">Pulled rows (fallback)</Pill> : c.method === "local_computed" ? <Pill tone="idle">Pulled rows</Pill> : <Pill tone="idle">Pulled rows (older pull)</Pill>}
                {c.api_error && <div style={{ fontSize: 11.5, color: "#9A3412", marginTop: 2 }}>{c.api_error}</div>}
                {c.truncated && <div style={{ fontSize: 11.5, color: "#9A3412", marginTop: 2 }}>Stopped at 100,000 queries.</div>}
              </td>
              <td className={td} style={{ textAlign: "right" }}>{c.queries}</td><td className={td} style={{ textAlign: "right" }}>{c.impressions}</td>
              <td className={td} style={{ textAlign: "right" }}>{c.clicks}</td><td className={td} style={{ textAlign: "right" }}>{c.avg_position ?? ""}</td>
            </tr>))} />}
          <GscSplits gsc={gd.gsc} />
          {gd.gsc.top_queries?.length > 0 && <div className="mt-3"><Table head={["Query", "Impressions", "Clicks", "Position", "Page"]} rows={gd.gsc.top_queries.slice(0, 50).map((q, i) => (
            <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td}>{q.query}</td><td className={td} style={{ textAlign: "right" }}>{q.impressions}</td><td className={td} style={{ textAlign: "right" }}>{q.clicks}</td>
              <td className={td} style={{ textAlign: "right" }}>{q.position ?? ""}</td><td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{q.page}</td>
            </tr>))} /></div>}
        </div>
      )}
      {gd.ga4 && (
        <div className="mt-4">
          <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 6 }}>GA4, {gd.ga4.window}: {gd.ga4.totals?.sessions ?? 0} sessions. AI referrals: {gd.ga4.ai_referrals.length ? gd.ga4.ai_referrals.map((a) => `${a.source} ${a.sessions}`).join(", ") : "none recorded"}. {gd.ga4.ai_note}</div>
          {gd.ga4.landing_pages.length > 0 && <Table head={["Landing page", "Sessions", "Engaged", "Key events"]} rows={gd.ga4.landing_pages.slice(0, 25).map((p, i) => (
            <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{p.page}</td><td className={td} style={{ textAlign: "right" }}>{p.sessions}</td>
              <td className={td} style={{ textAlign: "right" }}>{p.engaged}</td><td className={td} style={{ textAlign: "right" }}>{p.key_events}</td>
            </tr>))} />}
        </div>
      )}
    </div>
  );
}

/* ---------------- Tag Manager (read only, on the Google connection) and Microsoft Clarity ---------------- */
// Open recommendations of one rule family (rule ids look like "gtm.paused_tags").
const recsOf = (d, prefix) => (d.recommend?.items || []).filter((r) => String(r.rule_id || "").startsWith(prefix));
function FamilyRecs({ items, title }) {
  if (!items.length) return null;
  return (
    <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
      <div style={{ fontWeight: 600, color: "#111" }}>{title} ({items.length})</div>
      {items.slice(0, 10).map((r) => (
        <div key={r.id || `${r.rule_id}${r.url}`} className="flex gap-2 items-start mt-1">
          <Pill tone={r.priority === 1 ? "bad" : r.priority === 2 ? "warn" : "idle"}>P{r.priority ?? "?"}</Pill>
          <span>{r.problem}{r.url ? <span style={{ color: "#9CA3AF", wordBreak: "break-all" }}> {r.url}</span> : null}</span>
        </div>
      ))}
      {items.length > 10 && <div style={{ color: "#6B7280", marginTop: 2 }}>{items.length - 10} more in Recommendations.</div>}
    </div>
  );
}
const GTM_TAG_TYPES = { gaawc: "GA4 configuration", gaawe: "GA4 event", googtag: "Google tag", html: "Custom HTML", img: "Custom image", awct: "Google Ads conversion", sp: "Google Ads remarketing", gclidw: "Conversion linker", flc: "Floodlight counter", fls: "Floodlight sales", ua: "Universal Analytics" };
const ids = (a) => (a?.length ? a.join(", ") : "none");

function GtmCard({ d, siteId, act, reload, canRun }) {
  const g = d.gtm || { state: "not_connected" };
  const c = g.container, s = g.snapshot, site = g.on_site;
  const [list, setList] = useState(null);
  const [pick, setPick] = useState("");
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);
  const asked = useRef(false);
  const load = useCallback(() => act({ action: "gtm_list", site_id: siteId }).then((r) => {
    setList(r);
    const sel = r.selected?.container_id ? r.selected : r.suggested;
    setPick(sel ? `${sel.account_id}|${sel.container_id}` : "");
  }).catch((e) => setMsg(e.message)), [act, siteId]);
  useEffect(() => {
    if (g.state !== "choose_container" || !canRun || list || asked.current) return;
    asked.current = true;
    load();
  }, [g.state, canRun, list, load]);
  const run = async (payload, done) => {
    setWorking(true); setMsg("");
    try { const r = await act({ site_id: siteId, ...payload }); setMsg(done(r)); setList(null); reload(); } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const pullText = (r) => (!r.pull ? "Saved." : r.pull.status === "ok"
    ? `Tag Manager read: ${r.pull.tags ?? 0} tags in the live version${r.pull.unpublished_changes != null ? `, ${r.pull.unpublished_changes} unpublished changes` : ""}.`
    : r.pull.error || "The container could not be read.");
  const [pa, pc] = pick.split("|");
  const reconnect = `/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`;
  const choosing = canRun && (g.state === "choose_container" || list);
  const recs = recsOf(d, "gtm.");
  const ga4Ids = d.google_data?.ga4?.measurement_ids || null;
  const text = {
    not_connected: "Tag Manager is read with the same Google sign in as Search Console and GA4. Connect Google above first; DoctorFizz only reads the container, it never changes tags.",
    unavailable: "Reading Tag Manager is not switched on for DoctorFizz yet.",
    needs_reconnect: "Google was connected before Tag Manager was added. Connect Google again once to allow read only Tag Manager access. Your Search Console and GA4 choices stay when you use the same Google account.",
    choose_container: "Tag Manager is allowed. Choose this website's container; DoctorFizz only reads it, it never changes tags.",
    connected: c ? `Container ${c.public_id}${c.container_name ? ` (${c.container_name})` : ""}, account ${c.account_name || c.account_id}. Last read ${when(c.last_pull_at)}. Read again every week.` : "",
  }[g.state] || "";
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="min-w-0">
          <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Google Tag Manager <span style={{ fontWeight: 500, fontSize: 12.5, color: "#6B7280" }}>read only</span></div>
          <div style={{ fontSize: 12.5, color: "#6B7280" }}>{text}</div>
        </div>
        {canRun && (
          <div className="flex gap-2 flex-wrap">
            {g.state === "needs_reconnect" && <a href={reconnect} style={{ ...btn(true), textDecoration: "none" }}>Connect Google again</a>}
            {g.state === "connected" && c && !list && <>
              <button disabled={working} onClick={() => run({ action: "gtm_select", account_id: c.account_id, container_id: c.container_id }, pullText)} style={btn(true)}>{working ? "Reading…" : "Read now"}</button>
              <button disabled={working} onClick={() => { setMsg(""); load(); }} style={btn(false)}>Change container</button>
              <button disabled={working} onClick={() => window.confirm("Stop reading this Tag Manager container? Stored snapshots stay; new reads stop.") && run({ action: "gtm_select", account_id: c.account_id, container_id: null }, () => "Tag Manager container cleared.")} style={btn(false)}>Stop reading</button>
            </>}
          </div>
        )}
      </div>
      {choosing && (
        <div className="mt-3 flex flex-wrap gap-2 items-end">
          {!list ? <span style={{ fontSize: 13, color: "#6B7280" }}>Loading your Tag Manager containers…</span> : <>
            {list.accounts?.some((a) => a.containers.length) ? <>
              <label style={{ fontSize: 12.5, color: "#374151" }}>Account and container<br />
                <select value={pick} onChange={(e) => setPick(e.target.value)} style={{ ...inputStyle, minWidth: 300 }}>
                  <option value="">Choose a container</option>
                  {list.accounts.filter((a) => a.containers.length).map((a) => (
                    <optgroup key={a.account_id} label={a.name || a.account_id}>
                      {a.containers.map((x) => <option key={x.container_id} value={`${a.account_id}|${x.container_id}`}>{x.public_id || x.container_id}{x.name ? ` ${x.name}` : ""}{x.usage_context?.length && !x.usage_context.includes("web") ? ` (${x.usage_context.join(", ")})` : ""}</option>)}
                    </optgroup>
                  ))}
                </select></label>
              <button disabled={working || !pc} onClick={() => run({ action: "gtm_select", account_id: pa, container_id: pc }, pullText)} style={btn(true)}>{working ? "Saving and reading…" : "Save and read container"}</button>
              {list.suggested && <div style={{ fontSize: 12, color: "#6B7280", width: "100%" }}>Suggested: {list.suggested.public_id}, the container the crawl found on this website.</div>}
            </> : <div style={{ fontSize: 13, color: "#6B7280" }}>This Google account has no Tag Manager containers it can read.</div>}
            {g.state === "connected" && <button disabled={working} onClick={() => setList(null)} style={btn(false)}>Cancel</button>}
            {(list.errors || []).map((e, i) => <div key={i} style={{ fontSize: 12, color: "#9A3412", width: "100%" }}>{e}</div>)}
          </>}
        </div>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}

      <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
        {!site ? <div>Tag ids on the website: not checked yet. The next crawl reads them from the page HTML.</div> : <div>
          On the website ({site.pages_checked} crawled pages, page HTML only, {when(site.checked_at)}): Tag Manager {ids(site.ids_on_site)}; gtag.js {ids(site.gtag_ids_on_site)}.
          {c && site.pages_with_container != null ? <> Container {c.public_id} is on {site.pages_with_container} of {site.pages_checked} pages{" "}
            {site.pages_with_container === site.pages_checked ? <Pill tone="ok">on every page</Pill> : site.pages_with_container ? <Pill tone="warn">missing on some pages</Pill> : <Pill tone="bad">not found</Pill>}.</> : null}
          {" "}A tag added by JavaScript after load is not seen here.
        </div>}
      </div>

      {g.state === "connected" && (!s ? <div className="mt-3"><Empty title="Not read yet" why="The container has not been read yet. Use Read now, or wait for the weekly read." /></div>
        : s.status !== "ok" ? <div className="mt-3" style={{ fontSize: 12.5, color: "#9A3412" }}>Last read {when(s.fetched_at)} failed: {s.error}</div>
        : (
          <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
            {s.no_live_version ? <div>Read {when(s.fetched_at)}: the container has never been published, so it has no live tags.</div> : <div>
              Live version {s.live_version_name || s.live_version_id}{s.published_at ? `, saved ${date(s.published_at)}` : ""}: {s.tag_count ?? 0} tags{s.paused_count ? ` (${s.paused_count} paused)` : ""}, {s.trigger_count ?? 0} triggers, {s.variables?.count ?? 0} variables. Read {when(s.fetched_at)}.
            </div>}
            <div>GA4 measurement IDs in the live tags: {ids(s.ga4_measurement_ids)}. {ga4Ids ? `Connected GA4 property web streams: ${ids(ga4Ids)}.` : d.google_data?.ga4?.web_streams_error ? `GA4 web streams could not be read: ${d.google_data.ga4.web_streams_error}` : "No GA4 property chosen, so the IDs are not compared."}</div>
            <div>Unpublished changes: {s.unpublished_changes == null ? `could not be read${s.workspaces_error ? ` (${s.workspaces_error})` : ""}` : `${s.unpublished_changes} in ${(s.workspaces || []).length} workspace${(s.workspaces || []).length === 1 ? "" : "s"}`}
              {(s.workspaces || []).filter((w) => w.changes).map((w) => <span key={w.workspace_id}>. {w.name || w.workspace_id}: {w.changes} change{w.changes === 1 ? "" : "s"}{w.conflicts ? `, ${w.conflicts} conflicts` : ""}</span>)}.</div>
            {s.tags?.length > 0 && (
              <details className="mt-2">
                <summary style={{ cursor: "pointer", fontWeight: 600, color: "#111" }}>Tags in the live version ({s.tag_count ?? s.tags.length}){s.tag_count > s.tags.length ? `, first ${s.tags.length} shown` : ""}</summary>
                <div className="mt-2"><Table head={["Tag", "Type", "Fires on", "Measurement ID", "Status"]} rows={s.tags.map((t) => (
                  <tr key={t.tag_id} style={{ borderTop: "1px solid #F1F1F4" }}>
                    <td className={td}>{t.name}</td>
                    <td className={td}>{GTM_TAG_TYPES[t.type] || t.type}</td>
                    <td className={td} style={{ maxWidth: 220 }}>{t.firing_triggers?.length ? t.firing_triggers.join(", ") : grey("no trigger")}</td>
                    <td className={td}>{t.measurement_id || t.google_tag_id || (t.measurement_id_ref ? <span title="A variable that is not a constant, so its value is not known here" style={{ color: "#9CA3AF" }}>{t.measurement_id_ref}</span> : "")}</td>
                    <td className={td}>{t.paused ? <Pill tone="warn">Paused</Pill> : <Pill tone="ok">Active</Pill>}</td>
                  </tr>))} /></div>
              </details>
            )}
          </div>
        ))}
      <FamilyRecs items={recs} title="Tag Manager issues" />
    </div>
  );
}

const cpct = (v) => (v == null ? grey("not sent") : `${v}%`);
function ClarityCard({ d, siteId, act, reload, canRun }) {
  const cl = d.clarity || { status: "not_connected" };
  const cd = d.clarity_data;
  const [pid, setPid] = useState("");
  const [token, setToken] = useState("");
  const [msg, setMsg] = useState("");
  const [working, setWorking] = useState(false);
  const run = async (payload, done) => {
    setWorking(true); setMsg("");
    try { const r = await act({ site_id: siteId, ...payload }); setMsg(done(r)); reload(); } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const pullText = (p) => (!p ? "Saved." : p.status === "ok" ? `Clarity: ${p.rows} rows read for ${p.date}.` : p.status === "already" ? "Already read today. Clarity allows only a few export calls a day, so the next read is tomorrow." : p.error || "The Clarity read did not return data.");
  const tag = cl.tag;
  const lp = cl.last_pull;
  const recs = recsOf(d, "clarity.");
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="min-w-0">
          <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Microsoft Clarity</div>
          <div style={{ fontSize: 12.5, color: "#6B7280" }}>
            {cl.status === "connected" ? `Project ${cl.project_id}. Last read ${when(cl.last_pull_at)}. Read once a day; ${cl.calls_today ?? 0} of ${cl.calls_per_day ?? 2} DoctorFizz calls used today (Clarity allows 10 export calls per project per day).`
              : cl.status === "error" ? cl.note || "Clarity data could not be read."
              : "Connect Clarity to see how visitors use each page: scroll depth, rage clicks, dead clicks, quick backs and JavaScript errors. Read once a day. Find the project ID in Clarity, Settings, Overview, and create a token in Settings, Data Export, Generate new API token (project admins only)."}
          </div>
        </div>
        {canRun && cl.status === "connected" && (
          <div className="flex gap-2 flex-wrap">
            <button disabled={working} onClick={() => run({ action: "clarity_pull" }, (r) => pullText(r.pull))} style={btn(true)}>{working ? "Reading…" : "Read now"}</button>
            {cl.dashboard_url && <a href={cl.dashboard_url} target="_blank" rel="noopener noreferrer" style={{ ...btn(false), textDecoration: "none" }}>Open Clarity</a>}
            <button disabled={working} onClick={() => window.confirm("Disconnect Clarity from this website? The stored token is deleted; stored data stays and new reads stop.") && run({ action: "clarity_disconnect" }, () => "Clarity disconnected. The token was deleted.")} style={btn(false)}>Disconnect</button>
          </div>
        )}
      </div>
      {canRun && cl.status === "not_connected" && (
        <form className="flex gap-2 flex-wrap items-center mt-3" onSubmit={(e) => { e.preventDefault(); run({ action: "clarity_connect", project_id: pid.trim(), api_token: token.trim() }, (r) => { setToken(""); setPid(""); return `Clarity connected (project ${r.project_id}). ${pullText(r.pull)}`; }); }}>
          <input value={pid} onChange={(e) => setPid(e.target.value)} autoComplete="off" spellCheck={false} placeholder="Clarity project ID" maxLength={40} style={{ ...inputStyle, minWidth: 170 }} />
          <input type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Clarity Data Export API token" style={{ ...inputStyle, minWidth: 280 }} />
          <button type="submit" disabled={working || pid.trim().length < 4 || token.trim().length < 16} style={btn(true)}>{working ? "Connecting…" : "Connect Clarity"}</button>
        </form>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      {lp && !msg && !["ok", "already"].includes(lp.status) && <div className="mt-2" style={{ fontSize: 12.5, color: "#9A3412" }}>Last read ({lp.date || when(cl.last_pull_at)}): {lp.error || lp.status}</div>}

      <div className="mt-3" style={{ fontSize: 12.5, color: "#6B7280" }}>
        Tag on the website: {!tag ? "not checked yet. The next crawl looks for it in the page HTML."
          : tag.found ? <><Pill tone={cl.status === "connected" && tag.project_ids?.length && !tag.project_ids.includes(cl.project_id) ? "warn" : "ok"}>Found</Pill> on {tag.pages_with_tag ?? "?"} of {tag.pages_checked ?? "?"} crawled pages{tag.project_ids?.length ? `, project ${tag.project_ids.join(", ")}` : ""}{cl.status === "connected" && tag.project_ids?.length && !tag.project_ids.includes(cl.project_id) ? `, not the connected project ${cl.project_id}` : ""}.</>
          : <><Pill tone="bad">Not found</Pill> in the page HTML of {tag.pages_checked ?? "?"} crawled pages. A tag added only through Tag Manager is not seen by the crawl.</>}
        {tag?.checked_at ? ` Checked ${when(tag.checked_at)}.` : ""}
      </div>

      {cl.status === "connected" && (!cd ? <div className="mt-3"><Empty title="No Clarity data yet" why="The first daily read has not returned rows yet. Clarity only exports the last 1 to 3 days, so the history builds up day by day." /></div> : (
        <div className="mt-3">
          <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 6 }}>
            {cd.window.days} day{cd.window.days === 1 ? "" : "s"} of data, {cd.window.from} to {cd.window.to}, all devices. Sessions are summed; rates are the share of sessions with that event, weighted by sessions.
            {cd.devices?.length ? ` Sessions by device: ${cd.devices.map((x) => `${x.device} ${x.sessions.toLocaleString()}`).join(", ")}.` : ""}
          </div>
          {cd.pages.length ? <Table head={["Page", "Sessions", "Scroll depth", "Active time", "Rage clicks", "Dead clicks", "Quick backs", "JS errors", ""]} rows={cd.pages.slice(0, 50).map((p) => (
            <tr key={p.url} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 280 }}>{p.url}{p.days ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{p.days} day{p.days === 1 ? "" : "s"}</div> : null}</td>
              <td className={td} style={{ textAlign: "right" }}>{p.sessions.toLocaleString()}</td>
              <td className={td} style={{ textAlign: "right" }}>{cpct(p.scroll_depth)}</td>
              <td className={td} style={{ textAlign: "right" }}>{p.engagement_active_s == null ? grey("not sent") : `${Math.round(p.engagement_active_s)} s`}</td>
              <td className={td} style={{ textAlign: "right" }}>{cpct(p.rage_clicks_pct)}</td>
              <td className={td} style={{ textAlign: "right" }}>{cpct(p.dead_clicks_pct)}</td>
              <td className={td} style={{ textAlign: "right" }}>{cpct(p.quick_backs_pct)}</td>
              <td className={td} style={{ textAlign: "right" }}>{cpct(p.js_errors_pct)}</td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>{cl.dashboard_url ? <a href={cl.dashboard_url} target="_blank" rel="noopener noreferrer" title={`Opens the Clarity project. In Heatmaps, filter by ${p.url}`} style={{ color: "#111", fontWeight: 600, textDecoration: "underline" }}>Open heatmap</a> : null}</td>
            </tr>))} /> : <Empty title="No pages in the Clarity data" why="Clarity returned no URL rows for this window." />}
          <div style={{ fontSize: 12, color: "#9CA3AF", marginTop: 4 }}>{cd.pages.length > 50 ? `Top 50 of ${cd.pages.length} pages by sessions. ` : ""}Clarity has no documented link to one page's heatmap, so Open heatmap opens the project; choose Heatmaps there and filter by the page URL.</div>
        </div>
      ))}
      <FamilyRecs items={recs} title="Clarity issues" />
    </div>
  );
}

/* ---------------- analysis (engine job, crawl, keywords) ---------------- */
const STEP_LABEL = { crawl: "Crawling the site", keywords: "Pulling keyword data", google: "Pulling Search Console and GA4", rules: "Checking every page", copy: "Writing suggested text" };
/* ---------------- SEO & GEO: scores, AI answers, shortlist, weekly ---------------- */
const MEASURED = ["chatgpt", "claude", "gemini", "perplexity", "google_aio", "google_ai_mode"];
const pct = (v) => (v == null ? "" : `${Math.round(v * 100)}%`);
const SESSION_NAMES = { api_logged_out: "API, logged out", serp_api: "Search results API", browser_persistent_profile: "Browser, saved profile", browser_logged_in: "Browser, logged in", browser_logged_in_stored_session: "Browser, stored login", browser_logged_out: "Browser, logged out", unknown: "Browser, session unknown" };
const ERROR_NAMES = { blocked: "blocked by a bot check", no_session: "no login session", login_wall: "login wall", timeout: "timed out", collector_error: "collector error", empty: "empty answer" };
const engName = (k) => ENGINE_NAMES[k] || (String(k).endsWith("_ui") ? `${ENGINE_NAMES[String(k).slice(0, -3)] || k} web UI` : k);
const grey = (t) => <span style={{ color: "#9CA3AF" }}>{t}</span>;
// Month label for a YYYY-MM or YYYY-MM-DD value ("December 2026").
function monthLabel(m) {
  if (!m) return null;
  const ym = /^\d{4}-\d{2}/.test(String(m)) ? String(m).slice(0, 7) : (() => { const x = new Date(m); return Number.isNaN(x.getTime()) ? null : x.toISOString().slice(0, 7); })();
  if (!ym) return null;
  const t = new Date(`${ym}-01T00:00:00Z`);
  return Number.isNaN(t.getTime()) ? null : t.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}
// "Runs this month: 2 of 3 done, next run in about 5 days", or "Cached from November 2026".
function AiPeriodLine({ p }) {
  if (!p) return null;
  const label = p.label || monthLabel(p.month_start || p.period);
  let text;
  if (p.fallback_previous_month || p.is_current_month === false) {
    text = `Cached from ${label || "an earlier month"}: ${p.passes_done} of ${p.runs_planned} runs were done that month. No AI answer check has run this month yet.`;
  } else if (p.passes_done >= p.runs_planned) {
    text = `Runs this month: ${p.passes_done} of ${p.runs_planned} done. The AI engines are not asked again this month; these results stay cached in the database${p.cached_until ? ` until ${date(p.cached_until)}` : " until next month"}.`;
  } else if (!p.passes_done) {
    text = `Runs this month: 0 of ${p.runs_planned} done. The first run comes with the next weekly check.`;
  } else if (p.next_run_in_days != null) {
    text = `Runs this month: ${p.passes_done} of ${p.runs_planned} done, next run ${p.next_run_in_days <= 0 ? "with the next weekly check" : `in about ${p.next_run_in_days} ${p.next_run_in_days === 1 ? "day" : "days"}`}.`;
  } else {
    text = `Runs this month: ${p.passes_done} of ${p.runs_planned} done. No more runs fit before the month ends.`;
  }
  return (<div style={{ fontSize: 12.5, color: p.fallback_previous_month ? "#92400E" : "#6B7280", marginTop: 6 }}>
    {text}{p.plan_note ? ` ${p.plan_note}` : ""}
  </div>);
}
// "k of n runs this month" for one prompt on one engine (shown month).
function RunsCell({ e, planned }) {
  if (!e || (!e.runs && !e.no_answer)) return grey("not run");
  if (!e.runs) return grey(e.errors ? `no answer (${e.errors} failed)` : "no AI answer");
  return (<div style={{ whiteSpace: "nowrap" }}>
    <div>{e.cited ? <Pill tone="ok">Cited {e.cited} of {e.runs}</Pill> : <span style={{ color: "#6B7280" }}>Cited 0 of {e.runs}</span>}</div>
    <div style={{ marginTop: 3 }}>{e.mentioned ? <Pill tone="warn">Named {e.mentioned} of {e.runs}</Pill> : <span style={{ color: "#6B7280" }}>Named 0 of {e.runs}</span>}</div>
    {(e.run_numbers?.length || e.no_answer) ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{e.run_numbers?.length ? `${e.run_numbers.length} of ${planned || 3} runs this month` : ""}{e.no_answer ? `${e.run_numbers?.length ? ", " : ""}${e.no_answer} without an answer` : ""}</div> : null}
  </div>);
}
function webSearchText(r) {
  if (r.web_search === true) return "ran";
  if (r.web_search === false) return "did not run";
  return r.web_search_evidence && /^not applicable/.test(r.web_search_evidence) ? "not applicable" : "unknown";
}

function SovByEngine({ m }) {
  const rows = Object.entries(m.sov_by_engine || {});
  return (<>
    <H>Share of voice by engine</H>
    {!rows.length ? <Empty title="No share of voice per engine yet" why={m.sov_note || "No AI answers were counted in the latest report."} /> : <>
      <Table head={["Engine", "Share of voice", "Answers counted", "Named this site", "Named a tracked competitor", "Competitors named"]} rows={rows.map(([k, e]) => {
        const comps = Object.entries(e.competitor_mentions || {}).filter(([, n]) => n > 0);
        return (<tr key={k} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{engName(k)}</td>
          <td className={td}>{e.sov == null ? <span title={e.note || ""} style={{ color: "#9CA3AF" }}>not available{e.note ? `: ${e.note}` : ""}</span> : <b>{pct(e.sov)}</b>}</td>
          <td className={td}>{e.runs ?? 0}</td><td className={td}>{e.brand_mentions ?? 0}</td>
          <td className={td}>{(e.total_mentions ?? 0) - (e.brand_mentions ?? 0)}</td>
          <td className={td} style={{ maxWidth: 320 }}>{comps.length ? comps.map(([n, c]) => `${n} ${c}`).join(", ") : grey("none")}</td></tr>);
      })} />
      <div style={{ fontSize: 12, color: "#6B7280", marginTop: 4 }}>Share of voice = answers naming this site, divided by answers naming this site plus answers naming each tracked competitor, on that engine, {m.ai_period ? <>from the AI runs of {m.ai_period.label || monthLabel(m.ai_period.month_start || m.ai_period.period)} ({m.ai_period.runs_complete || `${m.ai_period.passes_done} of ${m.ai_period.runs_planned}`} runs){m.ai_period.fallback_previous_month ? ", cached from the previous month" : ""}</> : <>in the report of the week of {date(m.sov_week)}</>}.</div>
    </>}
  </>);
}

function LlmMentions({ lm }) {
  const rows = lm?.rows || [];
  return (<>
    <H>LLM Mentions this month (DataForSEO)</H>
    {!rows.length ? <Empty title="No LLM mention data yet" why={lm?.note || "No LLM mention data yet."} /> : <>
      <Table head={["Who", "Looked up as", "Platform", "Mentions", "AI search volume", "Top sources", "Status"]} rows={rows.map((m) => (
        <tr key={m.id} style={{ borderTop: "1px solid #F1F1F4", background: m.is_brand ? "#FFF7F3" : undefined }}>
          <td className={td}>{m.is_brand ? <b>This site</b> : m.name || m.target?.value || ""}</td>
          <td className={td}>{m.target ? `${m.target.type === "domain" ? "domain" : "name"}: ${m.target.value}` : ""}</td>
          <td className={td}>{m.platform === "google+chat_gpt" ? "Google AI and ChatGPT" : m.platform === "google" ? "Google AI" : na(m.platform)}{m.location ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{m.location}{m.language_code ? `, ${m.language_code}` : ""}</div> : null}</td>
          <td className={td}>{na(m.mentions)}</td>
          <td className={td}>{na(m.ai_search_volume)}</td>
          <td className={td} style={{ maxWidth: 260 }}>{m.top_sources?.length ? m.top_sources.slice(0, 5).map((x) => `${x.domain} ${x.mentions ?? ""}`).join(", ") : grey("none")}</td>
          <td className={td}>{m.status === "ok" ? <Pill tone="ok">ok</Pill> : <span title={m.note || ""} style={{ color: m.status === "error" ? "#B91C1C" : "#9CA3AF" }}>{m.status || "unknown"}{m.note ? `: ${m.note}` : ""}</span>}</td></tr>
      ))} />
      <div style={{ fontSize: 12, color: "#6B7280", marginTop: 4 }}>{lm.month_start || lm.period ? (lm.fallback_previous_month ? `Cached from ${lm.label || monthLabel(lm.month_start || lm.period)}; this month's pull has not run yet.` : `${lm.label || monthLabel(lm.month_start || lm.period)}, pulled once a month.`) : lm.week_start ? `Week of ${date(lm.week_start)}.` : ""} Mentions count AI answers in DataForSEO's index that name the brand or domain. Impressions are not shown: DataForSEO no longer returns them.</div>
    </>}
  </>);
}

function UiChecks({ ui }) {
  const c = ui?.copilot, s = ui?.spot;
  const errs = (o) => Object.entries(o || {}).map(([k, n]) => `${ERROR_NAMES[k] || k} ${n}`).join(", ");
  return (<>
    <H>Copilot and web UI spot checks</H>
    {!c || c.status === "not_enabled" ? <Empty title="Copilot: not enabled" why={c?.note || "Copilot checks are not switched on."} />
      : <div className="rounded-xl p-3" style={{ background: "#FAFAFB", border: "1px solid #ECECEF", fontSize: 13, color: "#374151" }}>
        <div style={{ fontWeight: 700, color: "#111" }}>Copilot</div>
        {c.status === "no_data" ? <div style={{ color: "#6B7280" }}>{c.note}</div> : <div>
          {c.label || monthLabel(c.month_start) || "Month unknown"}{c.is_current_month ? "" : " (cached, not this month)"}: {c.runs} runs, {c.answered} answered, cited in {c.cited} of {c.answered}, named in {c.mentioned} of {c.answered}.
          {c.session_mode ? ` Session: ${SESSION_NAMES[c.session_mode] || c.session_mode}.` : ""}{c.proxy ? ` Proxy: ${c.proxy}.` : ""}
          {Object.keys(c.error_codes || {}).length ? <div style={{ color: "#B91C1C" }}>Runs without an answer: {errs(c.error_codes)}.</div> : null}
          {c.hidden_sources ? <div style={{ color: "#6B7280" }}>{c.hidden_sources} sources were hidden behind "+N" chips and could not be read.</div> : null}
        </div>}
        {c.job ? <div style={{ fontSize: 12, color: "#9CA3AF", marginTop: 4 }}>Last job {c.job.status || "unknown"}, {when(c.job.finished_at || c.job.created_at)}{c.job.error ? `: ${c.job.error}` : c.job.note ? `: ${c.job.note}` : ""}</div> : null}
      </div>}
    <div className="mt-2" />
    {!s || s.status !== "ok" ? <Empty title={s?.status === "no_data" ? "UI spot check: no result yet" : "UI spot check: not enabled"} why={s?.note || "Monthly UI spot checks are not switched on."} />
      : <>
        <Table head={["Web UI", "Status", "Agree with API", "Disagree", "Compared", "Session"]} rows={s.engines.map((e) => (
          <tr key={e.engine} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{engName(e.engine)}</td>
            <td className={td}>{e.status === "ok" ? <Pill tone="ok">ok</Pill> : <span style={{ color: e.status === "error" ? "#B91C1C" : "#9CA3AF" }}>{e.status === "not_run" ? "not run" : e.status || "unknown"}</span>}{e.note ? <div style={{ fontSize: 11.5, color: "#6B7280", maxWidth: 320 }}>{e.note}</div> : null}</td>
            <td className={td}>{na(e.agree)}</td><td className={td}>{na(e.disagree)}</td><td className={td}>{e.compared} of {e.prompts}</td>
            <td className={td}>{e.session_mode ? SESSION_NAMES[e.session_mode] || e.session_mode : grey("not available")}</td></tr>
        ))} />
        {s.engines.some((e) => e.details.some((x) => x.agree === false)) && <Table head={["Web UI", "Prompt", "Differs on", "Web UI answer", "API answer"]} rows={s.engines.flatMap((e) => e.details.filter((x) => x.agree === false).map((x, i) => (
          <tr key={`${e.engine}${i}`} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{engName(e.engine)}</td><td className={td} style={{ maxWidth: 320 }}>{x.prompt}</td>
            <td className={td}>{x.differs_on.map((k) => (k === "cited" ? "cited" : "named")).join(", ")}</td>
            <td className={td}>{x.ui ? `${x.ui.cited ? "cited" : "not cited"}, ${x.ui.mentioned ? "named" : "not named"}` : ""}</td>
            <td className={td}>{x.api ? `${x.api.cited ? "cited" : "not cited"}, ${x.api.mentioned ? "named" : "not named"}` : ""}</td></tr>
        )))} />}
        <div style={{ fontSize: 12, color: "#6B7280", marginTop: 4 }}>Month {s.month}. A sample of prompts is asked in each engine's web app and compared with the API answer for the same prompt on whether the site is cited and named. Spot checks are not counted in the scores.</div>
      </>}
  </>);
}

/* ---------------- Engine cards: ChatGPT, Bing, Copilot (shapes in src/lib/plugin/engineCards.js) ---------------- */
function EngineBox({ title, sub, children }) {
  return (
    <div className="rounded-xl p-4 mt-3" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>{title}</div>
      {sub ? <div style={{ fontSize: 12.5, color: "#6B7280" }}>{sub}</div> : null}
      {children}
    </div>
  );
}
const smallNote = (t) => <div style={{ fontSize: 12, color: "#6B7280", marginTop: 6 }}>{t}</div>;
const monthTag = (label, isCurrent) => (label ? `${label}${isCurrent === false ? " (cached, not this month)" : ""}` : "month unknown");
const runsLine = (t) => (t ? `${t.runs} runs, ${t.answered} answered${t.no_answer ? ` (${t.no_answer} without an answer)` : ""}, cited in ${t.cited} of ${t.answered} (${pct(t.citation_rate) || "no data"}), named in ${t.mentioned} of ${t.answered} (${pct(t.mention_rate) || "no data"})` : "");
const domainList = (list) => (list?.length ? list.map((x, i) => <span key={x.domain}>{i ? ", " : ""}{x.is_own ? <b>{x.domain}</b> : x.domain} {x.answers}</span>) : grey("none"));

function ChatgptCard({ c }) {
  if (!c || c.status === "error") return <EngineBox title="ChatGPT"><div className="mt-2"><Empty title="ChatGPT card not available" why={c?.note || "No ChatGPT data in this payload."} /></div></EngineBox>;
  const lm = c.llm_mentions;
  return (
    <EngineBox title="ChatGPT" sub={c.status === "ok" ? `AI answers of ${monthTag(c.label, c.is_current_month)}. Paid check, asked 3 times per prompt per month and cached until the 1st.` : null}>
      {c.status !== "ok" ? <div className="mt-2"><Empty title="No ChatGPT answers checked yet" why={c.note || "ChatGPT answers are checked once the prompt set is built."} /></div> : <>
        <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{runsLine(c.totals)}.{c.prompts_cited_label ? ` ${c.prompts_cited_label}.` : ""}</div>
        <div style={{ fontSize: 12.5, color: "#374151", marginTop: 4 }}>
          {c.sov ? <>Share of voice <b>{pct(c.sov.sov) || "not available"}</b>: this site named in {c.sov.brand_mentions ?? 0} of {c.sov.total_mentions ?? 0} brand mentions (weekly report of {date(c.sov.week_start)}).{c.sov.note ? ` ${c.sov.note}` : ""}</> : <span style={{ color: "#6B7280" }}>Share of voice: {c.sov_note}</span>}
        </div>
        <div style={{ fontSize: 12.5, color: "#374151", marginTop: 4 }}>Domains ChatGPT cited most: {domainList(c.top_cited_domains)}.</div>
        {c.per_prompt?.length > 0 && (
          <details className="mt-2">
            <summary style={{ cursor: "pointer", fontSize: 12.5, fontWeight: 600, color: "#111" }}>Prompt by prompt ({c.per_prompt.length})</summary>
            <div className="mt-2"><Table head={["Prompt", "Cited", "Named", "No answer"]} rows={c.per_prompt.map((p, i) => (
              <tr key={p.prompt_id || i} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td} style={{ maxWidth: 420 }}>{p.prompt_code ? <span style={{ color: "#9CA3AF" }}>{p.prompt_code} </span> : null}{p.prompt || grey("prompt text not stored")}</td>
                <td className={td}>{p.cited_label == null ? grey("no answer") : p.cited ? <Pill tone="ok">{p.cited_label}</Pill> : p.cited_label}</td>
                <td className={td}>{p.mentioned_label == null ? grey("no answer") : p.mentioned ? <Pill tone="warn">{p.mentioned_label}</Pill> : p.mentioned_label}</td>
                <td className={td}>{p.no_answer || ""}</td>
              </tr>))} /></div>
          </details>
        )}
        {c.trend?.length > 1 ? <div className="mt-2"><Table head={["Month", "Answered", "Cited", "Named", "Citation rate", "Mention rate"]} rows={c.trend.map((m) => (
          <tr key={m.month_start} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{m.label || monthLabel(m.month_start)}</td><td className={td}>{m.answered}</td><td className={td}>{m.cited}</td><td className={td}>{m.mentioned}</td><td className={td}>{pct(m.citation_rate) || grey("no data")}</td><td className={td}>{pct(m.mention_rate) || grey("no data")}</td></tr>))} /></div>
          : c.trend_note ? smallNote(c.trend_note) : null}
      </>}
      <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>ChatGPT mentions (DataForSEO LLM Mentions)</div>
        {lm?.rows?.length ? <>
          {lm.rows.map((r, i) => <div key={i}>{r.is_brand ? <b>This site</b> : r.name || r.target?.value || "competitor"}{r.target ? ` (${r.target.type === "domain" ? "domain" : "name"} ${r.target.value})` : ""}: {r.mentions == null ? "no mention count" : `${r.mentions} mentions`}{r.ai_search_volume != null ? `, AI search volume ${r.ai_search_volume}` : ""}{r.location ? `, ${r.location}` : ""}.</div>)}
          {smallNote(`${monthLabel(lm.month_start || lm.period) || "Month unknown"}, pulled once a month (paid) and reused until the 1st.`)}
        </> : <div style={{ color: "#6B7280" }}>{c.llm_mentions_note || "No ChatGPT mention data."}</div>}
      </div>
    </EngineBox>
  );
}

function BingEngineCard({ c }) {
  if (!c || c.status === "error") return <EngineBox title="Bing"><div className="mt-2"><Empty title="Bing card not available" why={c?.note || "No Bing data in this payload."} /></div></EngineBox>;
  const r = c.ranks, w = c.webmaster || {};
  return (
    <EngineBox title="Bing" sub="Bing results also feed Copilot and ChatGPT search.">
      <div className="mt-2" style={{ fontSize: 12.5, color: "#374151" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>Bing ranks for the shortlist</div>
        {!r ? <div style={{ color: "#6B7280" }}>{c.ranks_note}</div> : <>
          <div>{monthTag(r.label, r.paid?.is_current_month)}{r.location ? `, ${r.location}` : ""}, top {r.depth ?? 30} results: found for {r.summary.found} of {r.summary.checked} keywords, {r.summary.top3} in the top 3, {r.summary.top10} in the top 10{r.summary.avg_rank != null ? `, average rank ${r.summary.avg_rank}` : ""}.{r.summary.errors ? ` ${r.summary.errors} could not be checked and are retried.` : ""}</div>
          {smallNote(`From DataForSEO, checked once a month (paid). ${paidLine(r.paid)}`)}
          {r.items?.length > 0 && <div className="mt-2"><Table head={["Keyword", "Bing rank", "Page", "Top domains"]} rows={r.items.slice(0, 30).map((x, i) => (
            <tr key={`${x.keyword}${i}`} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td}>{x.keyword}</td>
              <td className={td}>{x.status === "error" ? <span title={x.error || ""} style={{ color: "#B91C1C" }}>not checked</span> : x.rank != null ? <b>#{x.rank}</b> : grey(`not in top ${r.depth ?? 30}`)}</td>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 260 }}>{x.url || ""}</td>
              <td className={td} style={{ fontSize: 12, maxWidth: 260 }}>{x.top_domains?.length ? x.top_domains.join(", ") : grey("none")}</td>
            </tr>))} /></div>}
        </>}
      </div>
      <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>Bing Webmaster Tools</div>
        {w.error && <div style={{ color: "#9A3412" }}>{w.error}</div>}
        {w.totals ? <div>{w.site_url || "Connected"}{w.window ? `, ${w.window}` : ""}: {w.totals.clicks ?? 0} clicks, {w.totals.impressions ?? 0} impressions, {w.totals.queries ?? 0} searches. Pulled {when(w.created_at)} (free, weekly).</div> : null}
        {w.note && <div style={{ color: "#6B7280" }}>{w.note}</div>}
        {w.top_queries?.length > 0 && <div className="mt-2"><Table head={["Bing search", "Impressions", "Clicks", "Position"]} rows={w.top_queries.slice(0, 10).map((q, i) => (
          <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{q.query}</td><td className={td}>{q.impressions ?? ""}</td><td className={td}>{q.clicks ?? ""}</td><td className={td}>{q.position ?? ""}</td></tr>))} /></div>}
        {w.crawl_issues && <div className="mt-1">{w.crawl_issues.error ? `Crawl issues could not be read: ${w.crawl_issues.error}` : w.crawl_issues.total ? `Bing crawl issues: ${w.crawl_issues.total} URLs (${Object.entries(w.crawl_issues.by_issue || {}).map(([k, n]) => `${k} ${n}`).join(", ") || "no issue type given"}).` : "Bing reports no crawl issues."}</div>}
      </div>
    </EngineBox>
  );
}

const SRC_NAMES = { api: "Bing Webmaster API", csv: "AI Performance CSV upload", browser: "Copilot browser checks" };
function CopilotCard({ c }) {
  if (!c || c.status === "error") return <EngineBox title="Copilot"><div className="mt-2"><Empty title="Copilot card not available" why={c?.note || "No Copilot data in this payload."} /></div></EngineBox>;
  const b = c.browser, csv = c.csv;
  const cites = (rows, key, head) => <div className="mt-2"><Table head={[head, "Citations", "Impressions", "Clicks"]} rows={rows.slice(0, 15).map((x, i) => (
    <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 360 }}>{x[key]}</td><td className={td}>{na(x.citations)}</td><td className={td}>{na(x.impressions)}</td><td className={td}>{na(x.clicks)}</td></tr>))} /></div>;
  return (
    <EngineBox title="Copilot" sub={c.status === "ok" ? `Main source: ${SRC_NAMES[c.source] || c.source}.` : null}>
      <div className="mt-2" style={{ fontSize: 12.5, color: "#374151" }}>
        {(c.sources || []).map((s) => (
          <div key={s.source} className="flex gap-2 items-start mt-1">
            <Pill tone={s.available ? "ok" : "idle"}>{s.available ? "in use" : "not available"}</Pill>
            <span><b>{SRC_NAMES[s.source] || s.source}</b>{s.last_import_at ? `, last upload ${when(s.last_import_at)}` : ""}{s.last_run_at ? `, last run ${when(s.last_run_at)}` : ""}{s.note ? `. ${s.note}` : ""}</span>
          </div>
        ))}
      </div>
      {c.status !== "ok" && <div className="mt-3"><Empty title="Copilot: not connected" why={c.note} /></div>}
      {csv && <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>Copilot citations from the AI Performance CSV</div>
        <div style={{ color: "#6B7280" }}>{csv.queries_import_at ? `Queries file uploaded ${date(csv.queries_import_at)}. ` : "No queries file uploaded. "}{csv.pages_import_at ? `Pages file uploaded ${date(csv.pages_import_at)}.` : "No pages file uploaded."}</div>
        {csv.by_page?.length > 0 && cites(csv.by_page, "page", "Cited page")}
        {csv.by_query?.length > 0 && cites(csv.by_query, "query", "Grounding query")}
      </div>}
      {b && <div className="mt-3" style={{ fontSize: 12.5, color: "#374151" }}>
        <div style={{ fontWeight: 600, color: "#111" }}>Copilot browser checks, {monthTag(b.label)}</div>
        <div>{runsLine(b.totals)}. Domains cited most: {domainList(b.top_cited_domains)}.</div>
        {b.by_page?.length > 0 && <div className="mt-2"><Table head={["Page of this site cited", "Answers"]} rows={b.by_page.slice(0, 15).map((x) => (
          <tr key={x.page} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{x.page}</td><td className={td}>{x.answers}</td></tr>))} /></div>}
      </div>}
    </EngineBox>
  );
}

function EngineCards({ cards }) {
  return (<>
    <H>ChatGPT, Bing and Copilot</H>
    {!cards ? <Empty title="No engine cards yet" why="The per engine cards are built from stored data after the first analysis." /> : <>
      <ChatgptCard c={cards.chatgpt} />
      <BingEngineCard c={cards.bing} />
      <CopilotCard c={cards.copilot} />
    </>}
  </>);
}

const PART_NAMES = { technical: "Technical", on_page: "On page", rankings: "Rankings (top 10)", citations: "Cited by AI", mentions: "Named by AI", readiness: "AI readiness" };

function ScoreCard({ title, score, parts, what }) {
  const tone = score == null ? "#9CA3AF" : score >= 80 ? "#047857" : score >= 50 ? "#B45309" : "#B91C1C";
  return (
    <div className="rounded-xl p-4 flex-1" style={{ background: "#fff", border: "1px solid #ECECEF", minWidth: 260 }}>
      <div style={{ fontSize: 13, color: "#6B7280", fontWeight: 600 }}>{title}</div>
      <div style={{ fontSize: 34, fontWeight: 800, color: tone, lineHeight: 1.1 }}>{score == null ? "No data" : <>{score}<span style={{ fontSize: 16, color: "#9CA3AF" }}> / 100</span></>}</div>
      <div style={{ fontSize: 12, color: "#6B7280", margin: "4px 0 8px" }}>{what}</div>
      {Object.entries(parts || {}).map(([k, v]) => (
        <div key={k} className="flex items-center gap-2" style={{ fontSize: 12.5, color: "#374151", marginTop: 4 }}>
          <span style={{ width: 130 }}>{PART_NAMES[k] || k}</span>
          <span className="flex-1 rounded-full overflow-hidden" style={{ height: 6, background: "#F1F1F4" }}><span style={{ display: "block", height: 6, width: `${v ?? 0}%`, background: v == null ? "transparent" : RUST }} /></span>
          <span style={{ width: 52, textAlign: "right", color: v == null ? "#9CA3AF" : "#111" }}>{v == null ? "no data" : `${v}`}</span>
        </div>
      ))}
    </div>
  );
}

// Keyword set items repeat once per target location; count distinct keywords.
const kwCount = (ks) => new Set((ks?.items || []).map((i) => String(i.keyword).toLowerCase())).size;
const NA = () => <span style={{ color: "#9CA3AF" }}>not available</span>;
const na = (v, f = (x) => x) => (v == null ? <NA /> : f(v));
const WEIGHT_LABELS = { relevance: "Business relevance", volume: "Search volume", winnability: "Winnability (position 4 to 20)", intent: "Intent" };
const METRICS_SOURCE = { dataforseo_ranked: "DataForSEO ranked keywords", dataforseo_overview: "DataForSEO keyword overview", gsc_only: "Search Console only", manual: "typed by hand, not measured yet" };
const scoreTitle = (k) => {
  const parts = k.score_parts ? Object.entries(WEIGHT_LABELS).map(([key, label]) => `${label}: ${k.score_parts[key] == null ? "not available" : k.score_parts[key]}`) : ["Score parts not available"];
  return [...parts, `Metrics: ${METRICS_SOURCE[k.metrics_source] || "not available"}`].join("\n");
};

function WeightsPanel({ d, siteId, act, reload, editable }) {
  const cur = d.shortlist.weights;
  const [w, setW] = useState(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => { if (cur?.weights) setW(Object.fromEntries(Object.keys(WEIGHT_LABELS).map((k) => [k, String(cur.weights[k] ?? "")]))); }, [cur?.version, JSON.stringify(cur?.weights || null)]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!cur || !w) return null;
  const nums = Object.keys(WEIGHT_LABELS).map((k) => Number(w[k]));
  const valid = nums.every((n) => w && Number.isFinite(n) && n >= 0) && nums.some((n) => n > 0);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true); setMsg("");
    try {
      const r = await act({ action: "weights_save", site_id: siteId, weights: Object.fromEntries(Object.keys(WEIGHT_LABELS).map((k) => [k, Number(w[k])])) });
      setMsg(`Saved as version ${r.version}. The next analysis scores the shortlist with these weights.`);
      reload();
    } catch (err) { setMsg(err.message); }
    setSaving(false);
  };
  const used = d.shortlist.keyword_set?.weights_version;
  return (
    <form onSubmit={save} className="rounded-xl p-3 mt-2" style={{ background: "#FAFAFB", border: "1px solid #ECECEF" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "#111" }}>Scoring weights</div>
      <div style={{ fontSize: 12, color: "#6B7280", margin: "2px 0 8px" }}>
        {cur.is_default ? "Using the default weights." : `Version ${cur.version}, saved ${when(cur.created_at)}.`} The next analysis uses the saved weights; they are scaled so they add up to 1.
        {used != null ? ` The shortlist below was scored with version ${used}.` : ""}
      </div>
      <div className="flex flex-wrap gap-3 items-end">
        {Object.entries(WEIGHT_LABELS).map(([k, label]) => (
          <label key={k} style={{ fontSize: 12.5, color: "#374151" }}>
            <div>{label}</div>
            <input type="number" min={0} step="any" value={w[k]} disabled={!editable || saving}
              onChange={(e) => setW({ ...w, [k]: e.target.value })} style={{ ...inputStyle, width: 120, marginTop: 4 }} />
          </label>
        ))}
        {editable && <button type="submit" disabled={saving || !valid} style={btn(true)}>{saving ? "Saving…" : "Save weights"}</button>}
      </div>
      {!valid && <div style={{ fontSize: 12, color: "#B91C1C", marginTop: 6 }}>Each weight must be 0 or more, and at least one above 0.</div>}
      {msg && <div style={{ fontSize: 12.5, color: "#374151", marginTop: 6 }}>{msg}</div>}
    </form>
  );
}

function GeoTab({ d, siteId, act, reload }) {
  const [kwEdit, setKwEdit] = useState(null); // { from, to }
  const [pEdit, setPEdit] = useState(null); // { prompt_id, prompt, campaign, target_url }
  const [newKw, setNewKw] = useState("");
  const [newPrompt, setNewPrompt] = useState("");
  const [campaign, setCampaign] = useState("Citation Commercial");
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState("");
  const edit = async (payload, done) => {
    setWorking(true); setMsg("");
    try { const r = await act({ site_id: siteId, ...payload }); setMsg(done(r)); reload(); } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const editable = d.capabilities?.shortlist_editing;
  const small = { fontSize: 12, fontWeight: 600, color: "#B91C1C", textDecoration: "underline" };
  const w = d.measure.weeks[0] || null;
  const t = d.target;
  const kw = d.shortlist.keyword_set;
  // Copilot is shown only once it has runs (it needs the VPS browser collector).
  const engCols = (t.engines_latest?.copilot?.runs || t.engines_latest?.copilot?.no_answer) ? [...MEASURED, "copilot"] : MEASURED;
  return (
    <div>
      <div className="flex flex-wrap gap-3 mt-3">
        <ScoreCard title="SEO score" score={w?.seo_score ?? null} parts={w?.seo_parts} what="How close the site is to fully optimised for Google." />
        <ScoreCard title="GEO score" score={w?.geo_score ?? null} parts={w?.geo_parts} what="How close the site is to being cited and named by AI answers." />
      </div>
      {w ? <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 8 }}>Week of {date(w.week_start)}, updated {when(w.created_at)}.{w.missing?.length ? ` Not in the score yet: ${w.missing.join(", ")}.` : ""} Every recommendation is aimed at taking both scores to 100.{w.ruleset_version ? ` Ruleset ${w.ruleset_version}.` : ""}</div>
        : <div className="mt-3"><Empty title="No scores yet" why="Scores are worked out after the first analysis and AI answer check. They update every week on their own." /></div>}
      {w && (d.narratives?.weekly ? <div className="mt-3"><NarrativeCard n={d.narratives.weekly} title="Written summary" /></div>
        : <div className="mt-3"><Empty title="No written summary yet" why={d.narratives?.weekly_note || "No written summary this month yet."} /></div>)}

      <H>{t.ai_period?.fallback_previous_month ? `AI answers, cached from ${t.ai_period.label || monthLabel(t.ai_period.month_start)}` : "AI answers this month"}</H>
      <AiPeriodLine p={t.ai_period} />
      <Table head={["Engine", "Answers", "Cited the site", "Named the business"]} rows={engCols.map((k) => {
        const e = t.engines_latest?.[k] || { runs: 0, cited: 0, mentioned: 0 };
        return (<tr key={k} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{ENGINE_NAMES[k]}</td><td className={td}>{e.runs}{e.no_answer ? <span style={{ color: "#9CA3AF" }}> (no AI answer for {e.no_answer} more)</span> : null}</td>
          <td className={td}>{e.runs ? `${e.cited} of ${e.runs}` : <span style={{ color: "#9CA3AF" }}>no runs</span>}</td>
          <td className={td}>{e.runs ? `${e.mentioned} of ${e.runs}` : <span style={{ color: "#9CA3AF" }}>no runs</span>}</td></tr>);
      })} />
      {w && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6 }}>Citation rate {pct(w.citation_rate)}, mention rate {pct(w.mention_rate)}, share of voice {pct(w.share_of_voice)}.{w.runs_per_prompt_max ? ` Up to ${w.runs_per_prompt_max} runs per prompt per engine ${w.ai_period ? `in ${w.ai_period.period ? monthLabel(w.ai_period.period) : "the month"}` : "in this report"}.` : ""}{w.brand_extraction_failed_runs ? ` Brand extraction failed on ${w.brand_extraction_failed_runs} answers.` : ""}</div>}
      <SovByEngine m={d.measure} />

      {t.prompt_rates?.length > 0 && (<>
        <H>Prompt by prompt</H>
        <div style={{ fontSize: 12, color: "#6B7280", marginBottom: 4 }}>{t.ai_period?.label || monthLabel(t.latest_month) || ""}{t.ai_period?.fallback_previous_month ? " (cached from the previous month)" : ""}. Each prompt is asked up to {t.ai_period?.runs_planned || 3} times per engine per month; each cell shows in how many of the answered runs the site was cited (linked) and named.</div>
        <Table head={["Prompt", ...engCols.map((k) => ENGINE_NAMES[k])]} rows={t.prompt_rates.map((r, i) => (
          <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td} style={{ maxWidth: 360 }}>{r.prompt_code ? <span style={{ color: "#9CA3AF" }}>{r.prompt_code} </span> : null}{r.prompt}</td>
            {engCols.map((k) => <td key={k} className={td}><RunsCell e={r.engines?.[k]} planned={t.ai_period?.runs_planned} /></td>)}</tr>
        ))} />
      </>)}

      {w?.tracked_competitors?.length > 0 && (
        <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6 }}>
          Competitors from your business profile, answers naming them {w.ai_period ? "this month" : "in this report"}: {w.tracked_competitors.map((c) => `${c.competitor} ${c.answers}`).join(", ")}.
        </div>
      )}
      {w?.top_brands?.length > 0 && (<>
        <H>Who AI answers name instead</H>
        <Table head={["Brand", "Answers naming it"]} rows={w.top_brands.map((b, i) => (<tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{b.brand}{b.competitor ? <span style={{ color: "#92400E" }}> (your competitor)</span> : ""}</td><td className={td}>{b.answers}</td></tr>))} />
      </>)}
      <LlmMentions lm={d.llm_mentions} />
      <UiChecks ui={d.ui_checks} />
      <EngineCards cards={d.engine_cards} />

      <H>Keyword shortlist</H>
      {msg && <div style={{ fontSize: 12.5, color: "#374151", margin: "6px 0" }}>{msg}</div>}
      {(d.shortlist.shortlist_note || kw?.shortlist_note) && <div style={{ fontSize: 12.5, color: "#92400E", margin: "6px 0" }}>{d.shortlist.shortlist_note || kw.shortlist_note}</div>}
      {kw && <div style={{ fontSize: 12.5, color: "#6B7280", margin: "6px 0" }}>{kw.metrics_paid
        ? `Volume, difficulty and intent from DataForSEO, fetched ${date(kw.metrics_fetched_at)} (monthly). ${paidLine(kw.metrics_paid)}`
        : "Volume, difficulty and intent come from DataForSEO, fetched once a month and reused until the 1st."} Keywords added by hand are measured in the next monthly pull.</div>}
      <WeightsPanel d={d} siteId={siteId} act={act} reload={reload} editable={editable && d.capabilities?.shortlist_weights} />
      {kw ? <Table head={["Keyword", "Location", "Position", "Volume", "Difficulty", "Intent", "SERP features", "Score", "Page", ...(editable ? [""] : [])]} rows={kw.items.map((k, i) => (
        <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
          <td className={td}>{kwEdit && kwEdit.row === i
            ? <form className="flex gap-1 flex-wrap items-center" onSubmit={(e) => { e.preventDefault(); const to = kwEdit.to.trim(); if (to) edit({ action: "keyword_edit", from: k.keyword, to }, (r) => { setKwEdit(null); return `Renamed "${k.keyword}" to "${r.keyword}". ${r.metrics_kept ? "Its numbers are kept." : "Its numbers are cleared until the next monthly keyword pull measures the new text."} The rename stays in future shortlists.`; }); }}>
                <input autoFocus value={kwEdit.to} onChange={(e) => setKwEdit({ ...kwEdit, to: e.target.value })} maxLength={120} style={{ ...inputStyle, padding: "5px 8px", minWidth: 200 }} />
                <button type="submit" disabled={working || kwEdit.to.trim().length < 2} style={{ ...small, color: RUST }}>Save</button>
                <button type="button" onClick={() => setKwEdit(null)} style={{ ...small, color: "#6B7280" }}>Cancel</button>
              </form>
            : <>{k.keyword}{k.source === "manual" ? <span style={{ color: "#9CA3AF" }}> (added by hand)</span> : k.edited_from ? <span style={{ color: "#9CA3AF" }}> (renamed from {k.edited_from})</span> : null}</>}</td>
          <td className={td}>{na(k.location)}</td>
          <td className={td}>{k.position ?? (k.location != null && kw.locations?.[0] != null && k.location !== kw.locations[0] ? <NA /> : "not ranking")}</td>
          <td className={td}>{na(k.volume, (v) => `${v}/month`)}{k.impressions != null ? <div style={{ color: "#9CA3AF", fontSize: 11.5 }}>{k.impressions} impressions</div> : null}</td>
          <td className={td}>{na(k.difficulty)}</td>
          <td className={td}>{na(k.intent)}</td>
          <td className={td} style={{ maxWidth: 180 }}>{na(k.serp_features, (v) => (v.length ? v.join(", ") : "none"))}</td>
          <td className={td} title={scoreTitle(k)} style={{ cursor: "help" }}>{na(k.score)}</td>
          <td className={td} style={{ maxWidth: 280, wordBreak: "break-all" }}>{k.url || ""}</td>
          {editable && <td className={td} style={{ whiteSpace: "nowrap" }}>
            <button disabled={working} style={{ ...small, color: RUST, marginRight: 8 }} onClick={() => setKwEdit({ row: i, from: k.keyword, to: k.keyword })}>Edit</button>
            <button disabled={working} style={small} onClick={() => edit({ action: "shortlist_edit", remove: [k.keyword] }, () => `Removed "${k.keyword}". It stays out of future shortlists.`)}>Remove</button></td>}</tr>
      ))} /> : <Empty title="No shortlist yet" why={d.shortlist.note} />}
      {editable && kw && (
        <form className="flex gap-2 flex-wrap items-center mt-2" onSubmit={(e) => { e.preventDefault(); const add = newKw.split(/[,\n]/).map((x) => x.trim()).filter(Boolean); if (add.length) edit({ action: "shortlist_edit", add }, (r) => { setNewKw(""); return `Shortlist saved: ${r.count} keywords. Added keywords stay in future shortlists.`; }); }}>
          <input value={newKw} onChange={(e) => setNewKw(e.target.value)} maxLength={2000} placeholder="Add keywords, separated by commas" style={{ ...inputStyle, minWidth: 320 }} />
          <button type="submit" disabled={working || !newKw.trim()} style={btn(true)}>{working ? "Saving…" : "Add keywords"}</button>
        </form>
      )}

      <H>Prompt set</H>
      {d.shortlist.prompts.length ? <Table head={["Code", "Campaign", "Prompt", "Target page", "Based on", ...(editable ? [""] : [])]} rows={d.shortlist.prompts.map((p, i) => (
        pEdit && pEdit.prompt_id === p.prompt_id
          ? <tr key={i} style={{ borderTop: "1px solid #F1F1F4", background: "#FAFAFB" }}><td className={td}>{p.code}</td>
              <td className={td}><select value={pEdit.campaign} onChange={(e) => setPEdit({ ...pEdit, campaign: e.target.value })} style={{ ...inputStyle, padding: "5px 8px" }}>
                {["Citation Commercial", "Mentions", "Citation Information"].map((c) => <option key={c}>{c}</option>)}</select></td>
              <td className={td}><textarea autoFocus value={pEdit.prompt} onChange={(e) => setPEdit({ ...pEdit, prompt: e.target.value })} maxLength={400} rows={2} style={{ ...inputStyle, padding: "5px 8px", minWidth: 300, width: "100%" }} /></td>
              <td className={td}><input value={pEdit.target_url} onChange={(e) => setPEdit({ ...pEdit, target_url: e.target.value })} placeholder={`https://${d.site.host}/page or empty`} style={{ ...inputStyle, padding: "5px 8px", minWidth: 200 }} /></td>
              <td className={td}>{p.source === "manual" ? "added by hand" : p.source_query || ""}</td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>
                <button disabled={working || pEdit.prompt.trim().length < 10} style={{ ...small, color: RUST, marginRight: 8 }} onClick={() => edit({ action: "prompt_edit", prompt_id: p.prompt_id, prompt: pEdit.prompt, campaign: pEdit.campaign, ...((pEdit.target_url.trim() || null) !== (p.target_url || null) ? { target_url: pEdit.target_url.trim() || null } : {}) }, (r) => { setPEdit(null); return `Prompt ${r.code} changed (${r.changed.join(", ")}). Prompt set version ${r.version}; the changed prompt is asked in the next AI answer check. A changed or new prompt is a new paid check, even within this month.`; })}>Save</button>
                <button disabled={working} style={{ ...small, color: "#6B7280" }} onClick={() => setPEdit(null)}>Cancel</button></td></tr>
          : <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{p.code}</td><td className={td}>{p.campaign}</td><td className={td} style={{ maxWidth: 420 }}>{p.prompt}</td>
              <td className={td} style={{ maxWidth: 220, wordBreak: "break-all" }}>{na(p.target_url)}</td><td className={td}>{p.source === "manual" ? "added by hand" : p.source_query || ""}</td>
              {editable && <td className={td} style={{ whiteSpace: "nowrap" }}>
                <button disabled={working} style={{ ...small, color: RUST, marginRight: 8 }} onClick={() => setPEdit({ prompt_id: p.prompt_id, prompt: p.prompt || "", campaign: p.campaign || "Citation Information", target_url: p.target_url || "" })}>Edit</button>
                <button disabled={working} style={small} onClick={() => edit({ action: "prompts_edit", remove_ids: [p.id] }, (r) => `Prompt ${p.code} removed. The set now has ${r.count} prompts.`)}>Remove</button></td>}</tr>
      ))} /> : <Empty title="No prompt set yet" why="It is written from the keyword shortlist and real Search Console questions after the first analysis." />}
      {editable && d.shortlist.prompts.length > 0 && (
        <form className="flex gap-2 flex-wrap items-center mt-2" onSubmit={(e) => { e.preventDefault(); edit({ action: "prompts_edit", add: [{ prompt: newPrompt, campaign }] }, (r) => { setNewPrompt(""); return `Prompt added. The set now has ${r.count} prompts; new prompts are asked in the next AI answer check. A new prompt is a new paid check, even within this month.`; }); }}>
          <input value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} minLength={10} maxLength={400} placeholder="Add a prompt, as a buyer would ask an AI assistant" style={{ ...inputStyle, minWidth: 380, flex: 1 }} />
          <select value={campaign} onChange={(e) => setCampaign(e.target.value)} style={inputStyle}>
            {["Citation Commercial", "Mentions", "Citation Information"].map((c) => <option key={c}>{c}</option>)}
          </select>
          <button type="submit" disabled={working || newPrompt.trim().length < 10} style={btn(true)}>{working ? "Saving…" : "Add prompt"}</button>
        </form>
      )}

      {t.runs?.length > 0 && (<>
        <H>Latest AI answers</H>
        <Table head={["When", "Engine", "Run", "Prompt", "Result", "Session", "Location", "Web search", "Sources cited"]} rows={t.runs.slice(0, 40).map((r) => (
          <tr key={r.id} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{when(r.captured_at)}</td><td className={td}>{engName(r.engine)}{r.purpose === "ui_spot_check" ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>monthly spot check</div> : null}</td>
            <td className={td}>{r.run_number != null ? `${r.run_number}${r.runs_planned ? ` of ${r.runs_planned}` : ""}` : grey("not recorded")}</td>
            <td className={td} style={{ maxWidth: 300 }}>{r.prompt}</td>
            <td className={td}>{!r.has_answer ? <span style={{ color: r.error_code ? "#B91C1C" : "#9CA3AF" }}>{r.error_code ? `No answer: ${ERROR_NAMES[r.error_code] || r.error_code}` : "No AI answer"}</span> : r.cited ? <Pill tone="ok">Cited</Pill> : r.mentioned ? <Pill tone="warn">Named</Pill> : "Not cited"}
              {r.brands_status === "failed" ? <div style={{ fontSize: 11, color: "#B45309" }}>brand extraction failed</div> : null}</td>
            <td className={td}>{r.session_mode ? SESSION_NAMES[r.session_mode] || r.session_mode : grey("not recorded")}{r.proxy ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>proxy: {r.proxy}</div> : null}</td>
            <td className={td} style={{ maxWidth: 200 }}>{r.location ? `${r.location}${r.location_code && r.location_code !== r.location ? ` (${r.location_code})` : ""}` : grey("none")}{r.location_note ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{r.location_note}</div> : null}</td>
            <td className={td} title={r.web_search_evidence || ""}>{webSearchText(r)}</td>
            <td className={td} style={{ maxWidth: 280, wordBreak: "break-all", color: "#6B7280" }}>{(r.cited_urls || []).slice(0, 4).join(", ")}{r.hidden_source_count ? ` (+${r.hidden_source_count} hidden)` : ""}</td></tr>
        ))} />
      </>)}

      {d.measure.weeks.length > 0 && (<>
        <H>Week by week</H>
        <Table head={["Week", "SEO", "GEO", "Cited", "Named", "Share of voice", "Avg rank", "Clicks", "AI visits"]} rows={d.measure.weeks.map((x, i) => (
          <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{date(x.week_start)}</td><td className={td}>{x.seo_score ?? ""}</td><td className={td}>{x.geo_score ?? ""}</td>
            <td className={td}>{pct(x.citation_rate)}</td><td className={td}>{pct(x.mention_rate)}</td><td className={td}>{pct(x.share_of_voice)}</td>
            <td className={td}>{x.avg_rank ?? ""}</td><td className={td}>{x.gsc_clicks ?? ""}</td><td className={td}>{x.ai_referral_sessions ?? ""}</td></tr>
        ))} />
      </>)}
    </div>
  );
}

/* ---------------- Stage 07 Measure: deltas, CTR buckets, per target, timeline, verdicts, shortlist feedback ---------------- */
// Every number here was worked out by the engine and stored on the weekly report (measure_targets.py);
// nothing is computed in the browser except formatting. A missing side shows the engine's reason.
const METRIC_NAMES = { seo_score: "SEO score", geo_score: "GEO score", gsc_clicks: "Search Console clicks", gsc_impressions: "Search Console impressions",
  gsc_ctr: "Search Console CTR", gsc_avg_position: "Search Console average position", gsc_position: "Search Console position",
  rank_avg: "Average rank (rank checker)", rank_top3: "Keywords in the top 3", rank_top10: "Keywords in the top 10", rank: "Rank (rank checker)",
  citation_rate: "Cited by AI", mention_rate: "Named by AI", share_of_voice: "Share of voice" };
const RATE_METRICS = new Set(["gsc_ctr", "citation_rate", "mention_rate", "share_of_voice"]);
const isRate = (m) => RATE_METRICS.has(m) || String(m).startsWith("sov.");
const metricName = (m) => (String(m).startsWith("sov.") ? `Share of voice, ${ENGINE_NAMES[m.slice(4)] || m.slice(4)}` : METRIC_NAMES[m] || m);
const round2 = (v) => Math.round(v * 100) / 100;
const fmtMetric = (m, v) => (v == null ? null : isRate(m) ? `${Math.round(v * 1000) / 10}%` : typeof v === "number" ? String(round2(v)) : String(v));
const periodText = (p) => (!p ? "" : /^\d{4}-\d{2}$/.test(String(p)) ? monthLabel(p) : String(p));

function DeltaCell({ x, small = false }) {
  const fs = small ? 12 : 13;
  if (!x) return <span style={{ color: "#9CA3AF", fontSize: fs }}>not available</span>;
  if (x.change == null) return <span style={{ color: "#9CA3AF", fontSize: fs }}>not available{x.reason_if_null ? `: ${x.reason_if_null}` : ""}</span>;
  if (x.change === 0) return <span style={{ color: "#6B7280", fontSize: fs }}>no change</span>;
  const good = x.better === "lower" ? x.change < 0 : x.change > 0;
  const ch = isRate(x.metric) ? `${x.change > 0 ? "+" : ""}${Math.round(x.change * 1000) / 10} pts` : `${x.change > 0 ? "+" : ""}${round2(x.change)}`;
  return (
    <span style={{ fontSize: fs }}>
      <span style={{ color: good ? "#166534" : "#B91C1C", fontWeight: 600 }} aria-label={good ? "better" : "worse"}>{x.change > 0 ? "↑" : "↓"} {ch}</span>
      {x.change_pct != null && !isRate(x.metric) ? <span style={{ color: "#6B7280" }}> ({x.change_pct > 0 ? "+" : ""}{x.change_pct}%)</span> : null}
      <span style={{ color: "#9CA3AF" }}> {good ? "better" : "worse"}</span>
      {x.previous != null ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>from {fmtMetric(x.metric, x.previous)}{x.period_previous ? `, ${periodText(x.period_previous)}` : ""}</div> : null}
    </span>
  );
}

function DeltasTable({ deltas }) {
  if (!deltas) return null;
  const last = deltas.vs_last_week || [];
  const base = new Map((deltas.vs_baseline || []).map((x) => [x.metric, x]));
  const metrics = [...last.map((x) => x.metric), ...(deltas.vs_baseline || []).map((x) => x.metric).filter((m) => !last.some((x) => x.metric === m))];
  const byLast = new Map(last.map((x) => [x.metric, x]));
  return (<>
    <Table head={["Measure", "Now", "Vs last week (AI: vs last month)", "Vs baseline"]} rows={metrics.map((m) => {
      const a = byLast.get(m), b = base.get(m), cur = a || b;
      return (
        <tr key={m} style={{ borderTop: "1px solid #F1F1F4" }}>
          <td className={td}>{metricName(m)}<div style={{ fontSize: 11, color: "#9CA3AF" }}>{cur?.cadence === "monthly" ? "monthly (paid AI runs)" : "weekly (free data)"}</div></td>
          <td className={td}>{fmtMetric(m, cur?.current) ?? grey("no data")}{cur?.period_current ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{periodText(cur.period_current)}</div> : null}</td>
          <td className={td} style={{ maxWidth: 300 }}><DeltaCell x={a} /></td>
          <td className={td} style={{ maxWidth: 300 }}><DeltaCell x={b} /></td>
        </tr>
      );
    })} />
    <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 4 }}>
      {deltas.baseline ? `Baseline: ${periodText(deltas.baseline.period) || "unknown month"}${deltas.baseline.complete ? ", frozen" : ", not complete yet"}, keyword set v${deltas.baseline.keyword_set_version ?? "?"}, prompt set v${deltas.baseline.prompt_set_version ?? "?"}${deltas.baseline.search_week ? `; search numbers from the week of ${date(deltas.baseline.search_week)}` : ""}. ` : "No baseline frozen yet. "}
      {deltas.method || ""}
    </div>
  </>);
}

function CtrBuckets({ cb }) {
  const [kind, setKind] = useState("queries");
  const [side, setSide] = useState("vs_last_week");
  if (!cb) return null;
  const s = cb[kind]?.[side];
  return (<>
    <div className="flex flex-wrap gap-2 items-center" style={{ marginBottom: 6 }}>
      <select value={kind} onChange={(e) => setKind(e.target.value)} style={inputStyle} aria-label="Queries or pages"><option value="queries">Queries</option><option value="pages">Pages</option></select>
      <select value={side} onChange={(e) => setSide(e.target.value)} style={inputStyle} aria-label="Compared with"><option value="vs_last_week">Vs last week</option><option value="vs_baseline">Vs baseline</option></select>
      {s?.period_current ? <span style={{ fontSize: 12, color: "#6B7280" }}>Search Console pull of {date(s.period_current)} against {date(s.period_previous)}</span> : null}
    </div>
    {!s || !s.buckets?.length ? <Empty title="No CTR comparison" why={s?.reason_if_null || "No rows sit in the same position bucket on both sides."} /> : (
      <Table head={["Position bucket", "Rows", "CTR now", "CTR before", "Change", "Clicks (now, before)", "Impressions (now, before)"]} rows={s.buckets.map((b) => (
        <tr key={b.bucket} style={{ borderTop: "1px solid #F1F1F4" }}>
          <td className={td}>{b.bucket}</td><td className={td}>{b.rows}</td>
          <td className={td}>{fmtMetric("gsc_ctr", b.ctr_current) ?? grey("no data")}</td><td className={td}>{fmtMetric("gsc_ctr", b.ctr_previous) ?? grey("no data")}</td>
          <td className={td}><DeltaCell x={{ metric: "gsc_ctr", change: b.change, better: "higher", reason_if_null: "no impressions on one side" }} /></td>
          <td className={td}>{b.clicks_current}, {b.clicks_previous}</td><td className={td}>{b.impressions_current}, {b.impressions_previous}</td>
        </tr>
      ))} />
    )}
    {s && s.reason_if_null == null && (
      <div style={{ fontSize: 12, color: "#6B7280", marginTop: 6 }}>
        {s.moved_count ? `${s.moved_count} ${kind === "queries" ? "queries" : "pages"} changed bucket, so their CTR is not compared: ${(s.moved || []).slice(0, 8).map((m) => `${m.key} (${m.label})`).join("; ")}${s.moved_count > 8 ? ` and ${s.moved_count - 8} more` : ""}. ` : "No row changed bucket. "}
        {s.new_rows ? `${s.new_rows} new this time. ` : ""}{s.gone_rows ? `${s.gone_rows} no longer in the data.` : ""}
      </div>
    )}
    {cb.method && <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 4 }}>{cb.method}</div>}
  </>);
}

function KofN({ c, label }) {
  if (!c) return grey("no prompt");
  if (!c.runs) return grey("no answered run");
  const pe = Object.entries(c.per_engine || {});
  return (<div>{c[label]}{pe.length ? <div style={{ fontSize: 11, color: "#9CA3AF" }}>{pe.map(([e, v]) => `${ENGINE_NAMES[e] || e} ${v[label] || "0 of 0"}`).join(", ")}</div> : null}</div>);
}

function TargetMetricsTable({ rows, note }) {
  const [kind, setKind] = useState("all");
  if (!rows?.length) return <Empty title="No per target numbers yet" why={note || "They are worked out with the weekly report once targets are set."} />;
  const shown = rows.filter((x) => kind === "all" || x.kind === kind);
  const why = (x, k) => grey(x.reasons_if_null?.[k] || "not available");
  return (<>
    <div style={{ marginBottom: 6 }}>
      <select value={kind} onChange={(e) => setKind(e.target.value)} style={inputStyle} aria-label="Which targets">
        <option value="all">Keywords and prompts ({rows.length})</option><option value="keyword">Keywords only</option><option value="prompt">Prompts only</option>
      </select>
    </div>
    <Table head={["Keyword or prompt", "Target page", "Cited by AI (month)", "Named by AI (month)", "Rank", "Bing rank (monthly)", "Search Console", "AI referral sessions", "CTR vs last week", "Vs baseline"]} rows={shown.map((x) => (
      <tr key={x.id} style={{ borderTop: "1px solid #F1F1F4" }}>
        <td className={td} style={{ maxWidth: 280 }}><div style={{ fontSize: 11, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.3 }}>{x.kind === "prompt" ? "Prompt" : "Keyword"}{x.location ? `, ${x.location}` : ""}</div>{x.text || x.key}</td>
        <td className={td} style={{ maxWidth: 220, wordBreak: "break-all" }}>{x.target_url ? <a href={x.target_url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{x.target_url}</a> : <span style={{ color: "#92400E" }}>No page yet</span>}</td>
        <td className={td}>{x.citations ? <KofN c={x.citations} label="cited_label" /> : why(x, "citations")}</td>
        <td className={td}>{x.mentions ? <KofN c={x.mentions} label="mentioned_label" /> : why(x, "citations")}</td>
        <td className={td}>{x.rank ? (x.rank.error ? grey(`No rank: ${x.rank.error}`) : x.rank.rank != null ? <><b>#{x.rank.rank}</b><div style={{ fontSize: 11, color: "#9CA3AF" }}>rank checker, {when(x.rank.checked_at)}</div></> : grey("not in the pages checked")) : why(x, "rank")}</td>
        <td className={td}>{x.bing_rank ? (x.bing_rank.error ? grey(`No rank: ${x.bing_rank.error}`) : x.bing_rank.rank != null ? <><b>#{x.bing_rank.rank}</b><div style={{ fontSize: 11, color: "#9CA3AF" }}>{periodText(x.bing_rank.month)}</div></> : grey("not found")) : why(x, "bing_rank")}</td>
        <td className={td} style={{ fontSize: 12.5 }}>{x.gsc ? <>{x.gsc.clicks ?? 0} clicks, {x.gsc.impressions ?? 0} impr.<div>CTR {fmtMetric("gsc_ctr", x.gsc.ctr) ?? "no data"}, position {x.gsc.position != null ? round2(x.gsc.position) : "no data"}{x.gsc.bucket ? ` (bucket ${x.gsc.bucket})` : ""}</div></> : why(x, "gsc")}</td>
        <td className={td}>{x.ai_referral_sessions != null ? x.ai_referral_sessions : why(x, "ai_referral_sessions")}</td>
        <td className={td} style={{ maxWidth: 220 }}><DeltaCell x={x.ctr_vs_last_week} small /></td>
        <td className={td} style={{ minWidth: 240, maxWidth: 340 }}>{(x.deltas_vs_baseline || []).map((dl) => (
          <div key={dl.metric} style={{ fontSize: 12 }}><span style={{ color: "#6B7280" }}>{metricName(dl.metric)}: </span><DeltaCell x={dl} small /></div>
        ))}</td>
      </tr>
    ))} />
  </>);
}

const EVENT_NAMES = { weekly_report: "Weekly report", change_applied: "Change applied", change_rolled_back: "Change rolled back", ai_pass: "AI answer pass", baseline_frozen: "Baseline frozen", ruleset_changed: "Ruleset changed" };
const EVENT_COLORS = { weekly_report: "#9CA3AF", change_applied: "#16A34A", change_rolled_back: "#B91C1C", ai_pass: "#2563EB", baseline_frozen: RUST, ruleset_changed: "#7C3AED" };
const FIELD_NAMES = { seo_title: "SEO title", seo_description: "Meta description" };
function eventText(e) {
  if (e.type === "weekly_report") return `SEO ${e.seo_score ?? "no data"}, GEO ${e.geo_score ?? "no data"}, clicks ${e.gsc_clicks ?? "no data"}, cited ${fmtMetric("citation_rate", e.citation_rate) ?? "no data"}, named ${fmtMetric("mention_rate", e.mention_rate) ?? "no data"}${e.ai_period ? ` (AI runs of ${periodText(e.ai_period)})` : ""}${e.changes_in_week ? `, ${e.changes_in_week} ${e.changes_in_week === 1 ? "change" : "changes"} that week` : ""}`;
  if (e.type === "change_applied" || e.type === "change_rolled_back") return `${FIELD_NAMES[e.field] || e.field || "field"} on ${e.url || "unknown page"}`;
  if (e.type === "ai_pass") return `Pass ${e.pass} of ${periodText(e.period)}: ${e.runs} runs on ${(e.engines || []).map((k) => ENGINE_NAMES[k] || k).join(", ")}`;
  if (e.type === "baseline_frozen") return `${periodText(e.period) || "Baseline"}, keyword set v${e.keyword_set_version ?? "?"}, prompt set v${e.prompt_set_version ?? "?"}`;
  if (e.type === "ruleset_changed") return `from ${e.from || "none"} to ${e.to || "none"}`;
  return "";
}

// SEO and GEO scores by week, with a marker on every applied (green) or rolled back (red) change. No chart library.
function TimelineChart({ events }) {
  const weeks = events.filter((e) => e.type === "weekly_report" && e.at);
  const marks = events.filter((e) => (e.type === "change_applied" || e.type === "change_rolled_back") && e.at);
  if (weeks.length < 2) return null;
  const W = 640, Hh = 150, P = 28;
  const t0 = new Date(weeks[0].at).getTime(), t1 = Math.max(new Date(weeks[weeks.length - 1].at).getTime(), ...marks.map((m) => new Date(m.at).getTime()));
  const x = (t) => P + ((new Date(t).getTime() - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const yv = (v) => Hh - P - (v / 100) * (Hh - 2 * P);
  const line = (k) => weeks.filter((w) => typeof w[k] === "number").map((w) => `${x(w.at).toFixed(1)},${yv(w[k]).toFixed(1)}`).join(" ");
  return (
    <div className="rounded-xl p-3" style={{ background: "#fff", border: "1px solid #ECECEF", overflowX: "auto" }}>
      <svg viewBox={`0 0 ${W} ${Hh}`} width="100%" style={{ maxWidth: W, minWidth: 420 }} role="img" aria-label="SEO and GEO scores by week with change markers">
        {[0, 50, 100].map((v) => <g key={v}><line x1={P} x2={W - P} y1={yv(v)} y2={yv(v)} stroke="#F1F1F4" /><text x={4} y={yv(v) + 4} fontSize="10" fill="#9CA3AF">{v}</text></g>)}
        {marks.map((m, i) => <line key={i} x1={x(m.at)} x2={x(m.at)} y1={P - 8} y2={Hh - P} stroke={EVENT_COLORS[m.type]} strokeDasharray="3 3"><title>{`${EVENT_NAMES[m.type]} ${date(m.at)}: ${eventText(m)}`}</title></line>)}
        <polyline points={line("seo_score")} fill="none" stroke="#111" strokeWidth="2" />
        <polyline points={line("geo_score")} fill="none" stroke={RUST} strokeWidth="2" />
        {weeks.map((w, i) => <g key={i}>{typeof w.seo_score === "number" && <circle cx={x(w.at)} cy={yv(w.seo_score)} r="2.5" fill="#111"><title>{`Week of ${date(w.at)}: SEO ${w.seo_score}`}</title></circle>}
          {typeof w.geo_score === "number" && <circle cx={x(w.at)} cy={yv(w.geo_score)} r="2.5" fill={RUST}><title>{`Week of ${date(w.at)}: GEO ${w.geo_score}`}</title></circle>}</g>)}
        <text x={P} y={Hh - 8} fontSize="10" fill="#9CA3AF">{date(weeks[0].at)}</text>
        <text x={W - P} y={Hh - 8} fontSize="10" fill="#9CA3AF" textAnchor="end">{date(new Date(t1))}</text>
      </svg>
      <div style={{ fontSize: 11.5, color: "#6B7280" }}><span style={{ color: "#111", fontWeight: 600 }}>SEO</span> and <span style={{ color: RUST, fontWeight: 600 }}>GEO</span> score by week. Dashed lines: <span style={{ color: "#16A34A" }}>change applied</span>, <span style={{ color: "#B91C1C" }}>change rolled back</span>.</div>
    </div>
  );
}

function TimelineList({ events }) {
  const [all, setAll] = useState(false);
  const list = [...events].sort((a, b) => new Date(b.at) - new Date(a.at));
  const shown = all ? list : list.slice(0, 25);
  return (
    <div className="rounded-xl p-3 mt-2" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {shown.map((e, i) => (
          <li key={i} className="flex gap-3" style={{ padding: "6px 0", borderTop: i ? "1px solid #F6F6F8" : "none", fontSize: 13 }}>
            <span style={{ width: 9, height: 9, borderRadius: 9, background: EVENT_COLORS[e.type] || "#D1D5DB", marginTop: 5, flex: "0 0 auto" }} />
            <span style={{ width: 96, flex: "0 0 auto", color: "#6B7280" }}>{date(e.at)}</span>
            <span><b style={{ fontWeight: 600 }}>{EVENT_NAMES[e.type] || e.type}</b> <span style={{ color: "#4B5563", wordBreak: "break-word" }}>{eventText(e)}</span></span>
          </li>
        ))}
      </ol>
      {list.length > 25 && <button onClick={() => setAll(!all)} style={{ fontSize: 12.5, fontWeight: 600, color: RUST, marginTop: 6 }}>{all ? "Show fewer" : `Show all ${list.length} events`}</button>}
    </div>
  );
}

const VERDICT_TONE = (v) => (v === "improved" ? "ok" : v === "worse" ? "bad" : v && v.startsWith("too early") ? "warn" : "idle");
function VerdictPart({ p, title }) {
  if (!p) return grey("not worked out");
  return (
    <div>
      <div style={{ fontSize: 11, color: "#9CA3AF" }}>{title}</div>
      {p.verdict ? <Pill tone={VERDICT_TONE(p.verdict)}>{p.verdict}</Pill> : grey("not available")}
      {p.reason_if_null ? <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 2 }}>{p.reason_if_null}</div> : null}
      {(p.metrics || []).map((m) => (
        <div key={m.metric} style={{ fontSize: 12, color: "#4B5563", marginTop: 2 }}>
          {metricName(m.metric)}: {m.before == null || m.after == null ? grey(m.reason_if_null || "no value on one side")
            : <>{fmtMetric(m.metric, m.before)} to {fmtMetric(m.metric, m.after)}{m.direction ? <span style={{ color: m.direction === "better" ? "#166534" : m.direction === "worse" ? "#B91C1C" : "#6B7280" }}> ({m.direction === "flat" ? "within noise" : m.direction})</span> : null}{m.reason_if_null ? grey(` (${m.reason_if_null})`) : null}</>}
        </div>
      ))}
      {p.period_before && p.period_after ? <div style={{ fontSize: 11, color: "#9CA3AF", marginTop: 2 }}>{periodText(p.period_before)} against {periodText(p.period_after)}</div> : null}
      {p.window_before?.length ? <div style={{ fontSize: 11, color: "#9CA3AF", marginTop: 2 }}>{p.window_before.length} weeks before against {p.window_after?.length || 0} after{p.search_console_after ? `; Search Console from the 28 day window of the week of ${date(p.search_console_after)}` : ""}</div> : null}
    </div>
  );
}

function VerdictsTable({ items, note }) {
  if (!items?.length) return <Empty title="No changes to judge yet" why="A verdict appears for every change applied from WordPress. The search part needs 4 weekly reports after the change; the AI part needs one full month of AI runs after it." />;
  return (<>
    <Table head={["Change", "Search (4 weeks after)", "AI answers (month after)"]} rows={items.map((v) => (
      <tr key={v.change_id} style={{ borderTop: "1px solid #F1F1F4" }}>
        <td className={td} style={{ maxWidth: 300, wordBreak: "break-all" }}>
          <div style={{ wordBreak: "normal", fontWeight: 600 }}>{FIELD_NAMES[v.field] || v.field}</div>
          {v.url ? <a href={v.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{v.url}</a> : grey("unknown page")}
          <div style={{ fontSize: 11.5, color: "#6B7280", wordBreak: "normal" }}>Applied {date(v.applied_at)}{v.rolled_back_at ? `, rolled back ${date(v.rolled_back_at)}` : ""}</div>
        </td>
        <td className={td} style={{ minWidth: 220 }}><VerdictPart p={v.search} title="Search Console and rank checker" /></td>
        <td className={td} style={{ minWidth: 220 }}><VerdictPart p={v.ai} title="Cited and named by AI" /></td>
      </tr>
    ))} />
    <div style={{ fontSize: 12, color: "#92400E", marginTop: 6 }}>{note || items[0]?.note || "This is correlation, not proof that the change caused it."}</div>
    {items[0]?.method && <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 2 }}>{items[0].method}</div>}
  </>);
}

const SUG_STATUS = { suggested: ["warn", "Waiting for your decision"], accepted: ["ok", "Accepted, queued"], applied: ["ok", "Applied"], dismissed: ["idle", "Dismissed"], superseded: ["idle", "Replaced by a newer suggestion"] };
function SuggestionCard({ s, siteId, act, reload, canEdit, applyAt, autoFeedback }) {
  const [off, setOff] = useState(() => new Set());
  const [working, setWorking] = useState(false);
  const [msg, setMsg] = useState("");
  const kws = s.add_keywords || [], drops = s.drop_prompts || [];
  const toggle = (k) => setOff((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const open = s.status === "suggested";
  const decide = async (decision) => {
    if (decision === "dismiss" && !window.confirm("Dismiss this suggestion? Nothing in the shortlist changes.")) return;
    setWorking(true); setMsg("");
    try {
      const payload = { action: "shortlist_suggestion", site_id: siteId, id: s.id, decision };
      if (decision === "accept") { payload.keywords = kws.filter((k) => !off.has(`k:${k.keyword}`)).map((k) => k.keyword); payload.prompt_ids = drops.filter((p) => !off.has(`p:${p.prompt_id}`)).map((p) => p.prompt_id); }
      const r = await act(payload);
      setMsg(decision === "accept" ? `Accepted ${r.keywords} ${r.keywords === 1 ? "keyword" : "keywords"} and ${r.prompts} ${r.prompts === 1 ? "prompt" : "prompts"} to drop. Queued: applied at the start of a month, before its first AI run.` : "Dismissed.");
      reload();
    } catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const [tone, label] = SUG_STATUS[s.status] || ["idle", s.status];
  const nothing = !kws.length && !drops.length;
  return (
    <div className="rounded-xl p-4 mt-2" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div className="flex flex-wrap items-center gap-2">
        <div style={{ fontWeight: 700, fontSize: 14.5, color: "#111" }}>{periodText(s.period) || monthLabel(s.month_start) || "Suggestion"}</div>
        <Pill tone={tone}>{label}</Pill>
        <span style={{ fontSize: 11.5, color: "#9CA3AF" }}>updated {when(s.updated_at)}</span>
      </div>
      {s.reason && <div style={{ fontSize: 12.5, color: "#4B5563", marginTop: 4 }}>{s.reason}</div>}
      {s.notes?.length > 0 && <div style={{ fontSize: 12, color: "#6B7280", marginTop: 2 }}>Note: {s.notes.join("; ")}.</div>}
      {nothing ? <div style={{ fontSize: 12.5, color: "#9CA3AF", marginTop: 6 }}>Nothing to add or drop.</div> : (
        <div className="grid gap-3 mt-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "#374151" }}>Keywords to add ({kws.length})</div>
            {!kws.length ? <div style={{ fontSize: 12, color: "#9CA3AF" }}>none</div> : kws.map((k) => (
              <label key={k.keyword} className="flex gap-2 items-start" style={{ fontSize: 12.5, color: "#374151", marginTop: 3 }}>
                {open && canEdit ? <input type="checkbox" checked={!off.has(`k:${k.keyword}`)} onChange={() => toggle(`k:${k.keyword}`)} /> : null}
                <span>{k.keyword} <span style={{ color: "#9CA3AF" }}>{k.impressions ?? 0} impr., {k.clicks ?? 0} clicks{k.position != null ? `, position ${round2(k.position)}` : ""}</span></span>
              </label>
            ))}
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "#374151" }}>Prompts to drop ({drops.length})</div>
            {!drops.length ? <div style={{ fontSize: 12, color: "#9CA3AF" }}>none</div> : drops.map((p) => (
              <label key={p.prompt_id} className="flex gap-2 items-start" style={{ fontSize: 12.5, color: "#374151", marginTop: 3 }}>
                {open && canEdit ? <input type="checkbox" checked={!off.has(`p:${p.prompt_id}`)} onChange={() => toggle(`p:${p.prompt_id}`)} /> : null}
                <span>{p.code ? <span style={{ color: "#9CA3AF" }}>{p.code} </span> : null}{p.prompt}<div style={{ fontSize: 11.5, color: "#9CA3AF" }}>{p.reason}</div></span>
              </label>
            ))}
          </div>
        </div>
      )}
      {s.status === "accepted" && <div style={{ fontSize: 12.5, color: "#166534", marginTop: 6 }}>Accepted {s.accepted_by ? `by ${String(s.accepted_by).replace(/^app:/, "")} ` : ""}{date(s.accepted_at)}. The engine applies it at the start of a month, before that month's first AI run ({monthLabel(applyAt)} at the earliest), so each month's paid runs use one fixed prompt set.</div>}
      {s.status === "applied" && <div style={{ fontSize: 12.5, color: "#166534", marginTop: 6 }}>Applied {date(s.applied_at)}: {s.applied?.keywords_added?.length || 0} keywords added, {s.applied?.prompts_dropped?.length || 0} prompts dropped{s.applied?.prompt_set_version ? `, prompt set v${s.applied.prompt_set_version}` : ""}.{s.apply_notes?.length ? ` ${s.apply_notes.join("; ")}.` : ""}</div>}
      {s.status === "dismissed" && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6 }}>Dismissed {s.dismissed_by ? `by ${String(s.dismissed_by).replace(/^app:/, "")} ` : ""}{date(s.dismissed_at)}.</div>}
      {canEdit && (open || s.status === "accepted") && (
        <div className="flex gap-2 mt-3 flex-wrap items-center">
          {open && !nothing && <button disabled={working} onClick={() => decide("accept")} style={{ ...btn(true), padding: "6px 12px", fontSize: 12.5 }}>{working ? "Saving..." : "Accept selected"}</button>}
          <button disabled={working} onClick={() => decide("dismiss")} style={{ ...btn(false), padding: "6px 12px", fontSize: 12.5 }}>Dismiss</button>
          {open && <span style={{ fontSize: 11.5, color: "#9CA3AF" }}>Accepted items are applied at the start of next month, before its first AI run.{autoFeedback ? " Auto feedback is on, so this is applied then even without a decision." : ""}</span>}
        </div>
      )}
      {msg && <div style={{ fontSize: 12.5, color: "#374151", marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

function MeasureTab({ d, siteId, act, reload }) {
  const m = d.measure?.stage07 || null;
  if (!m) return <div className="mt-3"><Empty title="No measurements yet" why={d.measure?.note || "No weekly report yet."} /></div>;
  const canEdit = d.key_state === "active";
  return (
    <div>
      {m.note && <div className="mt-3"><Empty title="Comparisons not recorded yet" why={m.note} /></div>}
      {m.measure_errors?.length > 0 && <div style={{ fontSize: 12.5, color: "#B91C1C", marginTop: 8 }}>Some comparisons failed this week and are missing: {m.measure_errors.join(", ")}.</div>}
      <H>What changed{m.week_start ? `, week of ${date(m.week_start)}` : ""}</H>
      {m.deltas ? <DeltasTable deltas={m.deltas} /> : <Empty title="No deltas yet" why={m.note || "Deltas are worked out with the weekly report."} />}

      <H>CTR by position bucket</H>
      {m.ctr_buckets ? <CtrBuckets cb={m.ctr_buckets} /> : <Empty title="No CTR comparison yet" why="It needs Search Console data on both sides." />}

      <H>Per target</H>
      <TargetMetricsTable rows={m.target_metrics} note={m.target_metrics_note} />

      <H>Timeline</H>
      {m.timeline?.length ? (<><TimelineChart events={m.timeline} /><TimelineList events={m.timeline} /></>) : <Empty title="No timeline yet" why="Weekly reports, AI passes, applied changes and baselines appear here as they happen." />}

      <H>Did the changes work?</H>
      <VerdictsTable items={m.change_verdicts} note={m.verdict_note} />

      <H>Shortlist suggestions</H>
      <div style={{ fontSize: 12.5, color: "#6B7280" }}>From a full month of AI runs (prompts no engine answered with a brand or source) and Search Console (queries with real impressions not in the keyword set). Nothing changes until you accept. Auto feedback is {m.auto_feedback ? "on: suggestions are applied at the start of next month even without a decision" : "off"}.</div>
      {!m.suggestions?.length ? <div className="mt-2"><Empty title="No suggestions yet" why="They are written with the weekly report." /></div>
        : m.suggestions.map((s) => <SuggestionCard key={s.id} s={s} siteId={siteId} act={act} reload={reload} canEdit={canEdit} applyAt={m.suggestions_apply_at} autoFeedback={m.auto_feedback} />)}
    </div>
  );
}

const MATCH_LABELS = { gsc_page: "Search Console page for this query", ranked_url: "Page Google ranks (DataForSEO)", source_query: "Target of the source keyword", slug_title_match: "Slug, title or H1 match", none: "No matching page" };
const CANNIBAL_LABELS = { gsc_pages: "Search Console shows Google splitting clicks between these pages", crawl_title_h1: "These pages all target this keyword in their title or H1" };
const rankKey = (k, loc) => `${String(k || "").trim().toLowerCase()}|${loc || ""}`;

function RankCell({ r, fallback }) {
  if (r && !r.error) {
    return (<div>{r.rank != null ? <b>#{r.rank}</b> : <span style={{ color: "#6B7280" }}>Not in the pages checked</span>}
      <div style={{ fontSize: 11.5, color: "#9CA3AF" }}>Itzfizz rank checker, {when(r.checked_at)}</div></div>);
  }
  if (r?.last_ok) {
    return (<div>{r.last_ok.rank != null ? <b>#{r.last_ok.rank}</b> : <span style={{ color: "#6B7280" }}>Not in the pages checked</span>}
      <div style={{ fontSize: 11.5, color: "#9CA3AF" }}>Itzfizz rank checker, {when(r.last_ok.checked_at)}. Latest check failed: {r.error}</div></div>);
  }
  if (fallback?.rank != null && fallback.rank_source && fallback.rank_source !== "rank_checker") {
    return (<div><b>#{fallback.rank}</b><div style={{ fontSize: 11.5, color: "#9CA3AF" }}>{fallback.rank_source === "gsc" ? "Search Console average position" : "DataForSEO"}, from the baseline</div></div>);
  }
  return <span style={{ color: "#9CA3AF" }}>{r?.error ? `No rank: ${r.error}` : "Not checked yet"}</span>;
}

function BaselineCard({ b, note }) {
  if (!b) return <Empty title="No baseline yet" why={note || "The baseline is frozen from the first full month of AI answer checks (3 runs per prompt per engine) for the current keyword and prompt sets."} />;
  const bMonth = b.month_start || b.period ? monthLabel(b.month_start || b.period) : null;
  const engines = Array.from(new Set([...(b.engines_expected || []), ...Object.keys(b.per_engine || {})]));
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: `1px solid ${b.complete ? "#ECECEF" : "#FDE68A"}` }}>
      <div className="flex flex-wrap items-center gap-2">
        <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Baseline{bMonth ? `, ${bMonth}` : b.week_start ? `, week of ${date(b.week_start)}` : ""}</div>
        <Pill tone={b.complete ? "ok" : "warn"}>{b.complete ? "Frozen" : "Incomplete"}</Pill>
        {!b.is_current && <Pill tone="idle">Older set version</Pill>}
      </div>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 4 }}>
        Taken {when(b.created_at)}. Keyword set v{b.keyword_set_version ?? "?"}, prompt set v{b.prompt_set_version ?? "?"}, {b.prompts_tracked} {b.prompts_tracked === 1 ? "prompt" : "prompts"}, {b.per_keyword.length} {b.per_keyword.length === 1 ? "keyword" : "keywords"}.
        {b.complete ? " It never changes; later results are measured against it." : bMonth ? " It is retaken until a month has all 3 runs for every prompt and engine, then frozen." : " It is retaken until complete, then frozen."}
      </div>
      {!b.complete && b.missing.length > 0 && (
        <div style={{ fontSize: 12.5, color: "#92400E", marginTop: 6 }}>Not complete yet: {b.missing.join("; ")}.</div>
      )}
      {b.notes.length > 0 && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 4 }}>Note: {b.notes.join("; ")}.</div>}
      <div className="mt-3">
        {engines.length ? <Table head={["Engine", "Answered", "Citation rate", "Mention rate"]} rows={engines.map((k) => {
          const e = b.per_engine[k];
          return (<tr key={k} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{ENGINE_NAMES[k] || k}</td>
            <td className={td}>{e ? `${e.answered} of ${e.runs}` : <span style={{ color: "#9CA3AF" }}>{bMonth ? "no runs that month" : "no runs that week"}</span>}</td>
            <td className={td}>{e?.citation_rate != null ? `${pct(e.citation_rate)} (${e.cited})` : <span style={{ color: "#9CA3AF" }}>not available</span>}</td>
            <td className={td}>{e?.mention_rate != null ? `${pct(e.mention_rate)} (${e.mentioned})` : <span style={{ color: "#9CA3AF" }}>not available</span>}</td></tr>);
        })} /> : <div style={{ fontSize: 12.5, color: "#9CA3AF" }}>{bMonth ? "No AI answer runs in the baseline month." : "No AI answer runs in the baseline week."}</div>}
      </div>
    </div>
  );
}

function TargetsTab({ d }) {
  const t = d.target;
  const [kind, setKind] = useState("all");
  const ranks = new Map((t.ranks || []).map((r) => [rankKey(r.keyword, r.location), r]));
  // A keyword with no location is checked in the main country, so match it by keyword alone.
  const ranksByKw = new Map([...(t.ranks || [])].reverse().map((r) => [rankKey(r.keyword, ""), r]));
  const rankFor = (x) => ranks.get(rankKey(x.key, x.location)) || (!x.location ? ranksByKw.get(rankKey(x.key, "")) : undefined);
  const baseKw = new Map((t.baseline?.per_keyword || []).map((k) => [rankKey(k.keyword, k.location), k]));
  const rows = (t.map || []).filter((x) => kind === "all" || x.kind === kind);
  const counts = { create: 0, optimise: 0, cannibal: 0 };
  for (const x of t.map || []) { counts[x.action === "create" ? "create" : "optimise"] += 1; if (x.cannibal?.urls?.length) counts.cannibal += 1; }
  return (
    <div>
      <H>Baseline</H>
      <BaselineCard b={t.baseline} note={t.baseline_note} />

      <H>Target pages</H>
      {!t.map?.length ? <Empty title="No targets yet" why={t.map_note || "No targets were set in the last run."} /> : (<>
        <div className="flex flex-wrap items-center gap-3" style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 12.5, color: "#6B7280", flex: "1 1 300px" }}>
            Set {when(t.map_run?.created_at)} for keyword set v{t.map_run?.keyword_set_version ?? "?"} and prompt set v{t.map_run?.prompt_set_version ?? "?"}: {counts.optimise} to optimise, {counts.create} need a new page{counts.cannibal ? `, ${counts.cannibal} with competing pages` : ""}.
          </div>
          <select value={kind} onChange={(e) => setKind(e.target.value)} style={inputStyle}>
            <option value="all">Keywords and prompts</option><option value="keyword">Keywords only</option><option value="prompt">Prompts only</option>
          </select>
        </div>
        <Table head={["Keyword or prompt", "Location", "Rank", "Target page", "Action", "Matched by", "Competing pages"]} rows={rows.map((x) => (
          <tr key={x.id} style={{ borderTop: "1px solid #F1F1F4" }}>
            <td className={td} style={{ maxWidth: 340 }}>
              <div style={{ fontSize: 11, color: "#9CA3AF", textTransform: "uppercase", letterSpacing: 0.3 }}>{x.kind === "prompt" ? "Prompt" : "Keyword"}</div>
              {x.text || x.key}
              {x.kind === "prompt" && x.source_query && <div style={{ fontSize: 11.5, color: "#6B7280" }}>Based on: {x.source_query}</div>}
            </td>
            <td className={td}>{x.location || <span style={{ color: "#9CA3AF" }}>not set</span>}</td>
            <td className={td}>{x.kind === "keyword" ? <RankCell r={rankFor(x)} fallback={baseKw.get(rankKey(x.key, x.location))} /> : <span style={{ color: "#9CA3AF" }}>not ranked (prompt)</span>}</td>
            <td className={td} style={{ maxWidth: 300, wordBreak: "break-all" }}>
              {x.target_url ? (<>
                <a href={x.target_url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{x.target_url}</a>
                {x.page?.title && <div style={{ fontSize: 11.5, color: "#6B7280", wordBreak: "normal" }}>{x.page.title}</div>}
              </>) : <span style={{ color: "#92400E" }}>No page yet: create one</span>}
            </td>
            <td className={td}><Pill tone={x.action === "create" ? "warn" : "ok"}>{x.action === "create" ? "Create" : "Optimise"}</Pill></td>
            <td className={td} style={{ fontSize: 12.5, maxWidth: 260 }}>
              {MATCH_LABELS[x.match?.method] || x.match?.method || "unknown"}
              {x.match?.method === "slug_title_match" && x.match?.score != null && <span style={{ color: "#6B7280" }}> ({pct(x.match.score)} of words)</span>}
              {x.action === "create" && x.match?.notes?.length > 0 && <div style={{ fontSize: 11.5, color: "#6B7280" }}>Why no page matched: {x.match.notes.join("; ")}.</div>}
            </td>
            <td className={td} style={{ fontSize: 12.5, maxWidth: 320, wordBreak: "break-all" }}>
              {x.cannibal?.urls?.length ? (<div>
                <Pill tone="bad">{x.cannibal.urls.length} pages compete</Pill>
                <div style={{ fontSize: 11.5, color: "#6B7280", margin: "4px 0", wordBreak: "normal" }}>{CANNIBAL_LABELS[x.cannibal.method] || x.cannibal.method}</div>
                {x.cannibal.urls.map((u) => <div key={u}><a href={u} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{u}</a></div>)}
              </div>) : <span style={{ color: "#9CA3AF" }}>none found</span>}
            </td>
          </tr>
        ))} />
      </>)}

      {(t.ranks?.length > 0 || t.ranks_note) && (<>
        <H>Rank checker</H>
        {!t.ranks?.length ? <Empty title="No rank checks yet" why={t.ranks_note} /> : (
          <Table head={["Keyword", "Location", "Rank", "Ranking page"]} rows={t.ranks.map((r) => (
            <tr key={rankKey(r.keyword, r.location)} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td}>{r.keyword}</td><td className={td}>{r.location || ""}</td>
              <td className={td}><RankCell r={r} /></td>
              <td className={td} style={{ wordBreak: "break-all" }}>{(r.error ? r.last_ok?.url : r.url) ? <a href={r.error ? r.last_ok.url : r.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{r.error ? r.last_ok.url : r.url}</a> : ""}</td>
            </tr>
          ))} />
        )}
      </>)}
    </div>
  );
}

function AnalysisTab({ d, busy, onRun, canRun, onGo, siteId, act, reload }) {
  const [country, setCountry] = useState("");
  const job = d.engine?.job;
  const a = d.analyze;
  const running = job && ["queued", "running"].includes(job.status);
  const kw = a.keywords;
  return (
    <div className="mt-3 flex flex-col gap-4">
      <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        <div className="flex flex-wrap items-center gap-3 justify-between">
          <div className="min-w-0">
            <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Full site analysis</div>
            <div style={{ fontSize: 12.5, color: "#6B7280" }}>Crawls every page from your sitemap, checks every page against fixed rules and turns what it finds into recommendations. It runs on its own when a site connects and then every week. Paid data (DataForSEO keywords, AI answer checks, written summaries and suggested text) is fetched once a month and reused until the 1st, so running it again this month adds no paid calls unless you pick another country.</div>
          </div>
          {canRun && (
            <div className="flex items-center gap-2 flex-wrap">
              <select value={country} onChange={(e) => setCountry(e.target.value)} aria-label="Target country for keyword data" style={{ ...inputStyle, width: "auto", padding: "8px 10px" }}>
                <option value="">Country from WordPress settings</option>
                {(d.engine?.countries || []).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <button onClick={() => onRun(country)} disabled={busy || running} style={btn(true)}>{running ? "Analysis running" : busy ? "Starting…" : "Run analysis now"}</button>
            </div>
          )}
        </div>
        <div className="mt-3" style={{ fontSize: 13.5, color: "#374151" }}>
          {!job && <span>No analysis has run yet. The engine picks up new sites within a few minutes.</span>}
          {job?.status === "queued" && <span><Pill tone="warn">Queued</Pill> Waiting for the engine, {when(job.created_at)}.</span>}
          {job?.status === "running" && <span><Pill tone="warn">Running</Pill> {STEP_LABEL[job.progress?.step] || "Working"}{job.progress?.detail ? `: ${job.progress.detail}` : ""}. This page updates by itself.</span>}
          {job?.status === "done" && <span><Pill tone="ok">Done</Pill> {when(job.finished_at)}: {job.result?.pages ?? 0} pages checked, {job.result?.findings ?? 0} issues found, {job.result?.new_recommendations ?? 0} new recommendations{job.result?.resolved ? `, ${job.result.resolved} fixed since last time` : ""}.</span>}
          {job?.status === "failed" && <span><Pill tone="bad">Failed</Pill> {job.error}</span>}
          {(job?.result?.notes || []).map((n, i) => <div key={i} style={{ fontSize: 12.5, color: "#9A3412", marginTop: 4 }}>{n}</div>)}
          {job?.result?.dataforseo?.error && <div style={{ fontSize: 12.5, color: "#9A3412", marginTop: 4 }}>{job.result.dataforseo.error}</div>}
          {job?.result?.dataforseo?.cached && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 4 }}>Keyword data reused from this month's pull{job.result.dataforseo.fetched_at ? ` of ${date(job.result.dataforseo.fetched_at)}` : ""}; no new DataForSEO call. It refreshes on the 1st.</div>}
        </div>
      </div>

      <GoogleCard d={d} siteId={siteId} act={act} reload={reload} canRun={canRun} />
      <GtmCard d={d} siteId={siteId} act={act} reload={reload} canRun={canRun} />
      <BingCard d={d} siteId={siteId} act={act} reload={reload} canRun={canRun} />
      <ClarityCard d={d} siteId={siteId} act={act} reload={reload} canRun={canRun} />

      <div>
        <H>What the crawl found</H>
        {!a.crawl ? <Empty title="No crawl yet" why={d.sources.crawl.note} /> : a.crawl.status !== "ok" ? <Empty title="The crawl could not run" why={a.crawl.error} /> : (
          <>
            <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>
              {a.crawl.pages} pages read, {a.crawl.failed} failed, {a.crawl.discovery?.sitemaps ?? 0} sitemap file(s), {when(a.crawl.created_at)}. Rules {a.crawl.ruleset_version}.
              {" "}<button onClick={() => onGo("recommend")} style={{ textDecoration: "underline", color: "#111", fontWeight: 600 }}>See the recommendations</button>
            </div>
            {a.crawl.summary.length
              ? <Table head={["Priority", "Area", "Issue", "Pages", "Examples"]} rows={a.crawl.summary.map((r) => (
                  <tr key={r.rule_id} style={{ borderTop: "1px solid #F1F1F4" }}>
                    <td className={td}><Pill tone={r.priority === 1 ? "bad" : r.priority === 2 ? "warn" : "idle"}>P{r.priority}</Pill></td>
                    <td className={td}>{r.family}</td>
                    <td className={td}>{r.problem}</td>
                    <td className={td} style={{ textAlign: "right" }}>{r.count}</td>
                    <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{r.urls.slice(0, 3).map((u) => <div key={u}><a href={u} target="_blank" rel="noopener noreferrer" style={{ color: "#374151" }}>{u}</a></div>)}</td>
                  </tr>
                ))} />
              : <Empty title="No issues found" why="Every page passed the checks in this ruleset." />}
          </>
        )}
      </div>

      {(a.index_status?.length > 0 || a.index_summary) && (
        <div>
          <H>Google index status</H>
          {a.index_summary && <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>
            Search Console URL Inspection: {a.index_summary.inspected} of {a.index_summary.candidates} pages checked, {a.index_summary.indexed} indexed, {a.index_summary.not_indexed} not indexed{a.index_summary.failed ? `, ${a.index_summary.failed} could not be checked (${a.index_summary.error})` : ""}.
          </div>}
          {a.index_status?.length > 0 && <Table head={["Page", "Google says", "Last crawled", "Sitemap"]} rows={[...a.index_status].sort((x, y) => (x.verdict === "PASS") - (y.verdict === "PASS")).map((r) => (
            <tr key={r.url} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}><a href={r.url} target="_blank" rel="noopener noreferrer" style={{ color: "#374151" }}>{r.url}</a></td>
              <td className={td}>{r.verdict === "PASS" ? <Pill tone="ok">{r.coverage || "Indexed"}</Pill> : <Pill tone="bad">{r.coverage || "Not indexed"}</Pill>}</td>
              <td className={td}>{r.last_crawl ? date(r.last_crawl) : <span style={{ color: "#9CA3AF" }}>never</span>}</td>
              <td className={td}>{r.in_sitemap ? "yes" : "no"}</td>
            </tr>
          ))} />}
        </div>
      )}

      {a.sitemaps && (
        <div>
          <H>Sitemaps in Google Search Console</H>
          <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>From the Search Console sitemaps list, {when(a.sitemaps.created_at)}. Google no longer fills the indexed count for most sitemaps, so use the index status above for page level truth.</div>
          {a.sitemaps.error ? <Empty title="The sitemaps list could not be read" why={a.sitemaps.error} />
            : !a.sitemaps.items.length ? <Empty title="No sitemaps in Search Console" why="Search Console has no sitemap submitted for this property." />
            : <Table head={["Sitemap", "Status", "Last submitted", "Last read by Google", "Submitted", "Indexed"]} rows={a.sitemaps.items.map((m) => (
              <tr key={m.path} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{m.path}{m.is_index ? <div style={{ fontSize: 11.5, color: "#9CA3AF" }}>Sitemap index</div> : null}</td>
                <td className={td}>{m.errors ? <Pill tone="bad">{m.errors} error{m.errors === 1 ? "" : "s"}</Pill> : m.warnings ? <Pill tone="warn">{m.warnings} warning{m.warnings === 1 ? "" : "s"}</Pill> : m.is_pending ? <Pill tone="idle">Pending</Pill> : <Pill tone="ok">No errors</Pill>}
                  {m.errors && m.warnings ? <div style={{ fontSize: 11.5, color: "#92400E", marginTop: 2 }}>{m.warnings} warning{m.warnings === 1 ? "" : "s"}</div> : null}</td>
                <td className={td}>{m.last_submitted ? date(m.last_submitted) : <span style={{ color: "#9CA3AF" }}>not shown</span>}</td>
                <td className={td}>{m.last_downloaded ? date(m.last_downloaded) : <span style={{ color: "#9CA3AF" }}>never</span>}</td>
                <td className={td} style={{ fontSize: 12 }}>{m.contents.length ? m.contents.map((c) => <div key={c.type}>{c.type}: {c.submitted ?? "not shown"}</div>) : <span style={{ color: "#9CA3AF" }}>not shown</span>}</td>
                <td className={td} style={{ fontSize: 12 }}>{m.contents.some((c) => c.indexed != null) ? m.contents.map((c) => <div key={c.type}>{c.type}: {c.indexed ?? "not shown"}</div>) : <span style={{ color: "#9CA3AF" }}>not shown</span>}</td>
              </tr>))} />}
        </div>
      )}

      <div>
        <H>Keywords you rank for</H>
        {!kw ? <Empty title="No keyword data yet" why={a.keywords_note} /> : (
          <>
            <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>Google, {kw.location_name} ({kw.location_source}), from DataForSEO, pulled {when(kw.created_at)} (monthly). {paidLine(kw.paid)} {kw.total_count != null ? `${kw.total_count} keywords in total, top ${kw.items.length} by volume shown.` : ""}</div>
            {kw.items.length ? <Table head={["Keyword", "Volume", "Difficulty", "Intent", "Position", "Page"]} rows={kw.items.map((k, i) => (
              <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{k.keyword}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.volume ?? ""}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.difficulty ?? ""}</td>
                <td className={td}>{k.intent || ""}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.position ?? ""}</td>
                <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{k.url ? <a href={k.url} target="_blank" rel="noopener noreferrer" style={{ color: "#374151" }}>{k.url}</a> : ""}</td>
              </tr>
            ))} /> : <Empty title="No ranked keywords" why={`DataForSEO has no Google rankings for this site in ${kw.location_name} yet. That is common for new or small sites.`} />}
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------- Business profile (versioned; feeds locations, brand names, services, competitors) ---------------- */
const splitList = (s) => String(s || "").split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
const Field = ({ label, hint, children }) => (
  <label className="block mt-3">
    <div style={{ fontSize: 13, fontWeight: 600, color: "#111" }}>{label}</div>
    {hint && <div style={{ fontSize: 12, color: "#6B7280", marginBottom: 4 }}>{hint}</div>}
    {children}
  </label>
);
function BusinessTab({ d, siteId, act, canRun }) {
  const [p, setP] = useState(null);
  const [hist, setHist] = useState([]);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const countries = d.engine?.countries || [];
  const actRef = useRef(act);
  actRef.current = act;
  const load = useCallback(async () => {
    try {
      const r = await actRef.current({ action: "profile_get", site_id: siteId });
      const pr = r.profile || {};
      setP({
        draft: !!pr.draft, sources: pr.sources || {}, version: pr.version || null,
        brand_name: pr.brand_name || "", legal_name: pr.legal_name || "", old_names: (pr.old_names || []).join(", "),
        services: (pr.services || []).join("\n"), case_studies: (pr.case_studies || []).join("\n"), language_code: pr.language_code || "en",
        competitors: (pr.competitors || []).length ? pr.competitors : [{ name: "", domain: "" }],
        locations: (pr.locations || []).length ? pr.locations.map((l) => ({ country: l.country, cities: (l.cities || []).join(", ") })) : [{ country: "", cities: "" }],
      });
      setHist(r.history || []);
    } catch (e) { setLoadErr(e.message); }
  }, [siteId]);
  useEffect(() => { load(); }, [load]);
  if (loadErr) return <div className="mt-3"><Empty title="The business profile could not be loaded" why={loadErr} /></div>;
  if (!p) return <div className="mt-3" style={{ fontSize: 13, color: "#6B7280" }}>Loading…</div>;
  const set = (k, v) => setP((x) => ({ ...x, [k]: v }));
  const setRow = (k, i, f, v) => setP((x) => ({ ...x, [k]: x[k].map((r, j) => (j === i ? { ...r, [f]: v } : r)) }));
  const addRow = (k, row) => setP((x) => ({ ...x, [k]: [...x[k], row] }));
  const delRow = (k, i) => setP((x) => ({ ...x, [k]: x[k].filter((_, j) => j !== i) }));
  const save = async (e) => {
    e.preventDefault();
    setSaving(true); setMsg("");
    try {
      const r = await act({ action: "profile_save", site_id: siteId, profile: {
        brand_name: p.brand_name, legal_name: p.legal_name, old_names: splitList(p.old_names), services: splitList(p.services),
        case_studies: splitList(p.case_studies), language_code: p.language_code,
        competitors: p.competitors.filter((c) => c.name || c.domain),
        locations: p.locations.filter((l) => l.country).map((l) => ({ country: l.country, cities: splitList(l.cities) })),
      } });
      setMsg(r.unchanged ? "Nothing changed, so no new version was saved." : `Saved as version ${r.profile.version}. The next analysis and the next AI answer check use it.`);
      load();
    } catch (err) { setMsg(err.message); }
    setSaving(false);
  };
  const ta = { ...inputStyle, width: "100%", minHeight: 84, fontFamily: FONT };
  const inp = { ...inputStyle, width: "100%" };
  const src = (k) => (p.draft && p.sources[k] ? <span style={{ color: "#92400E" }}> Filled from: {p.sources[k]}. Check it.</span> : null);
  return (
    <form onSubmit={save} className="mt-3 rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF", maxWidth: 820 }}>
      <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Business profile</div>
      <div style={{ fontSize: 12.5, color: "#6B7280" }}>
        {p.draft
          ? "Not saved yet. Fields below come only from what the site itself shows; empty fields were not found. Check them and save."
          : `Version ${p.version}. Every save keeps the old version.`}{" "}
        DoctorFizz uses this for the target country and cities, the language, which names count as your brand in AI answers and Search Console, the services behind the prompts, and the competitors to track.
      </div>

      <H>Where you sell</H>
      {p.locations.map((l, i) => (
        <div key={i} className="flex gap-2 flex-wrap items-center mt-2">
          <select value={l.country} onChange={(e) => setRow("locations", i, "country", e.target.value)} aria-label={`Target country ${i + 1}`} style={{ ...inputStyle, padding: "8px 10px" }}>
            <option value="">Choose a country</option>
            {[...new Set([...countries, l.country].filter(Boolean))].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input value={l.cities} onChange={(e) => setRow("locations", i, "cities", e.target.value)} placeholder="Cities or regions, separated by commas (optional)" aria-label={`Cities for ${l.country || "this country"}`} style={{ ...inputStyle, flex: 1, minWidth: 220 }} />
          {i === 0 ? <span style={{ fontSize: 12, color: "#6B7280" }}>main market</span>
            : <button type="button" onClick={() => delRow("locations", i)} style={btn(false)}>Remove</button>}
        </div>
      ))}
      {p.locations.length < 10 && <button type="button" className="mt-2" onClick={() => addRow("locations", { country: "", cities: "" })} style={btn(false)}>Add a country</button>}
      <div style={{ fontSize: 12, color: "#6B7280", marginTop: 4 }}>{src("locations")} Keyword data, AI Overviews and AI Mode checks use the main market. Cities shape the Local search cut and the prompts.</div>
      <Field label="Language" hint="Two letters, for example en, hi, de.">
        <input value={p.language_code} onChange={(e) => set("language_code", e.target.value)} maxLength={2} style={{ ...inputStyle, width: 80 }} />
      </Field>

      <H>Names</H>
      <Field label="Brand name">{src("brand_name")}<input value={p.brand_name} onChange={(e) => set("brand_name", e.target.value)} style={inp} /></Field>
      <Field label="Legal name" hint="As registered, if different."><input value={p.legal_name} onChange={(e) => set("legal_name", e.target.value)} style={inp} /></Field>
      <Field label="Old names" hint="Names the business used before. AI answers still repeat them. Separate with commas."><input value={p.old_names} onChange={(e) => set("old_names", e.target.value)} style={inp} /></Field>

      <H>What you sell</H>
      <Field label="Services" hint="One per line. Each one gets its own Search Console cut and shapes the AI prompts.">{src("services")}<textarea value={p.services} onChange={(e) => set("services", e.target.value)} style={ta} /></Field>
      <Field label="Case study pages" hint="Full URLs, one per line. Used as proof when we check pages for evidence."><textarea value={p.case_studies} onChange={(e) => set("case_studies", e.target.value)} style={ta} /></Field>

      <H>Competitors</H>
      <div style={{ fontSize: 12, color: "#6B7280" }}>Businesses you compete with. AI answers that name them are counted against your share of voice.</div>
      {p.competitors.map((c, i) => (
        <div key={i} className="flex gap-2 flex-wrap items-center mt-2">
          <input value={c.name} onChange={(e) => setRow("competitors", i, "name", e.target.value)} placeholder="Name" aria-label={`Competitor ${i + 1} name`} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
          <input value={c.domain} onChange={(e) => setRow("competitors", i, "domain", e.target.value)} placeholder="Website, for example example.com" aria-label={`Competitor ${i + 1} website`} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
          <button type="button" onClick={() => delRow("competitors", i)} style={btn(false)}>Remove</button>
        </div>
      ))}
      {p.competitors.length < 15 && <button type="button" className="mt-2" onClick={() => addRow("competitors", { name: "", domain: "" })} style={btn(false)}>Add a competitor</button>}

      <div className="flex gap-3 items-center flex-wrap mt-5">
        {canRun
          ? <button type="submit" disabled={saving || !p.locations.some((l) => l.country)} style={btn(true)}>{saving ? "Saving…" : p.draft ? "Save profile" : "Save as new version"}</button>
          : <span style={{ fontSize: 13, color: "#6B7280" }}>Access for this website has ended, so the profile cannot be changed.</span>}
        {msg && <span style={{ fontSize: 13, color: "#374151" }}>{msg}</span>}
      </div>
      {hist.length > 0 && (
        <div className="mt-4" style={{ fontSize: 12, color: "#6B7280" }}>
          History: {hist.map((h) => `v${h.version} ${date(h.created_at)}${h.changed?.length ? ` (${h.changed.join(", ").replace(/_/g, " ")})` : ""}`).join(" · ")}
        </div>
      )}
    </form>
  );
}

/* ---------------- After apply (Stage 06) ---------------- */
// Sitemap resubmit state and the Request Indexing list. Google has no public API
// to request indexing of normal pages, so each URL is submitted by hand in Search
// Console URL Inspection and then marked requested here (logged).
const LIVE_TEXT = { live: ["ok", "Live"], old_still_served: ["warn", "Old text still served"], different: ["warn", "Different text served"], fetch_failed: ["bad", "Could not fetch"] };
function LiveCheckCell({ c }) {
  const lc = c.live_check;
  if (!lc) return <span style={{ fontSize: 12, color: "#9CA3AF" }}>{c.url ? "Not checked yet" : "No URL"}</span>;
  const [tone, label] = LIVE_TEXT[lc.status] || ["idle", lc.status];
  return (
    <div style={{ fontSize: 12, color: "#6B7280" }}>
      <Pill tone={tone}>{label}</Pill>
      <div className="mt-1">Check {lc.attempts} of 3, {when(lc.checked_at)}{lc.next_check_at && !lc.final ? `. Next check ${date(lc.next_check_at)} ${new Date(lc.next_check_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}.</div>
      {lc.status !== "live" && lc.seen_value != null && <div className="mt-1" style={{ color: "#374151" }}>Page shows: {lc.seen_value || "(empty)"}</div>}
      {lc.error && <div className="mt-1">{lc.error}</div>}
    </div>
  );
}
function inspectHref(property, url) {
  return `https://search.google.com/search-console/inspect?${property ? `resource_id=${encodeURIComponent(property)}&` : ""}id=${encodeURIComponent(url)}`;
}
function AfterApplyCard({ a, siteId, act, reload }) {
  const [msg, setMsg] = useState(null);
  const [working, setWorking] = useState(false);
  if (!a || (!a.indexing.length && !a.sitemap)) return null;
  const open = a.indexing.filter((r) => !r.requested_at);
  const done = a.indexing.filter((r) => r.requested_at);
  const copy = (text, what) => navigator.clipboard.writeText(text).then(() => setMsg(`${what} copied.`)).catch(() => setMsg("Copy failed. Select the text and copy it by hand."));
  const mark = async (ids) => {
    setWorking(true); setMsg(null);
    try { const r = await act({ action: "indexing_requested", site_id: siteId, ids }); setMsg(`Marked ${r.marked} URL${r.marked === 1 ? "" : "s"} as requested.`); reload(true); }
    catch (e) { setMsg(e.message); }
    setWorking(false);
  };
  const sm = a.sitemap, lr = sm?.last_result;
  const smLine = !sm ? "No approved change has been applied yet, so the sitemap has not been resubmitted after an apply."
    : lr?.status === "needs_permission" ? lr.note
    : lr?.status === "no_google" ? lr.note
    : lr?.status === "submitted" ? `Sitemap resubmitted to Google ${when(lr.at)}: ${(lr.results || []).map((x) => `${x.engine === "bing" ? "Bing " : ""}${x.path} ${x.ok ? "accepted" : `failed (${x.error})`}`).join(", ")}.`
    : lr?.status === "error" ? `Sitemap resubmit failed ${when(lr.at)}: ${lr.note || (lr.results || []).filter((x) => !x.ok).map((x) => `${x.path} (${x.error})`).join(", ")}. It is tried again within the hour.`
    : lr?.status === "batched" ? `Sitemap was sent less than an hour ago, so changes are batched.` : "Sitemap resubmit not run yet.";
  return (
    <div className="rounded-xl p-3 mb-3" style={{ background: "#fff", border: "1px solid #ECECEF", fontSize: 13, color: "#374151" }}>
      <div style={{ fontWeight: 700, fontSize: 14, color: "#111" }}>After apply</div>
      <div className="mt-1">{smLine}{sm?.pending ? ` ${sm.pending_changes} change${sm.pending_changes === 1 ? "" : "s"} waiting for the next resubmit${sm.next_submit_at ? `, due at ${new Date(sm.next_submit_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}.` : ""} Sitemaps are resubmitted at most once an hour per website. Bing gets each changed URL directly when Bing Webmaster is connected.</div>
      {lr?.status === "needs_permission" && <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={{ ...btn(false), display: "inline-block", marginTop: 8, padding: "5px 10px", textDecoration: "none" }}>Allow sitemap resubmit</a>}
      {a.live_checks_pending > 0 && <div className="mt-1" style={{ color: "#6B7280" }}>{a.live_checks_pending} live check{a.live_checks_pending === 1 ? "" : "s"} still scheduled (pages are checked right away, then after 10 minutes and after 1 hour while a page cache serves the old text).</div>}
      <div className="mt-3" style={{ fontWeight: 600, color: "#111" }}>Request Indexing ({open.length} to request)</div>
      <div style={{ fontSize: 12.5, color: "#6B7280" }}>Google has no public API to request indexing for normal pages. Open each URL in Search Console URL Inspection, click Request indexing, then mark it requested here.</div>
      {open.length > 0 && <div className="mt-2 flex flex-wrap gap-2">
        <button onClick={() => copy(open.map((r) => r.url).join("\n"), "All URLs")} style={{ ...btn(false), padding: "5px 10px" }}>Copy all URLs</button>
        <button disabled={working} onClick={() => mark(open.map((r) => r.id))} style={{ ...btn(false), padding: "5px 10px" }}>Mark all requested</button>
      </div>}
      {msg && <div className="mt-2" style={{ fontSize: 12.5, color: "#4B5563" }}>{msg}</div>}
      {a.indexing.length > 0 && <div className="mt-2"><Table head={["Page", "Why", "Google says", "Added", "Requested", ""]} rows={[...open, ...done].map((r) => (
        <tr key={r.id} style={{ borderTop: "1px solid #F1F1F4" }}>
          <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{r.url}</td>
          <td className={td}>{r.reason || ""}</td>
          <td className={td} style={{ fontSize: 12 }}>{r.url_inspection ? <>{r.url_inspection.coverage || r.url_inspection.verdict || "No verdict"}{r.url_inspection.last_crawl ? <div style={{ color: "#9CA3AF" }}>Last crawled {date(r.url_inspection.last_crawl)}</div> : null}</> : <span style={{ color: "#9CA3AF" }}>No URL Inspection data</span>}</td>
          <td className={td}>{when(r.added_at)}</td>
          <td className={td}>{r.requested_at ? <><Pill tone="ok">Requested</Pill><div style={{ fontSize: 11.5, color: "#9CA3AF" }}>{when(r.requested_at)}{r.requested_by ? ` by ${String(r.requested_by).replace(/^app:/, "")}` : ""}</div></> : <Pill tone="warn">Not yet</Pill>}</td>
          <td className={td} style={{ whiteSpace: "nowrap" }}>
            <button onClick={() => copy(r.url, "URL")} style={{ ...btn(false), padding: "4px 8px", fontSize: 12 }}>Copy</button>{" "}
            <a href={inspectHref(a.gsc_property, r.url)} target="_blank" rel="noopener noreferrer" style={{ ...btn(false), padding: "4px 8px", fontSize: 12, textDecoration: "none" }}>Open URL Inspection</a>{" "}
            {!r.requested_at && <button disabled={working} onClick={() => mark([r.id])} style={{ ...btn(false), padding: "4px 8px", fontSize: 12 }}>Mark requested</button>}
          </td>
        </tr>
      ))} /></div>}
    </div>
  );
}

function SiteDetail({ siteId, isAdmin, onUnlinked, onLinked }) {
  const [res, setRes] = useState(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState("analysis");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [recView, setRecView] = useState("all");
  const [pdfBusy, setPdfBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) { setError(""); setRes(null); }
    try {
      const r = await fetch(`/api/plugin-sites/${encodeURIComponent(siteId)}`, { cache: "no-store" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setError(d.error || "Could not load this website."); else setRes(d);
    } catch { setError("Network error."); }
  }, [siteId]);
  useEffect(() => { load(); }, [load]);

  const act = async (payload) => {
    setBusy(true);
    try {
      const r = await fetch("/api/plugin-sites/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "Request failed.");
      return d;
    } finally { setBusy(false); }
  };
  const decide = async (id, decision) => {
    if (decision === "approved" && !window.confirm("Approve this recommendation? It can then be applied from WordPress.")) return;
    try { await act({ action: "decide", site_id: siteId, id, decision }); load(); } catch (e) { setError(e.message); }
  };
  const jobOpen = ["queued", "running"].includes(res?.data?.engine?.job?.status);
  useEffect(() => {
    if (!jobOpen) return undefined;
    const t = setTimeout(() => load(true), 8000);
    return () => clearTimeout(t);
  }, [jobOpen, res, load]);
  const analyze = async (location_name) => {
    try { await act({ action: "analyze", site_id: siteId, location_name: location_name || undefined }); load(true); } catch (e) { setError(e.message); }
  };
  // Recommendations + weekly report PDF, built on the server from the same data as this page.
  const downloadPdf = async () => {
    setPdfBusy(true);
    try {
      const r = await fetch(`/api/plugin-sites/report-pdf?site_id=${encodeURIComponent(siteId)}`, { cache: "no-store" });
      if (!r.ok) { const e = await r.json().catch(() => ({})); throw new Error(e.error || "Could not build the PDF."); }
      const blob = await r.blob();
      const name = (r.headers.get("content-disposition") || "").match(/filename="([^"]+)"/)?.[1] || "doctorfizz-report.pdf";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { setError(e.message); }
    setPdfBusy(false);
  };
  const renew = async () => { try { await act({ action: "renew", site_id: siteId }); load(); } catch (e) { setError(e.message); } };
  const unlink = async () => {
    const byUrl = res?.unverified || res?.data?.site?.platform === "other";
    if (!window.confirm(byUrl ? "Remove this website from your account? Adding it again needs a new verification." : "Remove this website from your account? You can link it again with a new code from WordPress.")) return;
    try { await act({ action: "unlink", site_id: siteId }); onUnlinked(); } catch (e) { setError(e.message); }
  };

  if (error) return <div className="rounded-xl px-4 py-3" style={{ background: "#FEF2F2", color: "#B91C1C", fontSize: 13.5 }}>{error} <button onClick={load} style={{ marginLeft: 8, fontWeight: 600, textDecoration: "underline" }}>Try again</button></div>;
  if (!res) return <div style={{ color: "#6B7280", fontSize: 14, padding: 24 }}>Loading…</div>;

  if (res.expired) {
    return (
      <div className="rounded-xl p-5" style={{ background: "#fff", border: "1px solid #FDBA74" }}>
        <div style={{ fontWeight: 700, fontSize: 16, color: "#9A3412" }}>Access for {res.host} {res.key_state === "revoked" ? "has been stopped" : `ended on ${date(res.expires_at)}`}</div>
        <div style={{ fontSize: 13.5, color: "#4B5563", marginTop: 6 }}>DoctorFizz is not collecting data or applying changes for this website. Ask for a renewal and your DoctorFizz admin will extend it; your website stays linked.</div>
        <div className="flex gap-2 mt-4 flex-wrap items-center">
          {res.renewal_requested
            ? <Pill tone="warn">Renewal requested. Your admin has been told.</Pill>
            : <button onClick={renew} disabled={busy} style={btn(true)}>{busy ? "Sending…" : "Request renewal"}</button>}
          <button onClick={unlink} disabled={busy} style={btn(false)}>Remove from my account</button>
        </div>
      </div>
    );
  }

  if (res.unverified) {
    return <VerifyPanel res={res} siteId={siteId} onVerified={() => { load(); onLinked(siteId); }} onRemove={unlink} />;
  }

  if (res.not_connected) {
    return <NotConnectedGate onLinked={onLinked} offline={{ reason: res.offline_reason, host: res.host, last_seen_at: res.last_seen_at }} />;
  }

  const d = res.data;
  const inv = d.inventory;
  const items = (inv.items || []).filter((it) => !q || `${it.url} ${it.title}`.toLowerCase().includes(q.toLowerCase()));
  // Websites added by URL have no plugin: no page sync tab, no apply (capabilities from the server).
  const byUrl = d.site.platform === "other";
  const tabs = [["analysis", "Analysis"], ["business", "Business"], ["geo", "SEO & GEO"], ["measure", `Measure${d.measure?.stage07?.suggestions?.some((x) => x.status === "suggested" && ((x.add_keywords || []).length || (x.drop_prompts || []).length)) ? " (suggestions)" : ""}`], ["targets", `Targets${d.target.map?.length ? ` (${d.target.map.length})` : ""}`], ...(byUrl ? [] : [["pages", "Pages the plugin sent"]]), ["stages", "Stages and data sources"], ["recommend", `Recommendations (${d.recommend.items.length})`], ["changes", `Changes (${d.changes.length})`]];

  return (
    <div>
      <div className="rounded-xl p-4 flex flex-wrap items-center gap-x-6 gap-y-2" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        <div className="min-w-0" style={{ flex: "1 1 220px" }}>
          <a href={d.site.site_url} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 700, fontSize: 17, color: "#111" }}>{d.site.host}</a>
          <div style={{ fontSize: 12.5, color: "#6B7280" }}>{d.key?.client_name ? `${d.key.client_name}, ` : ""}{byUrl ? `Not WordPress, added by URL${d.site.verify_method ? `, verified by ${VERIFY_METHOD[d.site.verify_method] || d.site.verify_method}` : ""}` : `WordPress ${d.site.meta?.wp_version || "?"}, plugin ${d.site.meta?.plugin_version || "?"}`}</div>
        </div>
        <div style={{ fontSize: 13, color: "#4B5563" }}>{byUrl ? <>Ownership <Pill tone={d.live ? "ok" : "bad"}>{d.live ? `Verified ${date(d.site.verified_at)}` : OFFLINE_LABEL[d.offline_reason] || "Not verified"}</Pill></> : <>Plugin <Pill tone={d.live ? "ok" : "bad"}>{d.live ? "Connected" : OFFLINE_LABEL[d.offline_reason] || "Disconnected"}</Pill></>}</div>
        {!byUrl && <div style={{ fontSize: 13, color: "#4B5563" }}>Last seen <b style={{ color: "#111" }}>{when(d.site.last_seen_at)}</b></div>}
        {!byUrl && <div style={{ fontSize: 13, color: "#4B5563" }}>Pages <b style={{ color: "#111" }}>{inv.total == null ? "not synced yet" : inv.total}</b>{inv.synced_at ? `, synced ${when(inv.synced_at)}` : ""}</div>}
        {d.key?.expires_at && <div style={{ fontSize: 13, color: "#4B5563" }}>Access until <b style={{ color: "#111" }}>{date(d.key.expires_at)}</b></div>}
        <div className="flex gap-2">
          <button onClick={load} style={btn(false)}>Refresh</button>
          <button onClick={downloadPdf} disabled={pdfBusy} style={btn(false)} title="Scores, weekly changes, open recommendations, targets and baseline. Paid data in it is this month's cached pull, labelled with its date.">{pdfBusy ? "Building PDF…" : "Download PDF"}</button>
          {!isAdmin && <button onClick={unlink} disabled={busy} style={btn(false)}>Remove</button>}
        </div>
      </div>

      <div className="grid mt-3 rounded-xl overflow-hidden" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", border: "1px solid #ECECEF", background: "#fff" }}>
        {stageLines(d).map(([t, tone, line], i) => (
          <div key={t} className="px-4 py-3" style={{ borderLeft: i ? "1px solid #F1F1F4" : "none" }}>
            <div className="flex items-center gap-2" style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", color: "#6B7280" }}>
              <span style={{ width: 8, height: 8, borderRadius: 9, background: tone === "ok" ? "#16A34A" : tone === "warn" ? "#FFA615" : "#D1D5DB" }} />0{i + 1}
            </div>
            <div style={{ fontWeight: 600, fontSize: 15, color: "#111", margin: "4px 0 2px" }}>{t}</div>
            <div style={{ fontSize: 12.5, color: "#6B7280" }}>{line}</div>
          </div>
        ))}
      </div>

      <div className="flex gap-1 mt-4 flex-wrap" role="tablist">
        {tabs.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="rounded-lg px-3 py-2"
            style={{ fontSize: 13, fontWeight: 600, background: tab === k ? "#111" : "transparent", color: tab === k ? "#fff" : "#4B5563" }}>{l}</button>
        ))}
      </div>

      {tab === "business" && <BusinessTab d={d} siteId={siteId} act={act} canRun={d.key_state === "active"} />}
      {tab === "geo" && <GeoTab d={d} siteId={siteId} act={act} reload={() => load(true)} />}
      {tab === "measure" && <MeasureTab d={d} siteId={siteId} act={act} reload={() => load(true)} />}
      {tab === "targets" && <TargetsTab d={d} />}
      {tab === "analysis" && <AnalysisTab d={d} busy={busy} onRun={analyze} canRun={d.live && d.key_state === "active"} onGo={setTab} siteId={siteId} act={act} reload={() => load(true)} />}

      {tab === "pages" && (inv.status !== "ok" ? <div className="mt-3"><Empty title="No pages yet" why={inv.note} /></div> : (
        <div className="mt-3">
          <div className="flex items-center gap-3 mb-2 flex-wrap">
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by URL or title" aria-label="Filter pages" style={{ ...inputStyle, flex: "1 1 240px" }} />
            <span style={{ fontSize: 12.5, color: "#6B7280" }}>{items.length} of {inv.total} pages, from your WordPress, {when(inv.synced_at)}. Lengths are measurements, not verdicts.</span>
          </div>
          <Table head={["Page", "Type", "SEO title", "Meta description", "Words", "Builder", "Noindex"]} rows={items.map((it) => (
            <tr key={it.id || it.url} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td}><a href={it.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111", fontWeight: 600 }}>{it.title || it.url}</a><div style={{ fontSize: 11.5, color: "#9CA3AF", wordBreak: "break-all" }}>{it.url}</div></td>
              <td className={td}>{it.type}</td>
              <td className={td}><SeoCell it={it} v={it.seo_title} templated={it.seo_title_templated} /></td>
              <td className={td} style={{ minWidth: 240 }}><SeoCell it={it} v={it.seo_description} templated={it.seo_description_templated} /></td>
              <td className={td} style={{ textAlign: "right" }}>{it.word_count ?? ""}</td>
              <td className={td}>{it.builder || ""}</td>
              <td className={td}>{it.noindex ? <Pill tone="warn">noindex</Pill> : ""}</td>
            </tr>
          ))} />
        </div>
      ))}

      {tab === "stages" && (
        <div>
          <H>Data sources</H>
          {d.paid_data?.policy && <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>{d.paid_data.policy}</div>}
          <Table head={["Source", "Status", "Last pulled", "Rows", "Note"]} rows={Object.keys(SOURCE_NAMES).map((k) => {
            const s = d.sources[k];
            if (!s) return null;
            return (
              <tr key={k} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{SOURCE_NAMES[k]}</td>
                <td className={td}><Pill tone={s.status === "ok" ? "ok" : s.status === "error" ? "bad" : s.status === "waiting" ? "warn" : "idle"}>{s.status === "ok" ? "Live data" : s.status === "error" ? "Failed or blocked" : s.status === "waiting" ? "Waiting for first pull" : "Not connected"}</Pill></td>
                <td className={td}>{when(s.last_pulled_at)}</td>
                <td className={td}>{s.rows ?? ""}</td>
                <td className={td} style={{ color: "#6B7280" }}>{s.note || ""}</td>
              </tr>
            );
          })} />
          <H>AI engine baseline{d.target.baseline_month ? `, ${monthLabel(d.target.baseline_month)}` : ""}</H>
          {d.target.note && <div className="mb-2"><Empty title="No prompt runs yet" why={d.target.note} /></div>}
          <Table head={["Engine", "Runs", "Cited (linked)", "Mentioned (named)", "Last run"]} rows={Object.keys(ENGINE_NAMES).map((k) => {
            const e = d.target.engines?.[k] || { runs: 0, cited: 0, mentioned: 0 };
            return (
              <tr key={k} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{ENGINE_NAMES[k]}</td>
                <td className={td}>{e.runs}</td>
                <td className={td}>{e.runs ? `${e.cited} of ${e.runs}` : <span style={{ color: "#9CA3AF" }}>no runs</span>}</td>
                <td className={td}>{e.runs ? `${e.mentioned} of ${e.runs}` : <span style={{ color: "#9CA3AF" }}>no runs</span>}</td>
                <td className={td}>{when(e.last_run_at)}</td>
              </tr>
            );
          })} />
          <H>Shortlist</H>
          {d.shortlist.keyword_set || d.shortlist.prompt_set
            ? <div style={{ fontSize: 13.5, color: "#374151" }}>{kwCount(d.shortlist.keyword_set)} keywords (set v{d.shortlist.keyword_set?.version ?? "?"}), {d.shortlist.prompts.length} prompts (set v{d.shortlist.prompt_set?.version ?? "?"}).</div>
            : <Empty title="No shortlist yet" why={d.shortlist.note} />}
          <H>Measure</H>
          {d.measure.weeks.length
            ? <Table head={["Week", "Citation rate", "Mention rate", "Share of voice", "Avg rank", "AI referral sessions"]} rows={d.measure.weeks.map((w, i) => (
                <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
                  <td className={td}>{date(w.week_start)}</td><td className={td}>{w.citation_rate ?? ""}</td><td className={td}>{w.mention_rate ?? ""}</td>
                  <td className={td}>{w.share_of_voice ?? ""}</td><td className={td}>{w.avg_rank ?? ""}</td><td className={td}>{w.ai_referral_sessions ?? ""}</td>
                </tr>
              ))} />
            : <Empty title="No weekly reports yet" why={d.measure.note} />}
        </div>
      )}

      {tab === "recommend" && (
        <div className="mt-3">
          {d.narratives?.weekly && <div className="mb-3"><NarrativeCard n={d.narratives.weekly} title="Written summary" /></div>}
          {!d.recommend.items.length ? <Empty title="No recommendations yet" why={d.recommend.note} /> : (() => {
            const gaps = d.recommend.items.filter((r) => r.citation_gap);
            const shown = recView === "gaps" ? gaps : d.recommend.items;
            return (
            <>
              <div className="flex items-center gap-3 flex-wrap" style={{ marginBottom: 8 }}>
                <div style={{ fontSize: 12.5, color: "#6B7280", flex: "1 1 300px" }}>{d.capabilities?.apply === false ? `${d.capabilities.plugin_note} ` : "Approve or reject here or in WordPress. Approved titles and descriptions are applied from WordPress, under DoctorFizz; nothing changes on the website without approval. "}Numbers and facts are flagged for review, never edited automatically. Ruleset {d.recommend.ruleset_version || "unknown"}.{d.recommend.copy_note ? ` ${d.recommend.copy_note}` : ""}</div>
                <select value={recView} onChange={(e) => setRecView(e.target.value)} style={inputStyle} aria-label="Which recommendations">
                  <option value="all">All ({d.recommend.items.length})</option>
                  <option value="gaps">Citation gaps ({gaps.length})</option>
                </select>
                <button onClick={() => downloadChecklist(siteId).catch((e) => setError(e.message))} style={btn(false)} title="Open recommendations with the exact fix and suggested text, for changes made by hand">Download checklist (CSV)</button>
              </div>
              {recView === "gaps" && !gaps.length ? <Empty title="No citation gaps open" why="A citation gap is a prompt where the AI engines cite another source instead of this site. None are open right now, or the AI answer checks have not run yet." /> : (
              <Table head={["Priority", "Page", "Problem", "Query or prompt", "Winning source", "Evidence", "Exact fix", "Suggested text", "Status"]} rows={shown.map((r) => { const x = recRefs(r); return (
                <tr key={r.id} style={{ borderTop: "1px solid #F1F1F4" }}>
                  <td className={td}>P{r.priority ?? "?"}{r.citation_gap && <div className="mt-1"><Pill tone="warn">Citation gap</Pill></div>}</td>
                  <td className={td}>{r.url ? <a href={r.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{r.url}</a> : <span style={{ color: "#92400E" }}>No page yet: create one</span>}</td>
                  <td className={td}>{r.problem}</td>
                  <td className={td} style={{ fontSize: 12.5, color: "#4B5563", maxWidth: 260 }}>
                    {x.query && <div>Query: {x.query}</div>}
                    {x.prompt && <div>Prompt: {x.prompt}</div>}
                    {!x.query && !x.prompt && <span style={{ color: "#9CA3AF" }}>none (page level check)</span>}
                  </td>
                  <td className={td} style={{ fontSize: 12.5, maxWidth: 240, wordBreak: "break-all" }}>
                    {x.source ? (isUrl(x.source) ? <a href={x.source} target="_blank" rel="noopener noreferrer">{x.source}</a> : x.source) : <span style={{ color: "#9CA3AF" }}>none recorded</span>}
                  </td>
                  <td className={td} style={{ fontSize: 12.5, color: "#4B5563" }}>
                    {r.evidence?.metrics && <div>{Object.entries(r.evidence.metrics).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${evVal(v)}`).join(", ")}</div>}
                    {r.ruleset_version && <div style={{ fontSize: 11.5, color: "#9CA3AF" }}>Ruleset {r.ruleset_version}</div>}
                  </td>
                  <td className={td}>{r.fix}</td>
                  <td className={td} style={{ fontSize: 12.5 }}>{r.copy ? <>{r.copy}{r.copy_written_at ? <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 4 }}>Written {date(r.copy_written_at)} (monthly)</div> : null}</>
                    : r.status === "proposed" && r.copy_pending && d.recommend.copy_next_at ? <span style={{ fontSize: 11.5, color: "#9CA3AF" }}>Written with the monthly update on {date(d.recommend.copy_next_at)}</span> : ""}</td>
                  <td className={td}>
                    <Pill tone={r.status === "proposed" ? "warn" : r.status === "rejected" ? "idle" : "ok"}>{r.status}</Pill>
                    {r.status === "proposed" && d.live && d.key_state === "active" && d.capabilities?.apply !== false && (
                      <div className="flex gap-1.5 mt-2">
                        <button disabled={busy} onClick={() => decide(r.id, "approved")} style={{ ...btn(true), padding: "4px 10px", fontSize: 12.5 }}>Approve</button>
                        <button disabled={busy} onClick={() => decide(r.id, "rejected")} style={{ ...btn(false), padding: "4px 10px", fontSize: 12.5 }}>Reject</button>
                      </div>
                    )}
                    {r.decided_by && <div style={{ fontSize: 11.5, color: "#6B7280", marginTop: 4 }}>by {String(r.decided_by).replace(/^(app|wordpress):/, "")}</div>}
                  </td>
                </tr>
              ); })} />)}
            </>
            );
          })()}
          <H>Page summaries</H>
          {d.narratives?.pages?.length
            ? <Table head={["Page", "Summary", "Written"]} rows={d.narratives.pages.map((n) => (
                <tr key={n.url} style={{ borderTop: "1px solid #F1F1F4" }}>
                  <td className={td} style={{ maxWidth: 260, wordBreak: "break-all" }}><a href={n.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{n.url}</a></td>
                  <td className={td} style={{ whiteSpace: "pre-wrap", minWidth: 320 }}>{n.text}</td>
                  <td className={td} style={{ fontSize: 12, color: "#6B7280" }}>{when(n.created_at)}{n.paid?.label ? <div>{n.paid.label}</div> : null}{n.ruleset_version ? <div>Ruleset {n.ruleset_version}</div> : null}</td>
                </tr>
              ))} />
            : <Empty title="No page summaries yet" why={d.narratives?.pages_note || "No page summaries have been written yet."} />}
        </div>
      )}

      {tab === "changes" && (
        <div className="mt-3">
          <AfterApplyCard a={d.after_apply} siteId={siteId} act={act} reload={load} />
          {!d.changes.length ? <Empty title="No changes yet" why={byUrl ? d.capabilities?.plugin_note : "Changes applied from WordPress appear here with the before and after, who made them and when."} /> : (
            <Table head={["When", "Action", "Page", "Field", "Before", "After", "Live on the page", "Applied by", "Approved by"]} rows={d.changes.map((c, i) => (
              <tr key={c.id || i} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{date(c.at)}</td>
                <td className={td}><Pill tone={c.action === "applied" ? "ok" : "idle"}>{c.action === "applied" ? "Applied" : "Rolled back"}</Pill></td>
                <td className={td}><a href={c.url} target="_blank" rel="noopener noreferrer" style={{ color: "#111" }}>{c.url}</a></td>
                <td className={td}>{c.field === "seo_title" ? "SEO title" : "Meta description"}</td>
                <td className={td}>{c.before || "(empty)"}</td>
                <td className={td}>{c.after || "(empty)"}</td>
                <td className={td}><LiveCheckCell c={c} /></td>
                <td className={td}>{String(c.by || "").replace(/^wordpress:/, "")}</td>
                <td className={td}>{String(c.approved_by || "").replace(/^wordpress:/, "")}</td>
              </tr>
            ))} />
          )}
        </div>
      )}
    </div>
  );
}

/* ---------------- not connected: blurred page + popup ---------------- */
// The blurred background is shapes only (no numbers or text that could be
// read as data), so nothing fake is ever shown.
function BlurredBackdrop() {
  const bar = (w, h = 10) => <div style={{ width: w, height: h, borderRadius: 6, background: "#E5E7EB" }} />;
  return (
    <div aria-hidden="true" style={{ filter: "blur(6px)", opacity: 0.7, pointerEvents: "none", userSelect: "none" }}>
      <div className="rounded-xl p-4 flex gap-6 flex-wrap" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        {bar(180, 16)}{bar(90)}{bar(120)}{bar(100)}{bar(140)}
      </div>
      <div className="grid mt-3 rounded-xl overflow-hidden" style={{ gridTemplateColumns: "repeat(5, 1fr)", border: "1px solid #ECECEF", background: "#fff" }}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="px-4 py-4 flex flex-col gap-2" style={{ borderLeft: i ? "1px solid #F1F1F4" : "none" }}>{bar(40, 8)}{bar(90, 14)}{bar("80%", 8)}</div>
        ))}
      </div>
      <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
        {[0, 1, 2, 3].map((i) => <div key={i} className="rounded-xl p-4 flex flex-col gap-3" style={{ background: "#fff", border: "1px solid #ECECEF" }}>{bar(70, 8)}{bar(60, 22)}{bar("70%", 8)}</div>)}
      </div>
      <div className="rounded-xl mt-3 p-4 flex flex-col gap-3" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        {Array.from({ length: 22 }, (_, i) => <div key={i} className="flex gap-4">{bar("30%")}{bar("12%")}{bar("25%")}{bar("18%")}</div>)}
      </div>
    </div>
  );
}

// Why a linked website is not live (from siteLiveness on the server).
function offlineText(reason, host, lastSeen) {
  const h = host || "Your website";
  if (reason === "deactivated") return `The DoctorFizz plugin was deactivated or removed on ${h}. Install and connect it again to see your data.`;
  if (reason === "silent") return `The DoctorFizz plugin on ${h} has not checked in${lastSeen ? ` since ${when(lastSeen)}` : ""}. It may have been removed or the site may be down. Install and connect it again to see your data.`;
  if (reason === "replaced") return `${h} was connected again with a new API key. Link the new connection with the code from WordPress.`;
  return `The DoctorFizz plugin on ${h} was disconnected. Connect it again to see your data.`;
}

const OFFLINE_LABEL = { deactivated: "Plugin deactivated", silent: "Plugin not responding", replaced: "Replaced by a new connection", disconnected: "Disconnected", unverified: "Waiting for verification" };

function NotConnectedGate({ onLinked, offline = null }) {
  const steps = [
    ["Download the plugin", "Click Download plugin (.zip). Keep it as a .zip file, do not unzip it."],
    ["Upload it to WordPress", "In your WordPress admin go to Plugins, then Add New Plugin, then Upload Plugin. Choose the .zip file and click Install Now."],
    ["Activate it", "Click Activate Plugin. DoctorFizz appears in the WordPress menu."],
    ["Connect with your API key", "Open DoctorFizz in the WordPress menu, paste the API key your DoctorFizz admin gave you, and click Connect to DoctorFizz. No key yet? Ask your DoctorFizz admin."],
    ["Link it to this account", "Below, enter your website and click Check website. Then type the 6 digit code shown on the WordPress DoctorFizz screen (it changes every 30 seconds)."],
  ];
  return (
    <div className="grid">
      {/* Backdrop and popup share one grid cell, so the box is as tall as the popup. */}
      <div style={{ gridArea: "1 / 1", overflow: "hidden" }}><BlurredBackdrop /></div>
      <div className="flex items-start justify-center p-2 sm:p-6" style={{ gridArea: "1 / 1", position: "relative", zIndex: 1, background: "rgba(247,247,249,0.35)" }}>
        <div role="region" aria-label="Connect your website" className="w-full max-w-[640px] rounded-2xl overflow-hidden" style={{ background: "#fff", boxShadow: "0 20px 60px rgba(0,0,0,0.22)", border: "1px solid #ECECEF" }}>
          <div style={{ height: 4, background: "linear-gradient(90deg, #CA5223 0%, #E5741F 45%, #FA9D15 100%)" }} />
          <div className="p-5 sm:p-6">
            <div className="flex items-center gap-3">
              <img src="/brand/doctorfizz-mark.png" alt="" width={40} height={40} style={{ borderRadius: 999 }} />
              <div>
                <div style={{ fontWeight: 700, fontSize: 18, color: "#111" }}>{offline ? "Your website is not connected anymore" : "Your website is not connected yet"}</div>
                <div style={{ fontSize: 13, color: "#6B7280" }}>{offline ? offlineText(offline.reason, offline.host, offline.last_seen_at) : "Install the DoctorFizz plugin on your WordPress website to see your pages, data and recommendations here."}</div>
              </div>
            </div>
            <a href={PLUGIN_ZIP} download="doctorfizz-visibility.zip" className="inline-flex items-center gap-2 mt-4" style={{ ...btn(true), textDecoration: "none" }}>
              <span aria-hidden>⬇</span> Download plugin (.zip)
            </a>
            <ol className="mt-5 flex flex-col gap-3">
              {steps.map(([t, d], i) => (
                <li key={t} className="flex gap-3">
                  <span className="grid place-items-center shrink-0" style={{ width: 26, height: 26, borderRadius: 999, background: "#FFF4E5", color: RUST, fontWeight: 700, fontSize: 13 }}>{i + 1}</span>
                  <div><div style={{ fontWeight: 600, fontSize: 14, color: "#111" }}>{t}</div><div style={{ fontSize: 13, color: "#4B5563" }}>{d}</div></div>
                </li>
              ))}
            </ol>
            <div className="mt-5"><AddWebsite onLinked={onLinked} inGate /></div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- panel ---------------- */
export default function SitesPanel({ onClose, isAdmin, initialSiteId, variant = "modal", notice = null }) {
  const asPage = variant === "page";
  const [sites, setSites] = useState(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(initialSiteId || null);

  const load = useCallback(async () => {
    setError("");
    try {
      const r = await fetch("/api/plugin-sites", { cache: "no-store" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || "Could not load your websites."); return; }
      // Connected websites first, then by most recent connection.
      // A website added by URL and waiting for verification is shown too, so its steps can be opened.
      const ok = (x) => x.live || x.needs_renewal || (x.platform === "other" && x.offline_reason === "unverified");
      setSites([...d.sites].sort((x, y) => (ok(x) ? 0 : 1) - (ok(y) ? 0 : 1)));
      setSelected((cur) => cur || d.sites.find(ok)?.site_id || d.sites[0]?.site_id || null);
    } catch { setError("Network error."); }
  }, []);
  useEffect(() => { load(); }, [load]);
  // Live = connected AND checked in recently. A removed plugin brings the gate
  // back. A site whose access ended stays reachable for the renewal screen, and
  // the admin always sees the list.
  const live = isAdmin || !!sites?.some((x) => x.live || x.needs_renewal || (x.platform === "other" && x.offline_reason === "unverified"));
  const lastOffline = !live ? sites?.find((x) => x.linked_to_you) : null;
  useEffect(() => {
    if (asPage) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, asPage]);

  const outer = asPage
    ? { className: "min-h-full w-full flex flex-col [&_button]:cursor-pointer [&_button:disabled]:cursor-not-allowed", style: { background: "#F7F7F9", fontFamily: FONT }, role: "region", "aria-label": "My websites" }
    : { className: "fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-6 [&_button]:cursor-pointer [&_button:disabled]:cursor-not-allowed", style: { background: "rgba(10,10,15,0.55)", fontFamily: FONT }, role: "dialog", "aria-modal": "true", "aria-label": "My websites" };
  const inner = asPage
    ? { className: "w-full flex-1 flex flex-col", style: { background: "#F7F7F9" } }
    : { className: "w-full max-w-[1180px] max-h-[92vh] rounded-2xl overflow-hidden flex flex-col", style: { background: "#F7F7F9", boxShadow: "0 24px 80px rgba(0,0,0,0.4)" } };

  return (
    <div {...outer}>
      <div {...inner}>
        <div style={{ height: 4, background: "linear-gradient(90deg, #CA5223 0%, #E5741F 45%, #FA9D15 100%)" }} />
        <div className={`flex items-center justify-between px-6 py-4 ${asPage ? "sticky top-0 z-10" : ""}`} style={{ background: "#fff", borderBottom: "1px solid #ECECEF" }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#111" }}>{isAdmin ? "Connected websites" : "My websites"}</div>
            <div style={{ fontSize: 12.5, color: "#6B7280" }}>{isAdmin ? "Every website with the DoctorFizz plugin, and what each one has sent" : "Websites linked to your account through the DoctorFizz WordPress plugin, or added by URL and verified"}</div>
          </div>
          {asPage
            ? <button onClick={onClose} className="rounded-lg h-9 px-3 inline-flex items-center gap-1.5 hover:bg-[#F3F4F6]" style={{ border: "1px solid #E5E7EB", color: "#374151", fontSize: 13.5, fontWeight: 600 }}><span aria-hidden>←</span> Back</button>
            : <button onClick={onClose} aria-label="Close" className="rounded-lg h-9 w-9 grid place-items-center hover:bg-[#F3F4F6]" style={{ border: "1px solid #E5E7EB", color: "#374151", fontSize: 18 }}>×</button>}
        </div>

        <div className={asPage ? "flex-1 p-4 sm:p-6" : "flex-1 overflow-y-auto p-5"}>
          {notice && <div className="rounded-xl px-4 py-3 mb-4" style={{ background: notice.tone === "ok" ? "#ECFDF5" : "#FEF2F2", color: notice.tone === "ok" ? "#065F46" : "#B91C1C", fontSize: 13.5 }}>{notice.text}</div>}
          {error && <div className="rounded-xl px-4 py-3 mb-4" style={{ background: "#FEF2F2", color: "#B91C1C", fontSize: 13.5 }}>{error}</div>}
          {!sites && !error && <div style={{ color: "#6B7280", fontSize: 14, padding: 24 }}>Loading…</div>}

          {sites && !live && <NotConnectedGate onLinked={(id) => { setSelected(id); load(); }} offline={lastOffline ? { reason: lastOffline.offline_reason, host: lastOffline.host, last_seen_at: lastOffline.last_seen_at } : null} />}

          {sites && live && <AddWebsite onLinked={(id) => { setSelected(id); load(); }} />}

          {sites && live && (
            <div className="flex flex-col lg:flex-row gap-4 mt-4">
              <div className="flex flex-col gap-2 lg:w-[260px] shrink-0">
                {sites.map((s) => (
                  <button key={s.site_id} onClick={() => setSelected(s.site_id)} className="text-left rounded-xl px-3 py-2.5"
                    style={{ background: selected === s.site_id ? "#111" : "#fff", color: selected === s.site_id ? "#fff" : "#111", border: "1px solid #ECECEF" }}>
                    <div style={{ fontWeight: 600, fontSize: 14 }}>{s.host}</div>
                    <div style={{ fontSize: 12, opacity: 0.75 }}>
                      {s.needs_renewal ? `Access ${s.key_state}` : !s.live ? OFFLINE_LABEL[s.offline_reason] || "Disconnected" : s.key_state !== "active" ? `Access ${s.key_state}` : s.platform === "other" ? "Added by URL, verified" : `${s.pages == null ? "Pages not synced yet" : `${s.pages} pages`}, ${when(s.last_seen_at)}`}
                    </div>
                    {isAdmin && <div style={{ fontSize: 11.5, opacity: 0.7 }}>{[s.client_name, s.linked_email ? `linked: ${s.linked_email}` : "not linked"].filter(Boolean).join(", ")}</div>}
                  </button>
                ))}
              </div>
              <div className="flex-1 min-w-0">
                {selected && <SiteDetail key={selected} siteId={selected} isAdmin={isAdmin} onUnlinked={() => { setSelected(null); load(); }} onLinked={(id) => { setSelected(id); load(); }} />}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
