// src/app/components/admin/CreditsPanel.js
// Admin "Credits" tab (owner 2026-12-15): per user balance, holds and monthly allowance with allowance and top up
// controls; the read only credit ledger with CSV export; the credit price table (key admin edits; a price that is
// not set blocks the action); the cost rates (VPS, Moz, proxy; key admin) and the margin view, credits charged vs the
// real cost in five parts. Data: /api/admin/credits/**, /api/admin/costs/rates.
"use client";

import { useCallback, useEffect, useState } from "react";
import { usd } from "./CostsPanel";

const RUST = "#C35328";
const inputStyle = { fontSize: 13, border: "1px solid #E5E7EB", borderRadius: 8, padding: "6px 10px", background: "#fff", color: "#111", width: 110 };
const btn = (primary) => ({ background: primary ? RUST : "#fff", color: primary ? "#fff" : "#111", border: primary ? "none" : "1px solid #E5E7EB", borderRadius: 8, padding: "6px 12px", fontSize: 12.5, fontWeight: 600, whiteSpace: "nowrap" });
const td = "px-3 py-2 align-top";
const card = { border: "1px solid #E5E7EB", borderRadius: 14, padding: 16, background: "#fff", marginTop: 16 };
const title = (t, sub) => <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>{t} {sub && <span style={{ fontWeight: 400, color: "#6B7280", fontSize: 12.5 }}>{sub}</span>}</div>;

async function call(path, body) {
  const r = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Request failed.");
  return d;
}

function Accounts({ onLedger }) {
  const [d, setD] = useState(null); const [err, setErr] = useState(""); const [edit, setEdit] = useState({});
  const load = useCallback(() => call("/api/admin/credits").then(setD).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const act = async (user_id, op) => {
    setErr("");
    const e = edit[user_id] || {};
    try { await call("/api/admin/credits", op === "allowance" ? { user_id, op, monthly: e.monthly } : { user_id, op, credits: e.topup, note: e.note || null }); setEdit((x) => ({ ...x, [user_id]: {} })); load(); }
    catch (x) { setErr(x.message); }
  };
  const set = (id, k, v) => setEdit((x) => ({ ...x, [id]: { ...(x[id] || {}), [k]: v } }));
  return (
    <div style={card}>
      {title("Client credits", d ? (d.enforcing ? "enforced: paid actions stop at 0 credits" : "shadow mode: spending is recorded, nothing is blocked until CREDITS_ENFORCE=1") : "")}
      {err && <div style={{ color: "#B91C1C", fontSize: 13, marginTop: 8 }}>{err}</div>}
      {!d ? <div style={{ fontSize: 13, color: "#6B7280", marginTop: 8 }}>Loading</div> : (
        <div className="overflow-x-auto mt-3"><table className="w-full" style={{ fontSize: 13 }}>
          <thead><tr style={{ color: "#6B7280", textAlign: "left" }}><th className={td}>User</th><th className={td}>Available</th><th className={td}>Allowance left</th><th className={td}>Top up left</th><th className={td}>Held</th><th className={td}>Monthly allowance</th><th className={td}>One time top up</th><th className={td}></th></tr></thead>
          <tbody>{d.accounts.map((a) => (
            <tr key={a.user_id} style={{ borderTop: "1px solid #F3F4F6" }}>
              <td className={td}>{a.email}<div style={{ color: "#9CA3AF", fontSize: 11.5 }}>{a.role}{a.disabled ? ", disabled" : ""}</div></td>
              <td className={td} style={{ fontWeight: 700, color: a.available > 0 ? "#111" : "#B91C1C" }}>{a.available}</td>
              <td className={td}>{a.allowance_left}</td><td className={td}>{a.topup_left}</td>
              <td className={td}>{a.held}{a.open_holds ? ` (${a.open_holds})` : ""}</td>
              <td className={td}><input aria-label={`Monthly allowance for ${a.email}`} style={inputStyle} inputMode="numeric" placeholder={String(a.allowance_monthly)} value={edit[a.user_id]?.monthly ?? ""} onChange={(e) => set(a.user_id, "monthly", e.target.value)} /> <button style={btn(false)} disabled={!edit[a.user_id]?.monthly} onClick={() => act(a.user_id, "allowance")}>Set</button></td>
              <td className={td}><input aria-label={`Top up for ${a.email}`} style={inputStyle} inputMode="numeric" placeholder="credits" value={edit[a.user_id]?.topup ?? ""} onChange={(e) => set(a.user_id, "topup", e.target.value)} /> <button style={btn(true)} disabled={!edit[a.user_id]?.topup} onClick={() => act(a.user_id, "topup")}>Add</button></td>
              <td className={td}><button style={btn(false)} onClick={() => onLedger(a)}>Ledger</button></td>
            </tr>))}</tbody>
        </table></div>)}
    </div>
  );
}

function Ledger({ who, onClose }) {
  const [rows, setRows] = useState(null); const [err, setErr] = useState("");
  const q = who ? `user_id=${encodeURIComponent(who.user_id)}` : "";
  useEffect(() => { call(`/api/admin/credits/ledger?${q}&limit=300`).then((d) => setRows(d.rows)).catch((e) => setErr(e.message)); }, [q]);
  return (
    <div style={card}>
      <div className="flex items-center gap-2 flex-wrap">{title("Credit ledger", who ? who.email : "everyone, newest first")}
        <a href={`/api/admin/credits/ledger?${q}&limit=2000&format=csv`} style={{ ...btn(false), textDecoration: "none" }}>Export CSV</a>
        {who && <button style={btn(false)} onClick={onClose}>Everyone</button>}</div>
      {err && <div style={{ color: "#B91C1C", fontSize: 13, marginTop: 8 }}>{err}</div>}
      <div className="overflow-x-auto mt-3" style={{ maxHeight: 360, overflowY: "auto" }}><table className="w-full" style={{ fontSize: 12.5 }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left" }}><th className={td}>When</th><th className={td}>Kind</th><th className={td}>Action</th><th className={td}>Credits</th><th className={td}>Website</th><th className={td}>By</th><th className={td}>Note</th></tr></thead>
        <tbody>{(rows || []).map((r) => (
          <tr key={r.id} style={{ borderTop: "1px solid #F3F4F6" }}><td className={td}>{new Date(r.at).toLocaleString("en-GB")}</td><td className={td}>{r.kind.replace(/_/g, " ")}</td><td className={td}>{r.action || ""}{r.qty > 1 ? ` x${r.qty}` : ""}</td>
            <td className={td}>{r.credits ?? ""}{r.refunded ? ` (${r.refunded} back)` : ""}</td><td className={td}>{r.host || ""}</td><td className={td}>{r.by || ""}</td><td className={td}>{r.reason || r.note || r.code || ""}</td></tr>))}</tbody>
      </table>{rows && !rows.length && <div style={{ fontSize: 13, color: "#6B7280", padding: 8 }}>No credit activity yet.</div>}</div>
    </div>
  );
}

function Prices() {
  const [d, setD] = useState(null); const [err, setErr] = useState(""); const [edit, setEdit] = useState({});
  const load = useCallback(() => call("/api/admin/credits/prices").then(setD).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const save = async (action, clear = false) => {
    setErr("");
    try { await call("/api/admin/credits/prices", { action, credits: clear ? null : edit[action] }); setEdit((x) => ({ ...x, [action]: "" })); load(); } catch (e) { setErr(e.message); }
  };
  return (
    <div style={card}>
      {title("Credit prices", d ? `1 credit = ${usd(d.usd_per_credit)} of real cost; suggested price = average real cost x ${d.margin}. A price that is not set blocks the action.` : "")}
      {err && <div style={{ color: "#B91C1C", fontSize: 13, marginTop: 8 }}>{err}</div>}
      {d && <div className="overflow-x-auto mt-3"><table className="w-full" style={{ fontSize: 13 }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left" }}><th className={td}>Action</th><th className={td}>Credits</th><th className={td}>Average real cost</th><th className={td}>Suggested</th>{d.can_edit && <th className={td}>Change</th>}</tr></thead>
        <tbody>{d.prices.map((p) => (
          <tr key={p.key} style={{ borderTop: "1px solid #F3F4F6" }}>
            <td className={td}>{p.label}<div style={{ color: "#9CA3AF", fontSize: 11.5 }}>per {p.unit}</div></td>
            <td className={td} style={{ fontWeight: 700, color: p.credits == null ? "#B45309" : "#111" }}>{p.credits == null ? "Pricing not set" : p.credits}</td>
            <td className={td}>{p.avg_real_usd == null ? "no data yet" : `${usd(p.avg_real_usd)} over ${p.samples}`}{p.unknown_parts?.length ? <div style={{ color: "#B45309", fontSize: 11.5 }}>plus unknown: {p.unknown_parts.join(", ")} (rate not set)</div> : null}</td>
            <td className={td}>{p.suggested_credits ?? ""}</td>
            {d.can_edit && <td className={td}><input aria-label={`Credits for ${p.label}`} style={inputStyle} inputMode="numeric" value={edit[p.key] ?? ""} placeholder={p.suggested_credits ? String(p.suggested_credits) : "credits"} onChange={(e) => setEdit((x) => ({ ...x, [p.key]: e.target.value }))} /> <button style={btn(true)} disabled={!edit[p.key]} onClick={() => save(p.key)}>Save</button> {p.credits != null && <button style={btn(false)} onClick={() => save(p.key, true)}>Block</button>}</td>}
          </tr>))}</tbody>
      </table>{!d.can_edit && <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6 }}>Only a key admin can change prices.</div>}</div>}
    </div>
  );
}

function Rates() {
  const [d, setD] = useState(null); const [err, setErr] = useState(""); const [edit, setEdit] = useState({});
  const load = useCallback(() => call("/api/admin/costs/rates").then(setD).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  const save = async (key) => { setErr(""); try { await call("/api/admin/costs/rates", { key, value: edit[key] }); setEdit((x) => ({ ...x, [key]: "" })); load(); } catch (e) { setErr(e.message); } };
  return (
    <div style={card}>
      {title("Cost rates", "used for the real cost of Moz rows, proxy bandwidth and the VPS share; not set = unknown, never 0")}
      {err && <div style={{ color: "#B91C1C", fontSize: 13, marginTop: 8 }}>{err}</div>}
      {d && <div className="mt-3 grid gap-2">{d.keys.map((k) => (
        <div key={k.key} className="flex items-center gap-2 flex-wrap" style={{ fontSize: 13 }}>
          <span style={{ minWidth: 300 }}>{k.label}</span><b style={{ minWidth: 90, color: d.rates[k.key] == null ? "#B45309" : "#111" }}>{d.rates[k.key] == null ? "unknown" : `$${d.rates[k.key]}`}</b>
          {d.can_edit && <><input aria-label={k.label} style={inputStyle} inputMode="decimal" value={edit[k.key] ?? ""} onChange={(e) => setEdit((x) => ({ ...x, [k.key]: e.target.value }))} /><button style={btn(true)} disabled={!edit[k.key]} onClick={() => save(k.key)}>Save</button></>}
        </div>))}</div>}
    </div>
  );
}

function Margin() {
  const [d, setD] = useState(null); const [err, setErr] = useState("");
  useEffect(() => { call("/api/admin/credits/margin").then(setD).catch((e) => setErr(e.message)); }, []);
  const P = ["dataforseo", "anthropic", "moz", "proxy", "vps"], L = { dataforseo: "DataForSEO", anthropic: "Claude", moz: "Moz", proxy: "Proxy", vps: "VPS share" };
  return (
    <div style={card}>
      {title("Margin", d ? `${d.month} (UTC): credits charged vs real cost` : "")}
      {err && <div style={{ color: "#B91C1C", fontSize: 13, marginTop: 8 }}>{err}</div>}
      {d && <div className="overflow-x-auto mt-3"><table className="w-full" style={{ fontSize: 12.5 }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left" }}><th className={td}>User</th><th className={td}>Credits charged</th><th className={td}>Credit value</th>{P.map((p) => <th key={p} className={td}>{L[p]}</th>)}<th className={td}>Real total</th><th className={td}>Margin</th></tr></thead>
        <tbody>{d.rows.map((r) => (
          <tr key={r.user_id} style={{ borderTop: "1px solid #F3F4F6" }}><td className={td}>{r.user_id}</td><td className={td}>{r.credits_charged}</td><td className={td}>{usd(r.credits_value_usd)}</td>
            {P.map((p) => <td key={p} className={td}>{usd(r.real[p])}</td>)}<td className={td}>{usd(r.real_total_usd, r.unknown_parts.length)}</td>
            <td className={td} style={{ fontWeight: 700, color: r.margin_usd == null ? "#B45309" : r.margin_usd < 0 ? "#B91C1C" : "#047857" }}>{r.margin_usd == null ? "unknown" : usd(r.margin_usd)}</td></tr>))}</tbody>
      </table>{!d.rows.length && <div style={{ fontSize: 13, color: "#6B7280", padding: 8 }}>No spend this month yet.</div>}</div>}
    </div>
  );
}

export default function CreditsPanel() {
  const [who, setWho] = useState(null);
  return (<div className="mt-2"><Accounts onLedger={setWho} /><Ledger who={who} onClose={() => setWho(null)} /><Prices /><Rates /><Margin /></div>);
}
