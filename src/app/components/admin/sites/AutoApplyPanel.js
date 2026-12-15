"use client";
// AUTO-APPLY (owner approval 2026-12-15): the per website switch (owner or admin; default off) and what the plugin
// did on its own. The plugin checks for approved changes on its WordPress schedule and applies them with the same
// checks as a manual apply. New pages are only ever created as drafts.
import { useState } from "react";
import { btn, Pill, Notice } from "./ui";
import { CONTENT_FIELDS } from "@/lib/plugin/contentChangesCore";

const when = (d) => { try { return new Date(d).toLocaleString(); } catch { return ""; } };
const OUT = { applied: ["ok", "Applied automatically"], already_applied: ["ok", "Already on the page"], refused: ["warn", "Refused"], failed: ["warn", "Failed, tried again later"] };

export default function AutoApplyPanel({ a, siteId, act, reload, canAct }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  if (!a) return null;
  const on = !!a.switched_on;
  const flip = async () => {
    const next = !on;
    if (!window.confirm(next
      ? "Switch auto apply on? The plugin then writes each approved and previewed content change on its own, with the same checks as Apply. New pages stay drafts. Every change can be rolled back."
      : "Switch auto apply off? Approved changes then wait until you apply them by hand.")) return;
    setBusy(true); setErr("");
    try { await act({ action: "auto_apply", site_id: siteId, on: next }); reload?.(); } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  const attempts = (a.recent || []).filter((x) => x.event === "attempt").slice(0, 8);
  return (
    <div className="dfs-box" style={{ fontSize: 13, marginBottom: 12 }}>
      <div className="flex items-center gap-3 flex-wrap">
        <strong>Auto apply</strong>
        <Pill tone={a.enabled ? "ok" : "idle"} dot>{a.killed ? "Paused by DoctorFizz" : on ? "On" : "Off"}</Pill>
        {canAct && <button type="button" role="switch" aria-checked={on} onClick={flip} disabled={busy} style={btn(!on, "sm")}>{busy ? "Saving..." : on ? "Switch auto apply off" : "Switch auto apply on"}</button>}
      </div>
      <div className="dfs-caption" style={{ marginTop: 6 }}>
        When on, the plugin checks every few minutes for approved content changes you have previewed and writes up to {a.max_per_run} per check. It refuses if the page changed since your preview or if the theme or another plugin already prints that part of the page. New pages are created as drafts and never published. The switch is shown read only in the plugin.
        {a.last_pull_at ? ` Last check by the plugin: ${when(a.last_pull_at)}.` : on ? " The plugin has not checked yet." : ""}
      </div>
      {a.killed && <Notice tone="warn" style={{ marginTop: 6 }}>Auto apply is paused for every website by DoctorFizz. Approved changes wait until it is resumed or you apply them by hand.</Notice>}
      {a.error && <Notice tone="warn" style={{ marginTop: 6 }}>{a.error}</Notice>}
      {attempts.length > 0 && <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
        {attempts.map((x, i) => {
          const o = OUT[x.outcome] || ["idle", x.outcome];
          return <li key={i} style={{ marginBottom: 4 }}>
            <Pill tone={o[0]}>{o[1]}</Pill> {CONTENT_FIELDS[x.field]?.label || x.field} on <span style={{ wordBreak: "break-all" }}>{x.url || "this page"}</span>, {when(x.at)}
            {x.reason && <div className="dfs-caption">{x.reason}</div>}
            {x.live_check && <div className="dfs-caption">Live check: {x.live_check}{x.live_reason ? `, ${x.live_reason}` : ""}</div>}
          </li>;
        })}
      </ul>}
      {err && <div role="alert" style={{ fontSize: 13, color: "var(--dfs-bad-fg)", marginTop: 6 }}>{err}</div>}
    </div>
  );
}
