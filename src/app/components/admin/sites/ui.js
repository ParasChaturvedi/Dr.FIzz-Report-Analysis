// src/app/components/admin/sites/ui.js
// Presentational primitives for the "My websites" panel (SitesPanel.js).
// Pure render only: no data fetching, no state beyond what a control needs.
// Styling lives in ../SitesPanel.module.css under the .dfs root (dfs-* classes).
"use client";

import { ChevronRight } from "lucide-react";

const TONES = {
  ok: ["var(--dfs-ok-bg)", "var(--dfs-ok-fg)", "var(--dfs-ok-dot)"],
  warn: ["var(--dfs-warn-bg)", "var(--dfs-warn-fg)", "var(--dfs-warn-dot)"],
  bad: ["var(--dfs-bad-bg)", "var(--dfs-bad-fg)", "var(--dfs-bad-dot)"],
  idle: ["var(--dfs-idle-bg)", "var(--dfs-idle-fg)", "var(--dfs-idle-dot)"],
  run: ["var(--dfs-run-bg)", "var(--dfs-run-fg)", "var(--dfs-run-fg)"],
  info: ["var(--dfs-bg-sunken)", "var(--dfs-text-2)", "var(--dfs-text-muted)"],
};
export const toneOf = (t) => TONES[t] || TONES.idle;

// Inline style for buttons. Hover colours come from CSS custom properties set on :hover
// in the module (--dfs-hp / --dfs-hs), so call sites keep using style={btn(...)}.
export function btn(primary, size = "md") {
  const sm = size === "sm";
  return {
    background: primary ? "var(--dfs-hp, var(--dfs-action))" : "var(--dfs-hs, var(--dfs-bg-surface))",
    color: primary ? "var(--dfs-on-action)" : "var(--dfs-text)",
    border: primary ? "1px solid transparent" : "1px solid var(--dfs-border-strong)",
    borderRadius: 10,
    padding: sm ? "0 10px" : "0 14px",
    minHeight: sm ? 32 : 36,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    fontSize: sm ? 13 : 14,
    fontWeight: 600,
    lineHeight: "18px",
    whiteSpace: "nowrap",
    textDecoration: "none",
  };
}
export const ghostBtn = (danger = false, size = "md") => ({
  ...btn(false, size),
  border: "1px solid transparent",
  background: "var(--dfs-hs, transparent)",
  color: danger ? "var(--dfs-bad-fg)" : "var(--dfs-text-2)",
});

export const inputStyle = {
  fontSize: 14, lineHeight: "20px", border: "1px solid var(--dfs-border-strong)", borderRadius: 10,
  padding: "7px 12px", minHeight: 36, background: "var(--dfs-bg-surface)", color: "var(--dfs-text)", fontFamily: "inherit",
};

export function Pill({ tone = "idle", children, dot = false }) {
  const [bg, fg, d] = toneOf(tone);
  return (
    <span className="dfs-pill" style={{ background: bg, color: fg }}>
      {dot ? <span className="dfs-dot" style={{ background: d }} aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export function Dot({ tone = "idle" }) {
  return <span className="dfs-dot" style={{ background: toneOf(tone)[2] }} aria-hidden="true" />;
}

export function PriorityBadge({ p }) {
  const tone = p === 1 ? "bad" : p === 2 ? "warn" : "idle";
  const [bg, fg] = toneOf(tone);
  return <span className="dfs-prio" style={{ background: bg, color: fg }} aria-label={`Priority ${p ?? "unknown"}`}>P{p ?? "?"}</span>;
}

export function IconChip({ icon: Icon }) {
  return <span className="dfs-chip" aria-hidden="true">{Icon ? <Icon size={16} strokeWidth={2.2} /> : null}</span>;
}

export function Card({ children, className = "", variant, style, ...rest }) {
  return <div className={`dfs-card${variant ? ` dfs-card--${variant}` : ""}${className ? ` ${className}` : ""}`} style={style} {...rest}>{children}</div>;
}

export function Empty({ title, why, action = null, icon: Icon = null }) {
  return (
    <div className="dfs-empty">
      <div className="flex items-start gap-3">
        {Icon ? <span style={{ color: "var(--dfs-text-muted)", marginTop: 1 }} aria-hidden="true"><Icon size={18} /></span> : null}
        <div className="min-w-0">
          <div style={{ fontWeight: 600, fontSize: 14, color: "var(--dfs-text)" }}>{title}</div>
          {why ? <div className="dfs-muted dfs-prose" style={{ marginTop: 4 }}>{why}</div> : null}
          {action ? <div style={{ marginTop: 10 }}>{action}</div> : null}
        </div>
      </div>
    </div>
  );
}

export function Notice({ tone = "info", children, icon: Icon = null, role, className = "", style }) {
  const [bg, fg] = toneOf(tone);
  return (
    <div className={`dfs-notice ${className}`} role={role || (tone === "bad" ? "alert" : "status")} style={{ background: bg, color: fg, ...style }}>
      {Icon ? <Icon size={16} aria-hidden="true" /> : null}
      <div className="min-w-0" style={{ flex: 1 }}>{children}</div>
    </div>
  );
}

export function Disclosure({ summary, children, defaultOpen = false, className = "" }) {
  return (
    <details className={`dfs-disc ${className}`} open={defaultOpen || undefined}>
      <summary><ChevronRight size={14} className="dfs-chev" aria-hidden="true" />{summary}</summary>
      <div style={{ marginTop: 8 }}>{children}</div>
    </details>
  );
}

export function Skeleton({ w = "100%", h = 12, r, style }) {
  return <span className="dfs-skel" style={{ width: w, height: h, borderRadius: r, ...style }} aria-hidden="true" />;
}
export function Loading({ what = "content", children }) {
  return (
    <div aria-busy="true" role="status">
      <span className="dfs-sr">Loading {what}</span>
      {children}
    </div>
  );
}

export function Table({ head, rows, caption, minWidth }) {
  return (
    <div className="dfs-table-wrap">
      <table className="dfs-table" style={{ minWidth: minWidth ?? Math.max(560, head.length * 120) }}>
        {caption ? <caption className="dfs-sr">{caption}</caption> : null}
        <thead><tr>{head.map((h, i) => <th key={`${h}${i}`} scope="col">{h}</th>)}</tr></thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}

export function SectionHeader({ eyebrow, title, purpose, id, children }) {
  return (
    <div>
      {eyebrow && eyebrow !== title ? <div className="dfs-eyebrow">{eyebrow}</div> : null}
      <h2 className="dfs-h2" id={id}>{title}</h2>
      {purpose ? <p className="dfs-muted dfs-prose" style={{ marginTop: 4 }}>{purpose}</p> : null}
      {children}
    </div>
  );
}

export function SubNav({ label, items }) {
  if (!items?.length || items.length < 3) return null;
  const go = (e, id) => {
    const el = document.getElementById(id);
    if (!el) return;
    e.preventDefault();
    el.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    el.focus?.({ preventScroll: true });
  };
  return (
    <nav className="dfs-subnav" aria-label={`${label} sections`}>
      {items.map(([id, text]) => <a key={id} href={`#${id}`} onClick={(e) => go(e, id)}>{text}</a>)}
    </nav>
  );
}

// h3 sub section heading that is also an anchor target for SubNav.
export function H({ children, id }) {
  return <h3 className="dfs-h3" id={id} tabIndex={id ? -1 : undefined}>{children}</h3>;
}

export function Sparkline({ points, color = "var(--dfs-action)", label }) {
  const v = (points || []).filter((x) => typeof x === "number" && Number.isFinite(x));
  if (v.length < 2) return null;
  const W = 96, Hh = 28, P = 3;
  const min = Math.min(...v), max = Math.max(...v), span = max - min || 1;
  const xy = v.map((y, i) => [P + (i / (v.length - 1)) * (W - 2 * P), Hh - P - ((y - min) / span) * (Hh - 2 * P)]);
  const last = xy[xy.length - 1];
  return (
    <svg width={W} height={Hh} viewBox={`0 0 ${W} ${Hh}`} preserveAspectRatio="none" style={{ display: "block", width: "100%", maxWidth: W, height: Hh }} aria-hidden="true" focusable="false" data-label={label}>
      <polyline points={xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ")} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      <line x1={last[0]} y1={last[1]} x2={last[0]} y2={last[1]} stroke={color} strokeWidth="5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export function KpiTile({ icon, label, value, unit, caption, spark, onClick, ariaLabel }) {
  const Tag = onClick ? "button" : "div";
  const missing = value == null || value === "";
  return (
    <Tag className="dfs-kpi" onClick={onClick} type={onClick ? "button" : undefined} aria-label={ariaLabel}>
      <div className="flex items-center gap-2" style={{ minWidth: 0 }}>
        <IconChip icon={icon} />
        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--dfs-text-2)", lineHeight: "16px" }}>{label}</span>
      </div>
      <div className="flex items-end justify-between gap-2" style={{ minHeight: 28, minWidth: 0 }}>
        {missing ? <span className="dfs-kpi-nodata">No data</span>
          : <span className="dfs-kpi-value">{value}{unit ? <span style={{ fontSize: 14, fontWeight: 500, color: "var(--dfs-text-muted)" }}>{unit}</span> : null}</span>}
        {spark ? <span className="dfs-kpi-spark">{spark}</span> : null}
      </div>
      {caption ? <div className="dfs-caption">{caption}</div> : null}
    </Tag>
  );
}
