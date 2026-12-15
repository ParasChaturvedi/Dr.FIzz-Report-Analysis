// src/app/components/admin/AdminConsole.js
// Admin console (admins only), opened from the sidebar "Admin" item as a full
// page: who uses DoctorFizz, when, what they did and from where, which website
// is linked to whom, plugin status, Google and Bing, scores and cost. Users
// (including their login email), website links, websites, saved reports and
// activity entries can be created, edited and deleted here (owner 2026-12-10).
// Data: /api/admin/console (admin-gated on the server). Real data only.
"use client";

import { useCallback, useEffect, useState } from "react";
import PluginKeysPanel from "./PluginKeysPanel";
import CostsPanel, { usd } from "./CostsPanel";
import CreditsPanel from "./CreditsPanel";

const FONT = "var(--font-inter), ui-sans-serif, system-ui, -apple-system, sans-serif";
const RUST = "#C35328";
const inputStyle = { fontSize: 14, border: "1px solid #E5E7EB", borderRadius: 10, padding: "8px 12px", background: "#fff", color: "#111" };
const btn = (primary, danger) => ({ background: primary ? RUST : "#fff", color: primary ? "#fff" : danger ? "#B91C1C" : "#111", border: primary ? "none" : `1px solid ${danger ? "#FECACA" : "#E5E7EB"}`, borderRadius: 10, padding: "7px 14px", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap" });
const td = "px-3 py-2 align-top";

function when(d) {
  if (!d) return "never";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)} days ago`;
  return stamp(d);
}
function stamp(d) { try { return new Date(d).toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch { return ""; } }
function device(ua) {
  if (!ua) return "";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return [br, os].filter(Boolean).join(" on ");
}

// score-text:start (scripts/test-connector-app.mjs reads this block)
// Honest score text for the console (ADMIN-CONSOLE-SCORE-MARKER): a partial score shows the worked out value
// as "so far", a report without score_method was scored with the old outcome method, nothing yet is "none yet".
function scoreText(sc, k) {
  if (!sc) return "none yet";
  const v = sc[k];
  const old = sc.method ? "" : " (old method)";
  if (v != null) return `${v}${old}`;
  if (sc[`${k}_status`] === "partial" && sc[`${k}_value`] != null) return `${sc[`${k}_partial_label`] || "partial"} (${sc[`${k}_value`]} so far)${old}`;
  return "none yet";
}
function scoresLine(sc, sep) {
  return sc ? `SEO ${scoreText(sc, "seo")}${sep}GEO ${scoreText(sc, "geo")}` : "none yet";
}
function provisionalLine(sc) {
  const p = sc?.provisional;
  if (!p) return "";
  // A provisional score under the publish coverage is partial: shown as "so far", never as a plain score.
  const one = (k) => (p[k] != null ? `${p[k]}` : p[`${k}_status`] === "partial" && p[`${k}_value`] != null ? `partial (${p[`${k}_value`]} so far)` : null);
  const seo = one("seo"), geo = one("geo");
  if (seo == null && geo == null) return "";
  return `SEO ${seo ?? "none yet"}, GEO ${geo ?? "none yet"}`;
}
// score-text:end

function Pill({ tone = "idle", children }) {
  const c = { ok: ["#DCFCE7", "#166534"], warn: ["#FEF3C7", "#92400E"], bad: ["#FEE2E2", "#B91C1C"], idle: ["#F3F4F6", "#4B5563"], info: ["#EEF2FF", "#4338CA"] }[tone];
  return <span className="rounded-full px-2.5 py-0.5 whitespace-nowrap" style={{ fontSize: 11.5, fontWeight: 600, background: c[0], color: c[1] }}>{children}</span>;
}
function Table({ head, rows, min = 760 }) {
  return (
    <div className="overflow-x-auto rounded-xl" style={{ border: "1px solid #ECECEF", background: "#fff" }}>
      <table className="w-full" style={{ fontSize: 13, borderCollapse: "collapse", minWidth: min }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left", background: "#FAFAFB" }}>{head.map((h, i) => <th key={i} className="px-3 py-2 font-medium whitespace-nowrap">{h}</th>)}</tr></thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}
function Stat({ label, value, sub }) {
  return (
    <div className="rounded-xl px-4 py-3" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontSize: 24, fontWeight: 700, color: "#111", lineHeight: 1.1 }}>{value}</div>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 4 }}>{label}</div>
      {sub && <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 2 }}>{sub}</div>}
    </div>
  );
}
const H = ({ children }) => <div style={{ fontWeight: 700, fontSize: 15, color: "#111", margin: "22px 0 8px" }}>{children}</div>;
const TYPE_TONE = { login: "ok", signup: "info", website: "warn", plugin: "info", admin: "bad", account: "warn" };

// REF-05: how often a user may refresh paid data, for all their websites. Admin only.
const CADENCE_OPTS = [["daily", "Daily"], ["weekly", "Weekly"], ["biweekly", "Every 2 weeks"], ["monthly", "Monthly"]];
function CadenceSelect({ u, onDone, compact }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const cur = u.refresh_permission?.cadence || "monthly";
  const save = async (cadence) => {
    if (cadence === cur) return;
    setBusy(true); setErr("");
    try {
      const r = await fetch("/api/admin/refresh-permission", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user_id: u.id, cadence }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "Could not save.");
      onDone?.(d);
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 2 }}>
      <select value={cur} disabled={busy} onChange={(e) => save(e.target.value)} aria-label={`Refresh permission for ${u.email}`} style={{ ...inputStyle, padding: compact ? "5px 8px" : inputStyle.padding, fontSize: 13 }}>
        {CADENCE_OPTS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      {!u.refresh_permission?.set && <span style={{ fontSize: 11.5, color: "#9CA3AF" }}>default</span>}
      {err && <span role="alert" style={{ fontSize: 11.5, color: "#B91C1C" }}>{err}</span>}
    </span>
  );
}

async function call(method, params) {
  const r = method === "GET"
    ? await fetch(`/api/admin/console?${new URLSearchParams(params)}`, { cache: "no-store" })
    : await fetch("/api/admin/console", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Request failed.");
  return d;
}

function ActivityTable({ rows, selectable, picked, setPicked, onUser }) {
  if (!rows.length) return <div style={{ fontSize: 13, color: "#6B7280" }}>No activity recorded for this filter.</div>;
  return (
    <Table head={[...(selectable ? [""] : []), "When", "Who", "Type", "What", "Where", "How (device, IP)"]} rows={rows.map((a) => (
      <tr key={a.id} style={{ borderTop: "1px solid #F1F1F4" }}>
        {selectable && <td className={td}><input type="checkbox" checked={picked.has(a.id)} onChange={(e) => { const n = new Set(picked); e.target.checked ? n.add(a.id) : n.delete(a.id); setPicked(n); }} aria-label="Select entry" /></td>}
        <td className={td} style={{ whiteSpace: "nowrap" }} title={stamp(a.at)}>{stamp(a.at)}</td>
        <td className={td}>{a.email ? (onUser && a.userId ? <button onClick={() => onUser(a.userId)} style={{ textDecoration: "underline", color: "#111" }}>{a.email}</button> : a.email) : <span style={{ color: "#9CA3AF" }}>{a.type === "plugin" ? "WordPress plugin" : "unknown"}</span>}</td>
        <td className={td}><Pill tone={TYPE_TONE[a.type] || "idle"}>{a.type}</Pill></td>
        <td className={td} style={{ maxWidth: 380 }}>{a.detail || ""}</td>
        <td className={td} style={{ color: "#6B7280", maxWidth: 200, wordBreak: "break-all" }}>{a.path || ""}</td>
        <td className={td} style={{ color: "#6B7280", whiteSpace: "nowrap" }}>{[device(a.ua), a.ip].filter(Boolean).join(", ")}</td>
      </tr>
    ))} />
  );
}

function Overview({ go }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { call("GET", { section: "overview" }).then(setD).catch((e) => setErr(e.message)); }, []);
  if (err) return <div style={{ color: "#B91C1C", fontSize: 13.5 }}>{err}</div>;
  if (!d) return <div style={{ color: "#6B7280", fontSize: 13.5 }}>Loading…</div>;
  const s = d.stats;
  return (
    <>
      <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))" }}>
        <Stat label="Users" value={s.users} sub={`${s.admins} admin, ${s.new_users_7d} new this week`} />
        <Stat label="Active today" value={s.active_today} sub={`${s.active_7d} in the last 7 days`} />
        <Stat label="Actions in 7 days" value={s.events_7d} />
        <Stat label="Websites" value={s.sites} sub={`${s.sites_live} plugin live, ${s.sites_linked} linked to an account`} />
        <Stat label="Google connected" value={s.google_connected} sub={`Bing: ${s.bing_connected}`} />
        <Stat label="DataForSEO this month" value={`$${s.spent_usd_month}`} sub="all websites" />
      </div>
      <H>Latest activity <button onClick={() => go("activity")} style={{ fontSize: 12.5, fontWeight: 600, textDecoration: "underline", marginLeft: 8 }}>See all</button></H>
      <ActivityTable rows={d.recent} />
    </>
  );
}

function Card({ title, children, right }) {
  return (
    <div className="rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      {title && <div className="flex items-center justify-between gap-2" style={{ marginBottom: 8 }}><div style={{ fontWeight: 700, fontSize: 14.5 }}>{title}</div>{right}</div>}
      {children}
    </div>
  );
}
const KV = ({ k, v }) => <div className="flex justify-between gap-3" style={{ fontSize: 13, padding: "5px 0", borderTop: "1px solid #F4F4F6" }}><span style={{ color: "#6B7280" }}>{k}</span><span style={{ textAlign: "right", wordBreak: "break-word" }}>{v}</span></div>;
const dayKey = (d) => { try { return new Date(d).toLocaleDateString(undefined, { weekday: "short", day: "2-digit", month: "short", year: "numeric" }); } catch { return ""; } };

function SiteCard({ s, onOpenSite }) {
  return (
    <Card title={<span>{s.host} <span style={{ fontWeight: 400, color: "#6B7280", fontSize: 12.5 }}>{s.site_name || ""}</span></span>}
      right={<button onClick={() => onOpenSite(s.site_id)} style={btn(false)}>Open in My Website</button>}>
      <div className="flex gap-2 flex-wrap" style={{ marginBottom: 6 }}>
        {s.live ? <Pill tone="ok">{s.platform === "other" ? "verified, no plugin" : "plugin live"}</Pill> : s.status === "connected" ? <Pill tone="warn">plugin silent</Pill> : <Pill tone="bad">{s.status}</Pill>}
        {s.key && <Pill tone={s.key.state === "active" ? "ok" : "bad"}>key {s.key.state}</Pill>}
        {s.google ? <Pill tone="ok">Google connected</Pill> : <Pill>Google not connected</Pill>}
        {s.bing ? <Pill tone="ok">Bing connected</Pill> : <Pill>Bing not connected</Pill>}
      </div>
      <div className="grid gap-x-6" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))" }}>
        <div>
          <KV k="Plugin connected" v={stamp(s.connected_at || s.created_at)} />
          <KV k="Plugin last seen" v={`${when(s.last_seen_at)} (v${s.plugin_version || "?"})`} />
          <KV k="Linked to this account" v={stamp(s.linked_at)} />
          <KV k="Pages synced" v={s.pages != null ? `${s.pages}, ${when(s.pages_synced_at)}` : "none yet"} />
        </div>
        <div>
          <KV k="Key" v={s.key ? `${s.key.client_name || s.key.prefix}, until ${stamp(s.key.expires_at).split(",")[0]}` : "none"} />
          <KV k="Search Console / GA4" v={s.google ? `${s.google.gsc || "no GSC"}${s.google.ga4 ? `, GA4 ${s.google.ga4}` : ""}` : "not connected"} />
          <KV k="SEO / GEO score" v={scoresLine(s.scores, " / ")} />
          {provisionalLine(s.scores) && <KV k="Provisional after applied fixes" v={provisionalLine(s.scores)} />}
          <KV k="Last job" v={s.last_job ? `${s.last_job.type} ${s.last_job.status}, ${when(s.last_job.at)}` : "none"} />
        </div>
        <div>
          <KV k="Recommendations" v={Object.entries(s.recommendations || {}).map(([k, v]) => `${v} ${k}`).join(", ") || "none"} />
          <KV k="DataForSEO this month" v={s.cost ? `$${s.cost.spent_usd} of $${s.cost.cap_usd}` : ""} />
          <KV k="DataForSEO all time" v={s.cost?.total_usd != null ? `$${s.cost.total_usd}` : ""} />
        </div>
      </div>
    </Card>
  );
}

function Dialog({ title, onClose, children, width = 540 }) {
  useEffect(() => {
    const k = (e) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[130] flex items-center justify-center p-3 sm:p-6 [&_button]:cursor-pointer [&_button:disabled]:cursor-not-allowed" style={{ background: "rgba(10,10,15,0.55)" }}
      role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : "Admin"} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="rounded-2xl w-full p-5" style={{ maxWidth: width, background: "#fff", fontFamily: FONT, color: "#111", maxHeight: "90vh", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,0.25)" }}>
        <div style={{ fontWeight: 800, fontSize: 17, marginBottom: 12 }}>{title}</div>
        {children}
      </div>
    </div>
  );
}
const Note = ({ children, tone }) => <div style={{ fontSize: 13, color: tone === "bad" ? "#B91C1C" : "#374151", lineHeight: 1.5, margin: "6px 0" }}>{children}</div>;
const Bullets = ({ items }) => <ul style={{ fontSize: 13, color: "#374151", lineHeight: 1.55, paddingLeft: 18, listStyle: "disc", margin: "6px 0 10px" }}>{items.filter(Boolean).map((t, i) => <li key={i}>{t}</li>)}</ul>;
const NOTICE = { sent: "A notice email was sent.", not_configured: "No notice email was sent: no mail sender is set up for DoctorFizz.", failed: "The notice email could not be sent.", off: "" };
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || "").trim());

// Change login email: old and new shown side by side, what happens to sign in, then confirm.
function ChangeEmailDialog({ u, isMe, mailConfigured, onClose, onDone }) {
  const [email, setEmail] = useState("");
  const [step, setStep] = useState("edit");
  const [notify, setNotify] = useState(mailConfigured);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const si = u.sign_in || {};
  const next = email.trim().toLowerCase();
  const go = async () => {
    setBusy(true); setErr("");
    try {
      const r = await call("POST", { op: "user_email", id: u.id, email: next, notify });
      onDone(`Login email changed from ${r.old} to ${r.email}. ${r.sessions_ended} session(s) ended. ${NOTICE[r.notice] || ""}`.trim());
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  return (
    <Dialog title="Change login email" onClose={busy ? undefined : onClose}>
      {step === "edit" ? (
        <form onSubmit={(e) => { e.preventDefault(); if (!validEmail(next)) return setErr("Enter a valid email address."); if (next === String(u.email).toLowerCase()) return setErr("That is already the login email of this account."); setErr(""); setStep("confirm"); }}>
          <KV k="Current login email" v={u.email} />
          <label style={{ fontSize: 12.5, display: "block", marginTop: 10 }}>New login email<br />
            <input autoFocus required type="email" value={email} onChange={(e) => setEmail(e.target.value)} style={{ ...inputStyle, width: "100%" }} /></label>
          {err && <Note tone="bad">{err}</Note>}
          <div className="flex gap-2 mt-4"><button type="submit" style={btn(true)}>Continue</button><button type="button" onClick={onClose} style={btn(false)}>Cancel</button></div>
        </form>
      ) : (
        <>
          <div className="grid gap-2" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="rounded-xl p-3" style={{ background: "#FAFAFB", border: "1px solid #ECECEF" }}><div style={{ fontSize: 12, color: "#6B7280" }}>Old login email</div><div style={{ fontWeight: 700, fontSize: 14, wordBreak: "break-all" }}>{u.email}</div></div>
            <div className="rounded-xl p-3" style={{ background: "#F3E8E2", border: "1px solid #EBC9B8" }}><div style={{ fontSize: 12, color: RUST }}>New login email</div><div style={{ fontWeight: 700, fontSize: 14, wordBreak: "break-all" }}>{next}</div></div>
          </div>
          <Bullets items={[
            si.password ? "Password sign in: they use the new email with their current password." : null,
            si.google_linked ? "Google sign in keeps working with the Google account already linked to this account." : null,
            !si.password && !si.google_linked ? "This account has no password and no linked Google account. After the change, create a set password link so they can sign in." : null,
            !si.google_linked && si.password ? "Signing in with Google works only if the new email is a Google account." : null,
            isMe ? "Your other sessions end; this one stays signed in." : "All their sessions end, so they sign in again with the new email.",
            "Their linked websites, websites waiting for verification, open renewal requests and the plugin key contact email (when it was the old address) switch to the new email. Unused password links are cancelled.",
            si.key_admin_by_server ? "Key admin through the server settings stays on the account." : null,
            "The activity log keeps the old entries and records this change: who, old email, new email and when.",
          ]} />
          {mailConfigured
            ? <label className="flex items-center gap-2" style={{ fontSize: 13 }}><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Email a notice to the old and the new address</label>
            : <Note>No mail sender is set up for DoctorFizz, so no notice email is sent. Tell the person yourself.</Note>}
          {err && <Note tone="bad">{err}</Note>}
          <div className="flex gap-2 mt-4">
            <button disabled={busy} onClick={go} style={btn(true)}>{busy ? "Changing…" : "Change login email"}</button>
            <button disabled={busy} onClick={() => { setStep("edit"); setErr(""); }} style={btn(false)}>Back</button>
          </div>
        </>
      )}
    </Dialog>
  );
}

// Delete account: the server lists what happens first (dry run), the admin picks where the websites go.
function DeleteUserDialog({ user, onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [err, setErr] = useState("");
  const [mode, setMode] = useState("keep");
  const [to, setTo] = useState("");
  const [checked, setChecked] = useState(null); // plan checked for the "move" target
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { call("POST", { op: "user_delete", id: user.id, dry_run: true }).then((r) => setPlan(r.plan)).catch((e) => setErr(e.message)); }, [user.id]);
  const move = mode === "move" && plan?.websites.length > 0;
  const check = async () => {
    setBusy(true); setErr(""); setChecked(null);
    try { const r = await call("POST", { op: "user_delete", id: user.id, dry_run: true, reassign_email: to.trim() }); setChecked(r.plan); } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const go = async () => {
    setBusy(true); setErr("");
    try {
      const r = await call("POST", { op: "user_delete", id: user.id, ...(move ? { reassign_email: to.trim() } : {}) });
      onDone(`${user.email} deleted. ${r.reassigned_to ? `${r.moved} website(s) moved to ${r.reassigned_to}.` : `${r.unlinked} website(s) kept, not linked.`}${r.pending_closed ? ` ${r.pending_closed} unverified website(s) closed.` : ""}`);
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  return (
    <Dialog title={`Delete ${user.email}`} onClose={busy ? undefined : onClose}>
      {!plan ? <Note tone={err ? "bad" : undefined}>{err || "Checking what this account holds…"}</Note> : <>
        <Note>Websites linked to this account: {plan.websites.length ? plan.websites.join(", ") : "none"}</Note>
        {plan.websites.length > 0 && (
          <div className="grid gap-1.5 rounded-xl p-3 mt-1" style={{ background: "#FAFAFB", border: "1px solid #ECECEF", fontSize: 13 }}>
            <label className="flex items-start gap-2"><input type="radio" name="del-sites" checked={mode === "keep"} onChange={() => { setMode("keep"); setChecked(null); }} /> <span>Keep them, not linked. They stay in the Websites tab marked not linked, with all their data, and can be linked again.</span></label>
            <label className="flex items-start gap-2"><input type="radio" name="del-sites" checked={mode === "move"} onChange={() => setMode("move")} /> <span>Move them to another account</span></label>
            {mode === "move" && (
              <div className="flex gap-1.5 flex-wrap" style={{ marginLeft: 22 }}>
                <input type="email" value={to} onChange={(e) => { setTo(e.target.value); setChecked(null); }} placeholder="account email" style={{ ...inputStyle, minWidth: 220 }} />
                <button type="button" disabled={busy || !validEmail(to)} onClick={check} style={btn(false)}>Check</button>
                {checked && <span style={{ fontSize: 12.5, color: "#166534", alignSelf: "center" }}>{checked.reassign_to} can take them.</span>}
              </div>
            )}
          </div>
        )}
        <Bullets items={[
          plan.pending_websites.length ? `Websites it added by URL and never verified are closed: ${plan.pending_websites.join(", ")}.` : null,
          plan.renewal_requests ? `${plan.renewal_requests} open renewal request(s) close.` : null,
          `${plan.sessions} open session(s) end.`,
          "The activity log is kept.",
          "Saved SEO reports are not tied to an account, so none are deleted (see the Reports tab).",
          "The account itself cannot be restored.",
        ]} />
        <label className="flex items-center gap-2" style={{ fontSize: 13 }}><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I understand the account cannot be restored</label>
        {err && <Note tone="bad">{err}</Note>}
        <div className="flex gap-2 mt-4">
          <button disabled={busy || !sure || (move && !checked)} onClick={go} style={{ ...btn(false, true), background: "#B91C1C", color: "#fff", border: "none" }}>{busy ? "Deleting…" : "Delete account"}</button>
          <button disabled={busy} onClick={onClose} style={btn(false)}>Cancel</button>
        </div>
        {move && !checked && <Note>Check the receiving account first.</Note>}
      </>}
    </Dialog>
  );
}

// Delete a website record (only once disconnected). The server counts what goes and what stays first.
function DeleteSiteDialog({ site, onClose, onDone }) {
  const [plan, setPlan] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { call("POST", { op: "site_delete", site_id: site.site_id, dry_run: true }).then((r) => setPlan(r.plan)).catch((e) => setErr(e.message)); }, [site.site_id]);
  const go = async () => {
    setBusy(true); setErr("");
    try { await call("POST", { op: "site_delete", site_id: site.site_id }); onDone(`${site.host} deleted.`); } catch (e) { setErr(e.message); setBusy(false); }
  };
  return (
    <Dialog title={`Delete ${site.host}`} onClose={busy ? undefined : onClose}>
      {!plan ? <Note tone={err ? "bad" : undefined}>{err || "Checking this website…"}</Note> : <>
        <Bullets items={[
          "The website record is removed from DoctorFizz. If the plugin connects again with a valid key, it comes back as a new website.",
          plan.linked_email ? `${plan.linked_email} no longer sees it.` : "It is not linked to any account.",
          `${plan.connections} Google or Bing connection(s) are removed with it.`,
          `Kept in the database: ${plan.kept.weekly_reports} weekly report(s), ${plan.kept.recommendations} recommendation(s), ${plan.kept.jobs} job(s).`,
          "This cannot be undone.",
        ]} />
        {err && <Note tone="bad">{err}</Note>}
        <div className="flex gap-2 mt-4">
          <button disabled={busy} onClick={go} style={{ ...btn(false, true), background: "#B91C1C", color: "#fff", border: "none" }}>{busy ? "Deleting…" : "Delete website"}</button>
          <button disabled={busy} onClick={onClose} style={btn(false)}>Cancel</button>
        </div>
      </>}
    </Dialog>
  );
}

function UserView({ id, onOpenSite, onChanged, onGone }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [sub, setSub] = useState("summary");
  const [type, setType] = useState("");
  const [edit, setEdit] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState(""); // "email" | "delete"
  const [link, setLink] = useState(null); // { link, expires_at, notice }
  const [notifyLink, setNotifyLink] = useState(false);
  const load = useCallback(() => call("GET", { section: "user", id }).then((x) => { setD(x); setErr(""); }).catch((e) => setErr(e.message)), [id]);
  useEffect(() => { setD(null); setSub("summary"); setEdit(null); setMsg(""); setLink(null); setDialog(""); load(); }, [load]);
  const run = async (payload, done) => {
    setBusy(true); setMsg("");
    try { const r = await call("POST", payload); setMsg(done(r)); await load(); onChanged?.(); return true; } catch (e) { setMsg(e.message); return false; } finally { setBusy(false); }
  };
  if (err) return <div className="mt-4" style={{ color: "#B91C1C", fontSize: 13.5 }}>{err}</div>;
  if (!d) return <div className="mt-4" style={{ color: "#6B7280", fontSize: 13.5 }}>Loading…</div>;
  const u = d.user;
  const acts = d.activity;
  const byType = acts.reduce((m, a) => ((m[a.type] = (m[a.type] || 0) + 1), m), {});
  const top = Object.entries(acts.reduce((m, a) => { const k = a.detail || a.path || a.type; m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const days = Object.entries(acts.reduce((m, a) => { const k = dayKey(a.at); m[k] = (m[k] || 0) + 1; return m; }, {})).slice(0, 10);
  const maxDay = Math.max(1, ...days.map(([, n]) => n));
  const devices = Object.entries(acts.reduce((m, a) => { const k = [device(a.ua), a.ip].filter(Boolean).join(", "); if (k) { m[k] = m[k] || { n: 0, last: a.at }; m[k].n += 1; } return m; }, {}));
  const shown = type ? acts.filter((a) => a.type === type) : acts;
  const grouped = shown.reduce((m, a) => { const k = dayKey(a.at); (m[k] ||= []).push(a); return m; }, {});
  const subs = [["summary", "Summary"], ["websites", `Websites (${d.sites.length})`], ["activity", `Activity (${acts.length})`], ["devices", "Devices"], ["costs", "Costs"], ["manage", "Manage"]];
  return (
    <div className="mt-4">
      <div className="rounded-xl p-4 flex items-center gap-4 flex-wrap" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        <div className="grid place-items-center rounded-full shrink-0" style={{ height: 52, width: 52, background: "#111", color: "#fff", fontWeight: 700, fontSize: 18, overflow: "hidden" }}>
          {u.avatar ? <img src={u.avatar} alt="" width={52} height={52} style={{ objectFit: "cover" }} /> : (u.name || u.email || "?").slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div style={{ fontWeight: 800, fontSize: 19 }}>{u.name}</div>
          <div style={{ color: "#6B7280", fontSize: 13.5 }}>{u.email}</div>
          <div className="flex gap-2 flex-wrap mt-1.5">
            <Pill tone={u.role === "admin" || u.pluginKeyAdmin ? "info" : "idle"}>{u.pluginKeyAdmin ? "key admin" : u.role === "admin" ? "admin" : "user"}</Pill>
            {u.disabled && <Pill tone="bad">disabled</Pill>}
            <Pill>{u.provider} sign in</Pill>
            <Pill tone="warn">{u.role === "admin" ? "unlimited" : u.credits} credits</Pill>
          </div>
        </div>
      </div>
      <div className="flex gap-1 mt-3 flex-wrap" role="tablist">
        {subs.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={sub === k} onClick={() => setSub(k)} className="rounded-lg px-3 py-1.5"
            style={{ fontSize: 12.5, fontWeight: 600, background: sub === k ? "#F3E8E2" : "transparent", color: sub === k ? RUST : "#4B5563", border: `1px solid ${sub === k ? "#EBC9B8" : "transparent"}` }}>{l}</button>
        ))}
      </div>
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}

      {sub === "summary" && (
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))" }}>
          <Card title="Account">
            <KV k="Joined" v={stamp(u.createdAt)} />
            <KV k="Last login" v={u.lastLoginAt ? `${stamp(u.lastLoginAt)} (${when(u.lastLoginAt)})` : "never"} />
            <KV k="Last active" v={acts[0] ? `${stamp(acts[0].at)} (${when(acts[0].at)})` : "never"} />
            <KV k="First recorded action" v={acts.length ? stamp(acts[acts.length - 1].at) : "none"} />
            <KV k="Websites" v={d.sites.map((s) => s.host).join(", ") || "none"} />
          </Card>
          <Card title="Data refresh and cost">
            <div className="flex items-center gap-2" style={{ fontSize: 13, padding: "4px 0" }}><span style={{ color: "#6B7280", minWidth: 150 }}>Refresh permission</span><CadenceSelect u={{ ...u, id: id }} onDone={(r) => { setMsg(r.unchanged ? "" : "Refresh permission saved. It applies to all this user's websites."); load(); }} /></div>
            <KV k="Set by" v={u.refresh_permission?.set ? `${u.refresh_permission.set_by || "admin"}, ${stamp(u.refresh_permission.set_at)}` : "default (Monthly)"} />
            <KV k="Cost this month" v={usd(u.cost?.month_usd ?? 0, u.cost?.month_unknown)} />
            <KV k="Cost all time" v={`${usd(u.cost?.all_usd ?? 0, u.cost?.all_unknown)} over ${u.cost?.pulls ?? 0} pulls`} />
          </Card>
          <Card title={`What they do (${acts.length} actions)`}>
            <div className="flex gap-1.5 flex-wrap" style={{ marginBottom: 8 }}>{Object.entries(byType).map(([t, n]) => <Pill key={t} tone={TYPE_TONE[t] || "idle"}>{t}: {n}</Pill>)}</div>
            {top.length ? top.map(([k, n]) => <KV key={k} k={k} v={`${n} times`} />) : <div style={{ fontSize: 13, color: "#6B7280" }}>No actions recorded.</div>}
          </Card>
          <Card title="Active days (latest 10)">
            {days.length ? days.map(([k, n]) => (
              <div key={k} className="flex items-center gap-2" style={{ fontSize: 12.5, padding: "3px 0" }}>
                <span style={{ width: 128, color: "#6B7280" }}>{k}</span>
                <span className="flex-1 rounded-full" style={{ height: 6, background: "#F1F1F4" }}><span style={{ display: "block", height: 6, borderRadius: 9, width: `${(n / maxDay) * 100}%`, background: RUST }} /></span>
                <span style={{ width: 30, textAlign: "right" }}>{n}</span>
              </div>
            )) : <div style={{ fontSize: 13, color: "#6B7280" }}>No activity yet.</div>}
          </Card>
        </div>
      )}

      {sub === "costs" && <CostsPanel people={[{ id, email: u.email }]} initialUser={id} />}

      {sub === "websites" && (
        <div className="grid gap-3 mt-3">
          {d.sites.length ? d.sites.map((s) => <SiteCard key={s.site_id} s={s} onOpenSite={onOpenSite} />) : <Card><div style={{ fontSize: 13, color: "#6B7280" }}>No website linked to this account.</div></Card>}
        </div>
      )}

      {sub === "activity" && (
        <div className="mt-3">
          <select value={type} onChange={(e) => setType(e.target.value)} style={inputStyle}>
            <option value="">All types ({acts.length})</option>{Object.entries(byType).map(([t, n]) => <option key={t} value={t}>{t} ({n})</option>)}
          </select>
          {Object.keys(grouped).length === 0 && <div className="mt-3" style={{ fontSize: 13, color: "#6B7280" }}>No activity recorded.</div>}
          {Object.entries(grouped).map(([day, rows]) => (
            <div key={day} className="mt-3">
              <div style={{ fontSize: 12.5, fontWeight: 700, color: "#374151", margin: "4px 0 6px" }}>{day} <span style={{ fontWeight: 400, color: "#9CA3AF" }}>{rows.length} actions</span></div>
              <Table min={640} head={["Time", "Type", "What", "Where", "Device, IP"]} rows={rows.map((a) => (
                <tr key={a.id} style={{ borderTop: "1px solid #F1F1F4" }}>
                  <td className={td} style={{ whiteSpace: "nowrap" }}>{new Date(a.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</td>
                  <td className={td}><Pill tone={TYPE_TONE[a.type] || "idle"}>{a.type}</Pill></td>
                  <td className={td} style={{ maxWidth: 420 }}>{a.detail || ""}</td>
                  <td className={td} style={{ color: "#6B7280", wordBreak: "break-all" }}>{a.path || ""}</td>
                  <td className={td} style={{ color: "#6B7280", whiteSpace: "nowrap" }}>{[device(a.ua), a.ip].filter(Boolean).join(", ")}</td>
                </tr>
              ))} />
            </div>
          ))}
        </div>
      )}

      {sub === "devices" && (
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
          <Card title="Devices and IPs seen">
            {devices.length ? devices.map(([k, v]) => <KV key={k} k={k} v={`${v.n} actions, last ${when(v.last)}`} />) : <div style={{ fontSize: 13, color: "#6B7280" }}>Not recorded.</div>}
          </Card>
          <Card title="Sign-in sessions">
            {d.sessions?.length ? d.sessions.map((x, i) => <KV key={i} k={`Started ${stamp(x.createdAt)}`} v={`expires ${stamp(x.expiresAt).split(",")[0]}${x.ua ? `, ${device(x.ua)}` : ""}`} />) : <div style={{ fontSize: 13, color: "#6B7280" }}>No open session.</div>}
          </Card>
        </div>
      )}

      {sub === "manage" && !d.can?.manage && (
        <Card><div style={{ fontSize: 13, color: "#6B7280" }}>This account is a key admin. Only a key admin can change it.</div></Card>
      )}
      {sub === "manage" && d.can?.manage && (
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
          <Card title="Edit account">
            {(() => { const e = edit || { name: u.name, role: u.pluginKeyAdmin || u.key_admin ? "key_admin" : u.role, credits: String(u.credits ?? "") }; return (
              <form className="grid gap-2" onSubmit={async (ev) => { ev.preventDefault(); if (await run({ op: "user_update", id: u.id, name: e.name, role: e.role, credits: e.credits === "" ? undefined : e.credits }, () => "Saved.")) setEdit(null); }}>
                <label style={{ fontSize: 12.5 }}>Name<br /><input value={e.name} onChange={(x) => setEdit({ ...e, name: x.target.value })} style={{ ...inputStyle, width: "100%" }} /></label>
                <label style={{ fontSize: 12.5 }}>Role<br /><select value={e.role} onChange={(x) => setEdit({ ...e, role: x.target.value })} style={{ ...inputStyle, width: "100%" }}><option value="user">User</option><option value="admin">Admin</option>{(d.can.key_admin || e.role === "key_admin") && <option value="key_admin">Key admin</option>}</select></label>
                {u.sign_in?.key_admin_by_server && <div style={{ fontSize: 12, color: "#6B7280" }}>Key admin through the server settings (PLUGIN_KEY_ADMINS): change it there.</div>}
                <label style={{ fontSize: 12.5 }}>Credits<br /><input type="number" min="0" value={e.credits} onChange={(x) => setEdit({ ...e, credits: x.target.value })} style={{ ...inputStyle, width: "100%" }} /></label>
                <div><button type="submit" disabled={busy || !edit} style={btn(true)}>{busy ? "Saving…" : "Save changes"}</button></div>
              </form>
            ); })()}
          </Card>
          <Card title="Login email">
            <KV k="Signs in with" v={u.email} />
            <KV k="Sign in methods" v={[u.sign_in?.password && "password", u.sign_in?.google_linked && "Google (linked account)"].filter(Boolean).join(", ") || "none set yet"} />
            {u.email_changed_at && <KV k="Last changed" v={`${stamp(u.email_changed_at)}${u.previous_emails?.length ? `, was ${u.previous_emails[u.previous_emails.length - 1].email}` : ""}`} />}
            <div className="mt-3"><button disabled={busy} onClick={() => setDialog("email")} style={btn(false)}>Change login email</button></div>
          </Card>
          <Card title="Password">
            <div style={{ fontSize: 13, color: "#6B7280", marginBottom: 10 }}>Create a one-time link the person opens to set a new password. It works for 24 hours, also for accounts that never had a password.</div>
            {d.mail_configured
              ? <label className="flex items-center gap-2 mb-2" style={{ fontSize: 13 }}><input type="checkbox" checked={notifyLink} onChange={(x) => setNotifyLink(x.target.checked)} /> Also email the link to {u.email}</label>
              : <div style={{ fontSize: 12.5, color: "#6B7280", marginBottom: 8 }}>No mail sender is set up, so copy the link and send it yourself.</div>}
            <button disabled={busy} onClick={async () => { setBusy(true); setMsg(""); try { const r = await call("POST", { op: "user_password_link", id: u.id, notify: notifyLink }); setLink(r); } catch (x) { setMsg(x.message); } finally { setBusy(false); } }} style={btn(false)}>Create set password link</button>
            {link && (
              <div className="mt-3">
                <div className="flex gap-1.5"><input readOnly value={link.link} onFocus={(x) => x.target.select()} style={{ ...inputStyle, flex: 1, fontSize: 12.5 }} aria-label="Set password link" />
                  <button onClick={() => { try { navigator.clipboard.writeText(link.link); setMsg("Link copied."); } catch {} }} style={btn(false)}>Copy</button></div>
                <div style={{ fontSize: 12, color: "#6B7280", marginTop: 4 }}>Works once, until {stamp(link.expires_at)}. {NOTICE[link.notice] || ""}</div>
              </div>
            )}
          </Card>
          <Card title="Access">
            <div style={{ fontSize: 13, color: "#6B7280", marginBottom: 10 }}>Sign out everywhere ends every open session{d.is_me ? " except this one" : ""}. Disabling signs the user out and blocks sign in. Deleting removes the account; you choose what happens to its websites first.</div>
            <div className="flex gap-2 flex-wrap">
              <button disabled={busy} onClick={() => window.confirm(`End every open session of ${u.email}${d.is_me ? " except this one" : ""}?`) && run({ op: "user_sessions_end", id: u.id }, (r) => `${r.ended} session(s) ended.`)} style={btn(false)}>Sign out everywhere</button>
              {!d.is_me && <>
                <button disabled={busy} onClick={() => (u.disabled || window.confirm(`Disable ${u.email}? They are signed out everywhere and cannot sign in until enabled again.`)) && run({ op: "user_update", id: u.id, disabled: !u.disabled }, () => (u.disabled ? "Account enabled." : "Account disabled and signed out."))} style={btn(false)}>{u.disabled ? "Enable account" : "Disable account"}</button>
                <button disabled={busy} onClick={() => setDialog("delete")} style={btn(false, true)}>Delete account</button>
              </>}
            </div>
            {d.is_me && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 8 }}>This is your own account. It cannot be disabled, deleted or demoted from here.</div>}
          </Card>
        </div>
      )}
      {dialog === "email" && <ChangeEmailDialog u={u} isMe={d.is_me} mailConfigured={d.mail_configured} onClose={() => setDialog("")} onDone={(m) => { setDialog(""); setMsg(m); setLink(null); load(); onChanged?.(); }} />}
      {dialog === "delete" && <DeleteUserDialog user={u} onClose={() => setDialog("")} onDone={(m) => { setDialog(""); setMsg(m); onGone?.(m); }} />}
    </div>
  );
}

function Users({ onPick, refreshKey }) {
  const [list, setList] = useState(null);
  const [me, setMe] = useState(null);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState(null); // create: { email, name, role, credits }
  const [edit, setEdit] = useState(null); // { id, name, role, credits }
  const [meKey, setMeKey] = useState(false);
  const [deleting, setDeleting] = useState(null); // user row
  const load = useCallback(() => call("GET", { section: "users", q }).then((d) => { setList(d.users); setMe(d.me); setMeKey(!!d.me_key_admin); }).catch((e) => setMsg(e.message)), [q]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load, refreshKey]);
  const run = async (payload, done) => {
    setBusy(true); setMsg("");
    try { const r = await call("POST", payload); setMsg(done(r)); await load(); return true; } catch (e) { setMsg(e.message); return false; } finally { setBusy(false); }
  };
  return (
    <>
      <div className="flex gap-2 flex-wrap items-center mt-3">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or email" style={{ ...inputStyle, minWidth: 260 }} />
        <button onClick={() => setForm({ email: "", name: "", role: "user", credits: "" })} style={btn(true)}>Add user</button>
        {list && <span style={{ fontSize: 12.5, color: "#6B7280" }}>{list.length} users</span>}
      </div>
      {form && (
        <form className="rounded-xl p-3 mt-3 flex gap-2 flex-wrap items-end" style={{ background: "#fff", border: "1px solid #ECECEF" }}
          onSubmit={async (e) => { e.preventDefault(); if (await run({ op: "user_create", ...form }, () => `Account created for ${form.email}. It has no password yet: they sign in with Google using this email, or open the account and create a set password link (Manage).`)) setForm(null); }}>
          <label style={{ fontSize: 12.5 }}>Email<br /><input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12.5 }}>Name<br /><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12.5 }}>Role<br /><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} style={inputStyle}><option value="user">User</option><option value="admin">Admin</option>{meKey && <option value="key_admin">Key admin</option>}</select></label>
          <label style={{ fontSize: 12.5 }}>Credits<br /><input type="number" min="0" value={form.credits} onChange={(e) => setForm({ ...form, credits: e.target.value })} placeholder="default" style={{ ...inputStyle, width: 110 }} /></label>
          <button type="submit" disabled={busy} style={btn(true)}>{busy ? "Creating…" : "Create"}</button>
          <button type="button" onClick={() => setForm(null)} style={btn(false)}>Cancel</button>
        </form>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      <div className="mt-3">
        {!list ? <div style={{ color: "#6B7280", fontSize: 13.5 }}>Loading…</div> : (
          <Table min={1180} head={["User", "Role", "Credits", "Refresh permission", "Cost this month", "Sign in", "Joined", "Last login", "Last active", "Actions", "Websites", ""]} rows={list.map((u) => (
            <tr key={u.id} style={{ borderTop: "1px solid #F1F1F4", opacity: u.disabled ? 0.55 : 1 }}>
              <td className={td}>{edit?.id === u.id
                ? <><input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} aria-label="Name" style={{ ...inputStyle, width: 170 }} /><div style={{ color: "#6B7280", fontSize: 12 }}>{u.email}</div></>
                : <button onClick={() => onPick(u.id)} style={{ textAlign: "left" }}><div style={{ fontWeight: 600, textDecoration: "underline" }}>{u.name}</div><div style={{ color: "#6B7280", fontSize: 12 }}>{u.email}</div></button>}{u.disabled && <Pill tone="bad">disabled</Pill>}</td>
              {edit?.id === u.id ? <>
                <td className={td}><select value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value })} style={inputStyle}><option value="user">user</option><option value="admin">admin</option>{(meKey || edit.role === "key_admin") && <option value="key_admin">key admin</option>}</select></td>
                <td className={td}><input type="number" min="0" value={edit.credits} onChange={(e) => setEdit({ ...edit, credits: e.target.value })} style={{ ...inputStyle, width: 90 }} /></td>
              </> : <>
                <td className={td}><Pill tone={u.role === "admin" || u.key_admin ? "info" : "idle"}>{u.key_admin ? "key admin" : u.role === "admin" ? "admin" : "user"}</Pill>{u.id === me && <div style={{ fontSize: 11.5, color: "#6B7280", marginTop: 2 }}>you</div>}</td>
                <td className={td}>{u.role === "admin" ? "unlimited" : u.credits}</td>
              </>}
              <td className={td}><CadenceSelect compact u={u} onDone={(r) => { setMsg(r.unchanged ? "" : `${u.email}: refresh permission saved.`); load(); }} /></td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>{usd(u.cost?.month_usd ?? 0, u.cost?.month_unknown)}<div style={{ fontSize: 11.5, color: "#9CA3AF" }}>all time {usd(u.cost?.all_usd ?? 0)}</div></td>
              <td className={td}>{u.provider}</td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>{stamp(u.createdAt)}</td>
              <td className={td}>{when(u.lastLoginAt)}</td>
              <td className={td}>{when(u.last_active)}</td>
              <td className={td}>{u.events}</td>
              <td className={td}>{u.sites.join(", ") || <span style={{ color: "#9CA3AF" }}>none</span>}</td>
              <td className={td}>
                <div className="flex gap-1.5 flex-wrap">
                  {edit?.id === u.id ? <>
                    <button disabled={busy} onClick={async () => { if (await run({ op: "user_update", id: u.id, role: edit.role, credits: edit.credits === "" ? undefined : edit.credits, name: edit.name }, () => `${u.email} updated.`)) setEdit(null); }} style={btn(true)}>Save</button>
                    <button onClick={() => setEdit(null)} style={btn(false)}>Cancel</button>
                  </> : <>
                    {(!u.key_admin || meKey) && <button onClick={() => setEdit({ id: u.id, role: u.key_admin ? "key_admin" : u.role, credits: String(u.credits ?? ""), name: u.name })} style={btn(false)}>Edit</button>}
                    {u.id !== me && (!u.key_admin || meKey) && <><button disabled={busy} onClick={() => (u.disabled || window.confirm(`Disable ${u.email}? They are signed out everywhere and cannot sign in until enabled again.`)) && run({ op: "user_update", id: u.id, disabled: !u.disabled }, () => `${u.email} ${u.disabled ? "enabled" : "disabled and signed out"}.`)} style={btn(false)}>{u.disabled ? "Enable" : "Disable"}</button>
                    <button disabled={busy} onClick={() => setDeleting(u)} style={btn(false, true)}>Delete</button></>}
                  </>}
                </div>
              </td>
            </tr>
          ))} />
        )}
      </div>
      {deleting && <DeleteUserDialog user={deleting} onClose={() => setDeleting(null)} onDone={(m) => { setDeleting(null); setMsg(m); load(); }} />}
    </>
  );
}

function SitesTable({ sites, onOpenSite, actions }) {
  return (
    <Table min={1180} head={["Website", "Plugin", "Linked to", "Key", "Google / Bing", "Scores", "Last job", "Recommendations", "Cost (month)", ...(actions ? [""] : [])]} rows={sites.map((s) => (
      <tr key={s.site_id} style={{ borderTop: "1px solid #F1F1F4" }}>
        <td className={td}><button onClick={() => onOpenSite(s.site_id)} style={{ fontWeight: 600, textDecoration: "underline", textAlign: "left" }}>{s.host}</button>
          <div style={{ color: "#6B7280", fontSize: 12 }}>{s.site_name || ""}{s.pages != null ? ` · ${s.pages} pages` : ""}</div>
          <div style={{ color: "#9CA3AF", fontSize: 11.5 }}>connected {stamp(s.connected_at || s.created_at)}</div></td>
        <td className={td}>{s.live ? <Pill tone="ok">{s.platform === "other" ? "verified" : "live"}</Pill> : s.status === "connected" ? <Pill tone="warn">silent</Pill> : <Pill tone="bad">{s.status}</Pill>}
          <div style={{ color: "#6B7280", fontSize: 12, marginTop: 2 }}>v{s.plugin_version || "?"}, seen {when(s.last_seen_at)}</div></td>
        <td className={td}>{s.linked_email ? <><div>{s.linked_email}</div><div style={{ color: "#9CA3AF", fontSize: 11.5 }}>since {stamp(s.linked_at)}</div></> : <span style={{ color: "#9CA3AF" }}>not linked{s.unlinked_by ? ` (unlinked by ${s.unlinked_by})` : ""}</span>}</td>
        <td className={td}>{s.key ? <><Pill tone={s.key.state === "active" ? "ok" : "bad"}>{s.key.state}</Pill><div style={{ color: "#6B7280", fontSize: 12 }}>{s.key.client_name || s.key.prefix}, until {stamp(s.key.expires_at).split(",")[0]}</div></> : ""}</td>
        <td className={td} style={{ fontSize: 12 }}>{s.google ? <div>Google: {s.google.gsc || "no GSC"}{s.google.ga4 ? `, GA4 ${s.google.ga4}` : ""}</div> : <div style={{ color: "#9CA3AF" }}>Google not connected</div>}
          {s.bing ? <div>Bing: {s.bing.site_url}</div> : <div style={{ color: "#9CA3AF" }}>Bing not connected</div>}</td>
        <td className={td}>{s.scores ? <>{scoresLine(s.scores, ", ")}{provisionalLine(s.scores) && <div style={{ color: "#6B7280", fontSize: 11.5 }}>provisional after applied fixes: {provisionalLine(s.scores)}</div>}</> : <span style={{ color: "#9CA3AF" }}>none yet</span>}</td>
        <td className={td}>{s.last_job ? <><Pill tone={["done", "succeeded", "ok"].includes(s.last_job.status) ? "ok" : ["error", "failed"].includes(s.last_job.status) ? "bad" : "warn"}>{s.last_job.type} {s.last_job.status}</Pill><div style={{ color: "#6B7280", fontSize: 12 }}>{when(s.last_job.at)}</div></> : ""}</td>
        <td className={td} style={{ fontSize: 12 }}>{Object.entries(s.recommendations || {}).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}</td>
        <td className={td}>{s.cost ? `$${s.cost.spent_usd} of $${s.cost.cap_usd}` : ""}{s.cost?.total_usd != null && <div style={{ color: "#9CA3AF", fontSize: 11.5 }}>${s.cost.total_usd} all time</div>}</td>
        {actions && <td className={td}>{actions(s)}</td>}
      </tr>
    ))} />
  );
}

function Sites({ onOpenSite }) {
  const [sites, setSites] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [linking, setLinking] = useState(null); // { site_id, email }
  const [deleting, setDeleting] = useState(null); // site row
  const load = useCallback(() => call("GET", { section: "sites" }).then((d) => setSites(d.sites)).catch((e) => setMsg(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const run = async (payload, done) => {
    setBusy(true); setMsg("");
    try { const r = await call("POST", payload); setMsg(done(r)); await load(); return true; } catch (e) { setMsg(e.message); return false; } finally { setBusy(false); }
  };
  if (!sites) return <div className="mt-3" style={{ color: "#6B7280", fontSize: 13.5 }}>{msg || "Loading…"}</div>;
  return (
    <div className="mt-3">
      {msg && <div className="mb-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      {sites.length === 0 ? <div style={{ fontSize: 13, color: "#6B7280" }}>No website has connected the plugin yet.</div> : (
        <SitesTable sites={sites} onOpenSite={onOpenSite} actions={(s) => (
          <div className="flex gap-1.5 flex-wrap" style={{ minWidth: 200 }}>
            {linking?.site_id === s.site_id ? (
              <form className="flex gap-1.5" onSubmit={async (e) => { e.preventDefault(); if (await run({ op: "site_link", site_id: s.site_id, email: linking.email }, () => `${s.host} linked to ${linking.email}.`)) setLinking(null); }}>
                <input required type="email" value={linking.email} onChange={(e) => setLinking({ ...linking, email: e.target.value })} placeholder="account email" style={{ ...inputStyle, width: 170 }} />
                <button type="submit" disabled={busy} style={btn(true)}>Link</button>
                <button type="button" onClick={() => setLinking(null)} style={btn(false)}>Cancel</button>
              </form>
            ) : <>
              <button onClick={() => onOpenSite(s.site_id)} style={btn(false)}>Open</button>
              <button onClick={() => setLinking({ site_id: s.site_id, email: s.linked_email || "" })} style={btn(false)}>{s.linked_email ? "Change owner" : "Link to user"}</button>
              {s.linked_email && <button disabled={busy} onClick={() => window.confirm(`Unlink ${s.host} from ${s.linked_email}? The plugin stays connected; the user no longer sees the website.`) && run({ op: "site_unlink", site_id: s.site_id }, () => `${s.host} unlinked.`)} style={btn(false)}>Unlink</button>}
              {s.status === "connected" && <button disabled={busy} onClick={() => window.confirm(`Stop the plugin connection for ${s.host}? Its data is kept and the site can connect again with a valid key.`) && run({ op: "site_disconnect", site_id: s.site_id }, () => `${s.host} disconnected.`)} style={btn(false, true)}>Disconnect</button>}
              {s.status !== "connected" && <button disabled={busy} onClick={() => setDeleting(s)} style={btn(false, true)}>Delete</button>}
            </>}
          </div>
        )} />
      )}
      {deleting && <DeleteSiteDialog site={deleting} onClose={() => setDeleting(null)} onDone={(m) => { setDeleting(null); setMsg(m); load(); }} />}
    </div>
  );
}

// Saved SEO reports. They carry no account, so they can be opened and deleted, not reassigned.
function Reports() {
  const [q, setQ] = useState("");
  const [list, setList] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => call("GET", { section: "reports", q }).then((d) => setList(d.reports)).catch((e) => setMsg(e.message)), [q]);
  useEffect(() => { const t = setTimeout(load, 300); return () => clearTimeout(t); }, [load]);
  const del = async (r) => {
    if (!window.confirm(`Delete the report for ${r.client_domain || "this website"} (${r.id})? Its link stops working for everyone. This cannot be undone.`)) return;
    setBusy(true); setMsg("");
    try { const x = await call("POST", { op: "report_delete", id: r.id }); setMsg(`Report deleted (${x.deleted} saved copies).`); await load(); } catch (e) { setMsg(e.message); } finally { setBusy(false); }
  };
  return (
    <>
      <div className="flex gap-2 flex-wrap items-center mt-3">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search website or report id" style={{ ...inputStyle, minWidth: 260 }} />
        {list && <span style={{ fontSize: 12.5, color: "#6B7280" }}>{list.length} reports{list.length === 300 ? ", newest 300 shown" : ""}</span>}
      </div>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6 }}>Reports are saved by link, not by account, so they cannot be moved to another account.</div>
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      <div className="mt-3">
        {!list ? <div style={{ color: "#6B7280", fontSize: 13.5 }}>{msg ? "" : "Loading…"}</div> : list.length === 0 ? <div style={{ fontSize: 13, color: "#6B7280" }}>No saved report for this search.</div> : (
          <Table min={760} head={["Website", "Type", "Saved", "Report", ""]} rows={list.map((r) => (
            <tr key={r.id} style={{ borderTop: "1px solid #F1F1F4" }}>
              <td className={td} style={{ fontWeight: 600 }}>{r.client_domain || <span style={{ color: "#9CA3AF", fontWeight: 400 }}>unknown</span>}</td>
              <td className={td}>{r.type || ""}</td>
              <td className={td} style={{ whiteSpace: "nowrap" }}>{stamp(r.saved_at)}{r.copies > 1 && <div style={{ color: "#9CA3AF", fontSize: 11.5 }}>{r.copies} saved copies</div>}</td>
              <td className={td}>{r.opens === false
                ? <span style={{ fontSize: 12.5, wordBreak: "break-all", color: "#6B7280" }}>{r.id}<div style={{ fontSize: 11.5 }}>Older than 30 days, no longer opens</div></span>
                : <a href={`/report/${r.id}`} target="_blank" rel="noreferrer" style={{ textDecoration: "underline", fontSize: 12.5, wordBreak: "break-all" }}>{r.id}</a>}</td>
              <td className={td}><button disabled={busy} onClick={() => del(r)} style={btn(false, true)}>Delete</button></td>
            </tr>
          ))} />
        )}
      </div>
    </>
  );
}

function Activity({ onUser }) {
  const [d, setD] = useState(null);
  const [f, setF] = useState({ q: "", type: "", days: "7" });
  const [picked, setPicked] = useState(new Set());
  const [msg, setMsg] = useState("");
  const load = useCallback(() => call("GET", { section: "activity", ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)) }).then((x) => { setD(x); setPicked(new Set()); }).catch((e) => setMsg(e.message)), [f]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  const del = async () => {
    if (!window.confirm(`Delete ${picked.size} activity entr${picked.size === 1 ? "y" : "ies"}? This cannot be undone.`)) return;
    try { const r = await call("POST", { op: "activity_delete", ids: [...picked] }); setMsg(`${r.deleted} entries deleted.`); load(); } catch (e) { setMsg(e.message); }
  };
  return (
    <>
      <div className="flex gap-2 flex-wrap items-center mt-3">
        <input value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} placeholder="Search email, action or page" style={{ ...inputStyle, minWidth: 260 }} />
        <select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })} style={inputStyle}>
          <option value="">All types</option>{(d?.types || []).map((t) => <option key={t}>{t}</option>)}
        </select>
        <select value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} style={inputStyle}>
          <option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="">All time</option>
        </select>
        {picked.size > 0 && <button onClick={del} style={btn(false, true)}>Delete {picked.size} selected</button>}
        {d && <span style={{ fontSize: 12.5, color: "#6B7280" }}>{d.total} entries{d.total > d.activity.length ? `, newest ${d.activity.length} shown` : ""}</span>}
      </div>
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      <div className="mt-3">{d ? <ActivityTable rows={d.activity} selectable picked={picked} setPicked={setPicked} onUser={onUser} /> : <div style={{ color: "#6B7280", fontSize: 13.5 }}>Loading…</div>}</div>
    </>
  );
}

export default function AdminConsole({ onClose, onOpenSite }) {
  const [tab, setTab] = useState("overview");
  const [who, setWho] = useState(""); // "" = everyone, else a user id
  const [people, setPeople] = useState([]);
  const [refreshKey, setRefreshKey] = useState(0);
  const [keys, setKeys] = useState(false);
  const [keyAdmin, setKeyAdmin] = useState(false);
  const loadPeople = useCallback(() => call("GET", { section: "users" }).then((d) => { setPeople(d.users); setKeyAdmin(!!d.me_key_admin); }).catch(() => {}), []);
  useEffect(() => { loadPeople(); }, [loadPeople, refreshKey]);
  const tabs = [["overview", "Overview"], ["users", "Users"], ["sites", "Websites"], ["reports", "Reports"], ["activity", "Activity"], ["costs", "Costs"], ["credits", "Credits"]];
  const pick = (id) => { setWho(id || ""); try { document.querySelector("main")?.scrollTo?.(0, 0); } catch {} };
  const sel = people.find((p) => p.id === who);
  return (
    <div className="px-4 md:px-8 py-6 max-w-[1400px] mx-auto" style={{ fontFamily: FONT, color: "#111" }}>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>Admin</div>
          <div style={{ fontSize: 13, color: "#6B7280" }}>Who uses DoctorFizz, what they did and when, and every connected website. Only admins see this page.</div>
        </div>
        <div className="flex gap-2">
          {keyAdmin && <button onClick={() => setKeys(true)} style={btn(false)}>Plugin API keys</button>}
          <button onClick={onClose} style={btn(false)}>Close</button>
        </div>
      </div>

      <div className="rounded-xl p-3 mt-4 flex items-center gap-3 flex-wrap" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        <label htmlFor="admin-who" style={{ fontSize: 13, fontWeight: 700 }}>Client / user</label>
        <select id="admin-who" value={who} onChange={(e) => pick(e.target.value)} style={{ ...inputStyle, minWidth: 340, fontWeight: 600 }}>
          <option value="">Everyone (all clients and users)</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>{p.name} ({p.email}){p.sites?.length ? ` · ${p.sites.join(", ")}` : ""}{p.disabled ? " · disabled" : ""}</option>
          ))}
        </select>
        {sel && <button onClick={() => pick("")} style={btn(false)}>Back to everyone</button>}
        <span style={{ fontSize: 12.5, color: "#6B7280" }}>{people.length} accounts</span>
      </div>

      {who ? (
        <UserView key={who} id={who} onOpenSite={onOpenSite} onChanged={() => setRefreshKey((k) => k + 1)} onGone={() => { pick(""); setRefreshKey((k) => k + 1); }} />
      ) : (<>
        <div className="flex gap-1 mt-4 flex-wrap" role="tablist">
          {tabs.map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className="rounded-lg px-3 py-2"
              style={{ fontSize: 13, fontWeight: 600, background: tab === k ? "#111" : "transparent", color: tab === k ? "#fff" : "#4B5563" }}>{l}</button>
          ))}
        </div>
        {tab === "overview" && <Overview go={setTab} />}
        {tab === "users" && <Users onPick={pick} refreshKey={refreshKey} />}
        {tab === "sites" && <Sites onOpenSite={onOpenSite} />}
        {tab === "reports" && <Reports />}
        {tab === "activity" && <Activity onUser={pick} />}
        {tab === "costs" && <CostsPanel people={people} />}
        {tab === "credits" && <CreditsPanel />}
      </>)}
      {keys && <PluginKeysPanel onClose={() => setKeys(false)} onOpenSite={(id) => { setKeys(false); onOpenSite(id); }} />}
    </div>
  );
}
