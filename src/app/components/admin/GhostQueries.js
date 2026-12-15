"use client";
// Ghost queries (2026-12-15): searches Google already shows this site for past page 2, where the page
// Google picked is not about the search. Data: GET /api/plugin-sites/:siteId/ghost-queries (engine family
// ghost_query, real Search Console rows only). Each button is one approved, logged, reversible action.
//   compact  the overview card: top 5 open searches and a "See all" link (onSeeAll)
import { useCallback, useEffect, useState } from "react";
import { btn, ghostBtn, Pill, Notice, Card, Empty, Disclosure } from "./sites/ui";

const STATUS = {
  open: ["idle", "Open"], draft_queued: ["warn", "Draft being written"], draft_ready: ["warn", "Draft written"], draft_failed: ["warn", "Draft not written"],
  draft_created: ["info", "Draft in WordPress"], published: ["ok", "Page published"], linked: ["ok", "Linked"], indexed: ["ok", "Indexing requested"],
  resolved: ["ok", "Resolved"], dismissed: ["idle", "Dismissed"],
};
const EMPTY_TITLE = { not_connected: "Search Console is not connected", needs_pull: "Needs a fresh Search Console pull", too_little_data: "Not enough Search Console data yet", ok: "No ghost queries" };
const num = (v) => (v == null ? "n/a" : Number(v).toLocaleString("en-US"));

function Row({ it, siteId, canAct, reload }) {
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  const call = async (action, body = {}) => {
    setBusy(action); setMsg(null);
    try {
      const r = await fetch(`/api/plugin-sites/${encodeURIComponent(siteId)}/ghost-queries/${encodeURIComponent(it.rec_id)}/${action}`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) setMsg({ tone: "warn", text: j.error || "That did not work. Try again." });
      else setMsg({ tone: "ok", text: action === "draft" ? (r.status === 202 ? "The draft is being written. It appears here when ready, then press Create draft page again." : "Draft page created in WordPress. Review and publish it there.")
        : action === "link" ? "Link added to the page Google picked." : action === "rollback" ? "Undone." : "Dismissed." });
      reload();
    } catch { setMsg({ tone: "warn", text: "Could not reach DoctorFizz." }); }
    finally { setBusy(null); }
  };
  const [tone, label] = STATUS[it.status] || STATUS.open;
  const a = it.actions || {};
  const draftLabel = it.status === "draft_ready" ? "Create draft page in WordPress" : "Create draft page";
  return (
    <div className="dfs-row" style={{ display: "block", padding: "12px 16px" }}>
      <div className="flex items-center gap-2 flex-wrap">
        <strong style={{ fontSize: 15 }}>{it.query}</strong>
        <Pill tone={tone}>{label}</Pill>
        {it.kind === "link_existing" && <Pill tone="info">Page exists</Pill>}
        {it.confidence === "low" && <Pill tone="idle">Page not in last crawl</Pill>}
      </div>
      <div className="dfs-caption" style={{ marginTop: 4 }}>
        {num(it.impressions)} impressions, position {it.position ?? "n/a"}, {num(it.clicks)} clicks{it.window_days ? ` in ${it.window_days} days` : ""}.
        {" "}Google picked <a href={it.picked_page} target="_blank" rel="noopener noreferrer" className="dfs-ext" style={{ wordBreak: "break-all" }}>{it.picked_title || it.picked_page}</a>.
      </div>
      {it.mismatch_reason && <div className="dfs-muted" style={{ marginTop: 4, fontSize: 13 }}>Why it is a ghost: {it.mismatch_reason}</div>}
      {it.best_page && <div className="dfs-muted" style={{ marginTop: 4, fontSize: 13 }}>This page already covers it: <a href={it.best_page} target="_blank" rel="noopener noreferrer" className="dfs-ext">{it.best_page}</a>. Link to it instead of writing a new page.</div>}
      {it.draft_error && <div className="dfs-muted" style={{ marginTop: 4, fontSize: 13 }}>Draft not written: {it.draft_error}</div>}
      {it.page?.url && <div className="dfs-caption" style={{ marginTop: 4 }}>New page: <a href={it.page.url} target="_blank" rel="noopener noreferrer" className="dfs-ext">{it.page.url}</a> ({it.page.status || "draft"})</div>}
      {canAct && !["resolved", "dismissed"].includes(it.status) && (
        <div className="flex items-center gap-2 flex-wrap" style={{ marginTop: 8 }}>
          {it.kind === "new_page" && <button type="button" style={btn(true, "sm")} disabled={!a.draft?.allowed || !!busy} title={a.draft?.reason || undefined} onClick={() => call("draft")}>{busy === "draft" ? "Working..." : draftLabel}</button>}
          <button type="button" style={btn(false, "sm")} disabled={!a.link?.allowed || !!busy} title={a.link?.reason || undefined} onClick={() => call("link")}>{busy === "link" ? "Working..." : "Add link"}</button>
          {a.index?.inspect_url
            ? <a href={a.index.inspect_url} target="_blank" rel="noopener noreferrer" style={btn(false, "sm")} title={a.index.reason || undefined}>Request indexing in Search Console</a>
            : <button type="button" style={btn(false, "sm")} disabled title={a.index?.reason || undefined}>Submit for indexing</button>}
          {it.link?.change_id && !it.link.rolled_back_at && <button type="button" style={ghostBtn(false, "sm")} disabled={!!busy} onClick={() => call("rollback", { change_id: it.link.change_id })}>Undo link</button>}
          {it.page?.post_id && it.page.status === "draft" && <button type="button" style={ghostBtn(false, "sm")} disabled={!!busy} onClick={() => call("rollback", { change_id: `gq${it.rec_id.slice(-12)}p` })}>Move draft to trash</button>}
          <button type="button" style={ghostBtn(false, "sm")} disabled={!!busy} onClick={() => call("dismiss")}>Dismiss</button>
        </div>
      )}
      {(!a.link?.allowed && a.link?.reason && it.kind === "new_page" && it.page?.post_id) ? <div className="dfs-caption" style={{ marginTop: 4 }}>{a.link.reason}</div> : null}
      {msg && <Notice tone={msg.tone} style={{ marginTop: 8 }}>{msg.text}</Notice>}
      {(it.cluster?.length > 1 || it.measure?.started_at) && (
        <div style={{ marginTop: 8 }}>
          <Disclosure summary={it.measure?.started_at ? "Searches in this group and results" : `Searches in this group (${it.cluster.length})`}>
            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
              {it.cluster.map((c) => <li key={c.query}>{c.query}: {num(c.impressions)} impressions, position {c.position ?? "n/a"}</li>)}
            </ul>
            {it.measure?.started_at && (
              <div className="dfs-caption" style={{ marginTop: 6 }}>
                Before: position {it.measure.baseline?.position ?? "n/a"}, {num(it.measure.baseline?.impressions)} impressions.
                {" "}{it.measure.latest?.found ? `Now: position ${it.measure.latest.position ?? "n/a"}, ${num(it.measure.latest.impressions)} impressions${it.measure.latest.picked_is_new_page ? ". Google now shows the new page." : "."}` : "No newer Search Console data yet."}
              </div>
            )}
          </Disclosure>
        </div>
      )}
    </div>
  );
}

export default function GhostQueries({ siteId, canAct = false, compact = false, onSeeAll = null }) {
  const [view, setView] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/plugin-sites/${encodeURIComponent(siteId)}/ghost-queries`, { cache: "no-store" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) { setError(j.error || "Ghost queries could not be read."); return; }
      setError(null); setView(j);
    } catch { setError("Could not reach DoctorFizz."); }
  }, [siteId]);
  useEffect(() => { load(); }, [load]);

  if (error) return <Notice tone="warn">{error}</Notice>;
  if (!view) return <div className="dfs-caption">Loading ghost queries...</div>;
  const open = view.items.filter((x) => !["resolved", "dismissed"].includes(x.status));
  if (compact) {
    return (
      <Card>
        <div style={{ fontWeight: 700, fontSize: 15 }}>Searches Google already trusts you for</div>
        <div className="dfs-caption" style={{ marginBottom: 8 }}>Google shows the site for these searches past page 2, but on a page that is not about them. One page for each can move it up.</div>
        {view.state !== "ok" || !open.length ? <div className="dfs-muted" style={{ fontSize: 13 }}>{view.note || "No ghost queries open."}</div> : (
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>
            {open.slice(0, 5).map((x) => <li key={x.rec_id}><strong>{x.query}</strong>: {num(x.impressions)} impressions, position {x.position ?? "n/a"}</li>)}
          </ul>
        )}
        {onSeeAll && open.length ? <button type="button" style={{ ...ghostBtn(false, "sm"), marginTop: 8 }} onClick={onSeeAll}>See all ({open.length})</button> : null}
      </Card>
    );
  }
  return (
    <div>
      <div className="dfs-muted dfs-prose" style={{ marginBottom: 8 }}>
        Searches where Google shows this site past page 2{view.window_days ? ` (last ${view.window_days} days` : ""}{view.country ? `, ${String(view.country).toUpperCase()}` : ""}{view.window_days ? ")" : ""}, but on a page that is not about the search.
        Fix: write one page for the search, link to it from the page Google picked, then request indexing. Pages are created as drafts; you publish them in WordPress.
        Google has no public API to request indexing for normal pages, so that button opens URL Inspection in Search Console.
      </div>
      {!view.items.length ? <Empty title={EMPTY_TITLE[view.state] || "No ghost queries"} why={view.note} />
        : <Card variant="flush"><div className="dfs-rows">{view.items.map((it) => <Row key={it.rec_id} it={it} siteId={siteId} canAct={canAct} reload={load} />)}</div></Card>}
    </div>
  );
}
