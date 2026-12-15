// src/app/components/admin/SitesPanel.js
// "My websites": a user adds their website, DoctorFizz checks whether the
// WordPress plugin is connected there, and the user proves the site is theirs
// with the 6 digit code shown in WordPress (new every 30 s). Linked websites
// show everything the plugin sent plus the five Visibility Engine stages.
// The key admin sees every connected website here.
// Real data only: an empty section says why it is empty.
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle, ArrowDown, ArrowUp, Bot, Check, ChevronDown, Clock3, ExternalLink, FileDown, Gauge, Globe, Link2,
  ListChecks, MousePointerClick, Plus, RefreshCw, Search, Sparkles, Tags, Trash2, X,
} from "lucide-react";
import styles from "./SitesPanel.module.css";
import ContentChangePanel from "./sites/ContentChangePanel";
import AutoApplyPanel from "./sites/AutoApplyPanel";
import GhostQueries from "./GhostQueries";
import { targetLine } from "@/lib/plugin/targetStage";
import { isSuiteRecord, sourceLabel, LIVE_CHECK_FIELDS } from "@/lib/plugin/suiteChange";
import {
  btn, ghostBtn, inputStyle, Pill, Dot, PriorityBadge, IconChip, Card, Empty, Notice, Disclosure, Skeleton, Loading,
  Table, SectionHeader, SubNav, H, Sparkline, KpiTile,
} from "./sites/ui";

const RUST = "#C35328";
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
    <div className="dfs-card">
      {title ? <div style={{ fontWeight: 700, fontSize: 14, color: "var(--dfs-text)" }}>{title}</div> : null}
      <div style={{ fontSize: 14, color: "var(--dfs-text-2)", marginTop: title ? 6 : 0, whiteSpace: "pre-wrap", maxWidth: "80ch" }}>{n.text}</div>
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 6 }}>Written {when(n.created_at)}{n.week_start ? ` from the report of the week of ${date(n.week_start)}` : ""}{n.ruleset_version ? `, ruleset ${n.ruleset_version}` : ""}. {n.is_latest_week === false ? "The numbers it describes are that week's, not the latest week's. " : ""}{n.paid?.label ? `Written once a month. ${n.paid.label} ` : ""}Numbers come from the measurements, not from this text.</div>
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

// Search Console split by country (top 30) and by day, same window as the cuts.
function DayBars({ days, field, color }) {
  const max = Math.max(0, ...days.map((x) => x[field] || 0));
  return (
    <div className="flex items-end gap-px" style={{ height: 48 }} aria-hidden="true">
      {days.map((x) => <div key={x.date} title={`${x.date}: ${x[field]} ${field}`} style={{ flex: 1, minWidth: 2, height: max ? `${Math.max(2, Math.round(((x[field] || 0) / max) * 48))}px` : "2px", background: max ? color : "#E5E7EB", borderRadius: 1 }} />)}
    </div>
  );
}
function GscSplits({ gsc }) {
  const days = gsc.by_date || [];
  const countries = gsc.by_country || [];
  if (!gsc.by_date && !gsc.by_country && !gsc.by_date_error && !gsc.by_country_error) return null;
  return (
    <div className="mt-3 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
      <div className="rounded-xl p-3" style={{ border: "1px solid var(--dfs-border)" }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "var(--dfs-text)", marginBottom: 6 }}>By day</div>
        {gsc.by_date_error ? <div style={{ fontSize: 13, color: "var(--dfs-warn-fg)" }}>{gsc.by_date_error}</div>
          : !days.length ? <div style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>Search Console returned no daily rows for this window.</div> : <>
            <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Clicks, {days[0].date} to {days[days.length - 1].date} (peak {Math.max(...days.map((x) => x.clicks))})</div>
            <DayBars days={days} field="clicks" color={RUST} />
            <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 6 }}>Impressions (peak {Math.max(...days.map((x) => x.impressions))})</div>
            <DayBars days={days} field="impressions" color="#636A75" />
          </>}
      </div>
      <div className="rounded-xl p-3" style={{ border: "1px solid var(--dfs-border)" }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "var(--dfs-text)", marginBottom: 6 }}>Top countries</div>
        {gsc.by_country_error ? <div style={{ fontSize: 13, color: "var(--dfs-warn-fg)" }}>{gsc.by_country_error}</div>
          : !countries.length ? <div style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>Search Console returned no country rows for this window.</div> : (
            <div style={{ maxHeight: 220, overflowY: "auto" }}>
              <table className="w-full" style={{ fontSize: 13, borderCollapse: "collapse" }}>
                <thead><tr style={{ color: "var(--dfs-text-muted)", textAlign: "left" }}><th className="py-1 font-medium">Country</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Impressions</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Clicks</th><th className="py-1 font-medium" style={{ textAlign: "right" }}>Position</th></tr></thead>
                <tbody>{countries.map((c) => (
                  <tr key={c.country}>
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
  const muted = { color: "var(--dfs-text-muted)" };
  if (it.seo_read === false) return <span style={muted}>not readable from the SEO plugin</span>;
  if (!v) return <span style={muted}>not set ({!it.seo_plugin || it.seo_plugin === "none" ? "WordPress" : "SEO plugin"} default used)</span>;
  if (templated) return <>{v} <span style={muted}>(template, length not measured)</span></>;
  return <>{v} <span style={muted}>({v.length})</span></>;
}
const td = "px-3 py-2 align-top";

/* ---------------- add a website ---------------- */
function AddWebsite({ onLinked, inGate = false, onCancel = null }) {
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
    <div className="dfs-card">
      {!inGate && <div className="flex items-center justify-between gap-3" style={{ marginBottom: 12 }}>
        <div className="flex items-center gap-3"><IconChip icon={Plus} /><div className="dfs-title">Add a website</div></div>
        {onCancel && <button type="button" onClick={onCancel} style={ghostBtn(false, "sm")} aria-label="Close add a website"><X size={16} aria-hidden="true" /></button>}
      </div>}
      <form onSubmit={doCheck} className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1" style={{ flex: "1 1 260px", fontSize: 13, color: "var(--dfs-text-2)", fontWeight: 600 }}>
          What is your website?
          <input required maxLength={300} value={website} onChange={(e) => { setWebsite(e.target.value); setCheck(null); }} placeholder="example.com" style={inputStyle} />
        </label>
        <button type="submit" disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy && !check ? "Checking..." : "Check website"}</button>
      </form>
      <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 8 }}>
        Not on WordPress?{" "}
        <button type="button" onClick={doAddUrl} disabled={busy} className="dfs-link">Add a site by URL</button>
        {" "}and verify it with a meta tag, a file or a DNS record. Recommendations come as a checklist you apply by hand.
      </div>
      {error && <Notice tone="bad" icon={AlertTriangle} className="mt-3">{error}</Notice>}

      {check?.state === "not_connected" && (
        <div className="mt-4">
          <div style={{ fontSize: 14, color: "var(--dfs-text)" }}>{check.message}</div>
          {!inGate && <ol style={{ fontSize: 13, color: "var(--dfs-text-2)", margin: "10px 0 12px 18px", listStyle: "decimal" }}>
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
          <div style={{ fontSize: 14, color: "var(--dfs-text)" }}>The plugin is connected on <b>{check.host}</b>. Prove it is yours: {check.message.replace(/^Open/, "open")}</div>
          <div className="flex flex-wrap items-end gap-3 mt-3">
            <label className="flex flex-col gap-1" style={{ fontSize: 13, color: "var(--dfs-text-muted)", fontWeight: 500 }}>
              Account link code
              <input required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)}
                placeholder="123 456" style={{ ...inputStyle, width: 150, fontFamily: "ui-monospace, monospace", fontSize: 18, letterSpacing: "0.15em" }} />
            </label>
            <button type="submit" disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy ? "Linking..." : "Link website"}</button>
            <a href={`https://${check.host}/wp-admin/admin.php?page=doctorfizz`} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: "var(--dfs-link)", fontWeight: 600 }}>Open WordPress</a>
          </div>
        </form>
      )}

      {check && !["not_connected", "code_needed"].includes(check.state) && (
        <Notice tone="warn" className="mt-3">{check.message}</Notice>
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
      {label && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginBottom: 3 }}>{label}</div>}
      <div className="flex gap-2 items-start">
        <code style={{ flex: 1, minWidth: 0, fontSize: 13, background: "#F7F7F9", border: "1px solid var(--dfs-border)", borderRadius: 8, padding: "7px 10px", wordBreak: "break-all", color: "var(--dfs-text)" }}>{value}</code>
        <button type="button" onClick={copy} style={btn(false, "sm")}>{copied ? "Copied" : "Copy"}</button>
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
      <span className="grid place-items-center shrink-0" style={{ width: 26, height: 26, borderRadius: 999, background: "#FFF4E5", color: "var(--dfs-link)", fontWeight: 700, fontSize: 13 }}>{n}</span>
      <div className="min-w-0 flex-1"><div style={{ fontWeight: 600, fontSize: 14, color: "var(--dfs-text)" }}>{title}</div>{body}</div>
    </li>
  );
  return (
    <div className="rounded-xl p-5" style={{ background: "var(--dfs-bg-surface)", border: "1px solid var(--dfs-border)", boxShadow: "var(--dfs-shadow)" }}>
      <div style={{ fontWeight: 700, fontSize: 17, color: "var(--dfs-text)" }}>Verify that {res.host} is yours</div>
      <div style={{ fontSize: 14, color: "var(--dfs-text-2)", marginTop: 4 }}>This website is not on WordPress, so DoctorFizz checks ownership instead of a plugin. Do any one of the three below, then click Verify. Analysis starts on its own once it is verified.</div>
      <ol>
        {step(1, "Meta tag on your home page", <><div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>Paste this inside the &lt;head&gt; of {v.home_url}.</div><CopyBox value={v.meta_tag} /></>)}
        {step(2, "Or a file on your website", <><div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>Create a text file named <b>{v.file_name}</b> at the root of the website, containing only the token, so that it opens at the address below.</div><CopyBox label="File address" value={v.file_url} /><CopyBox label="File content" value={v.file_content} /></>)}
        {step(3, "Or a DNS TXT record", <><div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>At your domain provider add a TXT record on <b>{v.dns_name}</b> (host @). DNS changes can take a few hours to show.</div><CopyBox label="TXT value" value={v.dns_value} /></>)}
      </ol>
      {error && <Notice tone="bad" icon={AlertTriangle} className="mt-4">{error}</Notice>}
      {checks?.length ? (
        <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
          <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Last check{v.last_verify?.at && !error ? ` ${when(v.last_verify.at)}` : ""}</div>
          {checks.map((c) => <div key={c.method}><Pill tone={c.ok ? "ok" : "bad"}>{c.ok ? "found" : "not found"}</Pill> {VERIFY_METHOD[c.method] || c.method}: {c.detail}</div>)}
        </div>
      ) : null}
      <div className="flex gap-2 mt-4 flex-wrap">
        <button onClick={verify} disabled={busy} style={{ ...btn(true), opacity: busy ? 0.7 : 1 }}>{busy ? "Checking..." : "Verify"}</button>
        <button onClick={onRemove} disabled={busy} style={btn(false)}>Remove</button>
      </div>
    </div>
  );
}

/* ---------------- one website's data ---------------- */
function stageLines(d) {
  const s = d.sources, rc = d.recommend;
  const proposed = rc.items.filter((r) => r.status === "proposed").length;
  return [
    ["Analyze", s.crawl.status === "ok" ? "ok" : ["queued", "running"].includes(d.engine?.job?.status) ? "warn" : d.inventory.total ? "warn" : "idle",
      s.crawl.status === "ok"
        ? `${d.analyze.crawl?.pages ?? s.crawl.rows ?? 0} pages crawled, ${d.analyze.technical_issues.length} issues. ${s.gsc.status === "ok" ? "Search Console in." : "Search Console not connected."}`
        : ["queued", "running"].includes(d.engine?.job?.status) ? "Analysis running." : `${d.inventory.total ? `${d.inventory.total} pages synced. ` : ""}Not analysed yet.`],
    ["Shortlist", d.shortlist.keyword_set || d.shortlist.prompt_set ? "ok" : "idle",
      d.shortlist.keyword_set || d.shortlist.prompt_set ? `${kwCount(d.shortlist.keyword_set)} keywords, ${d.shortlist.prompts.length} prompts.` : "Waiting for Analyze data."],
    targetLine(d),
    ["Recommend", rc.items.length ? (proposed ? "warn" : "ok") : "idle", rc.items.length ? `${proposed} waiting for approval, ${rc.items.length} in total.` : "No recommendations yet."],
    ["Measure", d.measure.weeks.length ? "ok" : "idle", d.measure.weeks.length ? `SEO ${scoreText(d.measure.weeks[0], "seo")}, GEO ${scoreText(d.measure.weeks[0], "geo")} this week.` : "Starts after the first analysis."],
  ];
}

/* ---------------- Connections: Google (Search Console + GA4), Tag Manager, Bing, Clarity ---------------- */
// One card shell for every integration: amber icon chip, name, status pill, status sentence,
// actions, message, errors (always visible) and a Details disclosure for the deeper read outs.
// State and handlers stay inside each card, unchanged.
function IntegrationHead({ icon, name, tag, tone, status, children }) {
  return (
    <div>
      <div className="flex items-start gap-3">
        <IconChip icon={icon} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h4 className="dfs-title" style={{ margin: 0 }}>{name}{tag ? <span style={{ fontWeight: 500, fontSize: 12, color: "var(--dfs-text-muted)", marginLeft: 6 }}>{tag}</span> : null}</h4>
            <Pill tone={tone} dot>{status}</Pill>
          </div>
          <div className="dfs-muted" style={{ marginTop: 4 }}>{children}</div>
        </div>
      </div>
    </div>
  );
}
const MsgLine = ({ msg }) => (msg ? <Notice tone="info" className="mt-3">{msg}</Notice> : null);
const fieldLabel = { fontSize: 13, fontWeight: 600, color: "var(--dfs-text-2)", display: "flex", flexDirection: "column", gap: 4 };
// Integrations status (for the Setup badge and the Overview "Needs you" list).
const googleState = (d) => (d.google?.status || "not_connected");
const gtmState = (d) => (d.gtm?.state || "not_connected");
const bingState = (d) => (d.bing?.status || "not_connected");
const clarityState = (d) => (d.clarity?.status || "not_connected");
const missingConnections = (d) => [googleState(d) !== "connected", !["connected", "unavailable"].includes(gtmState(d)), bingState(d) !== "connected", clarityState(d) !== "connected"].filter(Boolean).length;

// Pulls run as engine jobs (B9-01): the action answers 202 with a job id, then the card polls job_status until
// the job is done and reloads the page. Polling uses its own fetch so the rest of the page is not disabled.
const PULL_POLL_MS = 4000;
const PULL_WAIT_MS = 15 * 60000;
function usePullJob(siteId, reload) {
  const [state, setState] = useState(null); // null | { status, job_id, msg, tone }
  const alive = useRef(true);
  // Set again on mount: React's development double mount runs the cleanup once before the real mount.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const poll = useCallback(async (jobId, started, describe) => {
    while (alive.current) {
      await new Promise((r) => setTimeout(r, PULL_POLL_MS));
      if (!alive.current) return;
      let job = null;
      try {
        const r = await fetch("/api/plugin-sites/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "job_status", site_id: siteId, job_id: jobId }) });
        const x = await r.json().catch(() => ({}));
        if (!r.ok) { setState({ status: "error", job_id: jobId, tone: "bad", msg: x.error || "The pull could not be followed." }); return; }
        job = x.job;
      } catch { continue; } // a network blip: try again on the next tick
      if (job.status === "done") { setState({ status: "done", job_id: jobId, ...describe(job.result || {}) }); reload(); return; }
      if (job.status === "failed") { setState({ status: "failed", job_id: jobId, tone: "bad", msg: `The pull failed: ${job.error || "no reason given"}` }); reload(); return; }
      if (Date.now() - started > PULL_WAIT_MS) {
        setState({ status: "waiting", job_id: jobId, tone: "warn", msg: "The engine has not finished this pull yet. It stays queued and runs when the engine picks it up; refresh this page later to see the data." });
        return;
      }
      setState({ status: job.status, job_id: jobId, tone: "info", msg: job.status === "running" ? "Pulling now. This card updates when it finishes." : job.attempts ? "Waiting to try again." : "Queued. Waiting for the engine to pick it up." });
    }
  }, [siteId, reload]);
  const start = useCallback(async (act, payload, describe) => {
    setState({ status: "starting", tone: "info", msg: "" });
    try {
      const r = await act({ site_id: siteId, ...payload });
      if (!r.queued || !r.job_id) { setState({ status: "done", ...describe(r.pull || r) }); reload(); return; }
      setState({ status: "queued", job_id: r.job_id, tone: "info", msg: r.already ? "A pull is already queued for this website. Following it." : "Queued. Waiting for the engine to pick it up." });
      poll(r.job_id, Date.now(), describe);
    } catch (e) { setState({ status: "error", tone: "bad", msg: e.message }); }
  }, [siteId, reload, poll]);
  const pending = !!state && ["starting", "queued", "running"].includes(state.status);
  return { state, start, pending };
}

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
  const link = { color: "var(--dfs-link)", fontWeight: 600, textDecoration: "underline", cursor: "pointer", marginRight: 12, display: "inline-block" };
  const n = (v) => (v == null ? "not in file" : Number(v).toLocaleString());
  const FEAT = { ai_overview: "AI Overviews", ai_mode: "AI Mode" };
  const ga = d.csv_google_ai, ba = d.csv_bing_ai, bc = d.bing_crawl, subs = d.bing_submissions || [];
  const pullText = (r) => (r.pull?.status === "ok" ? `Bing: ${r.pull.rows} searches pulled.` : r.pull?.error || "Saved.");
  // Result of a bing_pull job: { status, bing: {status, rows, error}, note }.
  const jobText = (res) => {
    if (res.status === "error" || res.status === "skipped") return { tone: res.status === "error" ? "bad" : "warn", msg: res.note || "The Bing pull did not run." };
    const b = res.bing;
    if (!b) return { tone: "warn", msg: res.note || "Nothing was pulled." };
    return b.status === "ok" ? { tone: "ok", msg: `Bing: ${b.rows ?? 0} searches pulled.` } : { tone: "bad", msg: `Bing: ${b.error || "the pull failed"}` };
  };
  const pull = usePullJob(siteId, reload);
  const bd = d.bing_data;
  return (
    <Card className="dfs-anchor" id="setup-bing">
      <IntegrationHead icon={Globe} name="Bing Webmaster Tools" tone={b.status === "connected" ? "ok" : "idle"} status={b.status === "connected" ? "Connected" : "Not connected"}>
        {b.status === "connected"
          ? `Connected: ${b.site_url}. Last pull ${when(b.last_pull_at)}.${bd?.totals ? ` ${bd.totals.clicks} clicks, ${bd.totals.impressions} impressions, ${bd.totals.queries} searches.` : ""} Pulled again every week. Bing results also feed Copilot and ChatGPT search.`
          : "Paste your Bing Webmaster API key (Bing Webmaster Tools, Settings, API access). DoctorFizz pulls Bing searches every week and sends your sitemap to Bing when pages change."}
      </IntegrationHead>
      {canRun && (
        <div className="flex gap-2 flex-wrap items-end mt-4">
          {b.status === "connected" ? <>
            <button disabled={working || pull.pending} onClick={() => { setMsg(""); pull.start(act, { action: "bing_pull" }, jobText); }} style={btn(true)}>{pull.pending ? "Pulling..." : "Pull Bing data now"}</button>
            <button disabled={working} onClick={() => window.confirm("Disconnect Bing from this website? Stored Bing data stays; new pulls stop.") && run({ action: "bing_disconnect" }, () => "Bing disconnected.")} style={ghostBtn(true)}>Disconnect</button>
          </> : (
            <form className="flex gap-2 flex-wrap items-end w-full" onSubmit={(e) => { e.preventDefault(); run({ action: "bing_connect", api_key: key }, (r) => { setKey(""); return `Bing connected (${r.site_url}). ${pullText(r)}`; }); }}>
              <label style={{ ...fieldLabel, flex: "1 1 240px" }}>Bing Webmaster API key
                <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the key" style={{ ...inputStyle, width: "100%" }} />
              </label>
              <button type="submit" disabled={working || key.trim().length < 16} style={btn(true)}>{working ? "Connecting..." : "Connect Bing"}</button>
            </form>
          )}
        </div>
      )}
      <MsgLine msg={msg} />
      {pull.state?.msg ? <Notice tone={pull.state.tone || "info"} className="mt-3">{pull.state.msg}</Notice> : null}
      {bc?.error && <Notice tone="bad" icon={AlertTriangle} className="mt-3">Bing crawl issues could not be read: {bc.error}</Notice>}
      {subs.some((x) => !x.ok) && <Notice tone="bad" icon={AlertTriangle} className="mt-3">The last URL submission to Bing failed. See Details.</Notice>}
      <div className="mt-3">
        <Disclosure summary="Details: CSV uploads, AI reports, crawl issues">
          <div className="dfs-muted" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {canRun && (
              <div>
                No account to connect? Upload a CSV export instead (Queries or Pages):{" "}
                {d.google?.status !== "connected" && <label style={link}>Search Console CSV<input type="file" accept=".csv,text/csv" onChange={upload("google")} className="dfs-sr" /></label>}
                {b.status !== "connected" && <label style={link}>Bing CSV<input type="file" accept=".csv,text/csv" onChange={upload("bing")} className="dfs-sr" /></label>}
                {d.google?.status === "connected" && b.status === "connected" && <span>not needed, both are connected.</span>}
                {d.csv_google && <div>Search Console CSV in use: {d.csv_google.queries} searches, {d.csv_google.pages} pages, uploaded {when(d.csv_google.created_at)}.</div>}
              </div>
            )}
            <div>
              <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>AI reports (CSV only, not in the APIs yet)</div>
              {canRun && (
                <div>
                  Upload:{" "}
                  <label style={link}>Search Console generative AI report CSV<input type="file" accept=".csv,text/csv" onChange={upload("google_ai")} className="dfs-sr" /></label>
                  <label style={link}>Bing AI Performance CSV<input type="file" accept=".csv,text/csv" onChange={upload("bing_ai")} className="dfs-sr" /></label>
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
              <div>
                <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Bing crawl issues ({when(bc.created_at)})</div>
                {bc.error ? <div>{bc.error}</div> : bc.total === 0 ? <div>Bing reports no crawl issues.</div> : (
                  <Disclosure summary={`${bc.total} URLs with crawl issues${bc.total > bc.items.length ? ` (first ${bc.items.length} shown)` : ""}`}>
                    <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
                      {bc.items.map((x) => (
                        <li key={x.url} style={{ wordBreak: "break-all" }}>{x.url}: {x.issues.length ? x.issues.join(", ") : "no issue type given"}{x.http_code ? `, HTTP ${x.http_code}` : ""}</li>
                      ))}
                    </ul>
                  </Disclosure>
                )}
              </div>
            )}
            {subs.length > 0 && (
              <div>
                <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>URLs sent to Bing</div>
                {subs.slice(0, 5).map((x, i) => (
                  <div key={i} style={{ wordBreak: "break-all" }}>
                    {when(x.created_at)}{x.reason === "applied" ? ", after an applied change" : ""}: {x.ok ? `${x.submitted.length} submitted (${x.submitted.join(", ")})` : `not submitted. ${x.error || ""}`}
                    {x.quota_before?.daily != null ? ` Daily quota left before: ${x.quota_before.daily}.` : ""}
                  </div>
                ))}
              </div>
            )}
          </div>
        </Disclosure>
      </div>
    </Card>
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
  // Result of a google_pull job: { status, gsc, ga4, gtm?, note } (the same pull, run by the engine).
  const jobText = (res) => {
    if (res.status === "error" || res.status === "skipped") return { tone: res.status === "error" ? "bad" : "warn", msg: res.note || "The Google pull did not run." };
    const bad = [res.gsc, res.ga4, res.gtm].some((x) => x && x.status && x.status !== "ok");
    const text = [res.gsc && (res.gsc.status === "ok" ? `Search Console: ${res.gsc.rows} rows.` : `Search Console: ${res.gsc.error || "the pull failed"}`),
      res.ga4 && (res.ga4.status === "ok" ? `GA4: ${res.ga4.rows} landing pages.` : `GA4: ${res.ga4.error || "the pull failed"}`),
      res.gtm && (res.gtm.status === "ok" ? "Tag Manager read." : `Tag Manager: ${res.gtm.error || "the read failed"}`)].filter(Boolean).join(" ");
    return { tone: bad ? "bad" : "ok", msg: text || res.note || "Nothing was pulled." };
  };
  const pull = usePullJob(siteId, reload);
  const pullErrors = g.last_pull && !msg && !pull.state?.msg ? [g.last_pull.gsc, g.last_pull.ga4].filter((x) => x && x.status !== "ok") : [];
  return (
    <Card className="dfs-anchor" id="setup-google">
      <IntegrationHead icon={Search} name="Google Search Console and GA4"
        tone={g.status === "connected" ? "ok" : g.status === "choose_property" ? "warn" : "idle"}
        status={g.status === "connected" ? "Connected" : g.status === "choose_property" ? "Choose property" : "Not connected"}>
        {g.status === "not_connected" ? "Connect the Google account that has this website in Search Console and GA4. DoctorFizz reads the data every week, and resubmits your sitemap to Google when pages change." :
          g.status === "choose_property" ? `Connected as ${g.email || "your Google account"}. Choose this website's properties.` :
          `Connected as ${g.email || "Google"}. Search Console: ${g.gsc_property || "not chosen"}. GA4: ${g.ga4_name || g.ga4_property || "not chosen"}. Last pull ${when(g.last_pull_at)}.`}
      </IntegrationHead>
      {canRun && (
        <div className="flex gap-2 flex-wrap mt-4">
          {g.status === "not_connected" && <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={btn(true)}>Connect Google</a>}
          {g.status === "connected" && !props && <>
            <button disabled={working || pull.pending} onClick={() => { setMsg(""); pull.start(act, { action: "google_pull" }, jobText); }} style={btn(true)}>{pull.pending ? "Pulling..." : "Pull data now"}</button>
            {g.can_manage
              ? <button disabled={working || !g.gsc_property} onClick={() => run({ action: "google_sitemaps", site_id: siteId }, (r) => `Sitemap sent to Google: ${(r.results || []).map((x) => `${x.path} ${x.ok ? "accepted" : `failed (${x.error})`}`).join(", ")}.`)} style={btn(false)}>Resubmit sitemap</button>
              : <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={btn(false)} aria-describedby={`gs-allow-${siteId}`}>Allow sitemap resubmit</a>}
            <label className="dfs-muted" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>Search Console window
              <select disabled={working} value={g.gsc_window_days || 28} onChange={(e) => run({ action: "google_window", site_id: siteId, days: Number(e.target.value) }, (r) => `Window set to ${r.gsc_window_days} days. It applies from the next pull.`)}>
                {[7, 28, 90].map((n) => <option key={n} value={n}>{n} days</option>)}
              </select>
            </label>
            <button disabled={working} onClick={() => act({ action: "google_properties", site_id: siteId }).then((p) => { setProps(p); setPick({ gsc: g.gsc_property || "", ga4: g.ga4_property || "" }); }).catch((e) => setMsg(e.message))} style={btn(false)}>Change properties</button>
          </>}
          {g.status !== "not_connected" && <button disabled={working} onClick={() => window.confirm("Disconnect Google from this website? Stored Google data stays; new pulls stop.") && run({ action: "google_disconnect", site_id: siteId }, () => "Google disconnected.")} style={ghostBtn(true)}>Disconnect</button>}
        </div>
      )}
      {canRun && g.status === "connected" && !props && !g.can_manage && <div id={`gs-allow-${siteId}`} className="dfs-caption" style={{ marginTop: 6 }}>One Google click so DoctorFizz can resubmit your sitemap when pages change.</div>}
      {choosing && canRun && (
        <div className="mt-4 flex flex-wrap gap-3 items-end">
          {!props ? <Loading what="your properties"><div className="flex gap-3 flex-wrap"><Skeleton w={240} h={36} r={10} /><Skeleton w={240} h={36} r={10} /></div></Loading> : <>
            <label style={{ ...fieldLabel, flex: "1 1 220px" }}>Search Console
              <select value={pick.gsc} onChange={(e) => setPick({ ...pick, gsc: e.target.value })} style={{ ...inputStyle, width: "100%" }}>
                <option value="">{props.gsc ? "Not this account" : "Could not load"}</option>
                {(props.gsc || []).map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
              </select></label>
            <label style={{ ...fieldLabel, flex: "1 1 220px" }}>GA4
              <select value={pick.ga4} onChange={(e) => setPick({ ...pick, ga4: e.target.value })} style={{ ...inputStyle, width: "100%" }}>
                <option value="">{props.ga4 ? "Not this account" : "Could not load"}</option>
                {(props.ga4 || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></label>
            <button disabled={working || (!pick.gsc && !pick.ga4)} onClick={() => run({ action: "google_select", site_id: siteId, gsc_property: pick.gsc || null, ga4_property: pick.ga4 || null }, (r) => { if (r.queued && r.job_id) { pull.start(async () => r, {}, jobText); return "Saved. The pull is queued."; } return r.error ? `Saved. The pull could not be queued: ${r.error}` : pullText(r); })} style={btn(true)}>{working ? "Saving..." : "Save and pull data"}</button>
            {(props.errors || []).map((e, i) => <Notice key={i} tone="bad" className="w-full">{e}</Notice>)}
          </>}
        </div>
      )}
      <MsgLine msg={msg} />
      {pull.state?.msg ? <Notice tone={pull.state.tone || "info"} className="mt-3">{pull.state.msg}</Notice> : null}
      {pullErrors.map((x, i) => <Notice key={i} tone="bad" icon={AlertTriangle} className="mt-3">{x.error}</Notice>)}
      {g.last_sitemap_submit && !msg && (
        <div className="mt-3">
          <Disclosure summary="Details: sitemap">
            <div className="dfs-muted">
              Sitemap last sent to Google {when(g.last_sitemap_submit.at)} ({g.last_sitemap_submit.reason === "auto" ? "automatically, after pages changed" : g.last_sitemap_submit.reason === "after_apply" ? "automatically, after an approved change" : "by hand"}): {(g.last_sitemap_submit.results || []).map((x) => `${x.path} ${x.ok ? "accepted" : "failed"}`).join(", ")}.
            </div>
          </Disclosure>
        </div>
      )}
    </Card>
  );
}

// Search Console and GA4 data (render only), shown under 01 Analyze.
function GoogleData({ d, onSetup }) {
  const gd = d.google_data || {};
  if (!gd.gsc && !gd.ga4) {
    return <Empty icon={Search} title={googleState(d) === "connected" ? "No Search Console or GA4 data yet" : "Search Console is not connected"}
      why={googleState(d) === "connected" ? "The first pull has not returned rows yet. Use Pull data now in Setup, or wait for the weekly pull." : "Connect Google in Setup to see clicks, impressions, queries and landing pages here."}
      action={onSetup ? <button type="button" onClick={onSetup} style={btn(false, "sm")}>{googleState(d) === "connected" ? "Open Setup" : "Connect in Setup"}</button> : null} />;
  }
  return (
    <div className="dfs-stack">
      {gd.gsc && (
        <div>
          <div className="dfs-muted" style={{ marginBottom: 8 }}>Search Console, {gd.gsc.window}: <b className="dfs-num" style={{ color: "var(--dfs-text)" }}>{gd.gsc.totals?.clicks ?? 0}</b> clicks, <b className="dfs-num" style={{ color: "var(--dfs-text)" }}>{gd.gsc.totals?.impressions ?? 0}</b> impressions, <b className="dfs-num" style={{ color: "var(--dfs-text)" }}>{gd.gsc.totals?.queries ?? 0}</b> queries.</div>
          {d.analyze.cuts.length > 0 && (d.analyze.cuts_country || d.analyze.cuts_country_note) && <div className="dfs-caption" style={{ marginBottom: 4 }}>{d.analyze.cuts_country ? `Cuts, query rows and the daily split count ${d.analyze.cuts_country.name} only (Search Console country ${d.analyze.cuts_country.code.toUpperCase()}).` : d.analyze.cuts_country_note}</div>}
          {d.analyze.cuts.length > 0 && <Table caption="Search Console cuts" head={["Cut", "Rule", "Counted by", "Queries", "Impressions", "Clicks", "Avg position", "Impressions by day"]} rows={d.analyze.cuts.map((c) => (
            <tr key={c.name}>
              <td className={td}>{c.name}{c.from ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>From {c.from}</div> : null}</td>
              <td className={td} style={{ fontSize: 12 }}><code>{c.regex}</code>{c.mode === "exclude" ? " (excluded)" : ""}</td>
              <td className={td} style={{ fontSize: 12 }}>
                {c.method === "gsc_api" ? <Pill tone="ok">Search Console regex</Pill> : c.method === "local_fallback" ? <Pill tone="warn">Pulled rows (fallback)</Pill> : c.method === "local_computed" ? <Pill tone="idle">Pulled rows</Pill> : c.method === "csv_export" ? <Pill tone="idle">CSV export rows</Pill> : <Pill tone="idle">Pulled rows (older pull)</Pill>}
                {c.api_error && <div style={{ fontSize: 12, color: "var(--dfs-bad-fg)", marginTop: 2 }}>{c.api_error}</div>}
                {c.truncated && <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)", marginTop: 2 }}>Stopped at 100,000 queries.</div>}
              </td>
              <td className={td} style={{ textAlign: "right" }}>{c.queries}</td><td className={td} style={{ textAlign: "right" }}>{c.impressions}</td>
              <td className={td} style={{ textAlign: "right" }}>{c.clicks}</td><td className={td} style={{ textAlign: "right" }}>{c.avg_position ?? ""}</td>
              <td className={td} style={{ minWidth: 120, fontSize: 12, color: "var(--dfs-text-muted)" }}>{c.daily?.length ? <DayBars days={c.daily} field="impressions" color="#636A75" /> : c.daily_error ? c.daily_error : c.daily ? "No daily rows" : "Not available"}</td>
            </tr>))} />}
          <GscSplits gsc={gd.gsc} />
          {gd.gsc.top_queries?.length > 0 && <div className="mt-3"><Table caption="Top Search Console queries" head={["Query", "Impressions", "Clicks", "Position", "Page"]} rows={gd.gsc.top_queries.slice(0, 50).map((q, i) => (
            <tr key={i}>
              <td className={td}>{q.query}</td><td className={td} style={{ textAlign: "right" }}>{q.impressions}</td><td className={td} style={{ textAlign: "right" }}>{q.clicks}</td>
              <td className={td} style={{ textAlign: "right" }}>{q.position ?? ""}</td><td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{q.page}</td>
            </tr>))} />{gd.gsc.top_queries.length > 50 ? <div className="dfs-caption" style={{ marginTop: 4 }}>Top 50 of {gd.gsc.top_queries.length} queries shown.</div> : null}</div>}
        </div>
      )}
      {gd.ga4 && (
        <div>
          <div className="dfs-muted" style={{ marginBottom: 8 }}>GA4, {gd.ga4.window}: <b className="dfs-num" style={{ color: "var(--dfs-text)" }}>{gd.ga4.totals?.sessions ?? 0}</b> sessions. AI referrals: {gd.ga4.ai_referrals.length ? gd.ga4.ai_referrals.map((a) => `${a.source} ${a.sessions}`).join(", ") : "none recorded"}. {gd.ga4.ai_note}</div>
          {gd.ga4.landing_pages.length > 0 && <Table caption="GA4 landing pages" head={["Landing page", "Sessions", "Engaged", "Key events"]} rows={gd.ga4.landing_pages.slice(0, 25).map((p, i) => (
            <tr key={i}>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{p.page}</td><td className={td} style={{ textAlign: "right" }}>{p.sessions}</td>
              <td className={td} style={{ textAlign: "right" }}>{p.engaged}</td><td className={td} style={{ textAlign: "right" }}>{p.key_events}</td>
            </tr>))} />}
          {gd.ga4.landing_pages.length > 25 ? <div className="dfs-caption" style={{ marginTop: 4 }}>Top 25 of {gd.ga4.landing_pages.length} landing pages shown.</div> : null}
        </div>
      )}
    </div>
  );
}

// Open recommendations of one rule family (rule ids look like "gtm.paused_tags").
// Highest score gain first (GOAL-13), like the main recommendation list.
const recsOf = (d, prefix) => (d.recommend?.items || []).filter((r) => String(r.rule_id || "").startsWith(prefix))
  .map((r, i) => [r, recPoints(r, d.measure?.weeks?.[0])?.points ?? -1, i]).sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(([r]) => r);
function FamilyRecs({ items, title }) {
  if (!items.length) return null;
  return (
    <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
      <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>{title} ({items.length})</div>
      {items.slice(0, 10).map((r) => (
        <div key={r.id || `${r.rule_id}${r.url}`} className="flex gap-2 items-start mt-2">
          <PriorityBadge p={r.priority} />
          <span>{r.problem}{r.url ? <span style={{ color: "var(--dfs-text-muted)", wordBreak: "break-all" }}> {r.url}</span> : null}</span>
        </div>
      ))}
      {items.length > 10 && <div style={{ color: "var(--dfs-text-muted)", marginTop: 4 }}>{items.length - 10} more in Recommendations.</div>}
    </div>
  );
}
const GTM_TAG_TYPES = { gaawc: "GA4 configuration", gaawe: "GA4 event", googtag: "Google tag", html: "Custom HTML", img: "Custom image", awct: "Google Ads conversion", sp: "Google Ads remarketing", gclidw: "Conversion linker", flc: "Floodlight counter", fls: "Floodlight sales", ua: "Universal Analytics" };
const ids = (a) => (a?.length ? a.join(", ") : "none");
const GTM_STATUS = { not_connected: ["idle", "Not connected"], unavailable: ["idle", "Not available"], needs_reconnect: ["warn", "Needs reconnect"], choose_container: ["warn", "Choose container"], connected: ["ok", "Connected"] };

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
    not_connected: "Tag Manager is read with the same Google sign in as Search Console and GA4. Connect Google first; DoctorFizz only reads the container, it never changes tags.",
    unavailable: "Reading Tag Manager is not switched on for DoctorFizz yet.",
    needs_reconnect: "Google was connected before Tag Manager was added. Connect Google again once to allow read only Tag Manager access. Your Search Console and GA4 choices stay when you use the same Google account.",
    choose_container: "Tag Manager is allowed. Choose this website's container; DoctorFizz only reads it, it never changes tags.",
    connected: c ? `Container ${c.public_id}${c.container_name ? ` (${c.container_name})` : ""}, account ${c.account_name || c.account_id}. Last read ${when(c.last_pull_at)}. Read again every week.` : "",
  }[g.state] || "";
  const [tone, status] = GTM_STATUS[g.state] || ["idle", g.state];
  const readFailed = g.state === "connected" && s && s.status !== "ok";
  return (
    <Card className="dfs-anchor" id="setup-gtm">
      <IntegrationHead icon={Tags} name="Google Tag Manager" tag="read only" tone={readFailed ? "bad" : tone} status={readFailed ? "Error" : status}>{text}</IntegrationHead>
      {canRun && (g.state === "needs_reconnect" || (g.state === "connected" && c && !list)) && (
        <div className="flex gap-2 flex-wrap mt-4">
          {g.state === "needs_reconnect" && <a href={reconnect} style={btn(true)}>Connect Google again</a>}
          {g.state === "connected" && c && !list && <>
            <button disabled={working} onClick={() => run({ action: "gtm_select", account_id: c.account_id, container_id: c.container_id }, pullText)} style={btn(true)}>{working ? "Reading..." : "Read now"}</button>
            <button disabled={working} onClick={() => { setMsg(""); load(); }} style={btn(false)}>Change container</button>
            <button disabled={working} onClick={() => window.confirm("Stop reading this Tag Manager container? Stored snapshots stay; new reads stop.") && run({ action: "gtm_select", account_id: c.account_id, container_id: null }, () => "Tag Manager container cleared.")} style={ghostBtn(true)}>Stop reading</button>
          </>}
        </div>
      )}
      {choosing && (
        <div className="mt-4 flex flex-wrap gap-3 items-end">
          {!list ? <Loading what="your Tag Manager containers"><Skeleton w={300} h={36} r={10} /></Loading> : <>
            {list.accounts?.some((a) => a.containers.length) ? <>
              <label style={{ ...fieldLabel, flex: "1 1 280px" }}>Account and container
                <select value={pick} onChange={(e) => setPick(e.target.value)} style={{ ...inputStyle, width: "100%" }}>
                  <option value="">Choose a container</option>
                  {list.accounts.filter((a) => a.containers.length).map((a) => (
                    <optgroup key={a.account_id} label={a.name || a.account_id}>
                      {a.containers.map((x) => <option key={x.container_id} value={`${a.account_id}|${x.container_id}`}>{x.public_id || x.container_id}{x.name ? ` ${x.name}` : ""}{x.usage_context?.length && !x.usage_context.includes("web") ? ` (${x.usage_context.join(", ")})` : ""}</option>)}
                    </optgroup>
                  ))}
                </select></label>
              <button disabled={working || !pc} onClick={() => run({ action: "gtm_select", account_id: pa, container_id: pc }, pullText)} style={btn(true)}>{working ? "Saving and reading..." : "Save and read container"}</button>
              {list.suggested && <div className="dfs-caption w-full">Suggested: {list.suggested.public_id}, the container the crawl found on this website.</div>}
            </> : <div className="dfs-muted">This Google account has no Tag Manager containers it can read.</div>}
            {g.state === "connected" && <button disabled={working} onClick={() => setList(null)} style={ghostBtn(false)}>Cancel</button>}
            {(list.errors || []).map((e, i) => <Notice key={i} tone="bad" className="w-full">{e}</Notice>)}
          </>}
        </div>
      )}
      <MsgLine msg={msg} />
      {readFailed && <Notice tone="bad" icon={AlertTriangle} className="mt-3">Last read {when(s.fetched_at)} failed: {s.error}</Notice>}
      <div className="mt-3">
        <Disclosure summary="Details: tags on the website, live version, issues">
          <div className="dfs-muted">
            {!site ? <div>Tag ids on the website: not checked yet. The next crawl reads them from the page HTML.</div> : <div>
              On the website ({site.pages_checked} crawled pages, page HTML only, {when(site.checked_at)}): Tag Manager {ids(site.ids_on_site)}; gtag.js {ids(site.gtag_ids_on_site)}.
              {c && site.pages_with_container != null ? <> Container {c.public_id} is on {site.pages_with_container} of {site.pages_checked} pages{" "}
                {site.pages_with_container === site.pages_checked ? <Pill tone="ok">on every page</Pill> : site.pages_with_container ? <Pill tone="warn">missing on some pages</Pill> : <Pill tone="bad">not found</Pill>}.</> : null}
              {" "}A tag added by JavaScript after load is not seen here.
            </div>}
          </div>
          {g.state === "connected" && (!s ? <div className="mt-3"><Empty title="Not read yet" why="The container has not been read yet. Use Read now, or wait for the weekly read." /></div>
            : s.status !== "ok" ? null
            : (
              <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
                {s.no_live_version ? <div>Read {when(s.fetched_at)}: the container has never been published, so it has no live tags.</div> : <div>
                  Live version {s.live_version_name || s.live_version_id}{s.published_at ? `, saved ${date(s.published_at)}` : ""}: {s.tag_count ?? 0} tags{s.paused_count ? ` (${s.paused_count} paused)` : ""}, {s.trigger_count ?? 0} triggers, {s.variables?.count ?? 0} variables. Read {when(s.fetched_at)}.
                </div>}
                <div>GA4 measurement IDs in the live tags: {ids(s.ga4_measurement_ids)}. {ga4Ids ? `Connected GA4 property web streams: ${ids(ga4Ids)}.` : d.google_data?.ga4?.web_streams_error ? `GA4 web streams could not be read: ${d.google_data.ga4.web_streams_error}` : "No GA4 property chosen, so the IDs are not compared."}</div>
                <div>Unpublished changes: {s.unpublished_changes == null ? `could not be read${s.workspaces_error ? ` (${s.workspaces_error})` : ""}` : `${s.unpublished_changes} in ${(s.workspaces || []).length} workspace${(s.workspaces || []).length === 1 ? "" : "s"}`}
                  {(s.workspaces || []).filter((w) => w.changes).map((w) => <span key={w.workspace_id}>. {w.name || w.workspace_id}: {w.changes} change{w.changes === 1 ? "" : "s"}{w.conflicts ? `, ${w.conflicts} conflicts` : ""}</span>)}.</div>
                {s.tags?.length > 0 && (
                  <div className="mt-2">
                    <Disclosure summary={`Tags in the live version (${s.tag_count ?? s.tags.length})${s.tag_count > s.tags.length ? `, first ${s.tags.length} shown` : ""}`}>
                      <Table caption="Tags in the live version" head={["Tag", "Type", "Fires on", "Measurement ID", "Status"]} rows={s.tags.map((t) => (
                        <tr key={t.tag_id}>
                          <td className={td}>{t.name}</td>
                          <td className={td}>{GTM_TAG_TYPES[t.type] || t.type}</td>
                          <td className={td} style={{ maxWidth: 220 }}>{t.firing_triggers?.length ? t.firing_triggers.join(", ") : grey("no trigger")}</td>
                          <td className={td}>{t.measurement_id || t.google_tag_id || (t.measurement_id_ref ? <span style={{ color: "var(--dfs-text-muted)" }}>{t.measurement_id_ref} (a variable that is not a constant, so its value is not known here)</span> : "")}</td>
                          <td className={td}>{t.paused ? <Pill tone="warn">Paused</Pill> : <Pill tone="ok">Active</Pill>}</td>
                        </tr>))} />
                    </Disclosure>
                  </div>
                )}
              </div>
            ))}
          <FamilyRecs items={recs} title="Tag Manager issues" />
        </Disclosure>
      </div>
    </Card>
  );
}

const cpct = (v) => (v == null ? grey("not sent") : `${v}%`);
function ClarityCard({ d, siteId, act, reload, canRun }) {
  const cl = d.clarity || { status: "not_connected" };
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
  const already = /^Already read today/.test(msg);
  return (
    <Card className="dfs-anchor" id="setup-clarity">
      <IntegrationHead icon={MousePointerClick} name="Microsoft Clarity"
        tone={cl.status === "connected" ? "ok" : cl.status === "error" ? "bad" : "idle"}
        status={cl.status === "connected" ? "Connected" : cl.status === "error" ? "Error" : "Not connected"}>
        {cl.status === "connected" ? `Project ${cl.project_id}. Last read ${when(cl.last_pull_at)}. Read once a day; ${cl.calls_today ?? 0} of ${cl.calls_per_day ?? 2} DoctorFizz calls used today (Clarity allows 10 export calls per project per day).`
          : cl.status === "error" ? cl.note || "Clarity data could not be read."
          : "Connect Clarity to see how visitors use each page: scroll depth, rage clicks, dead clicks, quick backs and JavaScript errors. Read once a day. Find the project ID in Clarity, Settings, Overview, and create a token in Settings, Data Export, Generate new API token (project admins only)."}
      </IntegrationHead>
      {canRun && cl.status === "connected" && (
        <div className="flex gap-2 flex-wrap mt-4">
          <button disabled={working} onClick={() => run({ action: "clarity_pull" }, (r) => pullText(r.pull))} style={btn(true)}>{working ? "Reading..." : "Read now"}</button>
          {cl.dashboard_url && <a href={cl.dashboard_url} target="_blank" rel="noopener noreferrer" style={btn(false)}>Open Clarity <ExternalLink size={14} aria-hidden="true" /></a>}
          <button disabled={working} onClick={() => window.confirm("Disconnect Clarity from this website? The stored token is deleted; stored data stays and new reads stop.") && run({ action: "clarity_disconnect" }, () => "Clarity disconnected. The token was deleted.")} style={ghostBtn(true)}>Disconnect</button>
        </div>
      )}
      {canRun && cl.status === "not_connected" && (
        <form className="flex gap-3 flex-wrap items-end mt-4" onSubmit={(e) => { e.preventDefault(); run({ action: "clarity_connect", project_id: pid.trim(), api_token: token.trim() }, (r) => { setToken(""); setPid(""); return `Clarity connected (project ${r.project_id}). ${pullText(r.pull)}`; }); }}>
          <label style={{ ...fieldLabel, flex: "1 1 160px" }}>Clarity project ID
            <input value={pid} onChange={(e) => setPid(e.target.value)} autoComplete="off" spellCheck={false} maxLength={40} style={{ ...inputStyle, width: "100%" }} />
          </label>
          <label style={{ ...fieldLabel, flex: "2 1 240px" }}>Clarity Data Export API token
            <input type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} style={{ ...inputStyle, width: "100%" }} />
          </label>
          <button type="submit" disabled={working || pid.trim().length < 4 || token.trim().length < 16} style={btn(true)}>{working ? "Connecting..." : "Connect Clarity"}</button>
        </form>
      )}
      {msg && (already ? <Notice tone="warn" icon={Clock3} className="mt-3">{msg}</Notice> : <MsgLine msg={msg} />)}
      {lp && !msg && !["ok", "already"].includes(lp.status) && <Notice tone="bad" icon={AlertTriangle} className="mt-3">Last read ({lp.date || when(cl.last_pull_at)}): {lp.error || lp.status}</Notice>}
      <div className="mt-3">
        <Disclosure summary="Details: tag check, Clarity issues">
          <div className="dfs-muted">
            Tag on the website: {!tag ? "not checked yet. The next crawl looks for it in the page HTML."
              : tag.found ? <><Pill tone={cl.status === "connected" && tag.project_ids?.length && !tag.project_ids.includes(cl.project_id) ? "warn" : "ok"}>Found</Pill> on {tag.pages_with_tag ?? "?"} of {tag.pages_checked ?? "?"} crawled pages{tag.project_ids?.length ? `, project ${tag.project_ids.join(", ")}` : ""}{cl.status === "connected" && tag.project_ids?.length && !tag.project_ids.includes(cl.project_id) ? `, not the connected project ${cl.project_id}` : ""}.</>
              : <><Pill tone="bad">Not found</Pill> in the page HTML of {tag.pages_checked ?? "?"} crawled pages. A tag added only through Tag Manager is not seen by the crawl.</>}
            {tag?.checked_at ? ` Checked ${when(tag.checked_at)}.` : ""}
          </div>
          <FamilyRecs items={recs} title="Clarity issues" />
        </Disclosure>
      </div>
    </Card>
  );
}

// Clarity visitor behaviour (render only), shown under 01 Analyze.
function ClarityData({ d, onSetup }) {
  const cl = d.clarity || { status: "not_connected" };
  const cd = d.clarity_data;
  if (cl.status !== "connected") {
    return <Empty icon={MousePointerClick} title="Clarity is not connected" why={cl.status === "error" ? (cl.note || "Clarity data could not be read.") : "Connect Microsoft Clarity in Setup to see scroll depth, rage clicks, dead clicks, quick backs and JavaScript errors per page."}
      action={onSetup ? <button type="button" onClick={onSetup} style={btn(false, "sm")}>Connect in Setup</button> : null} />;
  }
  if (!cd) return <Empty title="No Clarity data yet" why="The first daily read has not returned rows yet. Clarity only exports the last 1 to 3 days, so the history builds up day by day." />;
  return (
    <div>
      <div className="dfs-muted" style={{ marginBottom: 8 }}>
        {cd.window.days} day{cd.window.days === 1 ? "" : "s"} of data, {cd.window.from} to {cd.window.to}, all devices. Sessions are summed; rates are the share of sessions with that event, weighted by sessions.
        {cd.devices?.length ? ` Sessions by device: ${cd.devices.map((x) => `${x.device} ${x.sessions.toLocaleString()}`).join(", ")}.` : ""}
      </div>
      {cd.pages.length ? <Table caption="Clarity pages" head={["Page", "Sessions", "Scroll depth", "Active time", "Rage clicks", "Dead clicks", "Quick backs", "JS errors", ""]} rows={cd.pages.slice(0, 50).map((p) => (
        <tr key={p.url}>
          <td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 280 }}>{p.url}{p.days ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{p.days} day{p.days === 1 ? "" : "s"}</div> : null}</td>
          <td className={td} style={{ textAlign: "right" }}>{p.sessions.toLocaleString()}</td>
          <td className={td} style={{ textAlign: "right" }}>{cpct(p.scroll_depth)}</td>
          <td className={td} style={{ textAlign: "right" }}>{p.engagement_active_s == null ? grey("not sent") : `${Math.round(p.engagement_active_s)} s`}</td>
          <td className={td} style={{ textAlign: "right" }}>{cpct(p.rage_clicks_pct)}</td>
          <td className={td} style={{ textAlign: "right" }}>{cpct(p.dead_clicks_pct)}</td>
          <td className={td} style={{ textAlign: "right" }}>{cpct(p.quick_backs_pct)}</td>
          <td className={td} style={{ textAlign: "right" }}>{cpct(p.js_errors_pct)}</td>
          <td className={td} style={{ whiteSpace: "nowrap" }}>{cl.dashboard_url ? <a href={cl.dashboard_url} target="_blank" rel="noopener noreferrer" className="dfs-link" aria-label={`Open heatmap: opens the Clarity project. In Heatmaps, filter by ${p.url}`}>Open heatmap</a> : null}</td>
        </tr>))} /> : <Empty title="No pages in the Clarity data" why="Clarity returned no URL rows for this window." />}
      <div className="dfs-caption" style={{ marginTop: 6 }}>{cd.pages.length > 50 ? `Top 50 of ${cd.pages.length} pages by sessions. ` : ""}Clarity has no documented link to one page's heatmap, so Open heatmap opens the project; choose Heatmaps there and filter by the page URL.</div>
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
const grey = (t) => <span style={{ color: "var(--dfs-text-muted)" }}>{t}</span>;
// AI runs of a weekly report (RUNS-COUNT): runs = answered runs; runs_checked also counts the runs without an AI
// answer. Newer reports store runs_answered, runs_no_answer and runs_failed; older ones only runs and runs_checked.
function runCounts(w) {
  if (!w) return null;
  const answered = w.runs_answered ?? w.runs ?? null;
  const checked = w.runs_checked ?? null;
  const noAnswer = w.runs_no_answer ?? (checked != null && answered != null ? Math.max(0, checked - answered) : null);
  return { checked, answered, no_answer: noAnswer, failed: w.runs_failed ?? null };
}
// "12 checked, 10 answered, 2 without an AI answer"; null when the report holds no run counts.
function runsText(c) {
  if (!c || c.answered == null) return null;
  if (c.checked == null) return `${c.answered} answered`;
  return `${c.checked} checked, ${c.answered} answered, ${c.no_answer ?? 0} without an AI answer${c.failed ? ` (${c.failed} of them failed to run)` : ""}`;
}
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
  // Refresh passes (REF-01) are extra runs asked for this month, outside the planned runs; they count in the rates.
  const extra = p.refresh_passes ? ` Plus ${p.refresh_passes} data refresh ${p.refresh_passes === 1 ? "pass" : "passes"}, outside the ${p.runs_planned} planned runs; their answers count in the rates.` : "";
  return (<div style={{ fontSize: 13, color: p.fallback_previous_month ? "var(--dfs-warn-fg)" : "var(--dfs-text-muted)", marginTop: 6 }}>
    {text}{extra}{p.plan_note ? ` ${p.plan_note}` : ""}
  </div>);
}
// "k of n runs this month" for one prompt on one engine (shown month).
function RunsCell({ e, planned }) {
  if (!e || (!e.runs && !e.no_answer)) return grey("not run");
  if (!e.runs) return grey(e.errors ? `no answer (${e.errors} failed)` : "no AI answer");
  return (<div style={{ whiteSpace: "nowrap" }}>
    <div>{e.cited ? <Pill tone="ok">Cited {e.cited} of {e.runs}</Pill> : <span style={{ color: "var(--dfs-text-muted)" }}>Cited 0 of {e.runs}</span>}</div>
    <div style={{ marginTop: 3 }}>{e.mentioned ? <Pill tone="warn">Named {e.mentioned} of {e.runs}</Pill> : <span style={{ color: "var(--dfs-text-muted)" }}>Named 0 of {e.runs}</span>}</div>
    {(e.run_numbers?.length || e.no_answer) ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{e.run_numbers?.length ? `${e.run_numbers.length} of ${planned || 3} runs this month` : ""}{e.no_answer ? `${e.run_numbers?.length ? ", " : ""}${e.no_answer} without an answer` : ""}</div> : null}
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
    <H id="target-sov">Share of voice by engine</H>
    {!rows.length ? <Empty title="No share of voice per engine yet" why={m.sov_note || "No AI answers were counted in the latest report."} /> : <>
      <Table head={["Engine", "Share of voice", "Answers counted", "Named this site", "Named a tracked competitor", "Competitors named"]} rows={rows.map(([k, e]) => {
        const comps = Object.entries(e.competitor_mentions || {}).filter(([, n]) => n > 0);
        return (<tr key={k}><td className={td}>{engName(k)}</td>
          <td className={td}>{e.sov == null ? <span title={e.note || ""} style={{ color: "var(--dfs-text-muted)" }}>not available{e.note ? `: ${e.note}` : ""}</span> : <b>{pct(e.sov)}</b>}</td>
          <td className={td}>{e.runs ?? 0}</td><td className={td}>{e.brand_mentions ?? 0}</td>
          <td className={td}>{(e.total_mentions ?? 0) - (e.brand_mentions ?? 0)}</td>
          <td className={td} style={{ maxWidth: 320 }}>{comps.length ? comps.map(([n, c]) => `${n} ${c}`).join(", ") : grey("none")}</td></tr>);
      })} />
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>Share of voice = answers naming this site, divided by answers naming this site plus answers naming each tracked competitor, on that engine, {m.ai_period ? <>from the AI runs of {m.ai_period.label || monthLabel(m.ai_period.month_start || m.ai_period.period)} ({m.ai_period.runs_complete || `${m.ai_period.passes_done} of ${m.ai_period.runs_planned}`} runs){m.ai_period.fallback_previous_month ? ", cached from the previous month" : ""}</> : <>in the report of the week of {date(m.sov_week)}</>}.</div>
    </>}
  </>);
}

function LlmMentions({ lm }) {
  const rows = lm?.rows || [];
  return (<>
    <H>LLM Mentions this month (DataForSEO)</H>
    {!rows.length ? <Empty title="No LLM mention data yet" why={lm?.note || "No LLM mention data yet."} /> : <>
      <Table head={["Who", "Looked up as", "Platform", "Mentions", "AI search volume", "Top sources", "Status"]} rows={rows.map((m) => (
        <tr key={m.id} style={{ background: m.is_brand ? "var(--dfs-bg-accent-soft)" : undefined }}>
          <td className={td}>{m.is_brand ? <b>This site</b> : m.name || m.target?.value || ""}</td>
          <td className={td}>{m.target ? `${m.target.type === "domain" ? "domain" : "name"}: ${m.target.value}` : ""}</td>
          <td className={td}>{m.platform === "google+chat_gpt" ? "Google AI and ChatGPT" : m.platform === "google" ? "Google AI" : na(m.platform)}{m.location ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{m.location}{m.language_code ? `, ${m.language_code}` : ""}</div> : null}</td>
          <td className={td}>{na(m.mentions)}</td>
          <td className={td}>{na(m.ai_search_volume)}</td>
          <td className={td} style={{ maxWidth: 260 }}>{m.top_sources?.length ? m.top_sources.slice(0, 5).map((x) => `${x.domain} ${x.mentions ?? ""}`).join(", ") : grey("none")}</td>
          <td className={td}>{m.status === "ok" ? <Pill tone="ok">ok</Pill> : <span title={m.note || ""} style={{ color: m.status === "error" ? "var(--dfs-bad-fg)" : "var(--dfs-text-muted)" }}>{m.status || "unknown"}{m.note ? `: ${m.note}` : ""}</span>}</td></tr>
      ))} />
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>{lm.month_start || lm.period ? (lm.fallback_previous_month ? `Cached from ${lm.label || monthLabel(lm.month_start || lm.period)}; this month's pull has not run yet.` : `${lm.label || monthLabel(lm.month_start || lm.period)}, pulled once a month.`) : lm.week_start ? `Week of ${date(lm.week_start)}.` : ""} Mentions count AI answers in DataForSEO's index that name the brand or domain. Impressions are not shown: DataForSEO no longer returns them.</div>
    </>}
  </>);
}

function UiChecks({ ui }) {
  const c = ui?.copilot, s = ui?.spot;
  const errs = (o) => Object.entries(o || {}).map(([k, n]) => `${ERROR_NAMES[k] || k} ${n}`).join(", ");
  return (<>
    <H id="target-spot">Copilot and web UI spot checks</H>
    {!c || c.status === "not_enabled" ? <Empty title="Copilot: not enabled" why={c?.note || "Copilot checks are not switched on."} />
      : <div className="rounded-xl p-3" style={{ background: "var(--dfs-bg-sunken)", border: "1px solid var(--dfs-border)", fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 700, color: "var(--dfs-text)" }}>Copilot</div>
        {c.status === "no_data" ? <div style={{ color: "var(--dfs-text-muted)" }}>{c.note}</div> : <div>
          {c.label || monthLabel(c.month_start) || "Month unknown"}{c.is_current_month ? "" : " (cached, not this month)"}: {c.runs} checked, {c.answered} answered, {Math.max(0, (c.runs || 0) - (c.answered || 0))} without an AI answer, cited in {c.cited} of {c.answered}, named in {c.mentioned} of {c.answered}.
          {c.session_mode ? ` Session: ${SESSION_NAMES[c.session_mode] || c.session_mode}.` : ""}{c.proxy ? ` Proxy: ${c.proxy}.` : ""}
          {Object.keys(c.error_codes || {}).length ? <div style={{ color: "var(--dfs-bad-fg)" }}>Runs without an answer: {errs(c.error_codes)}.</div> : null}
          {c.hidden_sources ? <div style={{ color: "var(--dfs-text-muted)" }}>{c.hidden_sources} sources were hidden behind "+N" chips and could not be read.</div> : null}
        </div>}
        {c.job ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>Last job {c.job.status || "unknown"}, {when(c.job.finished_at || c.job.created_at)}{c.job.error ? `: ${c.job.error}` : c.job.note ? `: ${c.job.note}` : ""}</div> : null}
      </div>}
    <div className="mt-2" />
    {!s || s.status !== "ok" ? <Empty title={s?.status === "no_data" ? "UI spot check: no result yet" : "UI spot check: not enabled"} why={s?.note || "Monthly UI spot checks are not switched on."} />
      : <>
        <Table head={["Web UI", "Status", "Agree with API", "Disagree", "Compared", "Session"]} rows={s.engines.map((e) => (
          <tr key={e.engine}><td className={td}>{engName(e.engine)}</td>
            <td className={td}>{e.status === "ok" ? <Pill tone="ok">ok</Pill> : <span style={{ color: e.status === "error" ? "var(--dfs-bad-fg)" : "var(--dfs-text-muted)" }}>{e.status === "not_run" ? "not run" : e.status || "unknown"}</span>}{e.note ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", maxWidth: 320 }}>{e.note}</div> : null}</td>
            <td className={td}>{na(e.agree)}</td><td className={td}>{na(e.disagree)}</td><td className={td}>{e.compared} of {e.prompts}</td>
            <td className={td}>{e.session_mode ? SESSION_NAMES[e.session_mode] || e.session_mode : grey("not available")}</td></tr>
        ))} />
        {s.engines.some((e) => e.details.some((x) => x.agree === false)) && <Table head={["Web UI", "Prompt", "Differs on", "Web UI answer", "API answer"]} rows={s.engines.flatMap((e) => e.details.filter((x) => x.agree === false).map((x, i) => (
          <tr key={`${e.engine}${i}`}><td className={td}>{engName(e.engine)}</td><td className={td} style={{ maxWidth: 320 }}>{x.prompt}</td>
            <td className={td}>{x.differs_on.map((k) => (k === "cited" ? "cited" : "named")).join(", ")}</td>
            <td className={td}>{x.ui ? `${x.ui.cited ? "cited" : "not cited"}, ${x.ui.mentioned ? "named" : "not named"}` : ""}</td>
            <td className={td}>{x.api ? `${x.api.cited ? "cited" : "not cited"}, ${x.api.mentioned ? "named" : "not named"}` : ""}</td></tr>
        )))} />}
        <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>Month {s.month}. A sample of prompts is asked in each engine's web app and compared with the API answer for the same prompt on whether the site is cited and named. Spot checks are not counted in the scores.</div>
      </>}
  </>);
}

/* ---------------- Engine cards: ChatGPT, Bing, Copilot (shapes in src/lib/plugin/engineCards.js) ---------------- */
function EngineBox({ title, sub, children }) {
  return (
    <Card className="mt-3">
      <div className="flex items-start gap-3">
        <IconChip icon={Bot} />
        <div className="min-w-0 flex-1">
          <h4 className="dfs-title" style={{ margin: 0 }}>{title}</h4>
          {sub ? <div className="dfs-muted" style={{ marginTop: 2 }}>{sub}</div> : null}
        </div>
      </div>
      {children}
    </Card>
  );
}
const smallNote = (t) => <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 6 }}>{t}</div>;
const monthTag = (label, isCurrent) => (label ? `${label}${isCurrent === false ? " (cached, not this month)" : ""}` : "month unknown");
const runsLine = (t) => (t ? `${t.runs} checked, ${t.answered} answered, ${t.no_answer ?? Math.max(0, t.runs - t.answered)} without an AI answer, cited in ${t.cited} of ${t.answered} (${pct(t.citation_rate) || "no data"}), named in ${t.mentioned} of ${t.answered} (${pct(t.mention_rate) || "no data"})` : "");
const domainList = (list) => (list?.length ? list.map((x, i) => <span key={x.domain}>{i ? ", " : ""}{x.is_own ? <b>{x.domain}</b> : x.domain} {x.answers}</span>) : grey("none"));

function ChatgptCard({ c }) {
  if (!c || c.status === "error") return <EngineBox title="ChatGPT"><div className="mt-2"><Empty title="ChatGPT card not available" why={c?.note || "No ChatGPT data in this payload."} /></div></EngineBox>;
  const lm = c.llm_mentions;
  return (
    <EngineBox title="ChatGPT" sub={c.status === "ok" ? `AI answers of ${monthTag(c.label, c.is_current_month)}. Paid check, asked 3 times per prompt per month and cached until the 1st.` : null}>
      {c.status !== "ok" ? <div className="mt-2"><Empty title="No ChatGPT answers checked yet" why={c.note || "ChatGPT answers are checked once the prompt set is built."} /></div> : <>
        <div className="mt-2" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>{runsLine(c.totals)}.{c.prompts_cited_label ? ` ${c.prompts_cited_label}.` : ""}</div>
        <div style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 4 }}>
          {c.sov ? <>Share of voice <b>{pct(c.sov.sov) || "not available"}</b>: this site named in {c.sov.brand_mentions ?? 0} of {c.sov.total_mentions ?? 0} brand mentions (weekly report of {date(c.sov.week_start)}).{c.sov.note ? ` ${c.sov.note}` : ""}</> : <span style={{ color: "var(--dfs-text-muted)" }}>Share of voice: {c.sov_note}</span>}
        </div>
        <div style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 4 }}>Domains ChatGPT cited most: {domainList(c.top_cited_domains)}.</div>
        {c.per_prompt?.length > 0 && (
          <details className="mt-2">
            <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, color: "var(--dfs-text)" }}>Prompt by prompt ({c.per_prompt.length})</summary>
            <div className="mt-2"><Table head={["Prompt", "Cited", "Named", "No answer"]} rows={c.per_prompt.map((p, i) => (
              <tr key={p.prompt_id || i}>
                <td className={td} style={{ maxWidth: 420 }}>{p.prompt_code ? <span style={{ color: "var(--dfs-text-muted)" }}>{p.prompt_code} </span> : null}{p.prompt || grey("prompt text not stored")}</td>
                <td className={td}>{p.cited_label == null ? grey("no answer") : p.cited ? <Pill tone="ok">{p.cited_label}</Pill> : p.cited_label}</td>
                <td className={td}>{p.mentioned_label == null ? grey("no answer") : p.mentioned ? <Pill tone="warn">{p.mentioned_label}</Pill> : p.mentioned_label}</td>
                <td className={td}>{p.no_answer || ""}</td>
              </tr>))} /></div>
          </details>
        )}
        {c.trend?.length > 1 ? <div className="mt-2"><Table head={["Month", "Answered", "Cited", "Named", "Citation rate", "Mention rate"]} rows={c.trend.map((m) => (
          <tr key={m.month_start}><td className={td}>{m.label || monthLabel(m.month_start)}</td><td className={td}>{m.answered}</td><td className={td}>{m.cited}</td><td className={td}>{m.mentioned}</td><td className={td}>{pct(m.citation_rate) || grey("no data")}</td><td className={td}>{pct(m.mention_rate) || grey("no data")}</td></tr>))} /></div>
          : c.trend_note ? smallNote(c.trend_note) : null}
      </>}
      <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>ChatGPT mentions (DataForSEO LLM Mentions)</div>
        {lm?.rows?.length ? <>
          {lm.rows.map((r, i) => <div key={i}>{r.is_brand ? <b>This site</b> : r.name || r.target?.value || "competitor"}{r.target ? ` (${r.target.type === "domain" ? "domain" : "name"} ${r.target.value})` : ""}: {r.mentions == null ? "no mention count" : `${r.mentions} mentions`}{r.ai_search_volume != null ? `, AI search volume ${r.ai_search_volume}` : ""}{r.location ? `, ${r.location}` : ""}.</div>)}
          {smallNote(`${monthLabel(lm.month_start || lm.period) || "Month unknown"}, pulled once a month (paid) and reused until the 1st.`)}
        </> : <div style={{ color: "var(--dfs-text-muted)" }}>{c.llm_mentions_note || "No ChatGPT mention data."}</div>}
      </div>
    </EngineBox>
  );
}

function BingEngineCard({ c }) {
  if (!c || c.status === "error") return <EngineBox title="Bing"><div className="mt-2"><Empty title="Bing card not available" why={c?.note || "No Bing data in this payload."} /></div></EngineBox>;
  const r = c.ranks, w = c.webmaster || {};
  return (
    <EngineBox title="Bing" sub="Bing results also feed Copilot and ChatGPT search.">
      <div className="mt-2" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Bing ranks for the shortlist</div>
        {!r ? <div style={{ color: "var(--dfs-text-muted)" }}>{c.ranks_note}</div> : <>
          <div>{monthTag(r.label, r.paid?.is_current_month)}{r.location ? `, ${r.location}` : ""}, top {r.depth ?? 30} results: found for {r.summary.found} of {r.summary.checked} keywords, {r.summary.top3} in the top 3, {r.summary.top10} in the top 10{r.summary.avg_rank != null ? `, average rank ${r.summary.avg_rank}` : ""}.{r.summary.errors ? ` ${r.summary.errors} could not be checked and are retried.` : ""}</div>
          {smallNote(`From DataForSEO, checked once a month (paid). ${paidLine(r.paid)}`)}
          {r.items?.length > 0 && <div className="mt-2"><Table head={["Keyword", "Bing rank", "Page", "Top domains"]} rows={r.items.slice(0, 30).map((x, i) => (
            <tr key={`${x.keyword}${i}`}>
              <td className={td}>{x.keyword}</td>
              <td className={td}>{x.status === "error" ? <span style={{ color: "var(--dfs-bad-fg)" }}>not checked{x.error ? <span style={{ display: "block", fontSize: 12, color: "var(--dfs-text-muted)" }}>{x.error}</span> : null}</span> : x.rank != null ? <b>#{x.rank}</b> : grey(`not in top ${r.depth ?? 30}`)}</td>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 260 }}>{x.url || ""}</td>
              <td className={td} style={{ fontSize: 12, maxWidth: 260 }}>{x.top_domains?.length ? x.top_domains.join(", ") : grey("none")}</td>
            </tr>))} /></div>}
        </>}
      </div>
      <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Bing Webmaster Tools</div>
        {w.error && <div style={{ color: "var(--dfs-warn-fg)" }}>{w.error}</div>}
        {w.totals ? <div>{w.site_url || "Connected"}{w.window ? `, ${w.window}` : ""}: {w.totals.clicks ?? 0} clicks, {w.totals.impressions ?? 0} impressions, {w.totals.queries ?? 0} searches. Pulled {when(w.created_at)} (free, weekly).</div> : null}
        {w.note && <div style={{ color: "var(--dfs-text-muted)" }}>{w.note}</div>}
        {w.top_queries?.length > 0 && <div className="mt-2"><Table head={["Bing search", "Impressions", "Clicks", "Position"]} rows={w.top_queries.slice(0, 10).map((q, i) => (
          <tr key={i}><td className={td}>{q.query}</td><td className={td}>{q.impressions ?? ""}</td><td className={td}>{q.clicks ?? ""}</td><td className={td}>{q.position ?? ""}</td></tr>))} /></div>}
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
    <tr key={i}><td className={td} style={{ fontSize: 12, wordBreak: "break-all", maxWidth: 360 }}>{x[key]}</td><td className={td}>{na(x.citations)}</td><td className={td}>{na(x.impressions)}</td><td className={td}>{na(x.clicks)}</td></tr>))} /></div>;
  return (
    <EngineBox title="Copilot" sub={c.status === "ok" ? `Main source: ${SRC_NAMES[c.source] || c.source}.` : null}>
      <div className="mt-2" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        {(c.sources || []).map((s) => (
          <div key={s.source} className="flex gap-2 items-start mt-1">
            <Pill tone={s.available ? "ok" : "idle"}>{s.available ? "in use" : "not available"}</Pill>
            <span><b>{SRC_NAMES[s.source] || s.source}</b>{s.last_import_at ? `, last upload ${when(s.last_import_at)}` : ""}{s.last_run_at ? `, last run ${when(s.last_run_at)}` : ""}{s.note ? `. ${s.note}` : ""}</span>
          </div>
        ))}
      </div>
      {c.status !== "ok" && <div className="mt-3"><Empty title="Copilot: not connected" why={c.note} /></div>}
      {csv && <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Copilot citations from the AI Performance CSV</div>
        <div style={{ color: "var(--dfs-text-muted)" }}>{csv.queries_import_at ? `Queries file uploaded ${date(csv.queries_import_at)}. ` : "No queries file uploaded. "}{csv.pages_import_at ? `Pages file uploaded ${date(csv.pages_import_at)}.` : "No pages file uploaded."}</div>
        {csv.by_page?.length > 0 && cites(csv.by_page, "page", "Cited page")}
        {csv.by_query?.length > 0 && cites(csv.by_query, "query", "Grounding query")}
      </div>}
      {b && <div className="mt-3" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
        <div style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Copilot browser checks, {monthTag(b.label)}</div>
        <div>{runsLine(b.totals)}. Domains cited most: {domainList(b.top_cited_domains)}.</div>
        {b.by_page?.length > 0 && <div className="mt-2"><Table head={["Page of this site cited", "Answers"]} rows={b.by_page.slice(0, 15).map((x) => (
          <tr key={x.page}><td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{x.page}</td><td className={td}>{x.answers}</td></tr>))} /></div>}
      </div>}
    </EngineBox>
  );
}

function EngineCards({ cards }) {
  return (<>
    <H id="target-engines">ChatGPT, Bing and Copilot</H>
    {!cards ? <Empty title="No engine cards yet" why="The per engine cards are built from stored data after the first analysis." /> : <>
      <ChatgptCard c={cards.chatgpt} />
      <BingEngineCard c={cards.bing} />
      <CopilotCard c={cards.copilot} />
    </>}
  </>);
}

const PART_NAMES = { technical: "Technical and indexing", on_page: "On page", readiness: "AI readiness", content: "Content for AI answers",
  rankings: "Rankings (top 10)", citations: "Cited by AI", mentions: "Named by AI" };

// Score method opt-2 (QA ENG-01): optimisation scores reachable to 100. Reports without score_method used the
// old outcome method (rankings and AI citations inside the scores) and are not compared with opt-2 weeks.
const scoreMethod = (w) => w?.score_method || "outcome-1";
const isPartial = (w, k) => w?.[`${k}_score`] == null && w?.[`${k}_score_status`] === "partial";
const scoreText = (w, k) => (w?.[`${k}_score`] != null ? `${w[`${k}_score`]}/100` : isPartial(w, k) ? (w[`${k}_score_partial_label`] || "partial") : "no data");
const pctText = (v) => (v == null ? null : `${Math.round(v * 100)}%`);

// Who fixes a check or a recommendation (engine scoring.fix_by, GOAL-11 and GOAL-04).
const FIX_BY = { plugin_auto: "The plugin applies it", approve_apply: "The plugin applies it after approval", theme: "Theme fix", manual: "By hand" };
const fixByText = (f) => FIX_BY[f] || (f ? String(f).replace(/_/g, " ") : "not recorded");
const THEME_FIX_NOTE = "The fix is in the theme (its templates or settings), so the plugin cannot apply it. Your developer or the theme settings make the change; it still counts in the score, so 100 stays reachable.";
const CHECK_SCOPE = { site: "site wide", count: "counted", page: "per page" };
const mapAnchor = (k, part) => `map-${k}-${part}`;
// Provisional score after applied fixes (ENG-16, GOAL-15): worked out on the re-checked pages only, never the score.
const provOf = (w, k) => (w?.provisional && w.provisional[`${k}_score_value`] != null ? w.provisional : null);
const provAt = (p) => p?.created_at || p?.at || null;
// " Provisional 84 after applied fixes, not the score." for the Overview tiles.
const provNote = (w, k) => { const p = provOf(w, k); return p ? ` Provisional ${p[`${k}_score_value`]} after applied fixes (not the score).` : ""; };

function ScoreCard({ title, score, parts, what, w, k, goTo }) {
  const tone = score == null ? "var(--dfs-text-muted)" : score >= 80 ? "var(--dfs-ok-fg)" : score >= 50 ? "var(--dfs-warn-fg)" : "var(--dfs-bad-fg)";
  const partial = isPartial(w, k);
  // Path to 100 per part (QA G17): the top 2 blockers of each part, by points. The full plan is below the cards.
  const allBlockers = w?.[`${k}_blockers`] || [];
  const byPart = Object.keys(parts || {}).map((p) => [p, allBlockers.filter((b) => b.part === p).slice(0, 2)]).filter(([, bs]) => bs.length);
  const blockers = byPart.flatMap(([, bs]) => bs);
  const cov = w?.[`${k}_coverage`];
  const prov = provOf(w, k);
  const plan = w?.plan_to_100?.[k] || null;
  const hasMap = !!w?.[`${k}_checks`] && Object.keys(w[`${k}_checks`] || {}).length > 0;
  return (
    <Card variant="cream">
      <div className="flex items-center gap-2">
        <IconChip icon={title.startsWith("SEO") ? Gauge : Sparkles} />
        <div style={{ fontSize: 14, color: "var(--dfs-text-2)", fontWeight: 600 }}>{title}</div>
      </div>
      <div className="dfs-num" style={{ fontSize: 32, fontWeight: 700, color: tone, lineHeight: 1.1, marginTop: 10 }}>{score == null ? <span style={{ fontSize: 16, fontWeight: 600 }}>{partial ? `${w[`${k}_score_partial_label`] || "partial"} (${w[`${k}_score_value`]} so far)` : "No data"}</span> : <>{score}<span style={{ fontSize: 15, fontWeight: 500, color: "var(--dfs-text-muted)" }}> / 100</span></>}</div>
      {prov ? (
        <div className="flex items-center gap-2 flex-wrap" style={{ marginTop: 6 }}>
          <Pill tone="info">Provisional {prov[`${k}_score_value`]}{prov[`${k}_score`] == null && prov[`${k}_score_status`] === "partial" ? " (partial)" : ""}</Pill>
          <span className="dfs-caption">{prov.label || "Provisional, after applied fixes."}{provAt(prov) ? ` Worked out ${when(provAt(prov))}.` : ""} Not the score: the weekly score above stays until the next full crawl.</span>
        </div>
      ) : null}
      <div className="dfs-caption" style={{ margin: "4px 0 10px" }}>{what}{cov != null ? ` Covers ${pctText(cov)} of the checks.` : ""}{partial && w[`${k}_score_reason`] ? ` ${w[`${k}_score_reason`]}` : ""}</div>
      {Object.entries(parts || {}).map(([p, v]) => {
        const row = (
          <>
            <span style={{ width: 128, flex: "0 0 auto", textAlign: "left" }}>{PART_NAMES[p] || p}</span>
            <span className="flex-1 rounded-full overflow-hidden" style={{ height: 6, background: "var(--dfs-border)" }} aria-hidden="true"><span style={{ display: "block", height: 6, width: `${v ?? 0}%`, background: v == null ? "transparent" : "var(--dfs-gradient)", borderRadius: 6 }} /></span>
            <span className="dfs-num" style={{ width: 52, textAlign: "right", color: v == null ? "var(--dfs-text-muted)" : "var(--dfs-text)", fontWeight: 600 }}>{v == null ? "no data" : `${v}`}</span>
          </>
        );
        // Each part opens its checks in the score component map (Analyze, GOAL-12) when the report holds them.
        return hasMap && goTo
          ? <button key={p} type="button" onClick={() => goTo("analyze", mapAnchor(k, p))} className="flex items-center gap-2 w-full" title={`See every ${PART_NAMES[p] || p} check`}
              aria-label={`${PART_NAMES[p] || p}: ${v == null ? "no data" : v}. See every check of this part.`} style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 6, background: "none", border: 0, padding: 0, cursor: "pointer" }}>{row}</button>
          : <div key={p} className="flex items-center gap-2" style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 6 }}>{row}</div>;
      })}
      {plan ? (
        <div style={{ marginTop: 10, fontSize: 13, color: "var(--dfs-text-2)" }}>
          <span style={{ fontWeight: 600 }}>Path to 100: </span>
          {plan.steps?.length ? `${plan.steps.length} failing ${plan.steps.length === 1 ? "check" : "checks"}, ${plan.steps[0].name} first (+${plan.steps[0].points}).` : plan.current != null ? "every check that ran passes." : plan.reason || "no check could run."}
          {plan.not_checked?.length ? ` ${plan.not_checked.length} ${plan.not_checked.length === 1 ? "check" : "checks"} did not run.` : ""}
          {goTo ? <> <button type="button" className="dfs-link" onClick={() => goTo("overview", `plan-${k}`)}>See the plan</button></> : null}
        </div>
      ) : blockers.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "var(--dfs-text-muted)" }}>Path to 100</div>
          {byPart.map(([p, bs]) => (
            <div key={p} style={{ marginTop: 4 }}>
              <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{PART_NAMES[p] || p}</div>
              {bs.map((b) => (
                <div key={b.rule_id} className="flex gap-2" style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 2 }}>
                  <span className="flex-1 min-w-0">{b.name}{b.scope === "site" ? "" : ` (${b.failing} of ${b.denominator})`}</span>
                  <span className="dfs-num" style={{ fontWeight: 600 }}>+{b.points}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// Path to 100 for one score (GOAL-11, engine scoring.plan_to_100): every failing check, most points first, who
// fixes it and the score expected once it and every step above it pass; then the checks that did not run.
function PathTo100({ plan, k, title }) {
  const [all, setAll] = useState(false);
  if (!plan) return null;
  const steps = plan.steps || [];
  const shown = all ? steps : steps.slice(0, 10);
  return (
    <div className="dfs-anchor" id={`plan-${k}`} tabIndex={-1} style={{ marginTop: 12 }}>
      <div style={{ fontWeight: 700, fontSize: 14, color: "var(--dfs-text)" }}>{title}</div>
      <div className="dfs-caption" style={{ margin: "2px 0 6px" }}>
        {plan.current != null ? `Now ${plan.current}. ` : `${plan.reason || "No check of this score could run."} `}
        {plan.reachable != null ? (plan.reachable === 100 ? "Every check ran, so passing every step below reaches 100." : "Some checks did not run, so the most this report can show is 99 until they run.") : ""}
      </div>
      {plan.by_fix_by && Object.keys(plan.by_fix_by).length > 0 ? (
        <div className="flex flex-wrap gap-2" style={{ margin: "0 0 8px" }} aria-label={`${title}: who fixes how much`}>
          {Object.entries(plan.by_fix_by).sort((a, b) => b[1].points - a[1].points).map(([f, g]) => (
            <Pill key={f} tone={f === "plugin_auto" || f === "approve_apply" ? "ok" : f === "theme" ? "warn" : "idle"}>
              {g.label || fixByText(f)}: {g.steps} {g.steps === 1 ? "step" : "steps"}, <span className="dfs-num">+{g.points}</span>, score {g.expected_score} once done
            </Pill>
          ))}
          {plan.automatic_expected_score != null ? <span className="dfs-caption" style={{ alignSelf: "center" }}>Once every step the plugin applies passes (on its own or after approval), the score is {plan.automatic_expected_score}.</span> : null}
        </div>
      ) : null}
      {!steps.length ? (plan.current != null ? <div className="dfs-muted">Every check that ran passes.</div> : null) : (<>
        <Table caption={`${title}: steps`} minWidth={620} head={["#", "Check", "Part", "Points", "Who fixes it", "Score after this step"]} rows={shown.map((x, i) => (
          <tr key={`${x.rule_id}${i}`}>
            <td className={td}>{i + 1}</td>
            <td className={td} style={{ maxWidth: 300 }}>{x.name || x.rule_id}{x.scope !== "site" && x.denominator ? <div className="dfs-caption">{x.failing} of {x.denominator} failing</div> : null}{x.open_recs ? <div className="dfs-caption">{x.open_recs} open {x.open_recs === 1 ? "recommendation" : "recommendations"}</div> : null}
              {x.evidence?.urls?.length ? <div className="dfs-caption" style={{ wordBreak: "break-all" }}>{x.evidence.urls.slice(0, 2).map((u) => <div key={u}>{isUrl(u) ? <a href={u} target="_blank" rel="noopener noreferrer" className="dfs-ext">{u}</a> : u}</div>)}{x.evidence.finding_count > 2 ? `${x.evidence.finding_count} findings in all` : null}</div> : null}</td>
            <td className={td}>{PART_NAMES[x.part] || x.part}</td>
            <td className={td}><span className="dfs-num" style={{ fontWeight: 600 }}>+{x.points}</span></td>
            <td className={td}>{x.fix_by === "theme" ? <Pill tone="warn">Theme fix</Pill> : fixByText(x.fix_by)}</td>
            <td className={td}><span className="dfs-num">{x.expected_score ?? grey("not worked out")}</span></td>
          </tr>
        ))} />
        {steps.length > 10 && <button type="button" className="dfs-link" style={{ marginTop: 4 }} onClick={() => setAll(!all)}>{all ? "Show the first 10" : `Show all ${steps.length} steps`}</button>}
      </>)}
      {plan.not_checked?.length > 0 && (
        <Disclosure summary={`Checks that did not run (${plan.not_checked.length})`} className="mt-2">
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: "var(--dfs-text-2)" }}>
            {plan.not_checked.map((x, i) => <li key={`${x.rule_id}${i}`}>{x.name || x.rule_id} ({PART_NAMES[x.part] || x.part}): {x.reason || "no reason recorded"}</li>)}
          </ul>
          <div className="dfs-caption" style={{ marginTop: 4 }}>A check that did not run lowers the coverage and is never counted as a pass.</div>
        </Disclosure>
      )}
    </div>
  );
}

// Score component map (GOAL-12): every check of each score part, pass or fail, with the URLs and queries behind it.
function checkResult(c) {
  if (c.accepted) return <Pill tone="idle">Marked not applicable</Pill>;
  if (c.not_applicable) return <span>{grey(`Not applicable: ${c.reason || "nothing to check"}`)}</span>;
  if (!c.checked) return <span style={{ color: "var(--dfs-warn-fg)" }}>Did not run: {c.reason || "no reason recorded"}</span>;
  if (!c.failing) return <Pill tone="ok">Pass</Pill>;
  return <Pill tone="bad">{c.scope === "site" ? "Fail" : `Fail, ${c.failing} of ${c.denominator}`}</Pill>;
}
function ScoreMap({ w }) {
  const scores = [["seo", "SEO score"], ["geo", "GEO score"]].filter(([k]) => w?.[`${k}_checks`] && Object.keys(w[`${k}_checks`]).length);
  if (!w) return <Empty title="No score checks yet" why="The checks behind each score appear with the first weekly report." />;
  if (!scores.length) return <Empty title="No check list in this report" why="This weekly report was worked out before the checks were stored. They appear from the next weekly report." />;
  return (<>
    <div className="dfs-muted dfs-prose" style={{ marginBottom: 6 }}>Every check behind each score part, from the weekly report of {date(w.week_start)}. Points are what the score gains when the check passes everywhere. Up to 5 failing URLs and 5 queries or prompts are listed per check.</div>
    {scores.map(([k, label]) => Object.entries(w[`${k}_checks`]).map(([part, det]) => (
      <div key={`${k}${part}`} className="dfs-anchor" id={mapAnchor(k, part)} tabIndex={-1} style={{ marginTop: 12 }}>
        <div style={{ fontWeight: 700, fontSize: 14, color: "var(--dfs-text)" }}>{label}, {PART_NAMES[part] || part}{det?.score != null ? <span className="dfs-num" style={{ fontWeight: 600, color: "var(--dfs-text-muted)" }}> {det.score} / 100</span> : null}</div>
        {!(det?.checks || []).length ? <div className="dfs-muted">No checks in this part.</div> : (
          <Table caption={`${label}, ${PART_NAMES[part] || part}: checks`} minWidth={720} head={["Check", "Result", "Points", "Who fixes it", "Evidence"]} rows={det.checks.map((c) => (
            <tr key={c.rule_id}>
              <td className={td} style={{ maxWidth: 260 }}>{c.name || c.rule_id}<div className="dfs-caption">{CHECK_SCOPE[c.scope] || c.scope}{c.excepted ? `, ${c.excepted} marked not applicable` : ""}</div></td>
              <td className={td} style={{ maxWidth: 260 }}>{checkResult(c)}</td>
              <td className={td}>{c.points ? <span className="dfs-num" style={{ fontWeight: 600 }}>+{c.points}</span> : grey(c.checked ? "0" : "none")}</td>
              <td className={td}>{c.fix_by === "theme" ? <Pill tone="warn">Theme fix</Pill> : fixByText(c.fix_by)}</td>
              <td className={td} style={{ fontSize: 12, maxWidth: 340, wordBreak: "break-all" }}>
                {c.evidence?.urls?.length ? c.evidence.urls.map((u) => <div key={u}>{isUrl(u) ? <a href={u} target="_blank" rel="noopener noreferrer" className="dfs-ext">{u}</a> : u}</div>) : null}
                {c.evidence?.queries?.length ? <div style={{ wordBreak: "normal", color: "var(--dfs-text-2)" }}>Queries or prompts: {c.evidence.queries.join("; ")}</div> : null}
                {c.evidence ? (c.evidence.finding_count > (c.evidence.urls?.length || 0) ? <div className="dfs-caption" style={{ wordBreak: "normal" }}>{c.evidence.finding_count} findings in all</div> : !c.evidence.finding_count ? grey("no finding") : null)
                  : grey("not recorded in this report")}
              </td>
            </tr>
          ))} />
        )}
      </div>
    )))}
  </>);
}

// AI crawlers in robots.txt (G10): blocking a search or user agent fails AI readiness; training agents are
// information only and never scored; Google-Extended is a warning (it feeds Gemini grounding).
function AiCrawlers({ w }) {
  if (!w) return <Empty title="No crawler check yet" why="It comes with the first weekly report." />;
  const a = w.ai_crawlers;
  if (a === undefined) return <Empty title="Not recorded in this report" why="This weekly report was worked out before AI crawlers were recorded by purpose. They appear from the next weekly report." />;
  if (a === null) return <Empty title="robots.txt was not read" why="The latest crawl could not read robots.txt, so nothing is said about AI crawlers. It is not counted as a pass." />;
  const list = (x) => (x?.length ? x.join(", ") : null);
  return (
    <div className="dfs-card" style={{ fontSize: 13, color: "var(--dfs-text-2)", display: "flex", flexDirection: "column", gap: 6 }}>
      <div>{a.blocked_required?.length ? <><Pill tone="bad">Blocked</Pill> Search and assistant crawlers blocked in robots.txt: {list(a.blocked_required)}. This fails the AI readiness check: those AI answers cannot use the site.</>
        : <><Pill tone="ok">Allowed</Pill> Every AI search and assistant crawler checked may read the site.</>}</div>
      {a.blocked_warn?.length ? <div><Pill tone="warn">Warning</Pill> Blocked: {list(a.blocked_warn)}. Google-Extended also controls Gemini grounding, so Gemini answers may not use the site. Shown as a warning, not scored.</div> : null}
      {a.blocked_training?.length ? <div><Pill tone="idle">Information</Pill> Training crawlers blocked: {list(a.blocked_training)}. This is the site owner's choice; it does not remove the site from any AI answer and is not scored.</div> : null}
      <div className="dfs-caption">{a.checked?.length ? `Checked in robots.txt: ${a.checked.join(", ")}.` : ""} From the weekly report of {date(w.week_start)}.</div>
    </div>
  );
}

// Best tracked competitor in the latest report (GOAL-02): share of voice from sov_by_engine (competitor mentions over
// all tracked mentions, every engine) and the share of answered runs naming it (tracked_competitors). Real counts only.
function bestCompetitor(w) {
  if (!w) return null;
  const rows = Object.values(w.sov_by_engine || {});
  const total = rows.reduce((n, e) => n + (e.total_mentions || 0), 0);
  let sov = null;
  if (total) {
    const by = {};
    for (const e of rows) for (const [name, n] of Object.entries(e.competitor_mentions || {})) by[name] = (by[name] || 0) + (n || 0);
    const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] > 0) sov = { name: top[0], share: top[1] / total };
  }
  const answered = w.runs_answered ?? w.runs ?? 0;
  const tc = [...(w.tracked_competitors || [])].sort((a, b) => (b.answers || 0) - (a.answers || 0))[0];
  // tracked_competitors.answers sums the brand names matching the competitor, so two spellings in one answer count
  // twice; a share above the answered runs would be wrong, so none is shown then.
  const named = answered && tc && tc.answers > 0 && tc.answers <= answered ? { name: tc.competitor, share: tc.answers / answered } : null;
  return { sov, named };
}
// "Vs baseline: +3.2 pts (from 10%, baseline, week of ...)" from Stage 07 deltas.vs_baseline (engine measure_targets).
function baselineText(x) {
  if (!x) return null;
  if (x.change == null) return `Vs baseline: not available${x.reason_if_null ? `, ${x.reason_if_null}` : ""}.`;
  const ch = isRate(x.metric) ? `${x.change > 0 ? "+" : ""}${Math.round(x.change * 1000) / 10} pts` : `${x.change > 0 ? "+" : ""}${round2(x.change)}`;
  const shared = x.basis === "shared_prompts" ? ` On the ${x.prompts_shared ?? "?"} prompts shared with the baseline.` : "";
  return `Vs baseline: ${x.change === 0 ? "no change" : ch}${x.previous != null ? ` (from ${fmtMetric(x.metric, x.previous)}${x.period_previous ? `, ${periodText(x.period_previous)}` : ""})` : ""}.${shared}`;
}

// Results beside the scores (QA ENG-01, GOAL-02): rankings, AI citations, mentions and share of voice, week by week,
// with the change against the baseline and the best tracked competitor. They are outcomes and never part of a score.
function ResultTrends({ weeks, stage07 }) {
  const chrono = [...weeks].reverse();
  const w = weeks[0] || null;
  if (!w) return null;
  const rk = w.results?.rankings || null;
  const vsBase = new Map((stage07?.deltas?.vs_baseline || []).map((x) => [x.metric, x]));
  const best = bestCompetitor(w);
  const join = (...xs) => xs.filter(Boolean).join(" ");
  const locs = (rk?.by_location || []).filter((x) => !x.main);
  const rows = [
    ["Keywords in the Google top 10", rk?.top10_share ?? null, chrono.map((x) => x.results?.rankings?.top10_share ?? null),
      join(rk ? (rk.measured ? `${rk.top10} of ${rk.measured} measured keywords${rk.by_location?.length > 1 ? " in the main location" : ""}. Rank checker ${rk.sources?.rank_checker ?? 0}, Search Console ${rk.sources?.gsc ?? 0}, not measured ${rk.not_measured}.` : rk.note || "Not measured this week.") : "Not recorded in this report.",
        locs.length ? `Other locations: ${locs.map((l) => `${l.location} ${l.measured ? `${l.top10} of ${l.measured}` : "not measured"}`).join(", ")}.` : null,
        vsBase.get("rank_top10") ? baselineText(vsBase.get("rank_top10")).replace("Vs baseline:", "Keywords in the top 10 vs baseline:") : null)],
    ["Cited by AI", w.citation_rate ?? null, chrono.map((x) => x.citation_rate ?? null),
      join(w.ai_period?.period ? `AI runs of ${monthLabel(w.ai_period.period)}.` : null, baselineText(vsBase.get("citation_rate")))],
    ["Named by AI", w.mention_rate ?? null, chrono.map((x) => x.mention_rate ?? null),
      join(baselineText(vsBase.get("mention_rate")), best?.named ? `Best tracked competitor: ${best.named.name}, named in ${pctText(best.named.share)} of answered runs.` : null)],
    ["Share of voice", w.share_of_voice ?? null, chrono.map((x) => x.share_of_voice ?? null),
      join(w.share_of_voice_all_brands != null ? `Against tracked competitors. Against every brand AI answers name: ${pctText(w.share_of_voice_all_brands)}.` : "Against tracked competitors.",
        baselineText(vsBase.get("share_of_voice")), best?.sov ? `Best tracked competitor: ${best.sov.name} at ${pctText(best.sov.share)}.` : null)],
  ];
  return (
    <div className="dfs-kpis" style={{ marginTop: 12 }}>
      {rows.map(([label, v, pts, cap]) => (
        <KpiTile key={label} icon={label.startsWith("Keywords") ? Search : Bot} label={label} value={pctText(v)} caption={cap || undefined}
          spark={pts.filter((x) => x != null).length > 1 ? <Sparkline points={pts.map((x) => (x == null ? null : x * 100))} /> : undefined} />
      ))}
    </div>
  );
}

// Keyword set items repeat once per target location; count distinct keywords.
const kwCount = (ks) => new Set((ks?.items || []).map((i) => String(i.keyword).toLowerCase())).size;
const NA = () => <span style={{ color: "var(--dfs-text-muted)" }}>not available</span>;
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
    <form onSubmit={save} className="rounded-xl p-3 mt-2" style={{ background: "var(--dfs-bg-sunken)", border: "1px solid var(--dfs-border)" }}>
      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--dfs-text)" }}>Scoring weights</div>
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", margin: "2px 0 8px" }}>
        {cur.is_default ? "Using the default weights." : `Version ${cur.version}, saved ${when(cur.created_at)}.`} The next analysis uses the saved weights; they are scaled so they add up to 1.
        {used != null ? ` The shortlist below was scored with version ${used}.` : ""}
      </div>
      <div className="flex flex-wrap gap-3 items-end">
        {Object.entries(WEIGHT_LABELS).map(([k, label]) => (
          <label key={k} style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
            <div>{label}</div>
            <input type="number" min={0} step="any" value={w[k]} disabled={!editable || saving}
              onChange={(e) => setW({ ...w, [k]: e.target.value })} style={{ ...inputStyle, width: 120, marginTop: 4 }} />
          </label>
        ))}
        {editable && <button type="submit" disabled={saving || !valid} style={btn(true)}>{saving ? "Saving..." : "Save weights"}</button>}
      </div>
      {!valid && <div style={{ fontSize: 12, color: "var(--dfs-bad-fg)", marginTop: 6 }}>Each weight must be 0 or more, and at least one above 0.</div>}
      {msg && <div style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 6 }}>{msg}</div>}
    </form>
  );
}

// Score breakdown (Overview): the two score cards and the week line.
function ScoreBreakdown({ d, goTo }) {
  const w = d.measure.weeks[0] || null;
  const plan = w?.plan_to_100 || null;
  return (
    <div>
      <div className="dfs-grid2">
        <ScoreCard title="SEO score" score={w?.seo_score ?? null} parts={w?.seo_parts} w={w} k="seo" goTo={goTo}
          what={scoreMethod(w) === "outcome-1" ? "Old method: rankings were part of this score." : "The share of the search checks DoctorFizz and the plugin can check and fix that pass: technical and indexing, and on page."} />
        <ScoreCard title="GEO score" score={w?.geo_score ?? null} parts={w?.geo_parts} w={w} k="geo" goTo={goTo}
          what={scoreMethod(w) === "outcome-1" ? "Old method: AI citations and mentions were part of this score." : "The share of the AI checks DoctorFizz and the plugin can check and fix that pass: AI readiness, and content AI answers can quote."} />
      </div>
      {w ? <div className="dfs-muted" style={{ marginTop: 8 }}>Week of {date(w.week_start)}{w.created_at ? `, updated ${when(w.created_at)}` : ""}.
        {scoreMethod(w) === "outcome-1" ? " This report uses the old score method. From the next weekly report both scores count only what DoctorFizz and the plugin can check and fix." : " Both scores count only what DoctorFizz and the plugin can check and fix, so a site that passes every check reaches 100. Rankings, AI citations and mentions are results, shown below, never part of the scores."}
        {w.pages_scored != null ? ` Scored on ${w.pages_scored}${w.pages_discovered ? ` of ${w.pages_discovered}` : ""} pages${w.pages_sampled ? " (a different slice is checked each week)" : ""}.` : ""}
        {w.accepted_exceptions?.length ? ` ${w.accepted_exceptions.length} ${w.accepted_exceptions.length === 1 ? "finding is" : "findings are"} marked not applicable and left out.` : ""}
        {w.missing?.length ? ` Not in this report: ${w.missing.join(", ")}.` : ""}{w.ruleset_version ? ` Ruleset ${w.ruleset_version}.` : ""}</div>
        : <div className="mt-3"><Empty title="No scores yet" why="Scores are worked out after the first analysis. They update every week on their own." /></div>}
      {plan && (plan.seo || plan.geo) ? <>
        <H id="ov-plan">Path to 100</H>
        <div className="dfs-muted dfs-prose">Every failing check, most points first, who fixes it and the score expected once that step and the ones above it pass. Theme fixes count in the score like any other check; the plugin cannot make them.</div>
        <PathTo100 plan={plan.seo} k="seo" title="SEO score" />
        <PathTo100 plan={plan.geo} k="geo" title="GEO score" />
      </> : null}
      {w ? <><H>Results</H><ResultTrends weeks={d.measure.weeks} stage07={d.measure.stage07} /></> : null}
    </div>
  );
}
function SummaryBlock({ d }) {
  const w = d.measure.weeks[0] || null;
  if (!w) return null;
  return d.narratives?.weekly ? <NarrativeCard n={d.narratives.weekly} title={null} />
    : <Empty title="No written summary yet" why={d.narratives?.weekly_note || "No written summary this month yet."} />;
}

// Copilot is shown only once it has runs (it needs the VPS browser collector).
const engColsOf = (t) => ((t.engines_latest?.copilot?.runs || t.engines_latest?.copilot?.no_answer) ? [...MEASURED, "copilot"] : MEASURED);

// 03 Target > AI answers: this month's engine table, rates, prompt by prompt, competitors.
function AiAnswersBlock({ d }) {
  const w = d.measure.weeks[0] || null;
  const t = d.target;
  const engCols = engColsOf(t);
  return (<>
    <H id="target-ai">{t.ai_period?.fallback_previous_month ? `AI answers, cached from ${t.ai_period.label || monthLabel(t.ai_period.month_start)}` : "AI answers this month"}</H>
    <AiPeriodLine p={t.ai_period} />
    <div className="mt-2"><Table caption="AI answers by engine" head={["Engine", "Answers", "Cited the site", "Named the business"]} rows={engCols.map((k) => {
      const e = t.engines_latest?.[k] || { runs: 0, cited: 0, mentioned: 0 };
      return (<tr key={k}><td className={td}>{ENGINE_NAMES[k]}</td><td className={td}>{e.runs}{e.no_answer ? <span style={{ color: "var(--dfs-text-muted)" }}> (no AI answer for {e.no_answer} more)</span> : null}</td>
        <td className={td}>{e.runs ? `${e.cited} of ${e.runs}` : <span style={{ color: "var(--dfs-text-muted)" }}>no runs</span>}</td>
        <td className={td}>{e.runs ? `${e.mentioned} of ${e.runs}` : <span style={{ color: "var(--dfs-text-muted)" }}>no runs</span>}</td></tr>);
    })} /></div>
    {w && <div className="dfs-muted" style={{ marginTop: 6 }}>{runsText(runCounts(w)) ? `AI runs in the latest weekly report: ${runsText(runCounts(w))}. ` : ""}Citation rate {pct(w.citation_rate) || "no data"}, mention rate {pct(w.mention_rate) || "no data"}, share of voice {pct(w.share_of_voice) || "no data"} (rates count answered runs only).{w.runs_per_prompt_max ? ` Up to ${w.runs_per_prompt_max} runs per prompt per engine ${w.ai_period ? `in ${w.ai_period.period ? monthLabel(w.ai_period.period) : "the month"}` : "in this report"}.` : ""}{w.brand_extraction_failed_runs ? ` Brand extraction failed on ${w.brand_extraction_failed_runs} answers.` : ""}</div>}

    {t.prompt_rates?.length > 0 && (<>
      <H>Prompt by prompt</H>
      <div className="dfs-caption" style={{ marginBottom: 6 }}>{t.ai_period?.label || monthLabel(t.latest_month) || ""}{t.ai_period?.fallback_previous_month ? " (cached from the previous month)" : ""}. Each prompt is asked up to {t.ai_period?.runs_planned || 3} times per engine per month; each cell shows in how many of the answered runs the site was cited (linked) and named.</div>
      <Table caption="Prompt by prompt" head={["Prompt", ...engCols.map((k) => ENGINE_NAMES[k])]} rows={t.prompt_rates.map((r, i) => (
        <tr key={i}><td className={td} style={{ maxWidth: 360 }}>{r.prompt_code ? <span style={{ color: "var(--dfs-text-muted)" }}>{r.prompt_code} </span> : null}{r.prompt}</td>
          {engCols.map((k) => <td key={k} className={td}><RunsCell e={r.engines?.[k]} planned={t.ai_period?.runs_planned} /></td>)}</tr>
      ))} />
    </>)}

    {w?.tracked_competitors?.length > 0 && (
      <div className="dfs-muted" style={{ marginTop: 8 }}>
        Competitors from your business profile, answers naming them {w.ai_period ? "this month" : "in this report"}: {w.tracked_competitors.map((c) => `${c.competitor} ${c.answers}`).join(", ")}.
      </div>
    )}
    {w?.top_brands?.length > 0 && (<>
      <H>Who AI answers name instead</H>
      <Table caption="Brands AI answers name" head={["Brand", "Answers naming it"]} minWidth={360} rows={w.top_brands.map((b, i) => (<tr key={i}><td className={td}>{b.brand}{b.competitor ? <span style={{ color: "var(--dfs-warn-fg)" }}> (your competitor)</span> : ""}</td><td className={td}>{b.answers}</td></tr>))} />
    </>)}
  </>);
}

// 03 Target > Answer log.
function AnswerLog({ d }) {
  const t = d.target;
  if (!t.runs?.length) return <Empty title="No AI answers logged yet" why="AI answer checks start after the shortlist." />;
  return (<>
    <Table caption="Latest AI answers" head={["When", "Engine", "Run", "Prompt", "Result", "Session", "Location", "Web search", "Sources cited"]} rows={t.runs.slice(0, 40).map((r) => (
      <tr key={r.id}><td className={td}>{when(r.captured_at)}</td><td className={td}>{engName(r.engine)}{r.purpose === "ui_spot_check" ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>monthly spot check</div> : null}</td>
        <td className={td}>{r.run_number != null ? `${r.run_number}${r.runs_planned ? ` of ${r.runs_planned}` : ""}` : grey("not recorded")}</td>
        <td className={td} style={{ maxWidth: 300 }}>{r.prompt}</td>
        <td className={td}>{!r.has_answer ? <span style={{ color: r.error_code ? "var(--dfs-bad-fg)" : "var(--dfs-text-muted)" }}>{r.error_code ? `No answer: ${ERROR_NAMES[r.error_code] || r.error_code}` : "No AI answer"}</span> : r.cited ? <Pill tone="ok">Cited</Pill> : r.mentioned ? <Pill tone="warn">Named</Pill> : "Not cited"}
          {r.brands_status === "failed" ? <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)" }}>brand extraction failed</div> : null}</td>
        <td className={td}>{r.session_mode ? SESSION_NAMES[r.session_mode] || r.session_mode : grey("not recorded")}{r.proxy ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>proxy: {r.proxy}</div> : null}</td>
        <td className={td} style={{ maxWidth: 200 }}>{r.location ? `${r.location}${r.location_code && r.location_code !== r.location ? ` (${r.location_code})` : ""}` : grey("none")}{r.location_note ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{r.location_note}</div> : null}</td>
        <td className={td}>{webSearchText(r)}{r.web_search_evidence ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", maxWidth: 220 }}>{r.web_search_evidence}</div> : null}</td>
        <td className={td} style={{ maxWidth: 280, wordBreak: "break-all", color: "var(--dfs-text-muted)" }}>{(r.cited_urls || []).slice(0, 4).join(", ")}{r.hidden_source_count ? ` (+${r.hidden_source_count} hidden)` : ""}</td></tr>
    ))} />
    {t.runs.length > 40 ? <div className="dfs-caption" style={{ marginTop: 4 }}>Latest 40 of {t.runs.length} answers shown.</div> : null}
  </>);
}

// 05 Measure > Trend: week by week (merges the old SEO & GEO and Stages weekly tables).
function WeeklyTable({ weeks, note }) {
  if (!weeks.length) return <Empty title="No weekly reports yet" why={note} />;
  return (
    <><Table caption="Week by week" head={["Week", "SEO", "GEO", "Top 10", "AI runs", "Cited", "Named", "Share of voice", "Avg rank", "Clicks", "AI visits"]} rows={weeks.map((x, i) => (
      <tr key={i}><td className={td}>{date(x.week_start)}{scoreMethod(x) === "outcome-1" ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>old score method</div> : null}</td>
        <td className={td}>{x.seo_score ?? (isPartial(x, "seo") ? "partial" : "")}</td><td className={td}>{x.geo_score ?? (isPartial(x, "geo") ? "partial" : "")}</td>
        <td className={td}>{pct(x.results?.rankings?.top10_share)}</td>
        <td className={td} style={{ fontSize: 13, minWidth: 150 }}>{runsText(runCounts(x)) || ""}</td>
        <td className={td}>{pct(x.citation_rate)}</td><td className={td}>{pct(x.mention_rate)}</td><td className={td}>{pct(x.share_of_voice)}</td>
        <td className={td}>{x.avg_rank ?? ""}</td><td className={td}>{x.gsc_clicks ?? ""}</td><td className={td}>{x.ai_referral_sessions ?? ""}</td></tr>
    ))} />
    {weeks.some((x) => scoreMethod(x) === "outcome-1") && weeks.some((x) => scoreMethod(x) !== "outcome-1")
      ? <div className="dfs-caption" style={{ marginTop: 4 }}>Weeks marked old score method counted rankings and AI citations inside the scores, so their scores are not comparable with later weeks.</div> : null}</>
  );
}

// 02 Shortlist: keyword shortlist, scoring weights, prompt set. State and payloads as before (was GeoTab).
function ShortlistSection({ d, siteId, act, reload }) {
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
  const small = { fontSize: 13, fontWeight: 600, color: "var(--dfs-bad-fg)", textDecoration: "underline", background: "none", border: 0, padding: "2px 0" };
  const kw = d.shortlist.keyword_set;
  return (
    <div>
      <H id="shortlist-keywords">Keyword shortlist</H>
      <div aria-live="polite">{msg && <Notice tone="info" className="mb-2">{msg}</Notice>}</div>
      {(d.shortlist.shortlist_note || kw?.shortlist_note) && <Notice tone="warn" className="mb-2">{d.shortlist.shortlist_note || kw.shortlist_note}</Notice>}
      {kw && <div className="dfs-muted" style={{ margin: "6px 0" }}>{kw.metrics_paid
        ? `Volume, difficulty and intent from DataForSEO, fetched ${date(kw.metrics_fetched_at)} (monthly). ${paidLine(kw.metrics_paid)}`
        : "Volume, difficulty and intent come from DataForSEO, fetched once a month and reused until the 1st."} Keywords added by hand are measured in the next monthly pull.</div>}
      {kw ? <Table caption="Keyword shortlist" head={["Keyword", "Location", "Position", "Volume", "Difficulty", "Intent", "SERP features", "Score", "Page", ...(editable ? [""] : [])]} rows={kw.items.map((k, i) => (
        <tr key={i}>
          <td className={td}>{kwEdit && kwEdit.row === i
            ? <form className="flex gap-2 flex-wrap items-center" onSubmit={(e) => { e.preventDefault(); const to = kwEdit.to.trim(); if (to) edit({ action: "keyword_edit", from: k.keyword, to }, (r) => { setKwEdit(null); return `Renamed "${k.keyword}" to "${r.keyword}". ${r.metrics_kept ? "Its numbers are kept." : "Its numbers are cleared until the next monthly keyword pull measures the new text."} The rename stays in future shortlists.`; }); }}>
                <input autoFocus aria-label={`New text for ${k.keyword}`} value={kwEdit.to} onChange={(e) => setKwEdit({ ...kwEdit, to: e.target.value })} maxLength={120} style={{ ...inputStyle, minHeight: 32, padding: "4px 8px", minWidth: 200 }} />
                <button type="submit" disabled={working || kwEdit.to.trim().length < 2} style={{ ...small, color: "var(--dfs-link)" }}>Save</button>
                <button type="button" onClick={() => setKwEdit(null)} style={{ ...small, color: "var(--dfs-text-muted)" }}>Cancel</button>
              </form>
            : <>{k.keyword}{k.source === "manual" ? <span style={{ color: "var(--dfs-text-muted)" }}> (added by hand)</span> : k.edited_from ? <span style={{ color: "var(--dfs-text-muted)" }}> (renamed from {k.edited_from})</span> : null}</>}</td>
          <td className={td}>{na(k.location)}</td>
          <td className={td}>{k.position ?? (k.location != null && kw.locations?.[0] != null && k.location !== kw.locations[0] ? <NA /> : "not ranking")}</td>
          <td className={td}>{na(k.volume, (v) => `${v}/month`)}{k.impressions != null ? <div style={{ color: "var(--dfs-text-muted)", fontSize: 12 }}>{k.impressions} impressions</div> : null}</td>
          <td className={td}>{na(k.difficulty)}</td>
          <td className={td}>{na(k.intent)}</td>
          <td className={td} style={{ maxWidth: 180 }}>{na(k.serp_features, (v) => (v.length ? v.join(", ") : "none"))}</td>
          <td className={td}>
            <Disclosure summary={k.score == null ? <NA /> : <span className="dfs-num">{k.score}</span>}>
              <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", whiteSpace: "pre-line", minWidth: 200 }}>{scoreTitle(k)}</div>
            </Disclosure>
          </td>
          <td className={td} style={{ maxWidth: 280, wordBreak: "break-all" }}>{k.url || ""}</td>
          {editable && <td className={td} style={{ whiteSpace: "nowrap" }}>
            <button disabled={working} style={{ ...small, color: "var(--dfs-link)", marginRight: 12 }} onClick={() => setKwEdit({ row: i, from: k.keyword, to: k.keyword })}>Edit</button>
            <button disabled={working} style={small} onClick={() => edit({ action: "shortlist_edit", remove: [k.keyword] }, () => `Removed "${k.keyword}". It stays out of future shortlists.`)}>Remove</button></td>}</tr>
      ))} /> : <Empty title="No shortlist yet" why={d.shortlist.note} />}
      {editable && kw && (
        <form className="flex gap-2 flex-wrap items-end mt-3" onSubmit={(e) => { e.preventDefault(); const add = newKw.split(/[,\n]/).map((x) => x.trim()).filter(Boolean); if (add.length) edit({ action: "shortlist_edit", add }, (r) => { setNewKw(""); return `Shortlist saved: ${r.count} keywords. Added keywords stay in future shortlists.`; }); }}>
          <label style={{ ...fieldLabel, flex: "1 1 300px" }}>Add keywords
            <input value={newKw} onChange={(e) => setNewKw(e.target.value)} maxLength={2000} placeholder="Separate keywords with commas" style={{ ...inputStyle, width: "100%" }} />
          </label>
          <button type="submit" disabled={working || !newKw.trim()} style={btn(true)}>{working ? "Saving..." : "Add keywords"}</button>
        </form>
      )}

      <H id="shortlist-weights">Scoring weights</H>
      <WeightsPanel d={d} siteId={siteId} act={act} reload={reload} editable={editable && d.capabilities?.shortlist_weights} />
      {!d.shortlist.weights && <Empty title="No scoring weights yet" why="The weights appear once the first shortlist is scored." />}

      <H id="shortlist-prompts">Prompt set</H>
      {d.shortlist.prompts.length ? <Table caption="Prompt set" head={["Code", "Campaign", "Prompt", "Target page", "Based on", ...(editable ? [""] : [])]} rows={d.shortlist.prompts.map((p, i) => (
        pEdit && pEdit.prompt_id === p.prompt_id
          ? <tr key={i} style={{ background: "var(--dfs-bg-accent-soft)" }}><td className={td}>{p.code}</td>
              <td className={td}><select aria-label="Campaign" value={pEdit.campaign} onChange={(e) => setPEdit({ ...pEdit, campaign: e.target.value })} style={{ ...inputStyle, minHeight: 32, padding: "4px 8px" }}>
                {["Citation Commercial", "Mentions", "Citation Information"].map((c) => <option key={c}>{c}</option>)}</select></td>
              <td className={td}><textarea aria-label="Prompt" autoFocus value={pEdit.prompt} onChange={(e) => setPEdit({ ...pEdit, prompt: e.target.value })} maxLength={400} rows={2} style={{ ...inputStyle, padding: "4px 8px", minWidth: 300, width: "100%" }} /></td>
              <td className={td}><input aria-label="Target page" value={pEdit.target_url} onChange={(e) => setPEdit({ ...pEdit, target_url: e.target.value })} placeholder={`https://${d.site.host}/page or empty`} style={{ ...inputStyle, minHeight: 32, padding: "4px 8px", minWidth: 200 }} /></td>
              <td className={td}>{p.source === "manual" ? "added by hand" : p.source_query || ""}</td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>
                <button disabled={working || pEdit.prompt.trim().length < 10} style={{ ...small, color: "var(--dfs-link)", marginRight: 12 }} onClick={() => edit({ action: "prompt_edit", prompt_id: p.prompt_id, prompt: pEdit.prompt, campaign: pEdit.campaign, ...((pEdit.target_url.trim() || null) !== (p.target_url || null) ? { target_url: pEdit.target_url.trim() || null } : {}) }, (r) => { setPEdit(null); return `Prompt ${r.code} changed (${r.changed.join(", ")}). Prompt set version ${r.version}; the changed prompt is asked in the next AI answer check. A changed or new prompt is a new paid check, even within this month.`; })}>Save</button>
                <button disabled={working} style={{ ...small, color: "var(--dfs-text-muted)" }} onClick={() => setPEdit(null)}>Cancel</button></td></tr>
          : <tr key={i}><td className={td}>{p.code}</td><td className={td}>{p.campaign}</td><td className={td} style={{ maxWidth: 420 }}>{p.prompt}</td>
              <td className={td} style={{ maxWidth: 220, wordBreak: "break-all" }}>{na(p.target_url)}</td><td className={td}>{p.source === "manual" ? "added by hand" : p.source_query || ""}</td>
              {editable && <td className={td} style={{ whiteSpace: "nowrap" }}>
                <button disabled={working} style={{ ...small, color: "var(--dfs-link)", marginRight: 12 }} onClick={() => setPEdit({ prompt_id: p.prompt_id, prompt: p.prompt || "", campaign: p.campaign || "Citation Information", target_url: p.target_url || "" })}>Edit</button>
                <button disabled={working} style={small} onClick={() => edit({ action: "prompts_edit", remove_ids: [p.id] }, (r) => `Prompt ${p.code} removed. The set now has ${r.count} prompts.`)}>Remove</button></td>}</tr>
      ))} /> : <Empty title="No prompt set yet" why="It is written from the keyword shortlist and real Search Console questions after the first analysis." />}
      {editable && d.shortlist.prompts.length > 0 && (
        <form className="flex gap-2 flex-wrap items-end mt-3" onSubmit={(e) => { e.preventDefault(); edit({ action: "prompts_edit", add: [{ prompt: newPrompt, campaign }] }, (r) => { setNewPrompt(""); return `Prompt added. The set now has ${r.count} prompts; new prompts are asked in the next AI answer check. A new prompt is a new paid check, even within this month.`; }); }}>
          <label style={{ ...fieldLabel, flex: "1 1 320px" }}>Add a prompt
            <input value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)} minLength={10} maxLength={400} placeholder="As a buyer would ask an AI assistant" style={{ ...inputStyle, width: "100%" }} />
          </label>
          <label style={fieldLabel}>Campaign
            <select value={campaign} onChange={(e) => setCampaign(e.target.value)} style={inputStyle}>
              {["Citation Commercial", "Mentions", "Citation Information"].map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <button type="submit" disabled={working || newPrompt.trim().length < 10} style={btn(true)}>{working ? "Saving..." : "Add prompt"}</button>
        </form>
      )}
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
// Unknown metric keys are humanised (gsc_avg_ctr -> "GSC avg CTR") rather than shown raw.
const METRIC_ACRONYMS = { seo: "SEO", geo: "GEO", gsc: "GSC", ctr: "CTR", sov: "SoV", ai: "AI", ga4: "GA4" };
const humaniseKey = (m) => String(m).split(/[_.]+/).filter(Boolean).map((w, i) => METRIC_ACRONYMS[w.toLowerCase()] || (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join(" ");
const metricName = (m) => (String(m).startsWith("sov.") ? `Share of voice, ${ENGINE_NAMES[m.slice(4)] || m.slice(4)}` : METRIC_NAMES[m] || humaniseKey(m));
const round2 = (v) => Math.round(v * 100) / 100;
const fmtMetric = (m, v) => (v == null ? null : isRate(m) ? `${Math.round(v * 1000) / 10}%` : typeof v === "number" ? String(round2(v)) : String(v));
const periodText = (p) => (!p ? "" : /^\d{4}-\d{2}$/.test(String(p)) ? monthLabel(p) : String(p));

// DeltaChip: same logic as before (better / worse from x.better), new visual: arrow + value + word in a pill.
function DeltaCell({ x, small = false }) {
  const fs = small ? 12 : 13;
  if (!x) return <span style={{ color: "var(--dfs-text-muted)", fontSize: fs }}>not available</span>;
  if (x.change == null) return <span style={{ color: "var(--dfs-text-muted)", fontSize: fs }}>not available{x.reason_if_null ? `: ${x.reason_if_null}` : ""}</span>;
  if (x.change === 0) return <Pill tone="idle">no change</Pill>;
  const good = x.better === "lower" ? x.change < 0 : x.change > 0;
  const ch = isRate(x.metric) ? `${x.change > 0 ? "+" : ""}${Math.round(x.change * 1000) / 10} pts` : `${x.change > 0 ? "+" : ""}${round2(x.change)}`;
  const Arrow = x.change > 0 ? ArrowUp : ArrowDown;
  return (
    <span style={{ fontSize: fs, display: "inline-flex", flexDirection: "column", gap: 2, alignItems: "flex-start" }}>
      <Pill tone={good ? "ok" : "bad"}><Arrow size={12} aria-hidden="true" /><span className="dfs-num">{ch}</span>{x.change_pct != null && !isRate(x.metric) ? <span className="dfs-num" style={{ fontWeight: 500 }}>({x.change_pct > 0 ? "+" : ""}{x.change_pct}%)</span> : null}<span style={{ fontWeight: 500 }}>{good ? "better" : "worse"}</span></Pill>
      {x.previous != null ? <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>from {fmtMetric(x.metric, x.previous)}{x.period_previous ? `, ${periodText(x.period_previous)}` : ""}</span> : null}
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
        <tr key={m}>
          <td className={td}>{metricName(m)}<div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{cur?.cadence === "monthly" ? "monthly (paid AI runs)" : "weekly (free data)"}</div>
            {b?.basis === "shared_prompts" ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>vs baseline on the {b.prompts_shared ?? "?"} prompts shared with it{b.prompts_shared_measured != null ? ` (${b.prompts_shared_measured} answered this month)` : ""}{b.all_prompts_value != null ? `; all prompts now ${fmtMetric(m, b.all_prompts_value)}` : ""}</div> : null}</td>
          <td className={td}>{fmtMetric(m, cur?.current) != null ? <span className="dfs-num" style={{ fontSize: 24, lineHeight: "28px", fontWeight: 600, color: "var(--dfs-text)" }}>{fmtMetric(m, cur?.current)}</span> : grey("no data")}{cur?.period_current ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{periodText(cur.period_current)}</div> : null}</td>
          <td className={td} style={{ maxWidth: 300 }}><DeltaCell x={a} /></td>
          <td className={td} style={{ maxWidth: 300 }}><DeltaCell x={b} /></td>
        </tr>
      );
    })} />
    <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>
      {deltas.baseline ? `Baseline: ${periodText(deltas.baseline.period) || "unknown month"}${deltas.baseline.complete ? ", frozen" : ", not complete yet"}, keyword set v${deltas.baseline.keyword_set_version ?? "?"}, prompt set v${deltas.baseline.prompt_set_version ?? "?"}${deltas.baseline.search_week ? `; search numbers from the week of ${date(deltas.baseline.search_week)}` : ""}. ` : "No baseline frozen yet. "}
      {deltas.method || ""}
    </div>
    {deltas.baseline_judgement?.label ? <div style={{ fontSize: 12, color: deltas.baseline_judgement.too_early ? "var(--dfs-warn-fg)" : "var(--dfs-text-muted)", marginTop: 4 }}>
      Vs baseline: {deltas.baseline_judgement.label}. A change is judged on at least {deltas.baseline_judgement.weeks_needed || 4} weekly reports, not one.</div> : null}
    {deltas.note ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>{deltas.note}</div> : null}
  </>);
}

// Paired bars per position bucket from the stored CTR values (now in rust, before in grey). Hidden when a side is null.
function CtrBars({ buckets }) {
  const rows = buckets.filter((b) => b.ctr_current != null && b.ctr_previous != null);
  if (!rows.length) return null;
  const max = Math.max(...rows.flatMap((b) => [b.ctr_current, b.ctr_previous])) || 1;
  const bar = (v, color) => <span style={{ display: "block", height: 8, borderRadius: 4, width: `${Math.max(1, (v / max) * 100)}%`, background: color }} />;
  return (
    <Card className="mb-3" aria-label="CTR now and before by position bucket">
      <div className="flex gap-4 flex-wrap dfs-caption" style={{ marginBottom: 8 }}>
        <span className="inline-flex items-center gap-2"><span style={{ width: 10, height: 10, borderRadius: 3, background: "var(--dfs-action)" }} aria-hidden="true" />CTR now</span>
        <span className="inline-flex items-center gap-2"><span style={{ width: 10, height: 10, borderRadius: 3, background: "#636A75" }} aria-hidden="true" />CTR before</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(64px, auto) 1fr minmax(56px, auto)", gap: "8px 12px", alignItems: "center", fontSize: 13 }}>
        {rows.map((b) => [
          <span key={`${b.bucket}l`} style={{ fontWeight: 600 }}>{b.bucket}</span>,
          <span key={`${b.bucket}b`} style={{ display: "flex", flexDirection: "column", gap: 3 }} aria-hidden="true">{bar(b.ctr_current, "var(--dfs-action)")}{bar(b.ctr_previous, "#636A75")}</span>,
          <span key={`${b.bucket}v`} className="dfs-num" style={{ textAlign: "right", fontSize: 12, color: "var(--dfs-text-2)" }}>{fmtMetric("gsc_ctr", b.ctr_current)}<br />{fmtMetric("gsc_ctr", b.ctr_previous)}</span>,
        ])}
      </div>
    </Card>
  );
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
      {s?.period_current ? <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Search Console pull of {date(s.period_current)} against {date(s.period_previous)}</span> : null}
    </div>
    {s?.buckets?.length > 0 && <CtrBars buckets={s.buckets} />}
    {!s || !s.buckets?.length ? <Empty title="No CTR comparison" why={s?.reason_if_null || "No rows sit in the same position bucket on both sides."} /> : (
      <Table head={["Position bucket", "Rows", "CTR now", "CTR before", "Change", "Clicks (now, before)", "Impressions (now, before)"]} rows={s.buckets.map((b) => (
        <tr key={b.bucket}>
          <td className={td}>{b.bucket}</td><td className={td}>{b.rows}</td>
          <td className={td}>{fmtMetric("gsc_ctr", b.ctr_current) ?? grey("no data")}</td><td className={td}>{fmtMetric("gsc_ctr", b.ctr_previous) ?? grey("no data")}</td>
          <td className={td}><DeltaCell x={{ metric: "gsc_ctr", change: b.change, better: "higher", reason_if_null: "no impressions on one side" }} /></td>
          <td className={td}>{b.clicks_current}, {b.clicks_previous}</td><td className={td}>{b.impressions_current}, {b.impressions_previous}</td>
        </tr>
      ))} />
    )}
    {s && s.reason_if_null == null && (
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 6 }}>
        {s.moved_count ? `${s.moved_count} ${kind === "queries" ? "queries" : "pages"} changed bucket, so their CTR is not compared: ${(s.moved || []).slice(0, 8).map((m) => `${m.key} (${m.label})`).join("; ")}${s.moved_count > 8 ? ` and ${s.moved_count - 8} more` : ""}. ` : "No row changed bucket. "}
        {s.new_rows ? `${s.new_rows} new this time. ` : ""}{s.gone_rows ? `${s.gone_rows} no longer in the data.` : ""}
      </div>
    )}
    {cb.method && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>{cb.method}</div>}
  </>);
}

function KofN({ c, label }) {
  if (!c) return grey("no prompt");
  if (!c.runs) return grey("no answered run");
  const pe = Object.entries(c.per_engine || {});
  return (<div>{c[label]}{pe.length ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{pe.map(([e, v]) => `${ENGINE_NAMES[e] || e} ${v[label] || "0 of 0"}`).join(", ")}</div> : null}</div>);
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
    <Table head={["Keyword or prompt", "Target page", "Cited by AI (month)", "Named by AI (month)", "Rank", "Bing rank (monthly)", "Search Console", "AI referral sessions", "GA4 key events", "CTR vs last week", "Vs baseline", "Judged vs baseline"]} rows={shown.map((x) => (
      <tr key={x.id}>
        <td className={td} style={{ maxWidth: 280 }}><div style={{ fontSize: 12, color: "var(--dfs-text-muted)", textTransform: "uppercase", letterSpacing: 0.3 }}>{x.kind === "prompt" ? "Prompt" : "Keyword"}{x.location ? `, ${x.location}` : ""}</div>{x.text || x.key}</td>
        <td className={td} style={{ maxWidth: 220, wordBreak: "break-all" }}>{x.target_url ? <a href={x.target_url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text)" }}>{x.target_url}</a> : <span style={{ color: "var(--dfs-warn-fg)" }}>No page yet</span>}</td>
        <td className={td}>{x.citations ? <KofN c={x.citations} label="cited_label" /> : why(x, "citations")}</td>
        <td className={td}>{x.mentions ? <KofN c={x.mentions} label="mentioned_label" /> : why(x, "citations")}</td>
        <td className={td}>{x.rank ? (x.rank.error ? grey(`No rank: ${x.rank.error}`) : x.rank.rank != null ? <><b>#{x.rank.rank}</b><div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>rank checker, {when(x.rank.checked_at)}</div></> : grey("not in the pages checked")) : why(x, "rank")}</td>
        <td className={td}>{x.bing_rank ? (x.bing_rank.error ? grey(`No rank: ${x.bing_rank.error}`) : x.bing_rank.rank != null ? <><b>#{x.bing_rank.rank}</b><div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{periodText(x.bing_rank.month)}</div></> : grey("not found")) : why(x, "bing_rank")}</td>
        <td className={td} style={{ fontSize: 13 }}>{x.gsc ? <>{x.gsc.clicks ?? 0} clicks, {x.gsc.impressions ?? 0} impr.<div>CTR {fmtMetric("gsc_ctr", x.gsc.ctr) ?? "no data"}, position {x.gsc.position != null ? round2(x.gsc.position) : "no data"}{x.gsc.bucket ? ` (bucket ${x.gsc.bucket})` : ""}</div></> : why(x, "gsc")}</td>
        <td className={td}>{x.ai_referral_sessions != null ? x.ai_referral_sessions : why(x, "ai_referral_sessions")}</td>
        <td className={td}>{x.key_events != null ? x.key_events : x.key_events === undefined && !x.reasons_if_null?.key_events ? grey("not recorded in this report") : why(x, "key_events")}</td>
        <td className={td} style={{ maxWidth: 220 }}><DeltaCell x={x.ctr_vs_last_week} small /></td>
        <td className={td} style={{ minWidth: 240, maxWidth: 340 }}>{(x.deltas_vs_baseline || []).map((dl) => (
          <div key={dl.metric} style={{ fontSize: 12 }}><span style={{ color: "var(--dfs-text-muted)" }}>{metricName(dl.metric)}: </span><DeltaCell x={dl} small /></div>
        ))}</td>
        <td className={td} style={{ minWidth: 200, maxWidth: 300 }}><TargetJudgement j={x.judgement} changes={x.changes} count={x.changes_count} /></td>
      </tr>
    ))} />
    {rows.some((x) => x.judgement) ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 6 }}>{rows.find((x) => x.judgement)?.judgement?.method} {rows.find((x) => x.note)?.note || ""}</div> : null}
  </>);
}

// Per target verdict vs the baseline (engine measure_targets.target_judgement): too early until 4 weekly reports after
// the baseline month (search) or a full month of AI passes (AI), then improved, worse or no clear change; plus the
// changes applied on the target page, so each delta points at what changed and when.
function TargetJudgement({ j, changes, count }) {
  if (!j) return grey("not recorded in this report");
  const part = (p, label) => !p ? null : (
    <div style={{ fontSize: 12, marginTop: 2 }}>
      <span style={{ color: "var(--dfs-text-muted)" }}>{label}: </span>
      {p.verdict ? <Pill tone={VERDICT_TONE(p.verdict)}>{p.verdict}</Pill> : grey(p.reason_if_null || "not judged")}
    </div>
  );
  return (<div>
    {part(j.search, "Search")}
    {part(j.ai, "AI answers")}
    {changes?.length ? <div style={{ fontSize: 12, color: "var(--dfs-text-2)", marginTop: 4 }}>
      {changes.slice(0, 3).map((c) => <div key={c.change_id}>{c.action === "rolled_back" ? "Rolled back" : "Changed"} {FIELD_NAMES[c.field] || c.field || "field"}, {date(c.at)}</div>)}
      {count > 3 ? <div style={{ color: "var(--dfs-text-muted)" }}>{count - 3} more changes on this page</div> : null}
    </div> : <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>No change applied on this page in the last 26 weeks.</div>}
  </div>);
}

const EVENT_NAMES = { weekly_report: "Weekly report", change_applied: "Change applied", change_rolled_back: "Change rolled back", ai_pass: "AI answer pass", baseline_frozen: "Baseline frozen", ruleset_changed: "Ruleset changed", score_method_changed: "Score method changed" };
const EVENT_COLORS = { weekly_report: "#9CA3AF", change_applied: "#16A34A", change_rolled_back: "#B91C1C", ai_pass: "#2563EB", baseline_frozen: RUST, ruleset_changed: "#7C3AED", score_method_changed: "#7C3AED" };
const FIELD_NAMES = { seo_title: "SEO title", seo_description: "Meta description" };
function eventText(e) {
  if (e.type === "weekly_report") return `SEO ${e.seo_score ?? "no data"}, GEO ${e.geo_score ?? "no data"}, clicks ${e.gsc_clicks ?? "no data"}, cited ${fmtMetric("citation_rate", e.citation_rate) ?? "no data"}, named ${fmtMetric("mention_rate", e.mention_rate) ?? "no data"}${e.ai_period ? ` (AI runs of ${periodText(e.ai_period)})` : ""}${e.changes_in_week ? `, ${e.changes_in_week} ${e.changes_in_week === 1 ? "change" : "changes"} that week` : ""}`;
  if (e.type === "change_applied" || e.type === "change_rolled_back") return `${FIELD_NAMES[e.field] || e.field || "field"} on ${e.url || "unknown page"}`;
  if (e.type === "ai_pass") return `Pass ${e.pass} of ${periodText(e.period)}: ${e.runs} runs on ${(e.engines || []).map((k) => ENGINE_NAMES[k] || k).join(", ")}`;
  if (e.type === "baseline_frozen") return `${periodText(e.period) || "Baseline"}, keyword set v${e.keyword_set_version ?? "?"}, prompt set v${e.prompt_set_version ?? "?"}`;
  if (e.type === "ruleset_changed") return `from ${e.from || "none"} to ${e.to || "none"}`;
  if (e.type === "score_method_changed") return `from ${e.from || "none"} to ${e.to || "none"}: scores before and after are not comparable`;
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
  // One line per run of weeks with the same score method: old-method and opt-2 scores are never joined (QA ENG-01).
  const segs = weeks.reduce((a, w) => { const m = scoreMethod(w); if (!a.length || a[a.length - 1].m !== m) a.push({ m, ws: [] }); a[a.length - 1].ws.push(w); return a; }, []);
  const lines = (k) => segs.map((sg) => sg.ws.filter((w) => typeof w[k] === "number").map((w) => `${x(w.at).toFixed(1)},${yv(w[k]).toFixed(1)}`).join(" "));
  return (
    <div className="rounded-xl p-3" style={{ background: "var(--dfs-bg-surface)", border: "1px solid var(--dfs-border)", boxShadow: "var(--dfs-shadow)", overflowX: "auto" }}>
      <svg viewBox={`0 0 ${W} ${Hh}`} width="100%" style={{ maxWidth: 1040, minWidth: 420, display: "block" }} role="img" aria-label="SEO and GEO scores by week with change markers">
        {[0, 50, 100].map((v) => <g key={v}><line x1={P} x2={W - P} y1={yv(v)} y2={yv(v)} stroke="#E5E7EB" /><text x={4} y={yv(v) + 4} fontSize="10" fill="#636A75">{v}</text></g>)}
        {marks.map((m, i) => <line key={i} x1={x(m.at)} x2={x(m.at)} y1={P - 8} y2={Hh - P} stroke={EVENT_COLORS[m.type]} strokeDasharray="3 3"><title>{`${EVENT_NAMES[m.type]} ${date(m.at)}: ${eventText(m)}`}</title></line>)}
        {lines("seo_score").map((pts, i) => <polyline key={`s${i}`} points={pts} fill="none" stroke="#1F2121" strokeWidth="2" />)}
        {lines("geo_score").map((pts, i) => <polyline key={`g${i}`} points={pts} fill="none" stroke={RUST} strokeWidth="2" />)}
        {weeks.map((w, i) => <g key={i}>{typeof w.seo_score === "number" && <circle cx={x(w.at)} cy={yv(w.seo_score)} r="2.5" fill="#1F2121"><title>{`Week of ${date(w.at)}: SEO ${w.seo_score}`}</title></circle>}
          {typeof w.geo_score === "number" && <circle cx={x(w.at)} cy={yv(w.geo_score)} r="2.5" fill={RUST}><title>{`Week of ${date(w.at)}: GEO ${w.geo_score}`}</title></circle>}</g>)}
        <text x={P} y={Hh - 8} fontSize="10" fill="#636A75">{date(weeks[0].at)}</text>
        <text x={W - P} y={Hh - 8} fontSize="10" fill="#636A75" textAnchor="end">{date(new Date(t1))}</text>
      </svg>
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}><span style={{ color: "var(--dfs-text)", fontWeight: 600 }}>SEO</span> and <span style={{ color: "var(--dfs-link)", fontWeight: 600 }}>GEO</span> score by week. Dashed lines: <span style={{ color: "var(--dfs-ok-fg)" }}>change applied</span>, <span style={{ color: "var(--dfs-bad-fg)" }}>change rolled back</span>.</div>
    </div>
  );
}

function TimelineList({ events }) {
  const [all, setAll] = useState(false);
  const list = [...events].sort((a, b) => new Date(b.at) - new Date(a.at));
  const shown = all ? list : list.slice(0, 25);
  return (
    <div className="dfs-card mt-2">
      <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {shown.map((e, i) => (
          <li key={i} className="flex gap-3" style={{ padding: "6px 0", borderTop: i ? "1px solid #F6F6F8" : "none", fontSize: 13 }}>
            <span style={{ width: 9, height: 9, borderRadius: 9, background: EVENT_COLORS[e.type] || "#D1D5DB", marginTop: 5, flex: "0 0 auto" }} />
            <span style={{ width: 96, flex: "0 0 auto", color: "var(--dfs-text-muted)" }}>{date(e.at)}</span>
            <span><b style={{ fontWeight: 600 }}>{EVENT_NAMES[e.type] || e.type}</b> <span style={{ color: "var(--dfs-text-2)", wordBreak: "break-word" }}>{eventText(e)}</span></span>
          </li>
        ))}
      </ol>
      {list.length > 25 && <button onClick={() => setAll(!all)} style={{ fontSize: 13, fontWeight: 600, color: "var(--dfs-link)", marginTop: 6 }}>{all ? "Show fewer" : `Show all ${list.length} events`}</button>}
    </div>
  );
}

const VERDICT_TONE = (v) => (v === "improved" ? "ok" : v === "worse" ? "bad" : v && v.startsWith("too early") ? "warn" : "idle");
function VerdictPart({ p, title }) {
  if (!p) return grey("not worked out");
  return (
    <div>
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{title}</div>
      {p.verdict ? <Pill tone={VERDICT_TONE(p.verdict)}>{p.verdict}</Pill> : grey("not available")}
      {p.reason_if_null ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>{p.reason_if_null}</div> : null}
      {(p.metrics || []).map((m) => (
        <div key={m.metric} style={{ fontSize: 12, color: "var(--dfs-text-2)", marginTop: 2 }}>
          {metricName(m.metric)}: {m.before == null || m.after == null ? grey(m.reason_if_null || "no value on one side")
            : <>{fmtMetric(m.metric, m.before)} to {fmtMetric(m.metric, m.after)}{m.direction ? <span style={{ color: m.direction === "better" ? "var(--dfs-ok-fg)" : m.direction === "worse" ? "var(--dfs-bad-fg)" : "var(--dfs-text-muted)" }}> ({m.direction === "flat" ? "within noise" : m.direction})</span> : null}{m.reason_if_null ? grey(` (${m.reason_if_null})`) : null}</>}
        </div>
      ))}
      {p.period_before && p.period_after ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>{periodText(p.period_before)} against {periodText(p.period_after)}</div> : null}
      {p.window_before?.length ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>{p.window_before.length} weeks before against {p.window_after?.length || 0} after{p.search_console_after ? `; Search Console from the 28 day window of the week of ${date(p.search_console_after)}` : ""}</div> : null}
    </div>
  );
}

function VerdictsTable({ items, note }) {
  if (!items?.length) return <Empty title="No changes to judge yet" why="A verdict appears for every change applied from WordPress. The search part needs 4 weekly reports after the change; the AI part needs one full month of AI runs after it." />;
  return (<>
    <Table head={["Change", "Search (4 weeks after)", "AI answers (month after)"]} rows={items.map((v) => (
      <tr key={v.change_id}>
        <td className={td} style={{ maxWidth: 300, wordBreak: "break-all" }}>
          <div style={{ wordBreak: "normal", fontWeight: 600 }}>{FIELD_NAMES[v.field] || v.field}</div>
          {v.url ? <a href={v.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text)" }}>{v.url}</a> : grey("unknown page")}
          <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", wordBreak: "normal" }}>Applied {date(v.applied_at)}{v.rolled_back_at ? `, rolled back ${date(v.rolled_back_at)}` : ""}</div>
        </td>
        <td className={td} style={{ minWidth: 220 }}><VerdictPart p={v.search} title="Search Console and rank checker" /></td>
        <td className={td} style={{ minWidth: 220 }}><VerdictPart p={v.ai} title="Cited and named by AI" /></td>
      </tr>
    ))} />
    <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)", marginTop: 6 }}>{note || items[0]?.note || "This is correlation, not proof that the change caused it."}</div>
    {items[0]?.method && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>{items[0].method}</div>}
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
    <div className="dfs-card mt-3">
      <div className="flex flex-wrap items-center gap-2">
        <div style={{ fontWeight: 700, fontSize: 16, color: "var(--dfs-text)" }}>{periodText(s.period) || monthLabel(s.month_start) || "Suggestion"}</div>
        <Pill tone={tone}>{label}</Pill>
        <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>updated {when(s.updated_at)}</span>
      </div>
      {s.reason && <div style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 4 }}>{s.reason}</div>}
      {s.notes?.length > 0 && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2 }}>Note: {s.notes.join("; ")}.</div>}
      {nothing ? <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 6 }}>Nothing to add or drop.</div> : (
        <div className="grid gap-3 mt-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--dfs-text-2)" }}>Keywords to add ({kws.length})</div>
            {!kws.length ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>none</div> : kws.map((k) => (
              <label key={k.keyword} className="flex gap-2 items-start" style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 3 }}>
                {open && canEdit ? <input type="checkbox" checked={!off.has(`k:${k.keyword}`)} onChange={() => toggle(`k:${k.keyword}`)} /> : null}
                <span>{k.keyword} <span style={{ color: "var(--dfs-text-muted)" }}>{k.impressions ?? 0} impr., {k.clicks ?? 0} clicks{k.position != null ? `, position ${round2(k.position)}` : ""}</span></span>
              </label>
            ))}
          </div>
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--dfs-text-2)" }}>Prompts to drop ({drops.length})</div>
            {!drops.length ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>none</div> : drops.map((p) => (
              <label key={p.prompt_id} className="flex gap-2 items-start" style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 3 }}>
                {open && canEdit ? <input type="checkbox" checked={!off.has(`p:${p.prompt_id}`)} onChange={() => toggle(`p:${p.prompt_id}`)} /> : null}
                <span>{p.code ? <span style={{ color: "var(--dfs-text-muted)" }}>{p.code} </span> : null}{p.prompt}<div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{p.reason}</div></span>
              </label>
            ))}
          </div>
        </div>
      )}
      {s.status === "accepted" && <div style={{ fontSize: 13, color: "var(--dfs-ok-fg)", marginTop: 6 }}>Accepted {s.accepted_by ? `by ${String(s.accepted_by).replace(/^app:/, "")} ` : ""}{date(s.accepted_at)}. The engine applies it at the start of a month, before that month's first AI run ({monthLabel(applyAt)} at the earliest), so each month's paid runs use one fixed prompt set.</div>}
      {s.status === "applied" && <div style={{ fontSize: 13, color: "var(--dfs-ok-fg)", marginTop: 6 }}>Applied {date(s.applied_at)}: {s.applied?.keywords_added?.length || 0} keywords added, {s.applied?.prompts_dropped?.length || 0} prompts dropped{s.applied?.prompt_set_version ? `, prompt set v${s.applied.prompt_set_version}` : ""}.{s.apply_notes?.length ? ` ${s.apply_notes.join("; ")}.` : ""}</div>}
      {s.status === "dismissed" && <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 6 }}>Dismissed {s.dismissed_by ? `by ${String(s.dismissed_by).replace(/^app:/, "")} ` : ""}{date(s.dismissed_at)}.</div>}
      {canEdit && (open || s.status === "accepted") && (
        <div className="flex gap-2 mt-3 flex-wrap items-center">
          {open && !nothing && <button disabled={working} onClick={() => decide("accept")} style={btn(true, "sm")}>{working ? "Saving..." : "Accept selected"}</button>}
          <button disabled={working} onClick={() => decide("dismiss")} style={btn(false, "sm")}>Dismiss</button>
          {open && <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Accepted items are applied at the start of next month, before its first AI run.{autoFeedback ? " Auto feedback is on, so this is applied then even without a decision." : ""}</span>}
        </div>
      )}
      {msg && <div style={{ fontSize: 13, color: "var(--dfs-text-2)", marginTop: 6 }}>{msg}</div>}
    </div>
  );
}

// Rankings per location (PDF-14): the shortlist's top 10 count for every location of the keyword set.
function RankingsByLocation({ w }) {
  const rk = w?.results?.rankings;
  if (!w || !rk) return <Empty title="No rankings in this report" why="Rankings are recorded with the weekly report once the shortlist exists." />;
  if (!Array.isArray(rk.by_location)) return <Empty title="Not recorded by location in this report" why="This weekly report was worked out before rankings were split by location. They appear from the next weekly report." />;
  if (!rk.by_location.length) return <Empty title="No locations yet" why={rk.note || "The keyword shortlist has no location yet."} />;
  return (<>
    <Table caption="Rankings by location" minWidth={560} head={["Location", "Keywords", "Measured", "In the Google top 10", "Sources", "Note"]} rows={rk.by_location.map((l) => (
      <tr key={l.location || "main"}>
        <td className={td} style={{ fontWeight: 600 }}>{l.location || "Main location"}{l.main ? <div className="dfs-caption">main location</div> : null}</td>
        <td className={td}>{l.total ?? 0}</td>
        <td className={td}>{l.measured ?? 0}{l.not_measured ? <div className="dfs-caption">{l.not_measured} not measured</div> : null}</td>
        <td className={td}>{l.measured ? <>{l.top10} of {l.measured} <span style={{ color: "var(--dfs-text-muted)" }}>({pctText(l.top10_share) || "no data"})</span></> : grey("not measured")}</td>
        <td className={td} style={{ fontSize: 12 }}>Rank checker {l.sources?.rank_checker ?? 0}{l.main ? `, Search Console ${l.sources?.gsc ?? 0}` : ""}</td>
        <td className={td} style={{ fontSize: 12, color: "var(--dfs-text-muted)", maxWidth: 280 }}>{l.note || ""}</td>
      </tr>
    ))} />
    <div className="dfs-caption" style={{ marginTop: 4 }}>Rankings are a result, never part of a score. Search Console is site wide, so only the main location can use its positions; other locations count rank checker results only.</div>
  </>);
}

// AI report CSV uploads used by the weekly report (PDF-18, results.ai_search_reports): Search Console generative AI
// report and Bing AI Performance, with the upload date. Results only, never part of a score.
const AI_FEATURES = { ai_overview: "AI Overviews", ai_mode: "AI Mode" };
function AiSearchReports({ w }) {
  const r = w?.results?.ai_search_reports;
  if (!w) return <Empty title="No weekly report yet" why="AI report uploads are read with the weekly report." />;
  if (r === undefined) return <Empty title="Not recorded in this report" why="This weekly report was worked out before AI report uploads were read. They appear from the next weekly report. Upload them in Setup, Bing Webmaster Tools, Details." />;
  const num = (v) => (v == null ? "not in file" : Number(v).toLocaleString());
  const rows = [["google_ai", "Search Console generative AI report"], ["bing_ai", "Bing AI Performance"]];
  return (<>
    <Table caption="AI report uploads" minWidth={560} head={["Report", "Uploaded", "Totals", "Rows"]} rows={rows.map(([k, label]) => {
      const x = r?.[k];
      return (
        <tr key={k}>
          <td className={td} style={{ fontWeight: 600 }}>{label}</td>
          <td className={td}>{x?.uploaded_at ? date(x.uploaded_at) : grey("not used")}</td>
          <td className={td} style={{ fontSize: 13 }}>{!x ? grey("no recent upload") : k === "google_ai"
            ? <>{num(x.totals?.impressions)} impressions, {num(x.totals?.clicks)} clicks{x.by_feature ? <div className="dfs-caption">{Object.entries(x.by_feature).map(([f, v]) => `${AI_FEATURES[f] || f}: ${num(v?.impressions)} impressions, ${num(v?.clicks)} clicks`).join("; ")}</div> : null}</>
            : <>{num(x.totals?.citations)} citations{x.totals?.impressions != null ? `, ${num(x.totals.impressions)} impressions` : ""}{x.totals?.clicks != null ? `, ${num(x.totals.clicks)} clicks` : ""}</>}</td>
          <td className={td}>{x ? (x.rows_count ?? grey("not recorded")) : ""}{x?.kind ? <div className="dfs-caption">{x.kind}</div> : null}</td>
        </tr>
      );
    })} />
    {r?.note ? <div className="dfs-caption" style={{ marginTop: 4 }}>{r.note}</div> : null}
  </>);
}

// Auto feedback (PDF-05): admin switch for applying last month's shortlist suggestion at the start of the month
// even without a decision (ve_site_settings.auto_feedback, read by the engine's measure_feedback).
function AutoFeedbackToggle({ on, siteId, act, reload }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const flip = async () => {
    const next = !on;
    if (!window.confirm(next ? "Switch auto feedback on? Each month's shortlist suggestion is then applied at the start of the next month even if nobody accepts it." : "Switch auto feedback off? Suggestions then wait for a decision.")) return;
    setBusy(true); setErr("");
    try { await act({ action: "feedback_auto", site_id: siteId, on: next }); reload(); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-3 flex-wrap" style={{ marginTop: 8 }}>
      <button type="button" role="switch" aria-checked={!!on} onClick={flip} disabled={busy} style={btn(!on, "sm")}>{busy ? "Saving..." : on ? "Switch auto feedback off" : "Switch auto feedback on"}</button>
      <span className="dfs-caption">Admin only. Auto feedback is {on ? "on" : "off"} for this website. The change is written to the activity log.</span>
      {err && <span role="alert" style={{ fontSize: 13, color: "var(--dfs-bad-fg)" }}>{err}</span>}
    </div>
  );
}

// 05 Measure: trend (chart + week by week), what changed, CTR by position, per target, timeline, verdicts, suggestions.
const hasSuggestion = (d) => !!d.measure?.stage07?.suggestions?.some((x) => x.status === "suggested" && ((x.add_keywords || []).length || (x.drop_prompts || []).length));
function MeasureTab({ d, siteId, act, reload, isAdmin }) {
  const m = d.measure?.stage07 || null;
  const canEdit = d.key_state === "active";
  return (
    <div>
      {m?.note && <div className="mb-3"><Empty title="Comparisons not recorded yet" why={m.note} /></div>}
      {m?.measure_errors?.length > 0 && <Notice tone="bad" icon={AlertTriangle} className="mb-3">Some comparisons failed this week and are missing: {m.measure_errors.join(", ")}.</Notice>}

      <H id="measure-trend">Trend</H>
      {m?.timeline?.length ? <div className="mb-3"><TimelineChart events={m.timeline} /></div> : null}
      <WeeklyTable weeks={d.measure.weeks} note={d.measure.note} />

      {!m ? <div className="mt-4"><Empty title="No measurements yet" why={d.measure?.note || "No weekly report yet."} /></div> : <>
        <H id="measure-changed">What changed{m.week_start ? `, week of ${date(m.week_start)}` : ""}</H>
        {m.deltas ? <DeltasTable deltas={m.deltas} /> : <Empty title="No deltas yet" why={m.note || "Deltas are worked out with the weekly report."} />}

        <H id="measure-ctr">CTR by position bucket</H>
        {m.ctr_buckets ? <CtrBuckets cb={m.ctr_buckets} /> : <Empty title="No CTR comparison yet" why="It needs Search Console data on both sides." />}

        <H id="measure-target">Per target</H>
        <TargetMetricsTable rows={m.target_metrics} note={m.target_metrics_note} />

        <H id="measure-locations">Rankings by location</H>
        <RankingsByLocation w={d.measure.weeks[0] || null} />

        <H id="measure-aireports">AI report uploads</H>
        <AiSearchReports w={d.measure.weeks[0] || null} />

        <H id="measure-timeline">Timeline</H>
        {m.timeline?.length ? <TimelineList events={m.timeline} /> : <Empty title="No timeline yet" why="Weekly reports, AI passes, applied changes and baselines appear here as they happen." />}

        <H id="measure-verdicts">Did the changes work?</H>
        <VerdictsTable items={m.change_verdicts} note={m.verdict_note} />

        <H id="measure-suggestions">Shortlist suggestions</H>
        <div className="dfs-muted dfs-prose">From a full month of AI runs (prompts no engine answered with a brand or source) and Search Console (queries with real impressions not in the keyword set). Nothing changes until you accept. Auto feedback is {m.auto_feedback ? "on: suggestions are applied at the start of next month even without a decision" : "off"}.</div>
        {isAdmin && <AutoFeedbackToggle on={!!m.auto_feedback} siteId={siteId} act={act} reload={reload} />}
        {!m.suggestions?.length ? <div className="mt-2"><Empty title="No suggestions yet" why="They are written with the weekly report." /></div>
          : m.suggestions.map((s) => <SuggestionCard key={s.id} s={s} siteId={siteId} act={act} reload={reload} canEdit={canEdit} applyAt={m.suggestions_apply_at} autoFeedback={m.auto_feedback} />)}
      </>}
    </div>
  );
}

const MATCH_LABELS = { gsc_page: "Search Console page for this query", ranked_url: "Page Google ranks (DataForSEO)", source_query: "Target of the source keyword", slug_title_match: "Slug, title or H1 match", wp_inventory: "WordPress page list (not in the latest crawl)", hand_set: "Set by hand", none: "No matching page" };
const FIELD_LABELS = { slug: "URL", title: "title", h1: "H1", wp_title: "WordPress title" };
const BASELINE_STATUS = { frozen: ["ok", "Frozen"], incomplete: ["warn", "Incomplete"], provisional: ["idle", "Provisional"] };

// 03 Target: the baseline the engine stored on one target (target.py target_baselines). Empty values show why.
function TargetBaselineCell({ x }) {
  const b = x.baseline;
  if (!b) return <span style={{ color: "var(--dfs-text-muted)" }}>Not taken yet</span>;
  const [tone, word] = BASELINE_STATUS[b.status] || ["idle", b.status];
  const why = (k) => <span style={{ color: "var(--dfs-text-muted)" }}>{b.reasons?.[k] || "not available"}</span>;
  const muted = { fontSize: 12, color: "var(--dfs-text-muted)" };
  return (
    <div style={{ fontSize: 13, minWidth: 180 }}>
      <Pill tone={tone}>{word}{b.period ? `, ${monthLabel(b.period) || b.period}` : ""}</Pill>
      {x.kind === "keyword" && <div style={{ marginTop: 4 }}>Rank: {b.rank != null ? <b>#{b.rank}</b> : why("rank")}{b.rank != null && b.rank_source ? <span style={muted}> ({b.rank_source === "rank_checker" ? "rank checker" : b.rank_source === "gsc" ? "Search Console" : "DataForSEO"})</span> : null}</div>}
      <div>CTR: {b.gsc_ctr != null ? <><b>{pct(b.gsc_ctr)}</b><span style={muted}> at position {b.gsc_position != null ? Number(b.gsc_position).toFixed(1) : "unknown"}{b.gsc_scope === "page" ? ", page" : ""}</span></> : why("gsc")}</div>
      <div>Cited: {b.citations ? <b>{b.citations.cited_label}</b> : why("ai")}{b.mentions ? <>, named: <b>{b.mentions.mentioned_label}</b></> : null}</div>
    </div>
  );
}
const CANNIBAL_LABELS = { gsc_pages: "Search Console shows Google splitting clicks between these pages", crawl_title_h1: "These pages all target this keyword in their title or H1" };
const rankKey = (k, loc) => `${String(k || "").trim().toLowerCase()}|${loc || ""}`;

function RankCell({ r, fallback }) {
  if (r && !r.error) {
    return (<div>{r.rank != null ? <b>#{r.rank}</b> : <span style={{ color: "var(--dfs-text-muted)" }}>Not in the pages checked</span>}
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Itzfizz rank checker, {when(r.checked_at)}</div></div>);
  }
  if (r?.last_ok) {
    return (<div>{r.last_ok.rank != null ? <b>#{r.last_ok.rank}</b> : <span style={{ color: "var(--dfs-text-muted)" }}>Not in the pages checked</span>}
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Itzfizz rank checker, {when(r.last_ok.checked_at)}. Latest check failed: {r.error}</div></div>);
  }
  if (fallback?.rank != null && fallback.rank_source && fallback.rank_source !== "rank_checker") {
    return (<div><b>#{fallback.rank}</b><div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{fallback.rank_source === "gsc" ? "Search Console average position" : "DataForSEO"}, from the baseline</div></div>);
  }
  return <span style={{ color: "var(--dfs-text-muted)" }}>{r?.error ? `No rank: ${r.error}` : "Not checked yet"}</span>;
}

function BaselineCard({ b, note }) {
  if (!b) return <Empty title="No baseline yet" why={note || "The baseline is frozen from the first full month of AI answer checks (3 runs per prompt per engine) for the current keyword and prompt sets."} />;
  const bMonth = b.month_start || b.period ? monthLabel(b.month_start || b.period) : null;
  const engines = Array.from(new Set([...(b.engines_expected || []), ...Object.keys(b.per_engine || {})]));
  return (
    <div className="rounded-xl p-4" style={{ background: "var(--dfs-bg-surface)", boxShadow: "var(--dfs-shadow)", border: `1px solid ${b.complete ? "var(--dfs-border)" : "#FDE68A"}` }}>
      <div className="flex flex-wrap items-center gap-2">
        <div style={{ fontWeight: 700, fontSize: 16, color: "var(--dfs-text)" }}>Baseline{bMonth ? `, ${bMonth}` : b.week_start ? `, week of ${date(b.week_start)}` : ""}</div>
        <Pill tone={b.complete ? "ok" : "warn"}>{b.complete ? "Frozen" : "Incomplete"}</Pill>
        {!b.is_current && <Pill tone="idle">Older set version</Pill>}
      </div>
      <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 4 }}>
        Taken {when(b.created_at)}. Keyword set v{b.keyword_set_version ?? "?"}, prompt set v{b.prompt_set_version ?? "?"}, {b.prompts_tracked} {b.prompts_tracked === 1 ? "prompt" : "prompts"}, {b.per_keyword.length} {b.per_keyword.length === 1 ? "keyword" : "keywords"}.
        {b.complete ? " It never changes; later results are measured against it." : bMonth ? " It is retaken until a month has all 3 runs for every prompt and engine, then frozen." : " It is retaken until complete, then frozen."}
      </div>
      {!b.complete && b.missing.length > 0 && (
        <div style={{ fontSize: 13, color: "var(--dfs-warn-fg)", marginTop: 6 }}>Not complete yet: {b.missing.join("; ")}.</div>
      )}
      {b.notes.length > 0 && <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 4 }}>Note: {b.notes.join("; ")}.</div>}
      <div className="mt-3">
        {engines.length ? <Table head={["Engine", "Answered", "Citation rate", "Mention rate"]} rows={engines.map((k) => {
          const e = b.per_engine[k];
          return (<tr key={k}><td className={td}>{ENGINE_NAMES[k] || k}</td>
            <td className={td}>{e ? `${e.answered} of ${e.runs}` : <span style={{ color: "var(--dfs-text-muted)" }}>{bMonth ? "no runs that month" : "no runs that week"}</span>}</td>
            <td className={td}>{e?.citation_rate != null ? `${pct(e.citation_rate)} (${e.cited})` : <span style={{ color: "var(--dfs-text-muted)" }}>not available</span>}</td>
            <td className={td}>{e?.mention_rate != null ? `${pct(e.mention_rate)} (${e.mentioned})` : <span style={{ color: "var(--dfs-text-muted)" }}>not available</span>}</td></tr>);
        })} /> : <div style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>{bMonth ? "No AI answer runs in the baseline month." : "No AI answer runs in the baseline week."}</div>}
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
  const counts = { create: 0, optimise: 0, cannibal: 0, changed: 0 };
  for (const x of t.map || []) { counts[x.action === "create" ? "create" : "optimise"] += 1; if (x.cannibal?.urls?.length) counts.cannibal += 1; if (x.change === "changed") counts.changed += 1; }
  return (
    <div>
      <H id="target-baseline">Baseline</H>
      <BaselineCard b={t.baseline} note={t.baseline_note} />
      <EngineBaseline d={d} />

      <H id="target-pages">Target pages{t.map?.length ? ` (${t.map.length})` : ""}</H>
      {!t.map?.length ? <Empty title="No targets yet" why={t.map_note || "No targets were set in the last run."} /> : (<>
        <div className="flex flex-wrap items-center gap-3" style={{ marginBottom: 8 }}>
          <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", flex: "1 1 300px" }}>
            {t.map_run?.map_version ? `Map v${t.map_run.map_version}. ` : ""}Set {t.map_run?.created_at ? `${when(t.map_run.created_at)} ` : ""}for keyword set{t.map_run?.keyword_set_version != null ? ` v${t.map_run.keyword_set_version}` : ""} and prompt set{t.map_run?.prompt_set_version != null ? ` v${t.map_run.prompt_set_version}` : ""}: {counts.optimise} to optimise, {counts.create} need a new page{counts.cannibal ? `, ${counts.cannibal} with competing pages` : ""}{counts.changed ? `, ${counts.changed} changed since the last map` : ""}.
          </div>
          <select value={kind} onChange={(e) => setKind(e.target.value)} style={inputStyle} aria-label="Which targets">
            <option value="all">Keywords and prompts</option><option value="keyword">Keywords only</option><option value="prompt">Prompts only</option>
          </select>
        </div>
        <Table head={["Keyword or prompt", "Location", "Rank", "Target page", "Action", "Matched by", "Baseline", "Competing pages"]} rows={rows.map((x) => (
          <tr key={x.id}>
            <td className={td} style={{ maxWidth: 340 }}>
              <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", textTransform: "uppercase", letterSpacing: 0.3 }}>{x.kind === "prompt" ? "Prompt" : "Keyword"}</div>
              {x.text || x.key}
              {x.kind === "prompt" && x.source_query && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Based on: {x.source_query}</div>}
            </td>
            <td className={td}>{x.location || <span style={{ color: "var(--dfs-text-muted)" }}>not set</span>}</td>
            <td className={td}>{x.kind === "keyword" ? <RankCell r={rankFor(x)} fallback={baseKw.get(rankKey(x.key, x.location))} /> : <span style={{ color: "var(--dfs-text-muted)" }}>not ranked (prompt)</span>}</td>
            <td className={td} style={{ maxWidth: 300, wordBreak: "break-all" }}>
              {x.target_url ? (<>
                <a href={x.target_url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text)" }}>{x.target_url}</a>
                {x.page?.title && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", wordBreak: "normal" }}>{x.page.title}</div>}
                {x.page?.source === "wordpress" && <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)", wordBreak: "normal" }}>Found in the WordPress page list; the latest crawl did not reach it.</div>}
              </>) : (<>
                <span style={{ color: "var(--dfs-warn-fg)" }}>No page yet: create one</span>
                {x.proposed && <div style={{ fontSize: 12, color: "var(--dfs-text-2)", wordBreak: "normal", marginTop: 4 }}>
                  Proposed {x.proposed.type === "page" ? "page" : x.proposed.type}: <b>{x.proposed.path}</b>, titled &ldquo;{x.proposed.title}&rdquo;.
                  <div style={{ color: "var(--dfs-text-muted)" }}>{x.proposed.type_basis}.{x.proposed.notes?.length > 1 ? ` ${x.proposed.notes.slice(1).join("; ")}.` : ""}</div>
                </div>}
              </>)}
              {x.change === "changed" && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", wordBreak: "normal" }}>Changed since map v{x.changed_from?.map_version ?? "?"}: was {x.changed_from?.target_url || "no page"}.</div>}
              {x.change === "new" && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>New in this map.</div>}
            </td>
            <td className={td}><Pill tone={x.action === "create" ? "warn" : "ok"}>{x.action === "create" ? "Create" : "Optimise"}</Pill></td>
            <td className={td} style={{ fontSize: 13, maxWidth: 260 }}>
              {MATCH_LABELS[x.match?.method] || x.match?.method || "unknown"}
              {(x.match?.method === "slug_title_match" || x.match?.via === "slug_title_match") && x.match?.score != null && <span style={{ color: "var(--dfs-text-muted)" }}> ({pct(x.match.score)} of words)</span>}
              {x.match?.evidence?.matched_words?.length > 0 && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Page has: {x.match.evidence.matched_words.join(", ")}{x.match.evidence.fields?.length ? ` (in the ${x.match.evidence.fields.map((f) => FIELD_LABELS[f] || f).join(", ")})` : ""}</div>}
              {x.match?.evidence?.search_console && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Search Console: {x.match.evidence.search_console.impressions ?? 0} impressions, position {x.match.evidence.search_console.position != null ? Number(x.match.evidence.search_console.position).toFixed(1) : "unknown"}</div>}
              {x.match?.evidence?.dataforseo?.position != null && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>DataForSEO position {x.match.evidence.dataforseo.position}</div>}
              {x.action === "create" && x.match?.notes?.length > 0 && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Why no page matched: {x.match.notes.join("; ")}.</div>}
              {x.action !== "create" && x.match?.notes?.length > 0 && x.page?.source !== "wordpress" && <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)" }}>Note: {x.match.notes.join("; ")}.</div>}
            </td>
            <td className={td}><TargetBaselineCell x={x} /></td>
            <td className={td} style={{ fontSize: 13, maxWidth: 320, wordBreak: "break-all" }}>
              {x.cannibal?.urls?.length ? (<div>
                <Pill tone="bad">{x.cannibal.urls.length} pages compete</Pill>
                <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", margin: "4px 0", wordBreak: "normal" }}>{CANNIBAL_LABELS[x.cannibal.method] || x.cannibal.method}</div>
                {x.cannibal.urls.map((u) => <div key={u}><a href={u} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text)" }}>{u}</a></div>)}
              </div>) : <span style={{ color: "var(--dfs-text-muted)" }}>none found</span>}
            </td>
          </tr>
        ))} />
      </>)}

      {(t.ranks?.length > 0 || t.ranks_note) && (<>
        <H id="target-ranks">Rank checker</H>
        {!t.ranks?.length ? <Empty title="No rank checks yet" why={t.ranks_note} /> : (
          <Table head={["Keyword", "Location", "Rank", "Ranking page"]} rows={t.ranks.map((r) => (
            <tr key={rankKey(r.keyword, r.location)}>
              <td className={td}>{r.keyword}</td><td className={td}>{r.location || ""}</td>
              <td className={td}><RankCell r={r} /></td>
              <td className={td} style={{ wordBreak: "break-all" }}>{(r.error ? r.last_ok?.url : r.url) ? <a href={r.error ? r.last_ok.url : r.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text)" }}>{r.error ? r.last_ok.url : r.url}</a> : ""}</td>
            </tr>
          ))} />
        )}
      </>)}
    </div>
  );
}

// Job status line of the analysis (also shown on Overview). Same text as before.
function JobLine({ job }) {
  return (
    <div style={{ fontSize: 14, color: "var(--dfs-text-2)" }}>
      {!job && <span>No analysis has run yet. The engine picks up new sites within a few minutes.</span>}
      {job?.status === "queued" && <span><Pill tone="run" dot>Queued</Pill> Waiting for the engine, {when(job.created_at)}.</span>}
      {job?.status === "running" && <span><Pill tone="run" dot>Running</Pill> {STEP_LABEL[job.progress?.step] || "Working"}{job.progress?.detail ? `: ${job.progress.detail}` : ""}. This page updates by itself.</span>}
      {job?.status === "done" && <span><Pill tone="ok" dot>Done</Pill> {when(job.finished_at)}: {job.result?.pages ?? 0} pages checked, {job.result?.findings ?? 0} issues found, {job.result?.new_recommendations ?? 0} new recommendations{job.result?.resolved ? `, ${job.result.resolved} fixed since last time` : ""}.</span>}
      {job?.status === "failed" && <span><Pill tone="bad" dot>Failed</Pill> {job.error}</span>}
      {(job?.result?.notes || []).map((n, i) => <div key={i} style={{ fontSize: 13, color: "var(--dfs-warn-fg)", marginTop: 4 }}>{n}</div>)}
      {job?.result?.dataforseo?.error && <div style={{ fontSize: 13, color: "var(--dfs-warn-fg)", marginTop: 4 }}>{job.result.dataforseo.error}</div>}
      {job?.result?.dataforseo?.cached && <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginTop: 4 }}>Keyword data reused from this month's pull{job.result.dataforseo.fetched_at ? ` of ${date(job.result.dataforseo.fetched_at)}` : ""}; no new DataForSEO call. It refreshes on the 1st.</div>}
    </div>
  );
}

function RunAnalysisCard({ d, busy, onRun, canRun }) {
  const [country, setCountry] = useState("");
  const job = d.engine?.job;
  const running = job && ["queued", "running"].includes(job.status);
  // For a client a new analysis is a data refresh: held by the refresh allowance the admin set (checked on the server too).
  const held = d.refresh && d.refresh.allowance === undefined && !d.refresh.can_refresh && !running; // client view only
  return (
    <Card>
      <div className="flex flex-wrap items-start gap-4 justify-between">
        <div className="flex items-start gap-3 min-w-0" style={{ flex: "1 1 320px" }}>
          <IconChip icon={ListChecks} />
          <div className="min-w-0">
            <h4 className="dfs-title" style={{ margin: 0 }}>Full site analysis</h4>
            <div className="dfs-muted dfs-prose" style={{ marginTop: 4 }}>Crawls every page from your sitemap, checks every page against fixed rules and turns what it finds into recommendations. It runs on its own when a site connects and then every week. Paid data (DataForSEO keywords, AI answer checks, written summaries and suggested text) is fetched once a month and reused until the 1st, so running it again this month adds no paid calls unless you pick another country.</div>
          </div>
        </div>
        {canRun && (
          <div className="flex items-end gap-2 flex-wrap">
            <label style={fieldLabel}>Target country
              <select value={country} onChange={(e) => setCountry(e.target.value)} aria-label="Target country for keyword data" style={inputStyle}>
                <option value="">Country from WordPress settings</option>
                {(d.engine?.countries || []).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <button onClick={() => onRun(country)} disabled={busy || running || held} style={btn(true)}>{running ? "Analysis running" : busy ? "Starting..." : "Run analysis now"}</button>
          </div>
        )}
        {canRun && held && d.refresh.blocked_reason && <div className="dfs-caption" style={{ flexBasis: "100%", textAlign: "right" }}>{d.refresh.blocked_reason}</div>}
      </div>
      <div className="mt-4" style={{ borderTop: "1px solid var(--dfs-border)", paddingTop: 12 }}><JobLine job={job} /></div>
    </Card>
  );
}

// 01 Analyze: run analysis, crawl findings, Search Console and GA4, index, sitemaps, ranked keywords, visitor behaviour, pages.
function AnalysisTab({ d, busy, onRun, canRun, onGo, onSetup, pages }) {
  const a = d.analyze;
  const kw = a.keywords;
  return (
    <div className="flex flex-col gap-2">
      <div>
        <H id="analyze-run">Run analysis</H>
        <RunAnalysisCard d={d} busy={busy} onRun={onRun} canRun={canRun} />
      </div>

      <div>
        <H id="analyze-crawl">What the crawl found</H>
        {!a.crawl ? <Empty title="No crawl yet" why={d.sources.crawl.note} /> : a.crawl.status !== "ok" ? <Empty title="The crawl could not run" why={a.crawl.error} /> : (
          <>
            <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginBottom: 8 }}>
              {a.crawl.pages} pages read, {a.crawl.failed} failed, {a.crawl.discovery?.sitemaps ?? 0} sitemap file(s), {when(a.crawl.created_at)}. Rules {a.crawl.ruleset_version}.
              {" "}<button onClick={() => onGo("recommend")} className="dfs-link">See the recommendations</button>
            </div>
            {a.crawl.summary.length
              ? <Table head={["Priority", "Area", "Issue", "Pages", "Examples"]} rows={a.crawl.summary.map((r) => (
                  <tr key={r.rule_id}>
                    <td className={td}><PriorityBadge p={r.priority} /></td>
                    <td className={td}>{r.family}</td>
                    <td className={td}>{r.problem}</td>
                    <td className={td} style={{ textAlign: "right" }}>{r.count}</td>
                    <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{r.urls.slice(0, 3).map((u) => <div key={u}><a href={u} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text-2)" }}>{u}</a></div>)}</td>
                  </tr>
                ))} />
              : <Empty title="No issues found" why="Every page passed the checks in this ruleset." />}
          </>
        )}
      </div>

      <div>
        <H id="analyze-scoremap">Checks behind the scores</H>
        <ScoreMap w={d.measure?.weeks?.[0] || null} />
      </div>

      <div>
        <H id="analyze-aibots">AI crawlers in robots.txt</H>
        <AiCrawlers w={d.measure?.weeks?.[0] || null} />
      </div>

      <div>
        <H id="analyze-google">Search Console and GA4</H>
        <GoogleData d={d} onSetup={onSetup} />
      </div>

      {(a.index_status?.length > 0 || a.index_summary) && (
        <div>
          <H id="analyze-index">Google index status</H>
          {a.index_summary && <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginBottom: 8 }}>
            Search Console URL Inspection: {a.index_summary.inspected} of {a.index_summary.candidates} pages checked, {a.index_summary.indexed} indexed, {a.index_summary.not_indexed} not indexed{a.index_summary.failed ? `, ${a.index_summary.failed} could not be checked (${a.index_summary.error})` : ""}.
          </div>}
          {a.index_status?.length > 0 && <Table head={["Page", "Google says", "Last crawled", "Sitemap"]} rows={[...a.index_status].sort((x, y) => (x.verdict === "PASS") - (y.verdict === "PASS")).map((r) => (
            <tr key={r.url}>
              <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}><a href={r.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text-2)" }}>{r.url}</a></td>
              <td className={td}>{r.verdict === "PASS" ? <Pill tone="ok">{r.coverage || "Indexed"}</Pill> : <Pill tone="bad">{r.coverage || "Not indexed"}</Pill>}</td>
              <td className={td}>{r.last_crawl ? date(r.last_crawl) : <span style={{ color: "var(--dfs-text-muted)" }}>never</span>}</td>
              <td className={td}>{r.in_sitemap ? "yes" : "no"}</td>
            </tr>
          ))} />}
        </div>
      )}

      {a.sitemaps && (
        <div>
          <H id="analyze-sitemaps">Sitemaps in Google Search Console</H>
          <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginBottom: 8 }}>From the Search Console sitemaps list, {when(a.sitemaps.created_at)}. Google no longer fills the indexed count for most sitemaps, so use the index status above for page level truth.</div>
          {a.sitemaps.error ? <Empty title="The sitemaps list could not be read" why={a.sitemaps.error} />
            : !a.sitemaps.items.length ? <Empty title="No sitemaps in Search Console" why="Search Console has no sitemap submitted for this property." />
            : <Table head={["Sitemap", "Status", "Last submitted", "Last read by Google", "Submitted", "Indexed"]} rows={a.sitemaps.items.map((m) => (
              <tr key={m.path}>
                <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{m.path}{m.is_index ? <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Sitemap index</div> : null}</td>
                <td className={td}>{m.errors ? <Pill tone="bad">{m.errors} error{m.errors === 1 ? "" : "s"}</Pill> : m.warnings ? <Pill tone="warn">{m.warnings} warning{m.warnings === 1 ? "" : "s"}</Pill> : m.is_pending ? <Pill tone="idle">Pending</Pill> : <Pill tone="ok">No errors</Pill>}
                  {m.errors && m.warnings ? <div style={{ fontSize: 12, color: "var(--dfs-warn-fg)", marginTop: 2 }}>{m.warnings} warning{m.warnings === 1 ? "" : "s"}</div> : null}</td>
                <td className={td}>{m.last_submitted ? date(m.last_submitted) : <span style={{ color: "var(--dfs-text-muted)" }}>not shown</span>}</td>
                <td className={td}>{m.last_downloaded ? date(m.last_downloaded) : <span style={{ color: "var(--dfs-text-muted)" }}>never</span>}</td>
                <td className={td} style={{ fontSize: 12 }}>{m.contents.length ? m.contents.map((c) => <div key={c.type}>{c.type}: {c.submitted ?? "not shown"}</div>) : <span style={{ color: "var(--dfs-text-muted)" }}>not shown</span>}</td>
                <td className={td} style={{ fontSize: 12 }}>{m.contents.some((c) => c.indexed != null) ? m.contents.map((c) => <div key={c.type}>{c.type}: {c.indexed ?? "not shown"}</div>) : <span style={{ color: "var(--dfs-text-muted)" }}>not shown</span>}</td>
              </tr>))} />}
        </div>
      )}

      <div>
        <H id="analyze-keywords">Keywords you rank for</H>
        {!kw ? <Empty title="No keyword data yet" why={a.keywords_note} /> : (
          <>
            <div style={{ fontSize: 13, color: "var(--dfs-text-muted)", marginBottom: 8 }}>Google, {kw.location_name}{kw.location_source ? ` (${kw.location_source})` : ""}, from DataForSEO, pulled {when(kw.created_at)} (monthly). {paidLine(kw.paid)} {kw.total_count != null ? `${kw.total_count} keywords in total, top ${kw.items.length} by volume shown.` : ""}</div>
            {kw.items.length ? <Table head={["Keyword", "Volume", "Difficulty", "Intent", "Position", "Page"]} rows={kw.items.map((k, i) => (
              <tr key={i}>
                <td className={td}>{k.keyword}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.volume ?? ""}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.difficulty ?? ""}</td>
                <td className={td}>{k.intent || ""}</td>
                <td className={td} style={{ textAlign: "right" }}>{k.position ?? ""}</td>
                <td className={td} style={{ fontSize: 12, wordBreak: "break-all" }}>{k.url ? <a href={k.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--dfs-text-2)" }}>{k.url}</a> : ""}</td>
              </tr>
            ))} /> : <Empty title="No ranked keywords" why={`DataForSEO has no Google rankings for this site in ${kw.location_name} yet. That is common for new or small sites.`} />}
          </>
        )}
      </div>

      <div>
        <H id="analyze-clarity">Visitor behaviour</H>
        <ClarityData d={d} onSetup={onSetup} />
      </div>

      {pages ? <div>
        <H id="analyze-pages">Pages</H>
        {pages}
      </div> : null}
    </div>
  );
}

/* ---------------- Business profile (versioned; feeds locations, brand names, services, competitors) ---------------- */
const splitList = (s) => String(s || "").split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
const Field = ({ label, hint, children }) => (
  <label className="block mt-3">
    <div style={{ fontSize: 13, fontWeight: 600, color: "var(--dfs-text)", marginBottom: 4 }}>{label}</div>
    {hint && <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginBottom: 6 }}>{hint}</div>}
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
  if (loadErr) return <Empty title="The business profile could not be loaded" why={loadErr} />;
  if (!p) return <Loading what="the business profile"><Card style={{ maxWidth: 820 }}><div className="flex flex-col gap-3"><Skeleton w="40%" h={18} /><Skeleton w="90%" /><Skeleton w="100%" h={36} r={10} /><Skeleton w="100%" h={36} r={10} /><Skeleton w="60%" h={36} r={10} /></div></Card></Loading>;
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
  const ta = { ...inputStyle, width: "100%", minHeight: 84, fontFamily: "inherit" };
  const inp = { ...inputStyle, width: "100%" };
  const src = (k) => (p.draft && p.sources[k] ? <span style={{ color: "var(--dfs-warn-fg)" }}> Filled from: {p.sources[k]}. Check it.</span> : null);
  return (
    <form onSubmit={save} className="dfs-card" style={{ maxWidth: 820, padding: 0 }}>
      <div style={{ padding: 20 }}>
      <div className="flex items-center gap-3"><IconChip icon={Sparkles} /><h4 className="dfs-title" style={{ margin: 0 }}>Business profile</h4>{p.draft ? <Pill tone="warn">Draft, not saved</Pill> : p.version != null ? <Pill tone="idle">Version {p.version}</Pill> : null}</div>
      <div className="dfs-muted dfs-prose" style={{ marginTop: 8 }}>
        {p.draft
          ? "Not saved yet. Fields below come only from what the site itself shows; empty fields were not found. Check them and save."
          : `${p.version != null ? `Version ${p.version}. ` : ""}Every save keeps the old version.`}{" "}
        DoctorFizz uses this for the target country and cities, the language, which names count as your brand in AI answers and Search Console, the services behind the prompts, and the competitors to track.
      </div>

      <fieldset style={{ border: 0, padding: 0, margin: "20px 0 0", minWidth: 0 }}><legend className="dfs-h3" style={{ margin: "0 0 4px" }}>Where you sell</legend>
      {p.locations.map((l, i) => (
        <div key={i} className="flex gap-2 flex-wrap items-center mt-2">
          <select value={l.country} onChange={(e) => setRow("locations", i, "country", e.target.value)} aria-label={`Target country ${i + 1}`} style={{ ...inputStyle, padding: "8px 10px" }}>
            <option value="">Choose a country</option>
            {[...new Set([...countries, l.country].filter(Boolean))].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input value={l.cities} onChange={(e) => setRow("locations", i, "cities", e.target.value)} placeholder="Cities or regions, separated by commas (optional)" aria-label={`Cities for ${l.country || "this country"}`} style={{ ...inputStyle, flex: 1, minWidth: 220 }} />
          {i === 0 ? <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>main market</span>
            : <button type="button" onClick={() => delRow("locations", i)} style={ghostBtn(true)} aria-label={`Remove row ${i + 1}`}><Trash2 size={14} aria-hidden="true" />Remove</button>}
        </div>
      ))}
      {p.locations.length < 10 && <button type="button" className="mt-2" onClick={() => addRow("locations", { country: "", cities: "" })} style={btn(false)}><Plus size={14} aria-hidden="true" />Add a country</button>}
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 4 }}>{src("locations")} Keyword data, AI Overviews and AI Mode checks use the main market. Cities shape the Local search cut and the prompts.</div>
      <Field label="Language" hint="Two letters, for example en, hi, de.">
        <input value={p.language_code} onChange={(e) => set("language_code", e.target.value)} maxLength={2} style={{ ...inputStyle, width: 80 }} />
      </Field>

      </fieldset>

      <fieldset style={{ border: 0, padding: 0, margin: "20px 0 0", minWidth: 0 }}><legend className="dfs-h3" style={{ margin: "0 0 4px" }}>Names</legend>
      <Field label="Brand name">{src("brand_name")}<input value={p.brand_name} onChange={(e) => set("brand_name", e.target.value)} style={inp} /></Field>
      <Field label="Legal name" hint="As registered, if different."><input value={p.legal_name} onChange={(e) => set("legal_name", e.target.value)} style={inp} /></Field>
      <Field label="Old names" hint="Names the business used before. AI answers still repeat them. Separate with commas."><input value={p.old_names} onChange={(e) => set("old_names", e.target.value)} style={inp} /></Field>

      </fieldset>

      <fieldset style={{ border: 0, padding: 0, margin: "20px 0 0", minWidth: 0 }}><legend className="dfs-h3" style={{ margin: "0 0 4px" }}>What you sell</legend>
      <Field label="Services" hint="One per line. Each one gets its own Search Console cut and shapes the AI prompts.">{src("services")}<textarea value={p.services} onChange={(e) => set("services", e.target.value)} style={ta} /></Field>
      <Field label="Case study pages" hint="Full URLs, one per line. Used as proof when we check pages for evidence."><textarea value={p.case_studies} onChange={(e) => set("case_studies", e.target.value)} style={ta} /></Field>

      </fieldset>

      <fieldset style={{ border: 0, padding: 0, margin: "20px 0 0", minWidth: 0 }}><legend className="dfs-h3" style={{ margin: "0 0 4px" }}>Competitors</legend>
      <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>Businesses you compete with. AI answers that name them are counted against your share of voice.</div>
      {p.competitors.map((c, i) => (
        <div key={i} className="flex gap-2 flex-wrap items-center mt-2">
          <input value={c.name} onChange={(e) => setRow("competitors", i, "name", e.target.value)} placeholder="Name" aria-label={`Competitor ${i + 1} name`} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
          <input value={c.domain} onChange={(e) => setRow("competitors", i, "domain", e.target.value)} placeholder="Website, for example example.com" aria-label={`Competitor ${i + 1} website`} style={{ ...inputStyle, flex: 1, minWidth: 180 }} />
          <button type="button" onClick={() => delRow("competitors", i)} style={ghostBtn(true)} aria-label={`Remove row ${i + 1}`}><Trash2 size={14} aria-hidden="true" />Remove</button>
        </div>
      ))}
      {p.competitors.length < 15 && <button type="button" className="mt-2" onClick={() => addRow("competitors", { name: "", domain: "" })} style={btn(false)}><Plus size={14} aria-hidden="true" />Add a competitor</button>}
      </fieldset>
      </div>

      <div className="flex gap-3 items-center flex-wrap" style={{ position: "sticky", bottom: 0, background: "var(--dfs-bg-card)", borderTop: "1px solid var(--dfs-border)", padding: "12px 20px", borderRadius: "0 0 12px 12px" }}>
        {canRun
          ? <button type="submit" disabled={saving || !p.locations.some((l) => l.country)} style={btn(true)}>{saving ? "Saving..." : p.draft ? "Save profile" : "Save as new version"}</button>
          : <span style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>Access for this website has ended, so the profile cannot be changed.</span>}
        <span role="status" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>{msg}</span>
      </div>
      {hist.length > 0 && (
        <div style={{ fontSize: 12, color: "var(--dfs-text-muted)", padding: "0 20px 16px" }}>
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
  if (!lc) return <span style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{c.url ? "Not checked yet" : "No URL"}</span>;
  const [tone, label] = LIVE_TEXT[lc.status] || ["idle", lc.status];
  return (
    <div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>
      <Pill tone={tone}>{label}</Pill>
      <div className="mt-1">Check {lc.attempts} of 3, {when(lc.checked_at)}{lc.next_check_at && !lc.final ? `. Next check ${date(lc.next_check_at)} ${new Date(lc.next_check_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}.</div>
      {lc.status !== "live" && lc.seen_value != null && <div className="mt-1" style={{ color: "var(--dfs-text-2)" }}>Page shows: {lc.seen_value || "(empty)"}</div>}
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
    <div className="dfs-card" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
      <div>{smLine}{sm?.pending ? ` ${sm.pending_changes} change${sm.pending_changes === 1 ? "" : "s"} waiting for the next resubmit${sm.next_submit_at ? `, due at ${new Date(sm.next_submit_at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}.` : ""} Sitemaps are resubmitted at most once an hour per website. Bing gets each changed URL directly when Bing Webmaster is connected.</div>
      {lr?.status === "needs_permission" && <a href={`/api/plugin-sites/google/start?site_id=${encodeURIComponent(siteId)}`} style={{ ...btn(false, "sm"), marginTop: 8 }}>Allow sitemap resubmit</a>}
      {a.live_checks_pending > 0 && <div className="mt-1" style={{ color: "var(--dfs-text-muted)" }}>{a.live_checks_pending} live check{a.live_checks_pending === 1 ? "" : "s"} still scheduled (pages are checked right away, then after 10 minutes and after 1 hour while a page cache serves the old text).</div>}
      <div className="mt-3" style={{ fontWeight: 600, color: "var(--dfs-text)" }}>Request Indexing ({open.length} to request)</div>
      <div style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>Google has no public API to request indexing for normal pages. Open each URL in Search Console URL Inspection, click Request indexing, then mark it requested here.</div>
      {open.length > 0 && <div className="mt-2 flex flex-wrap gap-2">
        <button onClick={() => copy(open.map((r) => r.url).join("\n"), "All URLs")} style={btn(false, "sm")}>Copy all URLs</button>
        <button disabled={working} onClick={() => mark(open.map((r) => r.id))} style={btn(false, "sm")}>Mark all requested</button>
      </div>}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>{msg}</div>}
      {a.indexing.length > 0 && <div className="mt-2"><Table minWidth={900} head={["Page", "Why", "Google says", "Added", "Requested", ""]} rows={[...open, ...done].map((r) => (
        <tr key={r.id}>
          <td className={td} style={{ fontSize: 12, wordBreak: "break-all", minWidth: 200 }}>{r.url}</td>
          <td className={td}>{r.reason || ""}</td>
          <td className={td} style={{ fontSize: 12 }}>{r.url_inspection ? <>{r.url_inspection.coverage || r.url_inspection.verdict || "No verdict"}{r.url_inspection.last_crawl ? <div style={{ color: "var(--dfs-text-muted)" }}>Last crawled {date(r.url_inspection.last_crawl)}</div> : null}</> : <span style={{ color: "var(--dfs-text-muted)" }}>No URL Inspection data</span>}</td>
          <td className={td}>{when(r.added_at)}</td>
          <td className={td}>{r.requested_at ? <><Pill tone="ok">Requested</Pill><div style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{when(r.requested_at)}{r.requested_by ? ` by ${String(r.requested_by).replace(/^app:/, "")}` : ""}</div></> : <Pill tone="warn">Not yet</Pill>}</td>
          <td className={td} style={{ whiteSpace: "nowrap" }}>
            <button onClick={() => copy(r.url, "URL")} style={btn(false, "sm")}>Copy</button>{" "}
            <a href={inspectHref(a.gsc_property, r.url)} target="_blank" rel="noopener noreferrer" style={btn(false, "sm")}>Open URL Inspection</a>{" "}
            {!r.requested_at && <button disabled={working} onClick={() => mark([r.id])} style={btn(false, "sm")}>Mark requested</button>}
          </td>
        </tr>
      ))} /></div>}
    </div>
  );
}

/* ---------------- one website: header, pipeline nav (the five stages), sections ---------------- */
// Old tab keys still accepted (onGo("recommend") from the crawl block, any older caller).
const SECTION_OF = { analysis: "analyze", pages: "analyze", geo: "target", targets: "target", stages: "setup", business: "setup", changes: "recommend" };
const ACCESS_SOON_DAYS = 14;
const daysUntil = (d) => (d ? (new Date(d).getTime() - Date.now()) / 86400000 : null);
const STATE_WORD = { done: "Done", running: "Running", queued: "Queued", attention: "Needs you", failed: "Failed", idle: "Not started" };

// Stage state from the existing stageLines tone, plus the analysis job status for Analyze.
function stageStates(d) {
  const job = d.engine?.job;
  return stageLines(d).map(([label, tone, line], i) => {
    let s = tone === "ok" ? "done" : tone === "warn" ? "attention" : tone === "wait" ? "queued" : "idle";
    if (i === 0 && job?.status === "failed") s = "failed";
    if (i === 0 && ["queued", "running"].includes(job?.status)) s = job.status === "queued" ? "queued" : "running";
    return { label, line, s };
  });
}

function PipelineNav({ d, tab, onSelect, idBase }) {
  const stages = stageStates(d);
  const proposed = d.recommend.items.filter((r) => r.status === "proposed").length;
  const missing = missingConnections(d);
  const badges = {
    target: d.target.map?.length ? <Pill tone="idle">{d.target.map.length} {d.target.map.length === 1 ? "target" : "targets"}</Pill> : null,
    recommend: d.recommend.items.length ? (proposed ? <Pill tone="warn">{proposed} waiting</Pill> : <Pill tone="idle">{d.recommend.items.length}</Pill>) : null,
    measure: hasSuggestion(d) ? <Pill tone="warn">Suggestions</Pill> : null,
    setup: missing ? <Pill tone="idle">{missing} to connect</Pill> : null,
  };
  const keys = ["overview", "analyze", "shortlist", "target", "recommend", "measure", "setup"];
  const refs = useRef({});
  const onKey = (e, i) => {
    let n = null;
    if (e.key === "ArrowRight") n = (i + 1) % keys.length;
    else if (e.key === "ArrowLeft") n = (i - 1 + keys.length) % keys.length;
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = keys.length - 1;
    if (n == null) return;
    e.preventDefault();
    refs.current[keys[n]]?.focus();
  };
  const tabProps = (k, i) => ({
    ref: (el) => { refs.current[k] = el; },
    role: "tab", id: `${idBase}-tab-${k}`, "aria-selected": tab === k, "aria-controls": `${idBase}-panel`, tabIndex: tab === k ? 0 : -1,
    onClick: () => onSelect(k), onKeyDown: (e) => onKey(e, i), type: "button",
  });
  const active = stages[keys.indexOf(tab) - 1];
  const listRef = useRef(null);
  // Keep the active tab in view when the row scrolls sideways (narrow screens). Horizontal only.
  useEffect(() => {
    const list = listRef.current, el = refs.current[tab];
    if (!list || !el || list.scrollWidth <= list.clientWidth) return;
    const l = el.getBoundingClientRect().left - list.getBoundingClientRect().left + list.scrollLeft, r = l + el.offsetWidth;
    if (l < list.scrollLeft + 8 || r > list.scrollLeft + list.clientWidth - 8) list.scrollLeft = Math.max(0, l - (list.clientWidth - el.offsetWidth) / 2);
  }, [tab]);
  return (
    <div className="dfs-pipe">
      <div ref={listRef} className="dfs-tabs" role="tablist" aria-label="Website sections, in the order the engine works">
        <button className="dfs-tab dfs-tab--plain" {...tabProps("overview", 0)}>Overview</button>
        {stages.map((st, i) => {
          const k = keys[i + 1];
          const nextDone = i < stages.length - 1;
          return (
            <button key={k} className="dfs-tab dfs-stage" {...tabProps(k, i + 1)} aria-label={`0${i + 1} ${st.label}, ${STATE_WORD[st.s]}. ${st.line}`}>
              <span className="dfs-stage-top">
                <span className="dfs-node" data-s={st.s === "queued" ? "running" : st.s} aria-hidden="true">
                  {st.s === "done" ? <Check size={14} strokeWidth={3} /> : st.s === "failed" ? <X size={14} strokeWidth={3} /> : st.s === "attention" ? "!" : `0${i + 1}`}
                </span>
                {nextDone ? <span className="dfs-track" data-filled={st.s === "done"} aria-hidden="true"><span /></span> : null}
              </span>
              <span className="dfs-stage-label">
                <span className="dfs-stage-name"><span className="dfs-eyebrow" style={{ color: "var(--dfs-text-muted)" }}>0{i + 1}</span> <span>{st.label}</span></span>
                {badges[k]}
              </span>
              <span className="dfs-stage-state">{STATE_WORD[st.s]}</span>
              <span className="dfs-stage-cap" title={st.line}>{st.line}</span>
            </button>
          );
        })}
        <button className="dfs-tab dfs-tab--plain" {...tabProps("setup", 6)}><span className="flex items-center gap-2">Setup {badges.setup}</span></button>
      </div>
      {active ? <div className="dfs-mobile-cap dfs-caption" style={{ padding: "0 12px 8px" }}>{STATE_WORD[active.s]}. {active.line}</div> : null}
    </div>
  );
}

const SECTION_META = {
  overview: ["Overview", "Overview", "What needs you on this website, and how it is doing."],
  analyze: ["Stage 01", "Analyze", "The crawl, Search Console, GA4 and Clarity data the engine works from."],
  shortlist: ["Stage 02", "Shortlist", "The keywords and AI prompts the engine tracks, and how they are scored."],
  target: ["Stage 03", "Target", "Which page should win each keyword and prompt, and how AI answers treat the site today."],
  recommend: ["Stage 04", "Recommend", "What to change, why, and what has been changed already."],
  measure: ["Stage 05", "Measure", "What moved week by week, and whether the changes worked."],
  setup: ["Setup", "Setup", "Data sources, connections, the business profile and this website."],
};

function NeedsYou({ d, goTo }) {
  const items = [];
  const proposed = d.recommend.items.filter((r) => r.status === "proposed").length;
  const job = d.engine?.job;
  const g = googleState(d), gtm = gtmState(d);
  const toIndex = (d.after_apply?.indexing || []).filter((r) => !r.requested_at).length;
  const left = daysUntil(d.key?.expires_at);
  if (proposed) items.push([Clock3, "04 Recommend", `${proposed} ${proposed === 1 ? "recommendation is" : "recommendations are"} waiting for your approval.`, "Review", () => goTo("recommend", "rec-list")]);
  if (job?.status === "failed") items.push([AlertTriangle, "01 Analyze", `Analysis failed: ${job.error || "no reason given"}`, "Open Analyze", () => goTo("analyze", "analyze-run")]);
  if (g === "not_connected") items.push([Link2, "Setup", "Google Search Console and GA4 are not connected.", "Connect", () => goTo("setup", "setup-google")]);
  if (g === "choose_property") items.push([Link2, "Setup", "Google is connected. Choose this website's Search Console and GA4 properties.", "Choose", () => goTo("setup", "setup-google")]);
  if (gtm === "needs_reconnect") items.push([Link2, "Setup", "Tag Manager needs Google to be connected again once.", "Open", () => goTo("setup", "setup-gtm")]);
  if (gtm === "choose_container") items.push([Link2, "Setup", "Tag Manager is allowed. Choose this website's container.", "Choose", () => goTo("setup", "setup-gtm")]);
  if (hasSuggestion(d)) items.push([Clock3, "05 Measure", "A shortlist suggestion is waiting for your decision.", "Decide", () => goTo("measure", "measure-suggestions")]);
  if (toIndex) items.push([Clock3, "04 Recommend", `${toIndex} ${toIndex === 1 ? "page" : "pages"} to request indexing for in Search Console.`, "Open", () => goTo("recommend", "rec-after")]);
  if (d.plugin_update?.update_required) items.push([AlertTriangle, "Plugin", d.plugin_update.note, null, null]);
  if (d.limits?.claude?.capped) items.push([AlertTriangle, "Monthly spend", d.limits.claude.note || "This month's Claude limit is reached.", "Open", () => goTo("setup", "setup-spend")]);
  if (d.limits?.capped) items.push([AlertTriangle, "Monthly spend", d.limits.note || "This month's DataForSEO limit is reached.", "Open", () => goTo("setup", "setup-spend")]);
  if (left != null && left >= 0 && left <= ACCESS_SOON_DAYS) items.push([AlertTriangle, "Access", `Access for this website ends on ${date(d.key.expires_at)}.`, null, null]);
  return (
    <Card variant="flush">
      <div className="dfs-rows">
        {!items.length ? <div className="dfs-row flex items-center gap-3"><span style={{ color: "var(--dfs-ok-dot)" }} aria-hidden="true"><Check size={18} /></span><span>Nothing needs you right now. The engine runs every week on its own.</span></div>
          : items.map(([Icon, stage, text, label, fn], i) => (
            <div key={i} className="dfs-row flex items-center gap-3 flex-wrap">
              <span style={{ color: Icon === AlertTriangle ? "var(--dfs-warn-fg)" : "var(--dfs-text-2)" }} aria-hidden="true"><Icon size={18} /></span>
              <div className="min-w-0" style={{ flex: "1 1 240px" }}>
                <div className="dfs-eyebrow">{stage}</div>
                <div style={{ fontSize: 14, color: "var(--dfs-text)" }}>{text}</div>
              </div>
              {label ? <button type="button" onClick={fn} style={btn(false, "sm")}>{label}</button> : null}
            </div>
          ))}
      </div>
    </Card>
  );
}

function OverviewSection({ d, goTo, siteId }) {
  const weeks = d.measure.weeks || [];
  const w = weeks[0] || null;
  const chrono = [...weeks].reverse();
  // Score sparklines only join weeks of the same score method (old outcome scores are not comparable).
  const sameMethod = chrono.filter((x) => scoreMethod(x) === scoreMethod(w));
  const t = d.target;
  const proposed = d.recommend.items.filter((r) => r.status === "proposed").length;
  let runs = 0, cited = 0;
  for (const k of engColsOf(t)) { runs += t.engines_latest?.[k]?.runs || 0; cited += t.engines_latest?.[k]?.cited || 0; }
  const ap = t.ai_period;
  const apLabel = ap ? `${ap.label || monthLabel(ap.month_start || ap.period) || "This month"}${ap.fallback_previous_month || ap.is_current_month === false ? ", cached" : ""}` : null;
  const gsc = d.google_data?.gsc;
  const gConnected = googleState(d) === "connected";
  const job = d.engine?.job;
  return (
    <div className="dfs-stack">
      <div className="dfs-kpis">
        <KpiTile icon={Gauge} label="SEO score" value={w?.seo_score ?? (isPartial(w, "seo") ? "Partial" : null)} unit={w?.seo_score != null ? " / 100" : undefined}
          caption={w ? `${isPartial(w, "seo") ? `${w.seo_score_partial_label || "partial"}, week of ${date(w.week_start)}` : `Week of ${date(w.week_start)}`}.${provNote(w, "seo")} Checks you can fix, not rankings.` : d.measure.note || "Worked out after the first analysis."}
          spark={<Sparkline points={sameMethod.map((x) => x.seo_score)} color="#1F2121" />} />
        <KpiTile icon={Sparkles} label="GEO score" value={w?.geo_score ?? (isPartial(w, "geo") ? "Partial" : null)} unit={w?.geo_score != null ? " / 100" : undefined}
          caption={w ? `${isPartial(w, "geo") ? `${w.geo_score_partial_label || "partial"}, week of ${date(w.week_start)}` : `Week of ${date(w.week_start)}`}.${provNote(w, "geo")} Checks you can fix, not AI citations.` : d.measure.note || "Worked out after the first analysis."}
          spark={<Sparkline points={sameMethod.map((x) => x.geo_score)} />} />
        <KpiTile icon={Clock3} label="Waiting for approval" value={d.recommend.items.length ? proposed : null}
          caption={d.recommend.items.length ? `${d.recommend.items.length} recommendations in total` : d.recommend.note || "No recommendations yet."}
          onClick={() => goTo("recommend", "rec-list")} ariaLabel={`Waiting for approval: ${d.recommend.items.length ? proposed : "no data"}. Open recommendations.`} />
        <KpiTile icon={Bot} label="Cited by AI" value={runs ? `${cited} of ${runs}` : null}
          caption={runs ? `Answers that linked the site. ${apLabel ? `${apLabel}. ` : ""}A result, not part of the GEO score.` : "AI answer checks start after the shortlist."} />
        <KpiTile icon={Search} label="Search Console clicks" value={gsc?.totals?.clicks ?? null}
          caption={gsc ? gsc.window : gConnected ? "No Search Console pull yet." : "Not connected. Connect in Setup."}
          onClick={gsc ? undefined : () => goTo("setup", "setup-google")} ariaLabel={gsc ? undefined : "Search Console clicks: not connected. Open Setup to connect Google."} />
      </div>

      <div>
        <H id="ov-needs">Needs you</H>
        <NeedsYou d={d} goTo={goTo} />
      </div>

      <div>
        <H id="ov-scores">Score breakdown</H>
        <ScoreBreakdown d={d} goTo={goTo} />
      </div>

      <div>
        <H id="ov-ghost">Ghost queries</H>
        <GhostQueries siteId={siteId} compact onSeeAll={() => goTo("recommend", "rec-ghost")} />
      </div>

      {w ? <div><H id="ov-summary">Written summary</H><SummaryBlock d={d} /></div> : null}

      <div>
        <H id="ov-analysis">Latest analysis</H>
        <Card>
          <div className="flex items-center gap-3 flex-wrap justify-between">
            <div className="min-w-0" style={{ flex: "1 1 300px" }}><JobLine job={job} /></div>
            <button type="button" className="dfs-link" onClick={() => goTo("analyze", "analyze-run")}>Open Analyze</button>
          </div>
        </Card>
      </div>
    </div>
  );
}

// 03 Target: all time runs by engine (was "AI engine baseline" on the Stages tab).
function EngineBaseline({ d }) {
  return (<>
    <div className="dfs-title" style={{ margin: "16px 0 8px" }}>All time runs by engine{d.target.baseline_month ? `, ${monthLabel(d.target.baseline_month)}` : ""}</div>
    {d.target.note && <div className="mb-2"><Empty title="No prompt runs yet" why={d.target.note} /></div>}
    <Table caption="All time runs by engine" head={["Engine", "Runs", "Cited (linked)", "Mentioned (named)", "Last run"]} rows={Object.keys(ENGINE_NAMES).map((k) => {
      const e = d.target.engines?.[k] || { runs: 0, cited: 0, mentioned: 0 };
      return (
        <tr key={k}>
          <td className={td}>{ENGINE_NAMES[k]}</td>
          <td className={td}>{e.runs}</td>
          <td className={td}>{e.runs ? `${e.cited} of ${e.runs}` : <span style={{ color: "var(--dfs-text-muted)" }}>no runs</span>}</td>
          <td className={td}>{e.runs ? `${e.mentioned} of ${e.runs}` : <span style={{ color: "var(--dfs-text-muted)" }}>no runs</span>}</td>
          <td className={td}>{when(e.last_run_at)}</td>
        </tr>
      );
    })} />
  </>);
}

// Screen reader name of a recommendation's action buttons (QA C-09): which rec and which page.
function recAriaName(r) {
  const what = String((r && (r.problem || r.rule_id)) || "Recommendation");
  return r && r.url ? `${what} on ${r.url}` : what;
}
const REC_STATUS = { proposed: ["warn", "Waiting"], approved: ["ok", "Approved"], applied: ["ok", "Applied"], verified: ["ok", "Applied and verified"],
  applied_not_fixed: ["warn", "Applied, still failing"], rejected: ["idle", "Rejected"], not_applicable: ["idle", "Not applicable"] };
// Every check row of the latest weekly report by rule id ({...row, score, part}); cached per report.
const _checkIdx = new WeakMap();
function checkIndex(w) {
  if (!w) return new Map();
  if (_checkIdx.has(w)) return _checkIdx.get(w);
  const m = new Map();
  for (const k of ["seo", "geo"]) for (const [part, det] of Object.entries(w[`${k}_checks`] || {})) for (const c of det?.checks || []) m.set(c.rule_id, { ...c, score: k, part });
  _checkIdx.set(w, m);
  return m;
}
const hasChecks = (w) => checkIndex(w).size > 0;
// Score points one fix of this rec gains (QA G17, GOAL-13): the check's points shared over its failing pages,
// else the latest weekly report's blockers (older reports).
function recPoints(r, w) {
  if (!w || !r?.rule_id) return null;
  const c = checkIndex(w).get(r.rule_id);
  if (c && c.checked && c.points > 0) return { score: c.score.toUpperCase(), part: c.part, points: Math.round((c.points / Math.max(1, c.failing || 1)) * 100) / 100 };
  for (const k of ["seo", "geo"]) {
    const b = (w[`${k}_blockers`] || []).find((x) => x.rule_id === r.rule_id);
    if (b) return { score: k.toUpperCase(), part: b.part, points: b.points_per_fix };
  }
  return null;
}
// Why a rec moves no score (GOAL-13): its rule is not scored, or no check of the latest report counts it. null when it
// does count, or when the report holds no check list (older reports: nothing is claimed).
function recNoScore(r, w) {
  if (!r?.rule_id || !hasChecks(w)) return null;
  const c = checkIndex(w).get(r.rule_id);
  if (c) return null;
  const why = (w.not_scored || {})[r.family] || (w.not_scored || {})[r.rule_family];
  return why || "No check of the SEO or GEO score counts this rule.";
}
// Who fixes a rec: the check row's fix_by (theme, plugin, by hand), else what the rec itself carries.
const recFixBy = (r, w) => checkIndex(w).get(r?.rule_id)?.fix_by || r?.fix_by || null;
function RecRow({ r, d, busy, decide, siteId, reload }) {
  const x = recRefs(r);
  const [tone, word] = REC_STATUS[r.status] || ["idle", r.status];
  const lw = d.measure?.weeks?.[0];
  const pts = recPoints(r, lw);
  const noScore = recNoScore(r, lw);
  const theme = recFixBy(r, lw) === "theme";
  const applyMode = theme ? "Theme fix" : d.capabilities?.apply === false ? "Fixed by hand" : r.apply ? "The plugin applies it after approval" : "Fixed by hand";
  const canDecide = (r.status === "proposed" || r.status === "applied_not_fixed") && d.live && d.key_state === "active" && d.capabilities?.apply !== false;
  const metrics = r.evidence?.metrics ? Object.entries(r.evidence.metrics).filter(([, v]) => v != null && !(Array.isArray(v) && !v.length)).map(([k, v]) => `${k}: ${evVal(v)}`).join(", ") : "";
  const lbl = { fontSize: 12, fontWeight: 600, color: "var(--dfs-text-muted)", marginBottom: 2 };
  return (
    <div className="dfs-row">
      <div className="flex items-start gap-3 flex-wrap">
        <PriorityBadge p={r.priority} />
        <div className="min-w-0" style={{ flex: "1 1 280px" }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--dfs-text)" }}>{r.problem}</div>
          <div className="dfs-muted flex items-center gap-2 flex-wrap" style={{ marginTop: 4, wordBreak: "break-all" }}>
            {r.url ? <a href={r.url} target="_blank" rel="noopener noreferrer" className="dfs-ext">{r.url}</a> : <span style={{ color: "var(--dfs-warn-fg)" }}>No page yet: create one</span>}
            {r.citation_gap && <Pill tone="warn">Citation gap</Pill>}
            {theme && <Pill tone="warn">Theme fix</Pill>}
            {noScore && <Pill tone="idle">Does not change a score</Pill>}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Pill tone={tone} dot>{word}</Pill>
          {canDecide && <>
            <button disabled={busy} onClick={() => decide(r.id, "approved")} style={btn(true, "sm")} aria-label={`Approve: ${recAriaName(r)}`}>Approve</button>
            <button disabled={busy} onClick={() => decide(r.id, "rejected")} style={btn(false, "sm")} aria-label={`Reject: ${recAriaName(r)}`}>Reject</button>
            <button disabled={busy} onClick={() => decide(r.id, "not_applicable")} style={btn(false, "sm")} aria-label={`Not applicable: ${recAriaName(r)}`}>Not applicable</button>
          </>}
        </div>
      </div>
      <div className="dfs-caption" style={{ marginTop: 4, paddingLeft: 40 }}>{pts ? `+${pts.points} ${pts.score} points when fixed${pts.part ? ` (${PART_NAMES[pts.part] || pts.part})` : ""}. ` : ""}{noScore ? `Does not change a score: ${noScore} ` : ""}{applyMode}.</div>
      {theme && <div className="dfs-caption" style={{ marginTop: 4, paddingLeft: 40, color: "var(--dfs-warn-fg)" }}>{THEME_FIX_NOTE}</div>}
      {r.decided_by && <div className="dfs-caption" style={{ marginTop: 4, paddingLeft: 40 }}>Decided by {String(r.decided_by).replace(/^(app|wordpress):/, "")}{r.exception?.reason ? `. Reason: ${r.exception.reason} (left out of the score while the evidence stays the same)` : ""}</div>}
      {r.reraised_note && (r.status === "proposed" || r.status === "applied_not_fixed") && <div className="dfs-caption" style={{ marginTop: 4, paddingLeft: 40, color: "var(--dfs-warn-fg)" }}>{r.reraised_note}</div>}
      {r.content_change && <ContentChangePanel r={r} siteId={siteId} reload={reload} autoApply={d.auto_apply} meta={d.site?.meta} canAct={d.live && d.key_state === "active" && d.capabilities?.apply !== false} />}
      <div style={{ marginTop: 8, paddingLeft: 40 }}>
        <Disclosure summary="Evidence and fix" defaultOpen={r.priority === 1}>
          <div className="dfs-ev">
            <div>
              <div style={lbl}>Query or prompt</div>
              <div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>
                {x.query && <div>Query: {x.query}</div>}
                {x.prompt && <div>Prompt: {x.prompt}</div>}
                {!x.query && !x.prompt && <span style={{ color: "var(--dfs-text-muted)" }}>none (page level check)</span>}
                {r.target?.keywords?.length > 0 && <div style={{ color: "var(--dfs-text-muted)", marginTop: 4 }}>Target page for: {r.target.keywords.slice(0, 5).join(", ")}{r.target.keyword_count > 5 ? ` and ${r.target.keyword_count - 5} more` : ""}{r.target.prompt_ids?.length ? `, plus ${r.target.prompt_ids.length} AI ${r.target.prompt_ids.length === 1 ? "prompt" : "prompts"}` : ""}{r.target.map_version ? ` (map v${r.target.map_version})` : ""}.</div>}
                {!r.target?.keywords?.length && r.target?.prompt_ids?.length > 0 && <div style={{ color: "var(--dfs-text-muted)", marginTop: 4 }}>Target page for {r.target.prompt_ids.length} AI {r.target.prompt_ids.length === 1 ? "prompt" : "prompts"}.</div>}
                {r.evidence?.metrics?.proposed_page && <div style={{ color: "var(--dfs-text-muted)", marginTop: 4 }}>Proposed page: {r.evidence.metrics.proposed_page.path}, titled &ldquo;{r.evidence.metrics.proposed_page.title}&rdquo;{r.evidence.metrics.proposed_page.type && r.evidence.metrics.proposed_page.type !== "page" ? ` (${r.evidence.metrics.proposed_page.type})` : ""}.</div>}
              </div>
            </div>
            <div style={{ wordBreak: "break-all" }}>
              <div style={lbl}>Winning source</div>
              <div style={{ fontSize: 13 }}>{x.source ? (isUrl(x.source) ? <a href={x.source} target="_blank" rel="noopener noreferrer" className="dfs-ext">{x.source}</a> : x.source) : <span style={{ color: "var(--dfs-text-muted)" }}>none recorded</span>}</div>
            </div>
            <div>
              <div style={lbl}>Evidence</div>
              <div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>{metrics || <span style={{ color: "var(--dfs-text-muted)" }}>no metrics recorded</span>}</div>
              {r.ruleset_version && <div className="dfs-caption">Ruleset {r.ruleset_version}</div>}
            </div>
            <div>
              <div style={lbl}>Exact fix</div>
              <div className="dfs-box" style={{ fontSize: 14 }}>{r.fix}</div>
            </div>
            <div style={{ gridColumn: "1 / -1" }}>
              <div style={lbl}>Suggested text</div>
              {r.copy ? <><div className="dfs-box">{r.copy}</div>{r.copy_written_at ? <div className="dfs-caption" style={{ marginTop: 4 }}>Written {date(r.copy_written_at)} (monthly)</div> : null}</>
                : (r.status === "proposed" || r.status === "applied_not_fixed") && r.copy_pending && /next copy run/.test(r.copy_note || "") ? <div className="dfs-caption">{r.copy_note}</div>
                : (r.status === "proposed" || r.status === "applied_not_fixed") && r.copy_pending && d.recommend.copy_next_at ? <div className="dfs-caption">Written with the monthly update on {date(d.recommend.copy_next_at)}</div> : <div className="dfs-caption">No suggested text for this one.</div>}
            </div>
          </div>
        </Disclosure>
      </div>
    </div>
  );
}

const CHANGE_FIELD_NAMES = { seo_title: "SEO title", seo_description: "Meta description", answer_first: "Answer first paragraph", faq_block: "FAQ block", evidence_block: "Evidence block", redirect: "Redirect" };
const changeFieldName = (f) => CHANGE_FIELD_NAMES[f] || (f ? String(f).replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase()) : "Field");
// A structured content value (FAQ, evidence block) shown as readable text; the before of a content insert is a page hash.
function changeValueText(field, v) {
  if (field !== "faq_block" && field !== "evidence_block") return v;
  let o = null;
  try { o = typeof v === "string" ? JSON.parse(v) : v; } catch { o = null; }
  if (!o || typeof o !== "object") return /^[0-9a-f]{32,64}$/i.test(String(v || "")) ? `Page version ${String(v).slice(0, 12)}` : v;
  if (field === "faq_block") return (o.items || []).map((x) => `Q: ${String(x.question || "").replace(/<[^>]*>/g, "")}\nA: ${String(x.answer || "").replace(/<[^>]*>/g, "")}`).join("\n\n");
  return `${o.claim_anchor || ""}\nSource: ${o.source_text || ""} (${o.source_url || ""})`;
}
function ChangeRow({ c }) {
  const suite = isSuiteRecord(c);
  return (
    <div className="dfs-row">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="dfs-caption">{date(c.at)}</span>
        <Pill tone={c.action === "applied" ? "ok" : "idle"} dot>{c.action === "applied" ? (suite ? "Edited" : "Applied") : "Rolled back"}</Pill>
        <span style={{ fontSize: 14, fontWeight: 600 }}>{changeFieldName(c.field)}</span>
        <span className="dfs-caption">{sourceLabel(c)}</span>
        <a href={c.url} target="_blank" rel="noopener noreferrer" className="dfs-ext" style={{ fontSize: 13, wordBreak: "break-all" }}>{c.url}</a>
      </div>
      <div className="dfs-ba" style={{ marginTop: 10 }}>
        <div><div className="dfs-caption" style={{ marginBottom: 2 }}>Before</div><div className="dfs-box" style={{ whiteSpace: "pre-wrap" }}>{changeValueText(c.field, c.before) || "(empty)"}</div></div>
        <div><div className="dfs-caption" style={{ marginBottom: 2 }}>After</div><div className="dfs-box" style={{ background: "var(--dfs-bg-accent-soft)", whiteSpace: "pre-wrap" }}>{changeValueText(c.field, c.after) || "(empty)"}</div></div>
      </div>
      <div className="flex gap-6 flex-wrap" style={{ marginTop: 10 }}>
        {suite && !LIVE_CHECK_FIELDS.includes(c.field) ? null : <div><div className="dfs-caption" style={{ marginBottom: 2 }}>Live on the page</div><LiveCheckCell c={c} /></div>}
        <div className="dfs-caption" style={{ alignSelf: "flex-end" }}>{c.by ? `${suite ? "Edited" : "Applied"} by ${String(c.by).replace(/^wordpress:/, "")}` : ""}{c.approved_by ? `${c.by ? ", " : ""}approved by ${String(c.approved_by).replace(/^wordpress:/, "")}` : ""}</div>
      </div>
    </div>
  );
}

/* ---------------- data refresh (owner decision 2026-12-09) ---------------- */
// Data is pulled fresh once a month and cached. Per website the admin lets the client refresh it from this
// dashboard at most monthly (default, automatic only), every 2 weeks, weekly or daily; the admin can always
// refresh. The server enforces the window and the monthly cost limits; the UI only mirrors what it says.
const money = (n) => (n == null ? "unknown" : `$${(Math.round(n * 100) / 100).toFixed(2)}`);
function untilText(ms) {
  if (ms <= 0) return "now";
  const m = Math.ceil(ms / 60000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} days ${h % 24} h`;
}
// Ticks once a minute so the countdown stays honest without reloading the page.
function useNow(active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}
const REFRESH_EVENT = { allowance_changed: "Website override changed", refresh_queued: "Refresh started", refresh_refused: "Refresh refused", admin_analyze_queued: "Admin analysis started" };
const allowanceLabel = (rf, k) => (k === "user" ? "the user's setting" : rf?.allowances?.find((a) => a.key === k)?.label || k);

// "Refresh data" for the client and the admin, with the disabled state and countdown from the server.
function RefreshDataButton({ rf, siteId, act, reload, canRun, onError }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const next = rf?.next_allowed_at ? new Date(rf.next_allowed_at).getTime() : null;
  const now = useNow(!!next);
  if (!rf || !canRun) return null;
  const waiting = next && next > now;
  // REF-05: driven by next_allowed_at only. The client never gets the cadence; the button opens again by itself
  // when the date passes.
  const disabled = busy || rf.running || !rf.can_refresh && (!next || waiting);
  const descId = `${String(siteId).replace(/[^a-zA-Z0-9_-]/g, "")}-refresh-desc`;
  const isAdminView = rf.allowance !== undefined; // only the admin payload carries the cadence
  const hint = rf.running ? "A refresh or analysis is running. This page updates when it finishes."
    : rf.can_refresh || (next && !waiting) ? (!isAdminView || rf.engine_repull ? "Pulls the data again and reruns the measurement." : "Reruns the crawl, checks and measurement. Paid data stays this month's cached pull until the engine update for refreshes is live.")
    : waiting ? `Next refresh possible from ${new Date(next).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })} IST.`
    : rf.blocked_reason || "";
  const run = async () => {
    setBusy(true); setMsg(null);
    try {
      await act({ action: "refresh", site_id: siteId });
      setMsg({ tone: "ok", text: "Refresh started. This page updates when it finishes." });
      reload();
    } catch (e) { setMsg({ tone: "bad", text: e.message }); onError?.(); }
    setBusy(false);
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4, maxWidth: 360 }}>
      <button onClick={run} disabled={disabled} style={btn(true)} aria-describedby={descId}>
        <RefreshCw size={16} aria-hidden="true" className={busy || rf.running ? "dfs-spin" : ""} />{busy ? "Starting..." : rf.running ? "Refreshing data" : "Refresh data"}
      </button>
      <span id={descId} className="dfs-caption" style={{ textAlign: "right" }}>{hint}</span>
      {msg && <span role={msg.tone === "bad" ? "alert" : "status"} style={{ fontSize: 13, textAlign: "right", color: msg.tone === "bad" ? "var(--dfs-bad-fg)" : "var(--dfs-ok-fg)" }}>{msg.text}</span>}
    </div>
  );
}

// Monthly spend against the limits (admin only; limits is not sent to clients): DataForSEO and Claude (ENG-07).
// Spent is the sum of real charges in the cost ledger this month, never an estimate.
function SpendLimits({ l }) {
  if (!l) return null;
  const c = l.claude;
  const money2 = (n) => (n == null ? null : money(n));
  return (<>
    <div className="dfs-kpis">
      <KpiTile icon={Search} label="DataForSEO this month" value={l.cost_cap_usd != null && l.spent_usd != null ? `${money2(l.spent_usd)} of ${money2(l.cost_cap_usd)}` : null}
        caption={l.capped ? "Limit reached: paid keyword, ranking and AI answer checks are paused until next month." : `Limit for this website${l.cap_is_default ? " (default)" : ""}${l.month ? `, ${monthLabel(l.month)}` : ""}.`} />
      <KpiTile icon={Sparkles} label="Claude this month" value={c ? `${money2(c.spent_usd)} of ${money2(c.cap_usd)}` : null}
        caption={!c ? "The Claude spend could not be read from the cost ledger."
          : `${c.capped ? "Limit reached: suggested text and written summaries are paused until next month. " : `Limit for this website${c.cap_is_default ? " (default)" : ""}. `}${c.global ? `All websites together: ${money2(c.global.spent_usd)} of ${money2(c.global.cap_usd)}${c.global.cap_is_default ? " (default)" : ""}${c.global.capped ? ", reached" : ""}.` : "The total of all websites could not be read."}`} />
    </div>
    {l.note && <Notice tone="warn" icon={AlertTriangle} className="mt-3">{l.note}</Notice>}
    {c?.note && <Notice tone="warn" icon={AlertTriangle} className="mt-3">{c.note}</Notice>}
  </>);
}

// Admin control: the allowance, what each option costs, the limits, last and next refresh, and the history.
function RefreshAllowanceCard({ rf, siteId, act, reload, canRun }) {
  const [saving, setSaving] = useState(null);
  const [err, setErr] = useState("");
  if (!rf?.cost) return null;
  const c = rf.cost;
  const b = c.budgets || {};
  // REF-05: the refresh permission is set per user in the admin console Users area. This is the optional override
  // for this website only; "Use the user's setting" clears it.
  const current = rf.site_override || "user";
  const set = async (key) => {
    if (key === current || saving) return;
    setSaving(key); setErr("");
    try { await act({ action: "refresh_allowance", site_id: siteId, allowance: key }); reload(); } catch (e) { setErr(e.message); }
    setSaving(null);
  };
  const userLabel = allowanceLabel(rf, rf.user_cadence || "monthly");
  const row = (o) => c.by_allowance.find((x) => x.key === o.key);
  const over = (x) => x && (x.over_cap.dataforseo || x.over_cap.anthropic);
  return (
    <Card>
      <div className="flex items-start gap-3">
        <IconChip icon={Clock3} />
        <div className="min-w-0" style={{ flex: 1 }}>
          <h4 className="dfs-title" style={{ margin: 0 }}>Client data refresh</h4>
          <div className="dfs-muted dfs-prose" style={{ marginTop: 4 }}>Data is pulled fresh once a month and cached; every reader (this page, the PDF, the WordPress dashboard) reads the cache. How often the client may refresh is set per user in the admin console (Users, Refresh permission){rf.user_email ? `: ${rf.user_email} is on ${userLabel}` : ": this website has no linked user, so it is on Monthly"}. Override it for this website only below. You can always refresh. A refresh keeps the prompt set, pulls the data again and reruns the measurement. The monthly limits below still apply: a refresh that would pass one is refused whole.</div>
          <div className="dfs-caption" style={{ marginTop: 6 }}>In effect: {allowanceLabel(rf, rf.allowance)} ({rf.allowance_source === "site" ? "override for this website" : rf.allowance_source === "user" ? "the user's setting" : "default"}).</div>
        </div>
      </div>
      <div className="dfs-seg" role="group" aria-label="Override for this website" style={{ marginTop: 14 }}>
        <button type="button" aria-pressed={current === "user"} onClick={() => set("user")} disabled={!!saving}
          style={{ minHeight: 44, display: "inline-flex", flexDirection: "column", alignItems: "flex-start", justifyContent: "center", lineHeight: "16px" }}>
          <span>{saving === "user" ? "Saving..." : "Use the user's setting"}</span>
          <span style={{ fontSize: 12, fontWeight: 500, color: "var(--dfs-text-muted)" }}>{userLabel}</span>
        </button>
        {rf.allowances.map((o) => {
          const x = row(o);
          return (
            <button key={o.key} type="button" aria-pressed={current === o.key} onClick={() => set(o.key)} disabled={!!saving}
              aria-label={`${o.label}: about ${money(x?.month_usd)} a month${over(x) ? ", over a monthly limit" : ""}`} style={{ minHeight: 44, display: "inline-flex", flexDirection: "column", alignItems: "flex-start", justifyContent: "center", lineHeight: "16px" }}>
              <span>{saving === o.key ? "Saving..." : o.label}</span>
              <span className="dfs-num" style={{ fontSize: 12, fontWeight: 500, color: over(x) ? "var(--dfs-warn-fg)" : "var(--dfs-text-muted)" }}>{money(x?.month_usd)} a month{c.refresh.incomplete || c.cycle.incomplete ? " or more" : ""}</span>
            </button>
          );
        })}
      </div>
      {err && <Notice tone="bad" icon={AlertTriangle} style={{ marginTop: 10 }}>{err}</Notice>}
      <div style={{ marginTop: 14 }}>
        <Table caption="Estimated cost per refresh allowance" minWidth={560} head={["Allowance", "Client refreshes a month (most)", "Per refresh", "Per month (most)", "Monthly limits"]} rows={c.by_allowance.map((x) => (
          <tr key={x.key} style={x.key === rf.allowance ? { background: "var(--dfs-bg-sunken)" } : undefined}>
            <td className={td} style={{ fontWeight: 600 }}>{x.label}{x.key === rf.allowance ? <span className="dfs-caption"> (current)</span> : null}</td>
            <td className={td}><span className="dfs-num">{x.max_client_refreshes}</span></td>
            <td className={td}><span className="dfs-num">{x.per_refresh_usd == null ? "automatic only" : money(x.per_refresh_usd)}</span></td>
            <td className={td}><span className="dfs-num">{money(x.month_usd)}</span><div className="dfs-caption">DataForSEO {money(x.month_dataforseo_usd)}, Claude {money(x.month_anthropic_usd)}</div></td>
            <td className={td}>{over(x) ? <Pill tone="warn" dot>Over {[x.over_cap.dataforseo && "DataForSEO", x.over_cap.anthropic && "Claude"].filter(Boolean).join(" and ")} limit: later refreshes are refused</Pill> : <Pill tone="ok" dot>Fits</Pill>}</td>
          </tr>
        ))} />
      </div>
      <div className="dfs-muted dfs-prose" style={{ marginTop: 8 }}>
        Estimates from the engine's real per call prices and this website's own counts. The automatic monthly cycle runs every planned prompt {c.prices.runs_per_month} times; a refresh runs each prompt once. Only the AI engines routed through DataForSEO are paid per answer; engines on the VPS browser cost $0 apart from proxy bandwidth. {c.inputs?.ai_routes_source === "plan" ? "Routes and prompt counts come from this month's plan." : "No plan is stored for this month yet, so the engine's default routes are used."} Most a month counts the automatic cycle plus the most client refreshes the window allows.
        {(c.refresh.incomplete || c.cycle.incomplete) ? " Parts marked unknown are not in the totals yet, so the real cost can be higher." : ""}
      </div>
      <Disclosure summary={`One refresh, part by part: about ${money(c.refresh.total)}`} className="mt-3">
        <Table caption="Cost of one refresh by part" minWidth={480} head={["Part", "Provider", "Estimate", "Based on"]} rows={c.refresh.parts.map((p) => (
          <tr key={p.key}>
            <td className={td} style={{ fontWeight: 600 }}>{p.label}</td>
            <td className={td}>{p.provider === "anthropic" ? "Claude" : p.provider === "vps" ? "VPS" : "DataForSEO"}</td>
            <td className={td}><span className="dfs-num">{p.provider === "vps" ? "VPS: $0 (proxy bandwidth)" : money(p.usd)}</span></td>
            <td className={td} style={{ color: "var(--dfs-text-muted)" }}>{p.detail}{p.key === "claude" && c.inputs?.claude_month ? ` (${c.inputs.claude_month})` : ""}</td>
          </tr>
        ))} />
      </Disclosure>
      <dl className="flex flex-wrap gap-x-8 gap-y-3" style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--dfs-border)" }}>
        <div><dt className="dfs-caption">DataForSEO this month</dt><dd className="dfs-num" style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{b.dataforseo ? `${money(b.dataforseo.spent)} of ${money(b.dataforseo.cap)}` : "No data"}</dd></div>
        <div><dt className="dfs-caption">Claude this month</dt><dd className="dfs-num" style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{b.anthropic ? `${money(b.anthropic.spent)} of ${money(b.anthropic.cap)}` : "No data"}</dd></div>
        <div><dt className="dfs-caption">Claude, all websites together</dt><dd className="dfs-num" style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{b.anthropic_global ? `${money(b.anthropic_global.spent)} of ${money(b.anthropic_global.cap)}` : "No data"}</dd></div>
        <div><dt className="dfs-caption">Data from</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{rf.data_from ? date(rf.data_from) : "not pulled yet"}</dd></div>
        <div><dt className="dfs-caption">Last refresh</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{rf.last_refresh_at ? `${when(rf.last_refresh_at)}${rf.last_refresh_role ? `, by the ${rf.last_refresh_role}` : ""}` : "none yet"}</dd></div>
        <div><dt className="dfs-caption">Next automatic refresh</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{date(rf.next_auto_at)}</dd></div>
        <div><dt className="dfs-caption">Set by</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{rf.allowance_updated_by ? `${String(rf.allowance_updated_by).replace(/^app:/, "")}, ${when(rf.allowance_updated_at)}` : "default (Monthly)"}</dd></div>
      </dl>
      <div className="dfs-caption" style={{ marginTop: 10 }}>{canRun ? "Use Refresh data at the top of this page to refresh now. Admin refreshes are not held by the allowance." : "Refreshes need an active key and a connected website."}</div>
      <Disclosure summary={`History (${rf.history?.length || 0})`} className="mt-3">
        {!rf.history?.length ? <div className="dfs-muted">No refreshes or allowance changes yet.</div> : (
          <Table caption="Refresh history" minWidth={520} head={["When", "What", "Who", "Detail"]} rows={rf.history.map((h, i) => (
            <tr key={i}>
              <td className={td}>{when(h.at)}</td>
              <td className={td}><Pill tone={h.event === "refresh_refused" ? "warn" : h.event === "refresh_queued" ? "ok" : "info"}>{REFRESH_EVENT[h.event] || h.event}</Pill></td>
              <td className={td}>{String(h.by || "").replace(/^app:/, "")}{h.role ? <div className="dfs-caption">{h.role}</div> : null}</td>
              <td className={td} style={{ color: "var(--dfs-text-muted)", minWidth: 220 }}>{h.event === "allowance_changed" ? `${allowanceLabel(rf, h.from)} to ${allowanceLabel(rf, h.to)}` : h.refused || (h.estimate_usd != null ? `Estimated ${money(h.estimate_usd)}` : "")}</td>
            </tr>
          ))} />
        )}
      </Disclosure>
    </Card>
  );
}

function SiteHeaderSkeleton() {
  return (
    <Loading what="this website">
      <Card><div className="flex items-center gap-3"><Skeleton w={32} h={32} r={999} /><div className="flex flex-col gap-2" style={{ flex: 1 }}><Skeleton w="35%" h={18} /><Skeleton w="55%" /></div></div></Card>
      <div className="flex gap-2 mt-4">{[0, 1, 2, 3, 4, 5, 6].map((i) => <Skeleton key={i} w={110} h={44} r={8} />)}</div>
      <div className="dfs-kpis mt-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} h={112} r={12} />)}</div>
      <div className="dfs-grid2 mt-4"><Skeleton h={180} r={12} /><Skeleton h={180} r={12} /></div>
    </Loading>
  );
}

function SiteDetail({ siteId, isAdmin, onUnlinked, onLinked }) {
  const [res, setRes] = useState(null);
  const [error, setError] = useState("");
  const [tab, setTab] = useState("overview");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [recView, setRecView] = useState("all");
  const [recStatus, setRecStatus] = useState("all");
  const [pdfBusy, setPdfBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const idBase = `dfs-${String(siteId).replace(/[^a-zA-Z0-9_-]/g, "")}`;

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
    let reason;
    if (decision === "not_applicable") {
      reason = window.prompt("Why does this not apply to the page? The reason is shown next to the score, and the finding stays out of the score until the page changes.");
      if (reason == null) return;
    } else if (decision === "rejected") {
      reason = window.prompt("Reject this recommendation. Optional: say why. With a reason it is left out of the score until the page changes; without one it still counts.", "");
      if (reason == null) return;
    }
    try { await act({ action: "decide", site_id: siteId, id, decision, reason }); load(); } catch (e) { setError(e.message); }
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
  // Refresh = the same quiet reload as before (load with a truthy first argument), plus a spinner.
  const refresh = async () => { setRefreshing(true); await load(true); setRefreshing(false); };
  // Switch section (old tab keys mapped), then bring an anchor into view.
  const goTo = useCallback((key, anchor) => {
    setTab(SECTION_OF[key] || key);
    if (anchor) setTimeout(() => { const el = document.getElementById(anchor); if (el) { el.scrollIntoView({ block: "start" }); el.focus?.({ preventScroll: true }); } }, 60);
  }, []);

  if (error) return <Notice tone="bad" icon={AlertTriangle}>{error} <button onClick={() => load()} className="dfs-link" style={{ marginLeft: 8 }}>Try again</button></Notice>;
  if (!res) return <SiteHeaderSkeleton />;

  if (res.expired) {
    return (
      <Card style={{ borderColor: "#FDBA74" }}>
        <div className="flex items-start gap-3">
          <span style={{ color: "var(--dfs-warn-fg)", marginTop: 2 }} aria-hidden="true"><AlertTriangle size={20} /></span>
          <div className="min-w-0">
            <h2 className="dfs-h2" style={{ fontSize: 18, color: "var(--dfs-warn-fg)" }}>Access for {res.host} {res.key_state === "revoked" ? "has been stopped" : `ended on ${date(res.expires_at)}`}</h2>
            <div className="dfs-prose" style={{ fontSize: 14, color: "var(--dfs-text-2)", marginTop: 6 }}>DoctorFizz is not collecting data or applying changes for this website. Ask for a renewal and your DoctorFizz admin will extend it; your website stays linked.</div>
            <div className="flex gap-2 mt-4 flex-wrap items-center">
              {res.renewal_requested
                ? <Pill tone="warn" dot>Renewal requested. Your admin has been told.</Pill>
                : <button onClick={renew} disabled={busy} style={btn(true)}>{busy ? "Sending..." : "Request renewal"}</button>}
              <button onClick={unlink} disabled={busy} style={ghostBtn(true)}>Remove from my account</button>
            </div>
          </div>
        </div>
      </Card>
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
  // Websites added by URL have no plugin: no page sync, no apply (capabilities from the server).
  const byUrl = d.site.platform === "other";
  const canRun = d.live && d.key_state === "active";
  const reloadQuiet = () => load(true);
  const left = daysUntil(d.key?.expires_at);
  const soon = left != null && left >= 0 && left <= ACCESS_SOON_DAYS;
  const pdfDesc = `${idBase}-pdf-desc`;
  const [eyebrow, title, purpose] = SECTION_META[tab];
  const gaps = d.recommend.items.filter((r) => r.citation_gap);
  const byView = recView === "gaps" ? gaps : d.recommend.items;
  // Waiting = needs a decision (also an applied change whose check still fails, QA G06); Approved = approved, applied or verified.
  const STATUS_GROUP = { proposed: ["proposed", "applied_not_fixed"], approved: ["approved", "applied", "verified"] };
  const inGroup = (k, st) => (STATUS_GROUP[k] || [k]).includes(st);
  const statusMatch = (r) => recStatus === "all" || inGroup(recStatus, r.status);
  // Highest score gain first (QA G17); recs without points keep their order after them.
  const lastWeek = d.measure.weeks[0];
  const shownRecs = byView.filter(statusMatch).map((r, i) => [r, recPoints(r, lastWeek)?.points ?? -1, i])
    .sort((a, b) => b[1] - a[1] || a[2] - b[2]).map(([r]) => r);
  const countBy = (k) => byView.filter((r) => inGroup(k, r.status)).length;

  const pagesNode = byUrl ? null : (inv.status !== "ok" ? <Empty title="No pages yet" why={inv.note} /> : (
    <div>
      <div className="flex items-end gap-3 mb-3 flex-wrap">
        <label style={{ ...fieldLabel, flex: "1 1 240px" }}>Filter pages
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="By URL or title" style={{ ...inputStyle, width: "100%" }} />
        </label>
        <span className="dfs-muted" style={{ flex: "1 1 240px", paddingBottom: 8 }}>{items.length} of {inv.total} pages, from your WordPress, {when(inv.synced_at)}. Lengths are measurements, not verdicts.</span>
      </div>
      <Table caption="Pages the plugin sent" head={["Page", "Type", "SEO title", "Meta description", "Words", "Builder", "Noindex"]} rows={items.map((it) => (
        <tr key={it.id || it.url}>
          <td className={td}><a href={it.url} target="_blank" rel="noopener noreferrer" className="dfs-ext" style={{ fontWeight: 600 }}>{it.title || it.url}</a><div style={{ fontSize: 12, color: "var(--dfs-text-muted)", wordBreak: "break-all" }}>{it.url}</div></td>
          <td className={td}>{it.type}</td>
          <td className={td}><SeoCell it={it} v={it.seo_title} templated={it.seo_title_templated} /></td>
          <td className={td} style={{ minWidth: 240 }}><SeoCell it={it} v={it.seo_description} templated={it.seo_description_templated} /></td>
          <td className={td} style={{ textAlign: "right" }}>{it.word_count ?? ""}</td>
          <td className={td}>{it.builder || ""}</td>
          <td className={td}>{it.noindex ? <Pill tone="warn">noindex</Pill> : ""}</td>
        </tr>
      ))} />
    </div>
  ));

  const subnav = {
    analyze: [["analyze-run", "Run analysis"], ["analyze-crawl", "What the crawl found"], ["analyze-scoremap", "Checks behind the scores"], ["analyze-aibots", "AI crawlers"], ["analyze-google", "Search Console and GA4"], ...(d.analyze.index_status?.length || d.analyze.index_summary ? [["analyze-index", "Index status"]] : []), ...(d.analyze.sitemaps ? [["analyze-sitemaps", "Sitemaps"]] : []), ["analyze-keywords", "Ranked keywords"], ["analyze-clarity", "Visitor behaviour"], ...(byUrl ? [] : [["analyze-pages", `Pages${inv.total != null ? ` (${inv.total})` : ""}`]])],
    shortlist: [["shortlist-keywords", `Keyword shortlist${d.shortlist.keyword_set ? ` (${kwCount(d.shortlist.keyword_set)})` : ""}`], ["shortlist-weights", "Scoring weights"], ["shortlist-prompts", `Prompt set (${d.shortlist.prompts.length})`]],
    target: [["target-baseline", "Baseline"], ["target-pages", `Target pages${d.target.map?.length ? ` (${d.target.map.length})` : ""}`], ...(d.target.ranks?.length || d.target.ranks_note ? [["target-ranks", "Rank checker"]] : []), ["target-ai", "AI answers"], ["target-sov", "Share of voice"], ["target-engines", "Engines"], ["target-spot", "Spot checks"], ["target-log", "Answer log"]],
    recommend: [["rec-list", `Recommendations (${d.recommend.items.length})`], ["rec-pages", "Page summaries"], ...(d.after_apply && (d.after_apply.indexing?.length || d.after_apply.sitemap) ? [["rec-after", "After apply"]] : []), ["rec-changes", `Change log (${d.changes.length})`]],
    measure: d.measure?.stage07 ? [["measure-trend", "Trend"], ["measure-changed", "What changed"], ["measure-ctr", "CTR by position"], ["measure-target", "Per target"], ["measure-locations", "By location"], ["measure-aireports", "AI reports"], ["measure-timeline", "Timeline"], ["measure-verdicts", "Did it work"], ["measure-suggestions", "Suggestions"]] : [],
    setup: [["setup-sources", "Data sources"], ...(isAdmin && d.limits ? [["setup-spend", "Monthly spend"]] : []), ...(isAdmin && d.refresh?.cost ? [["setup-refresh", "Data refresh"]] : []), ["setup-connections", "Connections"], ["setup-profile", "Business profile"], ...(isAdmin ? [] : [["setup-website", "Website"]])],
  }[tab];

  return (
    <div>
      {/* site header */}
      <Card>
        <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
          <div className="flex items-start gap-3 min-w-0" style={{ flex: "1 1 260px" }}>
            <span className="dfs-monogram" aria-hidden="true">{String(d.site.host || "?").replace(/^www\./, "").charAt(0)}</span>
            <div className="min-w-0">
              <a href={d.site.site_url} target="_blank" rel="noopener noreferrer" className="dfs-ext inline-flex items-center gap-1.5" style={{ fontWeight: 700, fontSize: "clamp(17px, 4.6cqi, 22px)", lineHeight: "28px", letterSpacing: "-0.01em", textDecoration: "none", overflowWrap: "anywhere" }} aria-label={`Open ${d.site.host} in a new tab`}>
                {d.site.host}<ExternalLink size={16} aria-hidden="true" style={{ flex: "0 0 auto", color: "var(--dfs-text-muted)" }} />
              </a>
              <div className="dfs-muted" style={{ marginTop: 2 }}>{d.key?.client_name ? `${d.key.client_name}, ` : ""}{byUrl ? `Not WordPress, added by URL${d.site.verify_method ? `, verified by ${VERIFY_METHOD[d.site.verify_method] || d.site.verify_method}` : ""}` : `WordPress ${d.site.meta?.wp_version || "?"}, plugin ${d.site.meta?.plugin_version || "?"}`}</div>
            </div>
          </div>
          <div className="flex gap-2 flex-wrap items-center">
            <button onClick={downloadPdf} disabled={pdfBusy} style={btn(false)} aria-describedby={pdfDesc}><FileDown size={16} aria-hidden="true" />{pdfBusy ? "Building PDF..." : "Download PDF"}</button>
            <span id={pdfDesc} className="dfs-sr">Scores, weekly changes, open recommendations, targets and baseline. Paid data in it is this month's cached pull, labelled with its date.</span>
            <RefreshDataButton rf={d.refresh} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
            <button onClick={refresh} disabled={refreshing} style={ghostBtn(false)} aria-label={refreshing ? "Refreshing" : "Refresh"}><RefreshCw size={16} aria-hidden="true" className={refreshing ? "dfs-spin" : ""} />{refreshing ? "Refreshing" : "Refresh"}</button>
            {!isAdmin && <button onClick={unlink} disabled={busy} style={ghostBtn(true)}>Remove</button>}
          </div>
        </div>
        <dl className="flex flex-wrap gap-x-8 gap-y-3" style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--dfs-border)" }} aria-describedby={!byUrl && d.plugin_update?.note && (d.plugin_update.update_required || d.plugin_update.update_available) ? `${idBase}-plugin-note` : undefined}>
          <div><dt className="dfs-caption">{byUrl ? "Ownership" : "Plugin"}</dt><dd style={{ marginTop: 4 }}>{byUrl
            ? <Pill tone={d.live ? "ok" : "bad"} dot>{d.live ? `Verified ${date(d.site.verified_at)}` : OFFLINE_LABEL[d.offline_reason] || "Not verified"}</Pill>
            : <span className="flex items-center gap-2 flex-wrap"><Pill tone={d.live ? "ok" : "bad"} dot>{d.live ? "Connected" : OFFLINE_LABEL[d.offline_reason] || "Disconnected"}</Pill>
              {d.plugin_update?.update_required ? <Pill tone="bad">Update required</Pill> : d.plugin_update?.update_available ? <Pill tone="warn">Update to {d.plugin_update.latest}</Pill> : null}</span>}</dd></div>
          {!byUrl && <div><dt className="dfs-caption">Last seen</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{when(d.site.last_seen_at)}</dd></div>}
          {!byUrl && <div><dt className="dfs-caption">Pages</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}><span className="dfs-num">{inv.total == null ? "not synced yet" : inv.total}</span>{inv.synced_at ? <span style={{ fontWeight: 400, color: "var(--dfs-text-muted)" }}>, synced {when(inv.synced_at)}</span> : ""}</dd></div>}
          <div><dt className="dfs-caption">Data</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{d.refresh?.label || d.data_stamp?.label || "No data pulled yet."}</dd></div>
          {d.key?.expires_at && <div><dt className="dfs-caption">Access until</dt><dd style={{ marginTop: 4, fontSize: 14, fontWeight: 600 }}>{soon ? <Pill tone="warn" dot>Access ends {date(d.key.expires_at)}</Pill> : date(d.key.expires_at)}</dd></div>}
        </dl>
        {!byUrl && d.plugin_update?.note && (d.plugin_update.update_required || d.plugin_update.update_available) ? <div id={`${idBase}-plugin-note`} className="dfs-caption" style={{ marginTop: 8, color: d.plugin_update.update_required ? "var(--dfs-bad-fg)" : undefined }}>{d.plugin_update.note} This website runs plugin {d.plugin_update.current}.</div> : null}
      </Card>

      <PipelineNav d={d} tab={tab} onSelect={setTab} idBase={idBase} />

      <div role="tabpanel" id={`${idBase}-panel`} aria-labelledby={`${idBase}-tab-${tab}`} className="dfs-section" key={tab}>
        <SectionHeader eyebrow={eyebrow} title={title} purpose={tab === "shortlist" && (d.shortlist.keyword_set || d.shortlist.prompt_set)
          ? `${purpose} ${kwCount(d.shortlist.keyword_set)} keywords (set v${d.shortlist.keyword_set?.version ?? "?"}), ${d.shortlist.prompts.length} prompts (set v${d.shortlist.prompt_set?.version ?? "?"}).` : purpose}>
          <SubNav label={title} items={subnav} />
        </SectionHeader>
        <div style={{ marginTop: 16 }}>
          {tab === "overview" && <OverviewSection d={d} goTo={goTo} siteId={siteId} />}

          {tab === "analyze" && <AnalysisTab d={d} busy={busy} onRun={analyze} canRun={canRun} onGo={(k) => goTo(k, k === "recommend" ? "rec-list" : null)} onSetup={() => goTo("setup", "setup-connections")} pages={pagesNode} />}

          {tab === "shortlist" && <ShortlistSection d={d} siteId={siteId} act={act} reload={reloadQuiet} />}

          {tab === "target" && (
            <div>
              <TargetsTab d={d} />
              <AiAnswersBlock d={d} />
              <SovByEngine m={d.measure} />
              <LlmMentions lm={d.llm_mentions} />
              <EngineCards cards={d.engine_cards} />
              <UiChecks ui={d.ui_checks} />
              <H id="target-log">Answer log</H>
              <AnswerLog d={d} />
            </div>
          )}

          {tab === "recommend" && (
            <div>
              <H id="rec-list">Recommendations ({d.recommend.items.length})</H>
              {d.auto_apply && <AutoApplyPanel a={d.auto_apply} siteId={siteId} act={act} reload={reloadQuiet} canAct={d.live && d.key_state === "active"} />}
              {!d.recommend.items.length ? <Empty title="No recommendations yet" why={d.recommend.note} /> : (<>
                <div className="flex items-center gap-3 flex-wrap" style={{ marginBottom: 8 }}>
                  <div className="dfs-seg" role="group" aria-label="Which recommendations">
                    <button type="button" aria-pressed={recView === "all"} onClick={() => setRecView("all")}>All ({d.recommend.items.length})</button>
                    <button type="button" aria-pressed={recView === "gaps"} onClick={() => setRecView("gaps")}>Citation gaps ({gaps.length})</button>
                  </div>
                  <div className="dfs-seg" role="group" aria-label="Filter by status">
                    {[["all", "Any status"], ["proposed", "Waiting"], ["approved", "Approved"], ["rejected", "Rejected"], ["not_applicable", "Not applicable"]].map(([k, l]) => (
                      <button key={k} type="button" aria-pressed={recStatus === k} onClick={() => setRecStatus(k)}>{l}{k !== "all" ? ` (${countBy(k)})` : ""}</button>
                    ))}
                  </div>
                  <span style={{ flex: "1 1 auto" }} />
                  <button onClick={() => downloadChecklist(siteId).catch((e) => setError(e.message))} style={btn(false)} aria-describedby={`${idBase}-csv-desc`}><FileDown size={16} aria-hidden="true" />Download checklist (CSV)</button>
                  <span id={`${idBase}-csv-desc`} className="dfs-sr">Open recommendations with the exact fix and suggested text, for changes made by hand.</span>
                </div>
                <div className="dfs-muted dfs-prose" style={{ marginBottom: 12 }}>{d.capabilities?.apply === false ? `${d.capabilities.plugin_note} ` : "Approve or reject here or in WordPress. Approved titles and descriptions are applied from WordPress, under DoctorFizz; nothing changes on the website without approval. "}Numbers and facts are flagged for review, never edited automatically. Ruleset {d.recommend.ruleset_version || "unknown"}.{d.recommend.copy_note ? ` ${d.recommend.copy_note}` : ""}</div>
                {recView === "gaps" && !gaps.length ? <Empty title="No citation gaps open" why="A citation gap is a prompt where the AI engines cite another source instead of this site. None are open right now, or the AI answer checks have not run yet." />
                  : !shownRecs.length ? <Empty title="No recommendation matches this filter" why="Choose another status to see the rest." />
                  : <Card variant="flush"><div className="dfs-rows">{shownRecs.map((r) => <RecRow key={r.id} r={r} d={d} busy={busy} decide={decide} siteId={siteId} reload={load} />)}</div></Card>}
              </>)}
              <H id="rec-ghost">Ghost queries</H>
              <GhostQueries siteId={siteId} canAct={!byUrl && d.live && d.key_state === "active" && d.capabilities?.apply !== false} />
              {d.narratives?.weekly && <div className="mt-4"><Disclosure summary="Written summary" defaultOpen={!d.recommend.items.length}><NarrativeCard n={d.narratives.weekly} title={null} /></Disclosure></div>}

              <H id="rec-pages">Page summaries</H>
              {d.narratives?.pages?.length
                ? <Table caption="Page summaries" head={["Page", "Summary", "Written"]} rows={d.narratives.pages.map((n) => (
                    <tr key={n.url}>
                      <td className={td} style={{ maxWidth: 260, wordBreak: "break-all" }}><a href={n.url} target="_blank" rel="noopener noreferrer" className="dfs-ext">{n.url}</a></td>
                      <td className={td} style={{ whiteSpace: "pre-wrap", minWidth: 320 }}>{n.text}</td>
                      <td className={td} style={{ fontSize: 12, color: "var(--dfs-text-muted)" }}>{when(n.created_at)}{n.paid?.label ? <div>{n.paid.label}</div> : null}{n.ruleset_version ? <div>Ruleset {n.ruleset_version}</div> : null}</td>
                    </tr>
                  ))} />
                : <Empty title="No page summaries yet" why={d.narratives?.pages_note || "No page summaries have been written yet."} />}

              {d.after_apply && (d.after_apply.indexing?.length || d.after_apply.sitemap) ? <H id="rec-after">After apply</H> : null}
              <AfterApplyCard a={d.after_apply} siteId={siteId} act={act} reload={load} />

              <H id="rec-changes">Change log ({d.changes.length})</H>
              {!d.changes.length ? <Empty title="No changes yet" why={byUrl ? d.capabilities?.plugin_note : "Changes applied from WordPress and edits made in the plugin's SEO suite appear here with the before and after, who made them and when."} />
                : <Card variant="flush"><div className="dfs-rows">{d.changes.map((c, i) => <ChangeRow key={c.id || i} c={c} />)}</div></Card>}
            </div>
          )}

          {tab === "measure" && <MeasureTab d={d} siteId={siteId} act={act} reload={reloadQuiet} isAdmin={isAdmin} />}

          {tab === "setup" && (
            <div>
              <H id="setup-sources">Data sources</H>
              {d.paid_data?.policy && <div className="dfs-muted dfs-prose" style={{ marginBottom: 8 }}>{d.paid_data.policy}</div>}
              <Table caption="Data sources" head={["Source", "Status", "Last pulled", "Rows", "Note"]} rows={Object.keys(SOURCE_NAMES).map((k) => {
                const s = d.sources[k];
                if (!s) return null;
                return (
                  <tr key={k}>
                    <td className={td} style={{ fontWeight: 600 }}>{SOURCE_NAMES[k]}</td>
                    <td className={td}><Pill dot tone={s.status === "ok" ? "ok" : s.status === "error" ? "bad" : s.status === "waiting" ? "warn" : "idle"}>{s.status === "ok" ? "Live data" : s.status === "error" ? "Failed or blocked" : s.status === "waiting" ? "Waiting for first pull" : "Not connected"}</Pill></td>
                    <td className={td}>{when(s.last_pulled_at)}</td>
                    <td className={td}>{s.rows ?? ""}</td>
                    <td className={td} style={{ color: "var(--dfs-text-muted)" }}>{s.note || ""}</td>
                  </tr>
                );
              })} />

              {isAdmin && d.limits && <>
                <H id="setup-spend">Monthly spend</H>
                <SpendLimits l={d.limits} />
              </>}

              {isAdmin && d.refresh?.cost && <>
                <H id="setup-refresh">Data refresh</H>
                <RefreshAllowanceCard rf={d.refresh} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
              </>}

              <H id="setup-connections">Connections</H>
              <div className="dfs-grid2" style={{ alignItems: "start" }}>
                <GoogleCard d={d} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
                <GtmCard d={d} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
                <BingCard d={d} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
                <ClarityCard d={d} siteId={siteId} act={act} reload={reloadQuiet} canRun={canRun} />
              </div>

              <H id="setup-profile">Business profile</H>
              <BusinessTab d={d} siteId={siteId} act={act} canRun={d.key_state === "active"} />

              {!isAdmin && <>
              <H id="setup-website">Website</H>
              <Card>
                <div className="flex items-center gap-3 flex-wrap justify-between">
                  <div className="min-w-0" style={{ flex: "1 1 280px" }}>
                    <div style={{ fontSize: 14, fontWeight: 600 }}>Remove this website</div>
                    <div className="dfs-muted">{byUrl ? "Adding it again needs a new verification." : "You can link it again with a new code from WordPress."}</div>
                  </div>
                  <button onClick={unlink} disabled={busy} style={ghostBtn(true)}><Trash2 size={16} aria-hidden="true" />Remove</button>
                </div>
              </Card>
              </>}
            </div>
          )}
        </div>
      </div>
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
      <div className="rounded-xl p-4 flex gap-6 flex-wrap" style={{ background: "var(--dfs-bg-surface)", border: "1px solid var(--dfs-border)", boxShadow: "var(--dfs-shadow)" }}>
        {bar(180, 16)}{bar(90)}{bar(120)}{bar(100)}{bar(140)}
      </div>
      <div className="grid mt-3 rounded-xl overflow-hidden" style={{ gridTemplateColumns: "repeat(5, 1fr)", border: "1px solid var(--dfs-border)", background: "#fff" }}>
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="px-4 py-4 flex flex-col gap-2" style={{ borderLeft: i ? "1px solid #F1F1F4" : "none" }}>{bar(40, 8)}{bar(90, 14)}{bar("80%", 8)}</div>
        ))}
      </div>
      <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(4, 1fr)" }}>
        {[0, 1, 2, 3].map((i) => <div key={i} className="rounded-xl p-4 flex flex-col gap-3" style={{ background: "var(--dfs-bg-surface)", border: "1px solid var(--dfs-border)", boxShadow: "var(--dfs-shadow)" }}>{bar(70, 8)}{bar(60, 22)}{bar("70%", 8)}</div>)}
      </div>
      <div className="rounded-xl mt-3 p-4 flex flex-col gap-3" style={{ background: "var(--dfs-bg-surface)", border: "1px solid var(--dfs-border)", boxShadow: "var(--dfs-shadow)" }}>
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
      <div className="flex items-start justify-center p-2 sm:p-6" style={{ gridArea: "1 / 1", position: "relative", zIndex: 1, background: "rgba(244,244,243,0.35)" }}>
        <div role="region" aria-label="Connect your website" className="w-full max-w-[640px] rounded-2xl overflow-hidden" style={{ background: "#fff", boxShadow: "0 20px 60px rgba(0,0,0,0.22)", border: "1px solid var(--dfs-border)" }}>
          <div style={{ height: 4, background: "var(--dfs-gradient)" }} />
          <div className="p-5 sm:p-6">
            <div className="flex items-center gap-3">
              <img src="/brand/doctorfizz-mark.png" alt="" width={40} height={40} style={{ borderRadius: 999 }} />
              <div>
                <h2 className="dfs-h2" style={{ fontSize: 18, marginTop: 0 }}>{offline ? "Your website is not connected anymore" : "Your website is not connected yet"}</h2>
                <div style={{ fontSize: 13, color: "var(--dfs-text-muted)" }}>{offline ? offlineText(offline.reason, offline.host, offline.last_seen_at) : "Install the DoctorFizz plugin on your WordPress website to see your pages, data and recommendations here."}</div>
              </div>
            </div>
            <a href={PLUGIN_ZIP} download="doctorfizz-visibility.zip" className="mt-4" style={btn(true)}>
              <FileDown size={16} aria-hidden="true" /> Download plugin (.zip)
            </a>
            <ol className="mt-5 flex flex-col gap-3">
              {steps.map(([t, d], i) => (
                <li key={t} className="flex gap-3">
                  <span className="grid place-items-center shrink-0" style={{ width: 26, height: 26, borderRadius: 999, background: "#FFF4E5", color: "var(--dfs-link)", fontWeight: 700, fontSize: 13 }}>{i + 1}</span>
                  <div><div style={{ fontWeight: 600, fontSize: 14, color: "var(--dfs-text)" }}>{t}</div><div style={{ fontSize: 13, color: "var(--dfs-text-2)" }}>{d}</div></div>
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
// Status of a site in the list: ok = live and access active; warn = needs renewal, access not
// active or waiting for verification; bad = offline. Always shown next to the same words as before.
function siteTone(s) {
  if (s.needs_renewal) return "warn";
  if (!s.live) return s.offline_reason === "unverified" ? "warn" : "bad";
  if (s.key_state !== "active") return "warn";
  return "ok";
}
const siteLine = (s) => (s.needs_renewal ? `Access ${s.key_state}` : !s.live ? OFFLINE_LABEL[s.offline_reason] || "Disconnected" : s.key_state !== "active" ? `Access ${s.key_state}` : s.platform === "other" ? "Added by URL, verified" : `${s.pages == null ? "Pages not synced yet" : `${s.pages} pages`}, ${when(s.last_seen_at)}`);

function SiteRail({ sites, selected, onSelect, isAdmin, adding, onAdd }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const switcherRef = useRef(null);
  const showSearch = isAdmin || sites.length > 5;
  const qq = query.trim().toLowerCase();
  const shown = !qq ? sites : sites.filter((s) => `${s.host} ${s.client_name || ""} ${s.linked_email || ""}`.toLowerCase().includes(qq));
  const cur = sites.find((s) => s.site_id === selected);
  const pick = (id) => { onSelect(id); setOpen(false); };
  const onKeyDown = (e) => { if (e.key === "Escape" && open) { setOpen(false); switcherRef.current?.focus(); } };
  return (
    <nav className="dfs-rail" aria-label="Websites" onKeyDown={onKeyDown}>
      <button ref={switcherRef} type="button" className="dfs-switcher dfs-card w-full flex items-center gap-3 text-left" style={{ padding: "10px 14px", minHeight: 56 }} aria-expanded={open} onClick={() => setOpen(!open)}>
        {cur ? <Dot tone={siteTone(cur)} /> : null}
        <span className="min-w-0 flex-1">
          <span className="dfs-caption block">Website</span>
          <span className="block truncate" style={{ fontWeight: 700, fontSize: 14 }}>{cur?.host || "Choose a website"}</span>
        </span>
        <ChevronDown size={18} aria-hidden="true" style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 120ms" }} />
      </button>
      <div className="dfs-rail-list flex flex-col gap-2" data-open={open ? "true" : "false"} style={{ marginTop: 8 }}>
        <button type="button" onClick={onAdd} style={{ ...btn(false), width: "100%" }} aria-expanded={adding}><Plus size={16} aria-hidden="true" />{adding ? "Close add a website" : "Add website"}</button>
        {showSearch && (
          <label className="relative block">
            <span className="dfs-sr">Search websites</span>
            <Search size={16} aria-hidden="true" style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--dfs-text-muted)" }} />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search websites" style={{ ...inputStyle, width: "100%", paddingLeft: 32 }} />
          </label>
        )}
        <div className="dfs-card" style={{ padding: 6 }}>
          {!shown.length ? <div className="dfs-muted" style={{ padding: 10 }}>No website matches {query}.</div> : (
            <ul className="flex flex-col gap-1" style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {shown.map((s) => (
                <li key={s.site_id}>
                  <button type="button" onClick={() => pick(s.site_id)} className="dfs-site" aria-current={selected === s.site_id ? "true" : undefined} title={s.host}>
                    <span className="flex items-center gap-2">
                      <Dot tone={siteTone(s)} />
                      <span className="truncate" style={{ fontWeight: selected === s.site_id ? 700 : 600, fontSize: 14 }}>{s.host}</span>
                    </span>
                    <span className="block" style={{ fontSize: 12, color: "var(--dfs-text-muted)", marginTop: 2, paddingLeft: 16 }}>{siteLine(s)}</span>
                    {isAdmin && <span className="block truncate" style={{ fontSize: 12, color: "var(--dfs-text-muted)", paddingLeft: 16 }}>{[s.client_name, s.linked_email ? `linked: ${s.linked_email}` : "not linked"].filter(Boolean).join(", ")}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </nav>
  );
}

export default function SitesPanel({ onClose, isAdmin, initialSiteId, variant = "modal", notice = null }) {
  const asPage = variant === "page";
  const [sites, setSites] = useState(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(initialSiteId || null);
  const [adding, setAdding] = useState(false);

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
  const onLinked = (id) => { setSelected(id); setAdding(false); load(); };
  // With no website yet the add flow is the only thing to do, so it is open.
  const showAdd = adding || (sites && live && !sites.length);

  const root = `${styles.dfs}${asPage ? ` ${styles.dfsPage}` : ""}`;
  const outer = asPage
    ? { className: `${root} min-h-full w-full flex flex-col`, role: "region", "aria-label": "My websites" }
    : { className: "fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-6", style: { background: "rgba(10,10,15,0.55)" }, role: "dialog", "aria-modal": "true", "aria-label": "My websites" };
  const inner = asPage
    ? { className: "w-full flex-1 flex flex-col" }
    : { className: `${root} w-full max-w-[1180px] max-h-[92vh] rounded-2xl overflow-hidden flex flex-col`, style: { boxShadow: "0 24px 80px rgba(0,0,0,0.4)" } };

  return (
    <div {...outer}>
      <div {...inner}>
        <div style={{ height: 4, background: "var(--dfs-gradient)", flex: "0 0 auto" }} />
        <div className={`flex items-center justify-between gap-3 px-4 sm:px-6 ${asPage ? "sticky top-0 z-10" : ""}`} style={{ background: "var(--dfs-bg-surface)", borderBottom: "1px solid var(--dfs-border)", minHeight: 69, paddingTop: 12, paddingBottom: 12 }}>
          <div className="flex items-center gap-3 min-w-0">
            <img src="/brand/doctorfizz-mark.png" alt="" width={32} height={32} style={{ borderRadius: 999, flex: "0 0 auto" }} />
            <div className="min-w-0">
              <h1 style={{ fontSize: 18, lineHeight: "24px", fontWeight: 700, color: "var(--dfs-text)", margin: 0 }}>{isAdmin ? "Connected websites" : "My websites"}</h1>
              <div className="dfs-muted truncate">{isAdmin ? "Every website with the DoctorFizz plugin, and what each one has sent" : "Websites linked to your account through the DoctorFizz WordPress plugin, or added by URL and verified"}</div>
            </div>
          </div>
          {asPage
            ? <button onClick={onClose} style={btn(false)}><span aria-hidden>←</span> Back</button>
            : <button onClick={onClose} aria-label="Close" style={{ ...btn(false), width: 36, padding: 0 }}><X size={18} aria-hidden="true" /></button>}
        </div>

        <div className={`dfs-body ${asPage ? "flex-1 p-4 sm:p-6" : "flex-1 overflow-y-auto p-4 sm:p-5"}`}>
          {notice && <Notice tone={notice.tone === "ok" ? "ok" : "bad"} className="mb-4">{notice.text}</Notice>}
          {error && <Notice tone="bad" icon={AlertTriangle} className="mb-4">{error}</Notice>}
          {!sites && !error && (
            <div className="dfs-shell">
              <div className="dfs-rail"><Loading what="your websites"><div className="flex flex-col gap-2">{[0, 1, 2].map((i) => <Skeleton key={i} h={56} r={10} />)}</div></Loading></div>
              <div className="dfs-main"><SiteHeaderSkeleton /></div>
            </div>
          )}

          {sites && !live && <NotConnectedGate onLinked={(id) => { setSelected(id); load(); }} offline={lastOffline ? { reason: lastOffline.offline_reason, host: lastOffline.host, last_seen_at: lastOffline.last_seen_at } : null} />}

          {sites && live && (
            <div className="dfs-shell">
              {sites.length > 0 && <SiteRail sites={sites} selected={selected} onSelect={setSelected} isAdmin={isAdmin} adding={showAdd} onAdd={() => setAdding(!adding)} />}
              <div className="dfs-main">
                {showAdd && <div className="mb-4"><AddWebsite onLinked={onLinked} onCancel={sites.length ? () => setAdding(false) : null} /></div>}
                {selected && <SiteDetail key={selected} siteId={selected} isAdmin={isAdmin} onUnlinked={() => { setSelected(null); load(); }} onLinked={(id) => { setSelected(id); load(); }} />}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
