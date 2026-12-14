// src/app/components/report/ReportRefreshButton.js
// REF-05 client control on a saved report: the data date and a Refresh button. Enabled only when the user's refresh
// permission allows it now; otherwise "Next refresh possible from <date>". The client never sees the cadence or any
// cost. Pressing it opens a refresh pull on the server (POST /api/report/pull/start, checked there again), then sends
// the user to run the report for this website; the report routes pick up the open refresh pull, so every paid source
// is pulled again (only the GEO prompt set is reused).
"use client";

import { useEffect, useState } from "react";
import { PULL_KEY, savePull } from "@/lib/cost/clientPull";

const dayText = (iso) => {
  try { return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }); } catch { return ""; }
};
export { PULL_KEY };

export default function ReportRefreshButton({ host }) {
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  useEffect(() => {
    if (!host) return;
    let off = false;
    fetch(`/api/report/refresh-state?host=${encodeURIComponent(host)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null)).then((d) => { if (!off && d) setSt(d); }).catch(() => {});
    return () => { off = true; };
  }, [host]);
  if (!host || !st) return null;
  const run = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await fetch("/api/report/pull/start", { method: "POST", headers: { "content-type": "application/json", "x-df-host": host }, body: JSON.stringify({ host, refresh: true }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        setSt((s) => ({ ...s, can_refresh: false, next_allowed_at: d.next_allowed_at || s?.next_allowed_at }));
        throw new Error(d.error || "The refresh could not start.");
      }
      savePull({ id: d.pull_id, host, at: Date.now(), refresh: true });
      try { sessionStorage.setItem("drfizz:lastDomain", host); } catch {}
      setMsg({ ok: true, text: "Refresh started. Run the report for this website again to pull fresh data." });
      setTimeout(() => { window.location.href = "/"; }, 900);
    } catch (e) { setMsg({ ok: false, text: e.message }); }
    setBusy(false);
  };
  const disabled = busy || !st.can_refresh;
  return (
    <div className="flex flex-col items-center sm:items-end gap-0.5" style={{ minWidth: 0 }}>
      <div className="flex items-center gap-2">
        {st.data_date && <span className="text-[11px] sm:text-xs text-gray-500 whitespace-nowrap">Data from {dayText(st.data_date)}</span>}
        <button onClick={run} disabled={disabled} aria-describedby="df-refresh-note"
          className="px-3 sm:px-4 py-2 rounded-full border border-gray-300 text-gray-800 font-semibold text-xs sm:text-sm hover:border-[#d45427] hover:text-[#d45427] transition-colors disabled:opacity-50 disabled:hover:border-gray-300 disabled:hover:text-gray-800 whitespace-nowrap">
          {busy ? "Starting..." : "Refresh data"}
        </button>
      </div>
      <span id="df-refresh-note" role={msg && !msg.ok ? "alert" : "status"} className={`text-[11px] ${msg && !msg.ok ? "text-red-700" : "text-gray-500"}`}>
        {msg ? msg.text : !st.can_refresh && st.next_allowed_at ? `Next refresh possible from ${dayText(st.next_allowed_at)}.` : ""}
      </span>
    </div>
  );
}
