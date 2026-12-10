// src/app/components/admin/AdminConsole.js
// Admin console (admins only), opened from the sidebar "Admin" item as a full
// page: who uses DoctorFizz, when, what they did and from where, which website
// is linked to whom, plugin status, Google and Bing, scores and cost. Users,
// website links and activity entries can be created, edited and deleted here.
// Data: /api/admin/console (admin-gated on the server). Real data only.
"use client";

import { useCallback, useEffect, useState } from "react";
import PluginKeysPanel from "./PluginKeysPanel";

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
const TYPE_TONE = { login: "ok", signup: "info", website: "warn", plugin: "info", admin: "bad" };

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

function UserView({ id, onOpenSite, onChanged, onGone }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [sub, setSub] = useState("summary");
  const [type, setType] = useState("");
  const [edit, setEdit] = useState(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => call("GET", { section: "user", id }).then((x) => { setD(x); setErr(""); }).catch((e) => setErr(e.message)), [id]);
  useEffect(() => { setD(null); setSub("summary"); setEdit(null); setMsg(""); load(); }, [load]);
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
  const subs = [["summary", "Summary"], ["websites", `Websites (${d.sites.length})`], ["activity", `Activity (${acts.length})`], ["devices", "Devices"], ["manage", "Manage"]];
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

      {sub === "manage" && (
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))" }}>
          <Card title="Edit account">
            {(() => { const e = edit || { name: u.name, role: u.pluginKeyAdmin || u.key_admin ? "key_admin" : u.role, credits: String(u.credits ?? "") }; return (
              <form className="grid gap-2" onSubmit={async (ev) => { ev.preventDefault(); if (await run({ op: "user_update", id: u.id, name: e.name, role: e.role, credits: e.credits === "" ? undefined : e.credits }, () => "Saved.")) setEdit(null); }}>
                <label style={{ fontSize: 12.5 }}>Name<br /><input value={e.name} onChange={(x) => setEdit({ ...e, name: x.target.value })} style={{ ...inputStyle, width: "100%" }} /></label>
                <label style={{ fontSize: 12.5 }}>Role<br /><select value={e.role} onChange={(x) => setEdit({ ...e, role: x.target.value })} style={{ ...inputStyle, width: "100%" }}><option value="user">User</option><option value="admin">Admin</option><option value="key_admin">Key admin</option></select></label>
                <label style={{ fontSize: 12.5 }}>Credits<br /><input type="number" min="0" value={e.credits} onChange={(x) => setEdit({ ...e, credits: x.target.value })} style={{ ...inputStyle, width: "100%" }} /></label>
                <div><button type="submit" disabled={busy || !edit} style={btn(true)}>{busy ? "Saving…" : "Save changes"}</button></div>
              </form>
            ); })()}
          </Card>
          <Card title="Access">
            {d.is_me ? <div style={{ fontSize: 13, color: "#6B7280" }}>This is your own account. It cannot be disabled or deleted from here.</div> : <>
              <div style={{ fontSize: 13, color: "#6B7280", marginBottom: 10 }}>Disabling signs the user out and blocks sign in. Deleting removes the account, ends its sessions and unlinks its websites; the activity log is kept.</div>
              <div className="flex gap-2 flex-wrap">
                <button disabled={busy} onClick={() => run({ op: "user_update", id: u.id, disabled: !u.disabled }, () => (u.disabled ? "Account enabled." : "Account disabled and signed out."))} style={btn(false)}>{u.disabled ? "Enable account" : "Disable account"}</button>
                <button disabled={busy} onClick={async () => { if (window.confirm(`Delete the account ${u.email}? This cannot be undone.`) && (await run({ op: "user_delete", id: u.id }, (r) => `Deleted, ${r.unlinked} website(s) unlinked.`))) onGone?.(); }} style={btn(false, true)}>Delete account</button>
              </div>
            </>}
          </Card>
        </div>
      )}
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
  const load = useCallback(() => call("GET", { section: "users", q }).then((d) => { setList(d.users); setMe(d.me); }).catch((e) => setMsg(e.message)), [q]);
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
          onSubmit={async (e) => { e.preventDefault(); if (await run({ op: "user_create", ...form }, () => `Account created for ${form.email}. They sign in with Google, or with Forgot password to set one.`)) setForm(null); }}>
          <label style={{ fontSize: 12.5 }}>Email<br /><input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12.5 }}>Name<br /><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={inputStyle} /></label>
          <label style={{ fontSize: 12.5 }}>Role<br /><select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} style={inputStyle}><option value="user">User</option><option value="admin">Admin</option><option value="key_admin">Key admin</option></select></label>
          <label style={{ fontSize: 12.5 }}>Credits<br /><input type="number" min="0" value={form.credits} onChange={(e) => setForm({ ...form, credits: e.target.value })} placeholder="default" style={{ ...inputStyle, width: 110 }} /></label>
          <button type="submit" disabled={busy} style={btn(true)}>{busy ? "Creating…" : "Create"}</button>
          <button type="button" onClick={() => setForm(null)} style={btn(false)}>Cancel</button>
        </form>
      )}
      {msg && <div className="mt-2" style={{ fontSize: 13, color: "#374151" }}>{msg}</div>}
      <div className="mt-3">
        {!list ? <div style={{ color: "#6B7280", fontSize: 13.5 }}>Loading…</div> : (
          <Table min={980} head={["User", "Role", "Credits", "Sign in", "Joined", "Last login", "Last active", "Actions", "Websites", ""]} rows={list.map((u) => (
            <tr key={u.id} style={{ borderTop: "1px solid #F1F1F4", opacity: u.disabled ? 0.55 : 1 }}>
              <td className={td}><button onClick={() => onPick(u.id)} style={{ textAlign: "left" }}><div style={{ fontWeight: 600, textDecoration: "underline" }}>{u.name}</div><div style={{ color: "#6B7280", fontSize: 12 }}>{u.email}</div></button>{u.disabled && <Pill tone="bad">disabled</Pill>}</td>
              {edit?.id === u.id ? <>
                <td className={td}><select value={edit.role} onChange={(e) => setEdit({ ...edit, role: e.target.value })} style={inputStyle}><option value="user">user</option><option value="admin">admin</option><option value="key_admin">key admin</option></select></td>
                <td className={td}><input type="number" min="0" value={edit.credits} onChange={(e) => setEdit({ ...edit, credits: e.target.value })} style={{ ...inputStyle, width: 90 }} /></td>
              </> : <>
                <td className={td}><Pill tone={u.role === "admin" || u.key_admin ? "info" : "idle"}>{u.key_admin ? "key admin" : u.role === "admin" ? "admin" : "user"}</Pill>{u.id === me && <div style={{ fontSize: 11.5, color: "#6B7280", marginTop: 2 }}>you</div>}</td>
                <td className={td}>{u.role === "admin" ? "unlimited" : u.credits}</td>
              </>}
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
                    <button onClick={() => setEdit({ id: u.id, role: u.key_admin ? "key_admin" : u.role, credits: String(u.credits ?? ""), name: u.name })} style={btn(false)}>Edit</button>
                    {u.id !== me && <><button disabled={busy} onClick={() => run({ op: "user_update", id: u.id, disabled: !u.disabled }, () => `${u.email} ${u.disabled ? "enabled" : "disabled and signed out"}.`)} style={btn(false)}>{u.disabled ? "Enable" : "Disable"}</button>
                    <button disabled={busy} onClick={() => window.confirm(`Delete the account ${u.email}? Their sessions end and their websites are unlinked. Their activity log is kept. This cannot be undone.`) && run({ op: "user_delete", id: u.id }, (r) => `${u.email} deleted, ${r.unlinked} website(s) unlinked.`)} style={btn(false, true)}>Delete</button></>}
                  </>}
                </div>
              </td>
            </tr>
          ))} />
        )}
      </div>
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
            </>}
          </div>
        )} />
      )}
    </div>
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
  const loadPeople = useCallback(() => call("GET", { section: "users" }).then((d) => setPeople(d.users)).catch(() => {}), []);
  useEffect(() => { loadPeople(); }, [loadPeople, refreshKey]);
  const tabs = [["overview", "Overview"], ["users", "Users"], ["sites", "Websites"], ["activity", "Activity"]];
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
          <button onClick={() => setKeys(true)} style={btn(false)}>Plugin API keys</button>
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
        {tab === "activity" && <Activity onUser={pick} />}
      </>)}
      {keys && <PluginKeysPanel onClose={() => setKeys(false)} onOpenSite={(id) => { setKeys(false); onOpenSite(id); }} />}
    </div>
  );
}
