// src/app/components/admin/PluginKeysPanel.js
// Key-admin overlay for the WordPress plugin API keys: how many keys exist,
// where each one is connected, generate a key for a client website with an
// access period (shown once), extend or revoke a key, disconnect a site. Data from /api/admin/plugin-keys (gated server-side).
"use client";

import { useCallback, useEffect, useState } from "react";

const FONT = "var(--font-inter), ui-sans-serif, system-ui, -apple-system, sans-serif";

function fmtWhen(d) {
  if (!d) return "never";
  try {
    const dt = new Date(d), diff = (Date.now() - dt.getTime()) / 1000;
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
    return dt.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  } catch { return "unknown"; }
}

function Stat({ label, value, accent }) {
  return (
    <div className="rounded-xl px-5 py-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontSize: 26, fontWeight: 700, color: accent || "#111", lineHeight: 1 }}>{value}</div>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 6, fontWeight: 500 }}>{label}</div>
    </div>
  );
}

function Pill({ ok, warn, children }) {
  const bg = ok ? "#DCFCE7" : warn ? "#FEF3C7" : "#F3F4F6";
  const fg = ok ? "#166534" : warn ? "#92400E" : "#6B7280";
  return (
    <span className="rounded-full px-2.5 py-0.5" style={{ fontSize: 11.5, fontWeight: 600, background: bg, color: fg }}>
      {children}
    </span>
  );
}

function fmtDate(d) {
  if (!d) return "not set";
  try { return new Date(d).toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" }); } catch { return "unknown"; }
}

// "23 days left" / "ended 4 days ago"
function remaining(d) {
  if (!d) return "";
  const days = Math.ceil((new Date(d).getTime() - Date.now()) / 86400000);
  if (days > 0) return `${days} day${days === 1 ? "" : "s"} left`;
  const ago = Math.abs(days);
  return ago === 0 ? "ended today" : `ended ${ago} day${ago === 1 ? "" : "s"} ago`;
}

const STATE_LABEL = { active: "Active", expired: "Expired", revoked: "Revoked" };
const UNITS = [["days", "Days"], ["months", "Months"], ["years", "Years"]];
const EMPTY_FORM = { client_name: "", websites: [""], client_email: "", amount: 1, unit: "months" };
const MAX_SITES = 25;
const toDateInput = (d) => { try { return new Date(d).toISOString().slice(0, 10); } catch { return ""; } };
const sitesOf = (k) => (k.websites && k.websites.length ? k.websites : [{ url: k.website, host: k.host }]);

// Website URL boxes: "How many websites?" + one input per website.
function WebsiteInputs({ list, onChange }) {
  const setCount = (n) => {
    const next = list.slice(0, n);
    while (next.length < n) next.push("");
    onChange(next);
  };
  return (
    <div className="flex flex-col gap-2" style={{ flex: "1 1 100%" }}>
      <label className="flex items-center gap-2" style={{ fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
        How many websites?
        <select value={list.length} onChange={(e) => setCount(parseInt(e.target.value, 10))} aria-label="Number of websites" style={{ ...inputStyle, padding: "6px 10px" }}>
          {Array.from({ length: MAX_SITES }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <span>The plugin connects only on these websites.</span>
      </label>
      <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}>
        {list.map((w, i) => (
          <input key={i} required maxLength={300} value={w} onChange={(e) => { const next = [...list]; next[i] = e.target.value; onChange(next); }}
            placeholder={`Website ${i + 1}, e.g. example.com`} aria-label={`Website ${i + 1}`} style={inputStyle} />
        ))}
      </div>
    </div>
  );
}

const inputStyle = { fontSize: 14, border: "1px solid #E5E7EB", borderRadius: 10, padding: "9px 12px", background: "#fff", color: "#111" };

export default function PluginKeysPanel({ onClose, onOpenSite }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [form, setForm] = useState(EMPTY_FORM);
  const [extendFor, setExtendFor] = useState(null); // key_id with the extend form open
  const [ext, setExt] = useState({ amount: 1, unit: "months" });
  const [creating, setCreating] = useState(false);
  const [newKey, setNewKey] = useState(null); // { key, record } shown once
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState("");
  const [editFor, setEditFor] = useState(null); // key_id with the edit form open
  const [edit, setEdit] = useState(null);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const r = await fetch("/api/admin/plugin-keys", { cache: "no-store" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || "Failed to load."); setData(null); } else setData(d);
    } catch { setError("Network error."); }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const post = async (payload) => {
    const r = await fetch("/api/admin/plugin-keys", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || "Request failed.");
    return d;
  };

  const create = async (e) => {
    e.preventDefault();
    setCreating(true); setError("");
    try {
      const d = await post({ action: "create", ...form });
      setNewKey(d); setCopied(false);
      setForm(EMPTY_FORM);
      load();
    } catch (err) { setError(err.message); }
    setCreating(false);
  };

  const extend = async (k) => {
    setBusy(k.key_id); setError("");
    try { await post({ action: "extend", key_id: k.key_id, ...ext }); setExtendFor(null); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const revoke = async (k) => {
    if (!window.confirm(`Revoke the key for ${k.client_name}? All its websites are disconnected and unlinked. You can reactivate it later from Edit.`)) return;
    setBusy(k.key_id);
    try { await post({ action: "revoke", key_id: k.key_id }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const openEdit = (k) => {
    if (editFor === k.key_id) { setEditFor(null); return; }
    setEditFor(k.key_id);
    setEdit({ client_name: k.client_name || "", client_email: k.client_email || "", websites: sitesOf(k).map((w) => w.host), expires_at: toDateInput(k.expires_at), reactivate: false });
  };

  const saveEdit = async (k) => {
    const before = sitesOf(k).map((w) => w.host);
    const after = edit.websites.map((w) => w.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""));
    const removed = before.filter((h) => !after.includes(h));
    if (removed.length && !window.confirm(`Remove ${removed.join(", ")}? The plugin there will be disconnected and its account unlinked.`)) return;
    setBusy(k.key_id); setError("");
    try {
      // End of the chosen day, so "until 7 Mar" includes 7 Mar.
      const end = edit.expires_at ? new Date(`${edit.expires_at}T23:59:59`).toISOString() : undefined;
      await post({ action: "update", key_id: k.key_id, client_name: edit.client_name, client_email: edit.client_email, websites: edit.websites, expires_at: end, reactivate: edit.reactivate });
      setEditFor(null); load();
    } catch (err) { setError(err.message); }
    setBusy("");
  };

  const remove = async (k) => {
    if (!window.confirm(`Delete the key for ${k.client_name} permanently? Every website on it is disconnected and unlinked. This cannot be undone.`)) return;
    setBusy(k.key_id);
    try { await post({ action: "delete", key_id: k.key_id }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const unlink = async (s) => {
    if (!window.confirm(`Unlink ${s.host} from ${s.linked_email}? They will need a new code from WordPress to link it again.`)) return;
    setBusy(s.site_id);
    try { await post({ action: "unlink_site", site_id: s.site_id }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  // DataForSEO monthly cap for one website (default 25 USD until changed).
  const editCap = async (s) => {
    const cur = s.budget?.cost_cap_usd ?? 10;
    const v = window.prompt(`Monthly DataForSEO limit for ${s.host} in USD (0 to 1000). Paid checks pause for the rest of the month once it is reached.`, String(cur));
    if (v == null) return;
    setBusy(s.site_id);
    try { await post({ action: "set_cap", host: s.host, cost_cap_usd: Number(v) }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const dismissRenewal = async (r) => {
    setBusy(r.id);
    try { await post({ action: "dismiss_renewal", id: r.id }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const disconnect = async (s) => {
    if (!window.confirm(`Disconnect ${s.host}?`)) return;
    setBusy(s.site_id);
    try { await post({ action: "disconnect_site", site_id: s.site_id }); load(); } catch (err) { setError(err.message); }
    setBusy("");
  };

  const copy = async () => {
    try { await navigator.clipboard.writeText(newKey.key); setCopied(true); } catch { setCopied(false); }
  };

  const keys = data?.keys || [];

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-6 [&_button]:cursor-pointer [&_button:disabled]:cursor-not-allowed" style={{ background: "rgba(10,10,15,0.55)", fontFamily: FONT }}>
      <div className="w-full max-w-[1080px] max-h-[92vh] rounded-2xl overflow-hidden flex flex-col" style={{ background: "#F7F7F9", boxShadow: "0 24px 80px rgba(0,0,0,0.4)" }}>
        <div className="flex items-center justify-between px-6 py-4" style={{ background: "#fff", borderBottom: "1px solid #ECECEF" }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#111" }}>Plugin API keys</div>
            <div style={{ fontSize: 12.5, color: "#6B7280" }}>Keys for the DoctorFizz WordPress plugin and where each one is connected</div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={load} className="rounded-lg px-3 py-2 hover:bg-[#F3F4F6]" style={{ fontSize: 13, fontWeight: 600, color: "#374151", border: "1px solid #E5E7EB" }}>Refresh</button>
            <button onClick={onClose} aria-label="Close" className="rounded-lg h-9 w-9 grid place-items-center hover:bg-[#F3F4F6]" style={{ border: "1px solid #E5E7EB", color: "#374151", fontSize: 18 }}>×</button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {error && <div className="rounded-xl px-4 py-3 mb-4" style={{ background: "#FEF2F2", color: "#B91C1C", fontSize: 13.5 }}>{error}</div>}

          {newKey && (
            <div className="rounded-xl px-5 py-4 mb-5" style={{ background: "#FFFBEB", border: "1px solid #FCD34D" }}>
              <div style={{ fontWeight: 700, fontSize: 14, color: "#92400E" }}>New key for {newKey.record.client_name} ({sitesOf(newKey.record).map((w) => w.host).join(", ")}), valid until {fmtDate(newKey.record.expires_at)}. Copy it now: it will not be shown again.</div>
              <div className="flex items-center gap-2 mt-3 flex-wrap">
                <code className="rounded-lg px-3 py-2 break-all" style={{ background: "#fff", border: "1px solid #FDE68A", fontSize: 13, color: "#111", flex: "1 1 360px" }}>{newKey.key}</code>
                <button onClick={copy} className="rounded-lg px-4 py-2" style={{ background: "#111", color: "#fff", fontSize: 13, fontWeight: 600 }}>{copied ? "Copied" : "Copy"}</button>
                <button onClick={() => setNewKey(null)} className="rounded-lg px-3 py-2" style={{ fontSize: 13, color: "#92400E", fontWeight: 600 }}>Done</button>
              </div>
              <div style={{ fontSize: 12.5, color: "#92400E", marginTop: 8 }}>The client pastes this key in WordPress → DoctorFizz → API key, then clicks Connect.</div>
            </div>
          )}

          {loading && !data && <div className="text-center py-16" style={{ color: "#6B7280" }}>Loading…</div>}

          {data && (
            <>
              {data.renewals?.length > 0 && (
                <div className="rounded-xl px-4 py-3 mb-5" style={{ background: "#FFF7ED", border: "1px solid #FDBA74" }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: "#9A3412", marginBottom: 6 }}>Renewal requests ({data.renewals.length})</div>
                  {data.renewals.map((r) => {
                    const k = keys.find((x) => x.key_id === r.key_id);
                    return (
                      <div key={r.id} className="flex items-center gap-3 flex-wrap py-1.5" style={{ fontSize: 13, color: "#7C2D12" }}>
                        <span><b>{r.name || r.email}</b> ({r.email}) asked to renew <b>{k?.client_name || "a key"}</b> for {r.host}, {fmtWhen(r.created_at)}</span>
                        {k && k.status === "active" && <button onClick={() => { setExtendFor(k.key_id); }} className="rounded-lg px-3 py-1" style={{ background: "#111", color: "#fff", fontWeight: 600, fontSize: 12.5 }}>Extend</button>}
                        {k && k.status !== "active" && <button onClick={() => openEdit(k)} className="rounded-lg px-3 py-1" style={{ background: "#111", color: "#fff", fontWeight: 600, fontSize: 12.5 }}>Edit key</button>}
                        <button onClick={() => dismissRenewal(r)} disabled={busy === r.id} className="rounded-lg px-3 py-1" style={{ border: "1px solid #FDBA74", fontWeight: 600, fontSize: 12.5 }}>Dismiss</button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5">
                <Stat label="API keys" value={data.totals?.keys ?? 0} />
                <Stat label="Active keys" value={data.totals?.active_keys ?? 0} accent="#166534" />
                <Stat label="Expired keys" value={data.totals?.expired_keys ?? 0} accent="#B45309" />
                <Stat label="Connected sites" value={data.totals?.connected_sites ?? 0} accent="#C35328" />
              </div>

              <form onSubmit={create} className="rounded-xl p-4 mb-5" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
                <div style={{ fontWeight: 700, fontSize: 14.5, color: "#111", marginBottom: 12 }}>Generate a new API key</div>
                <div className="flex flex-wrap items-end gap-3">
                  <label className="flex flex-col gap-1" style={{ flex: "2 1 200px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                    Client name
                    <input required maxLength={120} value={form.client_name} onChange={(e) => setForm({ ...form, client_name: e.target.value })} placeholder="e.g. Acenteus" style={inputStyle} />
                  </label>
                  <label className="flex flex-col gap-1" style={{ flex: "2 1 200px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                    Client email (optional)
                    <input type="email" maxLength={200} value={form.client_email} onChange={(e) => setForm({ ...form, client_email: e.target.value })} placeholder="name@company.com" style={inputStyle} />
                  </label>
                  <div className="flex flex-col gap-1" style={{ flex: "1 1 190px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                    Access for
                    <div className="flex gap-2">
                      <input type="number" required min={1} max={form.unit === "days" ? 3650 : form.unit === "months" ? 120 : 10} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} aria-label="Access period" style={{ ...inputStyle, width: 80 }} />
                      <select value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} aria-label="Period unit" style={{ ...inputStyle, flex: 1 }}>
                        {UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </div>
                  </div>
                  <button type="submit" disabled={creating} className="rounded-lg px-5" style={{ background: "#C35328", color: "#fff", fontSize: 14, fontWeight: 600, height: 41, opacity: creating ? 0.7 : 1 }}>
                    {creating ? "Generating…" : "Generate key"}
                  </button>
                  <WebsiteInputs list={form.websites} onChange={(websites) => setForm({ ...form, websites })} />
                </div>
              </form>

              {keys.length === 0 ? (
                <div className="rounded-xl text-center py-12" style={{ background: "#fff", border: "1px solid #ECECEF", color: "#6B7280", fontSize: 14 }}>
                  No API keys yet. Generate one above and give it to the client.
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {keys.map((k) => (
                    <div key={k.key_id} className="rounded-xl overflow-hidden" style={{ background: "#fff", border: "1px solid #ECECEF", opacity: k.state === "active" ? 1 : 0.75 }}>
                      <div className="px-4 py-3 flex items-center justify-between flex-wrap gap-2" style={{ borderBottom: k.sites.length ? "1px solid #F1F1F4" : "none" }}>
                        <div className="flex items-center gap-2.5 flex-wrap">
                          <span style={{ fontWeight: 700, fontSize: 14.5, color: "#111" }}>{k.client_name}</span>
                          {sitesOf(k).map((w) => (
                            <a key={w.host} href={w.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 13, color: "#374151", fontWeight: 600 }}>{w.host}</a>
                          ))}
                          <span style={{ fontSize: 12, color: "#6B7280" }}>{sitesOf(k).length} website{sitesOf(k).length === 1 ? "" : "s"}</span>
                          <code style={{ fontSize: 12.5, color: "#6B7280" }}>{k.prefix}…</code>
                          <Pill ok={k.state === "active"} warn={k.state === "expired"}>{STATE_LABEL[k.state] || k.state}</Pill>
                        </div>
                        <div className="flex items-center gap-3 flex-wrap" style={{ fontSize: 12.5, color: "#6B7280" }}>
                          {k.client_email && <span>{k.client_email}</span>}
                          {k.duration && <span>{k.duration.amount} {k.duration.amount === 1 ? k.duration.unit.replace(/s$/, "") : k.duration.unit}</span>}
                          <span>{fmtDate(k.starts_at)} → {fmtDate(k.expires_at)}{k.state !== "revoked" ? ` (${remaining(k.expires_at)})` : ""}</span>
                          <span>last used {fmtWhen(k.last_used_at)}</span>
                          {k.status === "active" && (
                            <button onClick={() => setExtendFor(extendFor === k.key_id ? null : k.key_id)} className="rounded-lg px-3 py-1.5 hover:bg-[#F3F4F6]" style={{ color: "#374151", fontWeight: 600, border: "1px solid #E5E7EB" }}>
                              Extend
                            </button>
                          )}
                          <button onClick={() => openEdit(k)} className="rounded-lg px-3 py-1.5 hover:bg-[#F3F4F6]" style={{ color: "#374151", fontWeight: 600, border: "1px solid #E5E7EB" }}>
                            Edit
                          </button>
                          {k.status === "active" && (
                            <button onClick={() => revoke(k)} disabled={busy === k.key_id} className="rounded-lg px-3 py-1.5 hover:bg-[#FEF2F2]" style={{ color: "#DC2626", fontWeight: 600, border: "1px solid #FECACA" }}>
                              Revoke
                            </button>
                          )}
                          <button onClick={() => remove(k)} disabled={busy === k.key_id} className="rounded-lg px-3 py-1.5 hover:bg-[#FEF2F2]" style={{ color: "#991B1B", fontWeight: 600, border: "1px solid #FECACA" }}>
                            Delete
                          </button>
                        </div>
                      </div>
                      {extendFor === k.key_id && (
                        <div className="px-4 py-3 flex items-center gap-2 flex-wrap" style={{ background: "#FAFAFB", borderBottom: "1px solid #F1F1F4", fontSize: 13, color: "#374151" }}>
                          <span>Extend by</span>
                          <input type="number" min={1} value={ext.amount} onChange={(e) => setExt({ ...ext, amount: e.target.value })} aria-label="Extend by" style={{ ...inputStyle, width: 80, padding: "6px 10px" }} />
                          <select value={ext.unit} onChange={(e) => setExt({ ...ext, unit: e.target.value })} aria-label="Extend unit" style={{ ...inputStyle, padding: "6px 10px" }}>
                            {UNITS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                          <span style={{ color: "#6B7280" }}>{k.state === "expired" ? "from today" : `from ${fmtDate(k.expires_at)}`}</span>
                          <button onClick={() => extend(k)} disabled={busy === k.key_id} className="rounded-lg px-4 py-1.5" style={{ background: "#111", color: "#fff", fontWeight: 600 }}>Save</button>
                        </div>
                      )}
                      {editFor === k.key_id && edit && (
                        <form onSubmit={(e) => { e.preventDefault(); saveEdit(k); }} className="px-4 py-3 flex flex-wrap items-end gap-3" style={{ background: "#FAFAFB", borderBottom: "1px solid #F1F1F4" }}>
                          <label className="flex flex-col gap-1" style={{ flex: "2 1 180px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                            Client name
                            <input required maxLength={120} value={edit.client_name} onChange={(e) => setEdit({ ...edit, client_name: e.target.value })} style={inputStyle} />
                          </label>
                          <label className="flex flex-col gap-1" style={{ flex: "2 1 180px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                            Client email (optional)
                            <input type="email" maxLength={200} value={edit.client_email} onChange={(e) => setEdit({ ...edit, client_email: e.target.value })} style={inputStyle} />
                          </label>
                          <label className="flex flex-col gap-1" style={{ flex: "1 1 160px", fontSize: 12.5, color: "#6B7280", fontWeight: 500 }}>
                            Access until
                            <input type="date" required value={edit.expires_at} onChange={(e) => setEdit({ ...edit, expires_at: e.target.value })} style={inputStyle} />
                          </label>
                          {k.status !== "active" && (
                            <label className="flex items-center gap-2" style={{ fontSize: 13, color: "#374151", fontWeight: 500 }}>
                              <input type="checkbox" checked={edit.reactivate} onChange={(e) => setEdit({ ...edit, reactivate: e.target.checked })} /> Reactivate key (sites reconnect with it)
                            </label>
                          )}
                          <WebsiteInputs list={edit.websites} onChange={(websites) => setEdit({ ...edit, websites })} />
                          <div className="flex gap-2">
                            <button type="submit" disabled={busy === k.key_id} className="rounded-lg px-4 py-2" style={{ background: "#111", color: "#fff", fontWeight: 600, fontSize: 13 }}>Save changes</button>
                            <button type="button" onClick={() => setEditFor(null)} className="rounded-lg px-3 py-2" style={{ fontSize: 13, color: "#374151", fontWeight: 600, border: "1px solid #E5E7EB" }}>Cancel</button>
                          </div>
                        </form>
                      )}
                      {sitesOf(k).some((w) => !k.sites.some((s) => s.status === "connected" && s.host.replace(/^www\./, "") === w.host)) && k.status === "active" && (
                        <div className="px-4 py-2" style={{ fontSize: 12.5, color: "#6B7280", borderBottom: k.sites.length ? "1px solid #F1F1F4" : "none" }}>
                          Waiting for the plugin on: {sitesOf(k).filter((w) => !k.sites.some((s) => s.status === "connected" && s.host.replace(/^www\./, "") === w.host)).map((w) => w.host).join(", ")}
                        </div>
                      )}
                      {k.sites.length > 0 && (
                        <div className="overflow-x-auto">
                        <table className="w-full" style={{ fontSize: 13, borderCollapse: "collapse", minWidth: 960 }}>
                          <thead><tr style={{ color: "#6B7280", textAlign: "left" }}>
                            <th className="px-4 py-2 font-medium">Connected site</th>
                            <th className="px-2 py-2 font-medium">Status</th>
                            <th className="px-2 py-2 font-medium">Pages synced</th>
                            <th className="px-2 py-2 font-medium">Last seen</th>
                            <th className="px-2 py-2 font-medium">WP / plugin</th>
                            <th className="px-2 py-2 font-medium">Linked account</th>
                            <th className="px-2 py-2 font-medium">DataForSEO spend</th>
                            <th className="px-4 py-2" />
                          </tr></thead>
                          <tbody>
                            {k.sites.map((s) => (
                              <tr key={s.site_id} style={{ borderTop: "1px solid #F1F1F4" }}>
                                <td className="px-4 py-2.5"><a href={s.site_url} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 600, color: "#111" }}>{s.host}</a></td>
                                <td className="px-2 py-2.5"><Pill ok={s.status === "connected"}>{s.status === "connected" ? "Connected" : `Disconnected${s.revoked_by ? ` (${s.revoked_by})` : ""}`}</Pill></td>
                                <td className="px-2 py-2.5" style={{ color: "#374151" }}>{s.last_inventory ? s.last_inventory.items : "not yet"}</td>
                                <td className="px-2 py-2.5" style={{ color: "#374151" }}>{fmtWhen(s.last_seen_at)}</td>
                                <td className="px-2 py-2.5" style={{ color: "#6B7280" }}>{[s.meta?.wp_version, s.meta?.plugin_version].filter(Boolean).join(" / ") || <span style={{ color: "#9CA3AF" }}>not reported yet</span>}</td>
                                <td className="px-2 py-2.5" style={{ color: "#374151" }}>{s.linked_email || <span style={{ color: "#9CA3AF" }}>not linked</span>}</td>
                                <td className="px-2 py-2.5 whitespace-nowrap" style={{ color: "#374151" }}>
                                  {s.budget ? (
                                    <>
                                      <span style={{ color: s.budget.capped ? "#B91C1C" : "#111", fontWeight: 600 }}>${s.budget.spent_usd.toFixed(2)}</span>
                                      <span style={{ color: "#6B7280" }}> of ${s.budget.cost_cap_usd} this month{s.budget.is_default ? " (default cap)" : ""}</span>
                                      <button onClick={() => editCap(s)} disabled={busy === s.site_id} className="ml-2 underline" style={{ fontSize: 12, color: "#374151" }}>Edit cap</button>
                                      <div style={{ fontSize: 12, color: "#6B7280" }}>Total so far: <b style={{ color: "#111" }}>${s.budget.total_spent_usd.toFixed(2)}</b>{s.budget.capped ? <span style={{ color: "#B91C1C" }}> · limit reached, paid checks paused</span> : null}</div>
                                    </>
                                  ) : <span style={{ color: "#9CA3AF" }}>not available</span>}
                                </td>
                                <td className="px-4 py-2.5 text-right whitespace-nowrap">
                                  {onOpenSite && (
                                    <button onClick={() => onOpenSite(s.site_id)} className="rounded-lg px-3 py-1 mr-2 hover:bg-[#F3F4F6]" style={{ fontSize: 12.5, color: "#111", fontWeight: 600, border: "1px solid #E5E7EB" }}>
                                      View data
                                    </button>
                                  )}
                                  {s.linked_email && (
                                    <button onClick={() => unlink(s)} disabled={busy === s.site_id} className="rounded-lg px-3 py-1 mr-2 hover:bg-[#F3F4F6]" style={{ fontSize: 12.5, color: "#374151", fontWeight: 600, border: "1px solid #E5E7EB" }}>
                                      Unlink
                                    </button>
                                  )}
                                  {s.status === "connected" && (
                                    <button onClick={() => disconnect(s)} disabled={busy === s.site_id} className="rounded-lg px-3 py-1 hover:bg-[#F3F4F6]" style={{ fontSize: 12.5, color: "#374151", fontWeight: 600, border: "1px solid #E5E7EB" }}>
                                      Disconnect
                                    </button>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
