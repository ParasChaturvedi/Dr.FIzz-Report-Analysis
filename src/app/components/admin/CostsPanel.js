// src/app/components/admin/CostsPanel.js
// Admin only "Costs" view (REF-06): every paid pull or refresh with its real cost, by user, website and month (IST).
// Data: /api/admin/costs/{summary,pulls,export} (admin gated on the server). A cost the provider did not report and
// no rate covers is shown as "unknown (rate not set)", never as $0 and never as a guess.
"use client";

import { Fragment, useCallback, useEffect, useState } from "react";

const RUST = "#C35328";
const inputStyle = { fontSize: 14, border: "1px solid #E5E7EB", borderRadius: 10, padding: "8px 12px", background: "#fff", color: "#111" };
const btn = (primary) => ({ background: primary ? RUST : "#fff", color: primary ? "#fff" : "#111", border: primary ? "none" : "1px solid #E5E7EB", borderRadius: 10, padding: "7px 14px", fontSize: 13, fontWeight: 600, whiteSpace: "nowrap" });
const td = "px-3 py-2 align-top";
const TRIGGER = { first_pull: "First pull", refresh: "Refresh", scheduled: "Scheduled", rerun: "Rerun", admin_manual: "Admin run", system: "System" };

export const usd = (n, unknown = 0) => {
  if (n == null) return "unknown";
  const v = Number(n);
  const s = `$${v.toFixed(v > 0 && v < 1 ? 4 : 2)}`;
  return unknown ? `${s} + ${unknown} unknown` : s;
};
function istMonthNow() {
  const d = new Date(Date.now() + 5.5 * 3600e3);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
function monthsBack(n = 12) {
  const out = [];
  const d = new Date(Date.now() + 5.5 * 3600e3);
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  for (let i = 0; i < n; i++) { out.push(`${y}-${String(m).padStart(2, "0")}`); m -= 1; if (!m) { m = 12; y -= 1; } }
  return out;
}
const monthText = (k) => { const [y, m] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 1)).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }); };
const unitsText = (u) => Object.entries(u || {}).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k.replace(/_/g, " ")}: ${typeof v === "object" ? Object.entries(v).map(([a, b]) => `${a.replace(/_/g, " ")} ${b}`).join(", ") : v}`).join("; ");

async function get(path, params) {
  const r = await fetch(`${path}?${new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null)))}`, { cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "Request failed.");
  return d;
}

function Box({ label, value, sub }) {
  return (
    <div className="rounded-xl px-4 py-3" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontSize: 22, fontWeight: 700, color: "#111", lineHeight: 1.15 }}>{value}</div>
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 4 }}>{label}</div>
      {sub && <div style={{ fontSize: 11.5, color: "#9CA3AF", marginTop: 2 }}>{sub}</div>}
    </div>
  );
}
function Grid({ head, children, min = 760 }) {
  return (
    <div className="overflow-x-auto rounded-xl" style={{ border: "1px solid #ECECEF", background: "#fff" }}>
      <table className="w-full" style={{ fontSize: 13, borderCollapse: "collapse", minWidth: min }}>
        <thead><tr style={{ color: "#6B7280", textAlign: "left", background: "#FAFAFB" }}>{head.map((h, i) => <th key={i} className="px-3 py-2 font-medium whitespace-nowrap">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

// REF-06c: one report from onboarding step 1 to the final report, stage by stage, with the running total.
function StageBreakdown({ data }) {
  const rows = data?.stages || [];
  if (!rows.length || rows.every((r) => r.stage === "unstaged")) return null;
  return (
    <div className="mb-2">
      <div style={{ fontWeight: 600, fontSize: 13, color: "#111", margin: "2px 0 6px" }}>By stage, step 1 to the final report</div>
      <Grid min={720} head={["Stage", "Calls", "Stage cost", "Running total", "Main parts"]}>
        {rows.map((r) => (
          <tr key={r.stage} style={{ borderTop: "1px solid #F1F1F4" }}>
            <td className={td} style={{ fontWeight: 600 }}>{r.label}</td>
            <td className={td}>{r.calls}</td>
            <td className={td} style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{usd(r.usd, r.unknown)}{r.inexact ? <span style={{ color: "#92400E", fontWeight: 400 }}> (approx)</span> : null}</td>
            <td className={td} style={{ whiteSpace: "nowrap" }}>{usd(r.running_usd, r.running_unknown)}</td>
            <td className={td} style={{ color: "#4B5563" }}>{r.parts.slice(0, 4).map((x) => `${x.label} ${usd(x.usd, x.unknown)}`).join("; ")}{r.parts.length > 4 ? `; ${r.parts.length - 4} more` : ""}</td>
          </tr>
        ))}
        <tr style={{ borderTop: "2px solid #ECECEF", background: "#FAFAFB" }}>
          <td className={td} style={{ fontWeight: 700 }}>Total</td>
          <td className={td}>{data.calls}</td>
          <td className={td} style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{usd(data.total_usd, data.unknown)}</td>
          <td className={td} colSpan={2} />
        </tr>
      </Grid>
    </div>
  );
}

function PullParts({ id }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { get("/api/admin/costs/pulls", { id }).then(setD).catch((e) => setErr(e.message)); }, [id]);
  if (err) return <div style={{ color: "#B91C1C", fontSize: 13 }}>{err}</div>;
  if (!d) return <div style={{ color: "#6B7280", fontSize: 13 }}>Loading parts...</div>;
  if (!d.parts.length) return <div style={{ color: "#6B7280", fontSize: 13 }}>No paid calls recorded for this pull{d.pull.cached_parts?.length ? `; served from cache: ${d.pull.cached_parts.join(", ")}` : ""}.</div>;
  return (
    <div className="flex flex-col gap-2">
      <StageBreakdown data={d.stages} />
      {d.parts.map((p) => (
        <details key={p.part} className="rounded-lg" style={{ border: "1px solid #F1F1F4", background: "#FCFCFD" }}>
          <summary className="px-3 py-2" style={{ cursor: "pointer", fontSize: 13 }}>
            <b>{p.label}</b> <span style={{ color: "#6B7280" }}>{p.events.length} call{p.events.length === 1 ? "" : "s"}</span> <span style={{ fontWeight: 600 }}>{usd(p.usd, p.unknown)}</span>{p.inexact ? <span style={{ color: "#92400E" }}> (approx)</span> : null}
          </summary>
          <div className="px-3 pb-3">
            <Grid min={720} head={["Time (IST)", "Provider", "Endpoint", "Units", "Cost", "Source of the number"]}>
              {p.events.map((e, i) => (
                <tr key={i} style={{ borderTop: "1px solid #F1F1F4" }}>
                  <td className={td} style={{ whiteSpace: "nowrap" }}>{e.at_ist}</td>
                  <td className={td}>{e.provider}</td>
                  <td className={td} style={{ wordBreak: "break-all" }}>{e.endpoint}{!e.ok ? <span style={{ color: "#B91C1C" }}> (failed)</span> : null}</td>
                  <td className={td} style={{ color: "#4B5563" }}>{unitsText(e.units) || "none"}</td>
                  <td className={td} style={{ whiteSpace: "nowrap", fontWeight: 600 }}>{e.cost_usd == null ? "unknown" : usd(e.cost_usd)}</td>
                  <td className={td} style={{ color: e.cost_usd == null ? "#92400E" : "#4B5563" }}>{e.source_text}</td>
                </tr>
              ))}
            </Grid>
          </div>
        </details>
      ))}
    </div>
  );
}

// REF-06b: what Anthropic billed (its Admin Usage and Cost API) next to the ledger's Claude total, per UTC month and
// model. Loaded only when opened; the server caches it for an hour.
const signedUsd = (n) => (n == null ? "unknown" : `${n < 0 ? "-" : n > 0 ? "+" : ""}${usd(Math.abs(n))}`);
function AnthropicRecon() {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!open || d) return;
    get("/api/admin/costs/anthropic", { months: 3 }).then(setD).catch((e) => setErr(e.message));
  }, [open, d]);
  return (
    <details className="mt-4 rounded-xl" style={{ border: "1px solid #ECECEF", background: "#fff" }} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="px-4 py-3" style={{ cursor: "pointer", fontWeight: 700, fontSize: 14, color: "#111" }}>Anthropic invoice check <span style={{ fontWeight: 400, color: "#6B7280", fontSize: 12.5 }}>billed by Anthropic vs the ledger&apos;s Claude total</span></summary>
      <div className="px-4 pb-4">
        {err ? <div style={{ color: "#B91C1C", fontSize: 13 }}>{err}</div>
          : !d ? <div style={{ color: "#6B7280", fontSize: 13 }}>Loading...</div>
          : d.configured === false ? <div style={{ color: "#6B7280", fontSize: 13 }}>Not configured. Set ANTHROPIC_ADMIN_KEY (an Anthropic Admin API key) in the server environment to compare the invoice with the ledger.</div>
          : (<div className="flex flex-col gap-3">
            <div style={{ fontSize: 12.5, color: "#6B7280" }}>UTC months. Anthropic reports cost per UTC day; the latest day can still be incomplete. A positive difference means Anthropic billed more than the ledger recorded (for example Claude use outside DoctorFizz, or calls with an unknown price).{d.complete === false ? " Only part of the report was read." : ""}</div>
            {d.months.map((m) => (
              <div key={m.month}>
                <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
                  <Box label={`Anthropic billed, ${monthText(m.month)}`} value={usd(m.billed_usd)} />
                  <Box label="Ledger Claude total" value={usd(m.ledger_usd, m.ledger_unknown)} sub={`${m.ledger_calls} calls`} />
                  <Box label="Difference" value={signedUsd(m.difference_usd)} sub={m.difference_pct == null ? null : `${m.difference_pct}% of the bill`} />
                </div>
                {m.models.length > 0 && (
                  <div className="mt-2"><Grid min={560} head={["Model", "Anthropic billed", "Ledger", "Difference"]}>
                    {m.models.map((x) => (
                      <tr key={x.model} style={{ borderTop: "1px solid #F1F1F4" }}>
                        <td className={td}>{x.model === "web_search" ? "Web search" : x.model === "code_execution" ? "Code execution" : x.model}</td>
                        <td className={td}>{usd(x.billed_usd)}</td>
                        <td className={td}>{usd(x.ledger_usd, x.ledger_unknown)}</td>
                        <td className={td} style={{ fontWeight: 600 }}>{signedUsd(x.difference_usd)}</td>
                      </tr>
                    ))}
                  </Grid></div>
                )}
              </div>
            ))}
          </div>)}
      </div>
    </details>
  );
}

// The monthly Claude limits shared by the app and the engine (src/lib/cost/claudeCap.js): spend this month, the two
// limits (admin editable, every change audited) and how many Claude calls the limits refused ("capped").
const CAP_LIMIT = { global: "Global limit", site: "Website limit", unchecked: "Budget not checkable" };
function ClaudeCaps() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [edit, setEdit] = useState({ global: "", site_default: "" });
  const [msg, setMsg] = useState("");
  const load = useCallback(() => { get("/api/admin/costs/claude-caps", {}).then((x) => { setD(x); setEdit({ global: String(x.global.cap), site_default: String(x.site_default.cap) }); }).catch((e) => setErr(e.message)); }, []);
  useEffect(() => { load(); }, [load]);
  const save = async (which) => {
    setMsg(""); setErr("");
    const r = await fetch("/api/admin/costs/claude-caps", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ which, cost_cap_usd: edit[which] }) });
    const x = await r.json().catch(() => ({}));
    if (!r.ok) { setErr(x.error || "Could not save."); return; }
    setMsg(`Saved: ${which === "global" ? "global limit" : "per website default"} $${x.from} to $${x.to}.`);
    load();
  };
  if (err && !d) return <div className="mt-3" style={{ color: "#B91C1C", fontSize: 13 }}>{err}</div>;
  if (!d) return null;
  const g = d.global;
  return (
    <div className="mt-4 rounded-xl p-4" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
      <div style={{ fontWeight: 700, fontSize: 15, color: "#111" }}>Internal platform caps: Claude monthly limits <span style={{ fontWeight: 400, color: "#6B7280", fontSize: 12.5 }}>a platform guard, not shown to clients (clients spend credits); app and engine together, UTC month {d.month}</span></div>
      <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
        <Box label="Claude spent this month" value={usd(g.spent_usd)} sub={g.held_usd ? `${usd(g.held_usd)} held for calls in flight` : "no calls in flight"} />
        <Box label="Global limit" value={usd(g.cap)} sub={g.capped ? "reached: Claude calls are paused" : `${usd(Math.max(0, g.cap - g.spent_usd))} left${g.is_default ? ", default" : ""}`} />
        <Box label="Per website default" value={usd(d.site_default.cap)} sub={d.site_default.is_default ? "default" : `set by ${d.site_default.updated_by || "admin"}`} />
        <Box label="Capped calls this month" value={d.capped.total} sub={d.capped.by_limit.length ? d.capped.by_limit.map((r) => `${CAP_LIMIT[r.key] || r.key}: ${r.count}`).join(", ") : "none refused"} />
      </div>
      <div className="flex gap-3 flex-wrap items-end mt-3">
        {[["global", "Global limit (USD per month)"], ["site_default", "Per website default (USD per month)"]].map(([k, l]) => (
          <label key={k} style={{ fontSize: 12.5 }}>{l}<br />
            <span className="inline-flex gap-2"><input type="number" min="0" step="0.5" value={edit[k]} onChange={(e) => setEdit((x) => ({ ...x, [k]: e.target.value }))} style={{ ...inputStyle, width: 120 }} />
            <button onClick={() => save(k)} style={btn(true)}>Save</button></span></label>
        ))}
      </div>
      {msg && <div className="mt-2" style={{ color: "#166534", fontSize: 13 }}>{msg}</div>}
      {err && <div className="mt-2" style={{ color: "#B91C1C", fontSize: 13 }}>{err}</div>}
      {d.capped.total > 0 && (
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))" }}>
          <Grid min={300} head={["Capped by part", "Calls"]}>{d.capped.by_part.map((r) => <tr key={String(r.key)} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{r.key || "unknown"}</td><td className={td}>{r.count}</td></tr>)}</Grid>
          <Grid min={300} head={["Capped by website", "Calls"]}>{d.capped.by_host.map((r) => <tr key={String(r.key)} style={{ borderTop: "1px solid #F1F1F4" }}><td className={td}>{r.key || "no website"}</td><td className={td}>{r.count}</td></tr>)}</Grid>
        </div>
      )}
      <div style={{ fontSize: 12, color: "#6B7280", marginTop: 8 }}>Every Claude call reserves its worst case cost first and is refused when it would pass a limit; the report then ships without the AI write-up and says so. A website&apos;s own limit can still be set per website. Changes are written to the activity log.</div>
    </div>
  );
}

export default function CostsPanel({ people = [], initialUser = "" }) {
  const [f, setF] = useState({ month: istMonthNow(), user_id: initialUser, host: "", product: "", trigger: "" });
  const [sum, setSum] = useState(null);
  const [list, setList] = useState(null);
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    setErr("");
    Promise.all([get("/api/admin/costs/summary", f), get("/api/admin/costs/pulls", { ...f, page })])
      .then(([s, l]) => { setSum(s); setList(l); }).catch((e) => setErr(e.message));
  }, [f, page]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  const set = (k, v) => { setPage(0); setOpen(null); setF((x) => ({ ...x, [k]: v })); };
  const exportHref = `/api/admin/costs/export?${new URLSearchParams(Object.fromEntries(Object.entries(f).filter(([, v]) => v)))}`;
  const pages = list ? Math.max(1, Math.ceil(list.total / list.limit)) : 1;
  return (
    <div className="mt-3">
      <div className="rounded-xl p-3 flex gap-2 flex-wrap items-end" style={{ background: "#fff", border: "1px solid #ECECEF" }}>
        <label style={{ fontSize: 12.5 }}>Month (IST)<br />
          <select value={f.month} onChange={(e) => set("month", e.target.value)} style={inputStyle}>{monthsBack(18).map((m) => <option key={m} value={m}>{monthText(m)}</option>)}</select></label>
        <label style={{ fontSize: 12.5 }}>User<br />
          <select value={f.user_id} onChange={(e) => set("user_id", e.target.value)} style={{ ...inputStyle, minWidth: 220 }}>
            <option value="">All users</option><option value="none">No signed in user</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.email}</option>)}
          </select></label>
        <label style={{ fontSize: 12.5 }}>Website<br /><input value={f.host} onChange={(e) => set("host", e.target.value)} placeholder="example.com" style={{ ...inputStyle, width: 180 }} /></label>
        <label style={{ fontSize: 12.5 }}>Product<br />
          <select value={f.product} onChange={(e) => set("product", e.target.value)} style={inputStyle}><option value="">Both</option><option value="report">Report tool</option><option value="plugin">Plugin</option></select></label>
        <label style={{ fontSize: 12.5 }}>Trigger<br />
          <select value={f.trigger} onChange={(e) => set("trigger", e.target.value)} style={inputStyle}><option value="">All</option>{Object.entries(TRIGGER).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <a href={exportHref} style={{ ...btn(true), textDecoration: "none", display: "inline-block" }} download>Export CSV</a>
      </div>
      {err && <div className="mt-2" style={{ color: "#B91C1C", fontSize: 13 }}>{err}</div>}
      <div style={{ fontSize: 12.5, color: "#6B7280", marginTop: 8 }}>Real cost of every paid call: DataForSEO as the provider reports it, Claude as token usage x price, Moz, ApyHub and proxy as units x contract rate (shown as unknown while no rate is set). Admins only.</div>

      {sum && (<>
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
          <Box label={`Total, ${monthText(sum.month)}`} value={usd(sum.total_usd)} sub={sum.unknown_cost_events ? `${sum.unknown_cost_events} calls with unknown cost` : "every call has a cost"} />
          <Box label="Pulls and refreshes" value={sum.pulls} />
          {sum.by_product.map((p) => <Box key={p.product} label={p.product === "report" ? "Report tool" : "Plugin"} value={usd(p.usd)} sub={`${p.pulls} pulls${p.unknown ? `, ${p.unknown} unknown` : ""}`} />)}
        </div>
        <div className="grid gap-3 mt-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))" }}>
          <Grid min={340} head={["User", "Pulls", "Month total"]}>
            {sum.by_user.length ? sum.by_user.map((u) => (
              <tr key={String(u.user_id)} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{u.user_email || (u.user_id ? u.user_id : "No signed in user")}</td><td className={td}>{u.pulls}</td><td className={td} style={{ fontWeight: 600 }}>{usd(u.usd, u.unknown)}</td>
              </tr>)) : <tr><td className={td} colSpan={3} style={{ color: "#6B7280" }}>No spend this month.</td></tr>}
          </Grid>
          <Grid min={340} head={["Website", "Pulls", "Month total"]}>
            {sum.by_site.length ? sum.by_site.map((s) => (
              <tr key={String(s.key)} style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td}>{s.host || s.key || "no website"}</td><td className={td}>{s.pulls}</td><td className={td} style={{ fontWeight: 600 }}>{usd(s.usd, s.unknown)}</td>
              </tr>)) : <tr><td className={td} colSpan={3} style={{ color: "#6B7280" }}>No spend this month.</td></tr>}
          </Grid>
        </div>
      </>)}

      <ClaudeCaps />

      <AnthropicRecon />

      <div style={{ fontWeight: 700, fontSize: 15, color: "#111", margin: "22px 0 8px" }}>Pulls and refreshes {list ? <span style={{ fontWeight: 400, color: "#6B7280", fontSize: 13 }}>{list.total}</span> : null}</div>
      {!list ? <div style={{ color: "#6B7280", fontSize: 13.5 }}>Loading...</div> : (
        <Grid min={900} head={["Date time (IST)", "User", "Website", "Product", "Trigger", "Total", ""]}>
          {list.pulls.length ? list.pulls.map((p) => (
            <Fragment key={p.id}>
              <tr style={{ borderTop: "1px solid #F1F1F4" }}>
                <td className={td} style={{ whiteSpace: "nowrap" }}>{p.at_ist}{p.status === "open" ? <div style={{ fontSize: 11.5, color: "#6B7280" }}>still running</div> : null}</td>
                <td className={td}>{p.user_email || <span style={{ color: "#9CA3AF" }}>not signed in</span>}</td>
                <td className={td}>{p.host || <span style={{ color: "#9CA3AF" }}>none</span>}</td>
                <td className={td}>{p.product === "report" ? "Report tool" : "Plugin"}</td>
                <td className={td}>{TRIGGER[p.trigger] || p.trigger}</td>
                <td className={td} style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{usd(p.total_usd, p.unknown_cost_events)}{p.inexact_usd ? <div style={{ fontSize: 11.5, color: "#92400E", fontWeight: 400 }}>{usd(p.inexact_usd)} approx</div> : null}</td>
                <td className={td}><button onClick={() => setOpen(open === p.id ? null : p.id)} aria-expanded={open === p.id} style={btn(false)}>{open === p.id ? "Hide parts" : `Parts (${p.events})`}</button></td>
              </tr>
              {open === p.id && <tr><td colSpan={7} className="px-3 pb-3"><PullParts id={p.id} /></td></tr>}
            </Fragment>
          )) : <tr><td className={td} colSpan={7} style={{ color: "#6B7280" }}>No pulls for these filters.</td></tr>}
        </Grid>
      )}
      {list && pages > 1 && (
        <div className="flex gap-2 items-center mt-2">
          <button disabled={page === 0} onClick={() => setPage(page - 1)} style={btn(false)}>Previous</button>
          <span style={{ fontSize: 12.5, color: "#6B7280" }}>Page {page + 1} of {pages}</span>
          <button disabled={page + 1 >= pages} onClick={() => setPage(page + 1)} style={btn(false)}>Next</button>
        </div>
      )}
    </div>
  );
}
