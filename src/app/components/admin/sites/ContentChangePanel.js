"use client";
// GOAL-08: approval screen for one content change (answer-first, FAQ, internal links). The owner previews the
// exact before and after from the plugin, sees the points it unlocks, approves, then sends it. After the plugin
// writes it, the live page is checked (GOAL-15); a confirmed check feeds a provisional score.
import { useState } from "react";
import { btn, ghostBtn, Pill, Notice } from "./ui";
import { CONTENT_FIELDS, pointsText } from "@/lib/plugin/contentChangesCore";
import { autoStatusOf } from "@/lib/plugin/autoApplyCore";

const AUTO_TONE = { applied: "ok", refused: "warn", failed: "warn", blocked: "warn" };

const LIVE = { confirmed: ["ok", "Live on the page"], missing: ["warn", "Saved, not shown on the page yet"], unreachable: ["warn", "Live check could not reach the page"],
  skipped: ["idle", "Live check skipped"], removed: ["ok", "Removed from the page"], still_present: ["warn", "Still shown on the page (cache)"] };

function valueText(ch) {
  const v = ch.value || {};
  if (ch.field === "answer_first") return v.text;
  if (ch.field === "faq_block") return (v.items || []).map((x) => `Q: ${x.question}\nA: ${x.answer}`).join("\n\n");
  if (ch.field === "internal_link") return `Link the words "${v.anchor}" to ${v.url}`;
  return JSON.stringify(v);
}

function Diff({ rows }) {
  if (!rows) return <div className="dfs-caption">The page is too large to show the whole before and after; the change itself is shown above.</div>;
  return (
    <pre style={{ fontSize: 12, lineHeight: 1.5, maxHeight: 320, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0, padding: 8, border: "1px solid var(--dfs-border)", borderRadius: 8 }}>
      {rows.map((d, i) => d.op === "gap" ? <div key={i} style={{ color: "var(--dfs-text-muted)" }}>...</div>
        : <div key={i} style={{ background: d.op === "add" ? "var(--dfs-bg-accent-soft)" : d.op === "del" ? "rgba(185,28,28,0.08)" : "transparent", textDecoration: d.op === "del" ? "line-through" : "none" }}>{d.op === "add" ? "+ " : d.op === "del" ? "- " : "  "}{d.text}</div>)}
    </pre>
  );
}

export default function ContentChangePanel({ r, siteId, canAct, reload, autoApply = null, meta = null }) {
  const cc = r.content_change;
  const [busy, setBusy] = useState(false);
  const [previews, setPreviews] = useState(null);
  const [msg, setMsg] = useState(null);
  if (!cc) return null;
  if (cc.status !== "ready") return <div className="dfs-caption" style={{ marginTop: 4, paddingLeft: 40 }}>{cc.reason}</div>;
  const call = async (action) => {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch(`/api/plugin-sites/${encodeURIComponent(siteId)}/content-changes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rec_id: r.id, action }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "The change could not be sent.");
      if (action === "preview") setPreviews(j.previews);
      else {
        const errs = (j.results || []).filter((x) => x.error).map((x) => x.error);
        setMsg({ tone: errs.length ? "warn" : "ok", text: errs.length ? errs.join(" ") : action === "apply" ? `Applied.${j.provisional ? ` ${j.provisional}` : ""}` : action === "rollback" ? "Rolled back. The page is as it was before the change." : "Status checked." });
        reload?.();
      }
    } catch (e) { setMsg({ tone: "warn", text: e.message }); } finally { setBusy(false); }
  };
  const pts = pointsText(r);
  const previewed = cc.changes.every((c) => c.preview?.before_hash);
  const applied = cc.changes.some((c) => c.applied);
  return (
    <div style={{ marginTop: 8, paddingLeft: 40 }}>
      <div className="dfs-box" style={{ fontSize: 13 }}>
        <div className="flex items-center gap-2 flex-wrap" style={{ marginBottom: 6 }}>
          <strong>Content change the plugin can write</strong>
          {cc.changes.map((c, i) => <Pill key={i} tone={c.applied ? (LIVE[c.applied.live_check]?.[0] || "ok") : "idle"} dot>{CONTENT_FIELDS[c.field]?.label || c.field}{c.applied ? `: ${LIVE[c.applied.live_check]?.[1] || "applied"}` : ""}</Pill>)}
        </div>
        {pts && <div className="dfs-caption" style={{ marginBottom: 6 }}>{pts}</div>}
        {cc.changes.map((c, i) => (
          <div key={i} style={{ marginBottom: 8 }}>
            <div className="dfs-caption" style={{ wordBreak: "break-all" }}>On {c.url || "this page"}</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{valueText(c)}</div>
            {c.applied?.live_reason && <div className="dfs-caption" style={{ color: "var(--dfs-warn-fg)" }}>{c.applied.live_reason}</div>}
            {autoApply?.switched_on && (() => {
              const st = autoStatusOf(r, c, { meta, enabled: !!autoApply.enabled, killed: !!autoApply.killed });
              if (st.state === "not_approved") return null;
              return <div style={{ marginTop: 4 }}><Pill tone={AUTO_TONE[st.state] || "idle"} dot>Auto apply: {st.text}</Pill></div>;
            })()}
            {previews?.find((p) => p.index === i) && (() => {
              const p = previews.find((x) => x.index === i);
              if (p.error) return <Notice tone="warn">{p.error}</Notice>;
              if (!p.would_change) return <div className="dfs-caption">This change is already on the page.</div>;
              return <><div className="dfs-caption" style={{ margin: "4px 0" }}>Before and after ({p.editor === "classic" ? "classic editor" : "block editor"})</div><Diff rows={p.diff} /></>;
            })()}
          </div>
        ))}
        {canAct && <div className="flex gap-2 flex-wrap">
          {!applied && <button disabled={busy} onClick={() => call("preview")} style={btn(false, "sm")}>Preview before and after</button>}
          {!applied && r.status === "approved" && <button disabled={busy || !previewed} title={previewed ? "" : "Preview first"} onClick={() => window.confirm("Write this change to the page now? It can be rolled back in one click.") && call("apply")} style={btn(true, "sm")}>Apply to the page</button>}
          {applied && <button disabled={busy} onClick={() => window.confirm("Roll this change back? The page goes back to exactly how it was.") && call("rollback")} style={ghostBtn(true, "sm")}>Roll back</button>}
          {applied && <button disabled={busy} onClick={() => call("status")} style={ghostBtn(false, "sm")}>Check status</button>}
        </div>}
        {r.status === "proposed" && canAct && <div className="dfs-caption" style={{ marginTop: 6 }}>Preview, then approve above. Apply opens once the recommendation is approved.</div>}
        {msg && <Notice tone={msg.tone === "ok" ? "ok" : "warn"} style={{ marginTop: 6 }}>{msg.text}</Notice>}
      </div>
    </div>
  );
}
