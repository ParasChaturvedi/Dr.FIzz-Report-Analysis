"use client";

import { useEffect, useState } from "react";

import {
  BarChart2,
  PlusSquare,
  Clock,
  History,
  Grid,
  LayoutDashboard,
  Activity,
  Link2,
  LineChart,
  User,
  Search,
  TrendingUp,
  MapPin,
  Network,
  Target,
  Globe,
  ShieldCheck,
} from "lucide-react";
import { useAuthUser } from "./auth/authContext";

function NavItem({ id, label, Icon, onClick, active = false, disabled = false }) {
  return (
    <button
      id={id}
      onClick={disabled ? undefined : onClick}
      type="button"
      aria-current={active ? "page" : undefined}
      aria-disabled={disabled}
      className={`group relative w-full mb-6 flex flex-col items-center gap-1 outline-none
                  text-[var(--text)]
                  ${disabled ? "opacity-30 cursor-not-allowed" : ""}`}
    >
      {/* Icon */}
      <span
        className={`grid place-items-center h-9 w-9 md:h-10 md:w-10 transition-opacity duration-200 ${
          active ? "opacity-100" : "opacity-40 group-hover:opacity-100"
        }`}
      >
        {/* Use class-based sizing so it scales per breakpoint */}
        <Icon className="h-[20px] w-[20px] md:h-[22px] md:w-[22px] lg:h-[26px] lg:w-[26px]" />
      </span>

      {/* Label */}
      <span
        className={`leading-none mt-1 transition-opacity duration-200
                    text-[10px] md:text-[12px] lg:text-[14px] ${
                      active ? "opacity-100" : "opacity-40 group-hover:opacity-100"
                    }`}
      >
        {label}
      </span>
    </button>
  );
}

export default function Sidebar({
  onInfoClick,
  infoActive = false,
  variant = "default", // "default" | "editor"
}) {
  const auth = useAuthUser();
  const user = auth?.user;
  // My Website is open (full page in the main area): its item shows as active.
  const [myWebsiteOpen, setMyWebsiteOpen] = useState(false);
  useEffect(() => {
    const on = (e) => setMyWebsiteOpen(!!e?.detail?.open);
    window.addEventListener("app:my-website-state", on);
    return () => window.removeEventListener("app:my-website-state", on);
  }, []);
  // Admin is open (one of the admin pages is showing): its item shows as active.
  const isAdmin = user?.role === "admin" || !!user?.pluginKeyAdmin;
  const [adminOpen, setAdminOpen] = useState(false);
  useEffect(() => {
    const on = (e) => setAdminOpen(!!e?.detail?.open);
    window.addEventListener("app:admin-state", on);
    return () => window.removeEventListener("app:admin-state", on);
  }, []);
  const openAdmin = (e) => {
    const r = e?.currentTarget?.getBoundingClientRect?.();
    try { window.dispatchEvent(new CustomEvent("app:open-admin", { detail: { top: r ? r.top : null } })); } catch {}
  };
  const displayName = user?.name || "Profile";
  const avatarUrl = user?.avatar || null;
  const initials = (() => {
    const s = (user?.name || user?.email || "").trim();
    const p = s.split(/[.\s@]+/).filter(Boolean);
    return ((p[0]?.[0] || "") + (p[1]?.[0] || "")).toUpperCase() || null;
  })();

  // ── Onboarding orange rail (Figma node 1-11401) ────────────────────────────
  // Steps 1–6 use this rail instead of the dashboard nav: orange gradient bg,
  // DARK icons/labels, logo, Info (toggles the info panel) / New / History /
  // divider / Others, and the same Upgrade + Profile actions. Early return so the
  // "default" (dashboard) and "editor" sidebars are left 100% untouched.
  if (variant === "onboarding") {
    const railItem = (Icon, label, active, onClick) => (
      <button
        type="button"
        onClick={onClick}
        className={`w-full mb-6 flex flex-col items-center gap-1 outline-none transition-opacity duration-200 ${active ? "text-black opacity-100" : "text-[#191A1A] opacity-45 hover:opacity-100"}`}
      >
        <span className="grid place-items-center h-9 w-9 md:h-10 md:w-10">
          <Icon className="h-[20px] w-[20px] md:h-[22px] md:w-[22px] lg:h-[26px] lg:w-[26px]" />
        </span>
        <span className={`leading-none mt-1 text-[10px] md:text-[12px] lg:text-[14px] ${active ? "font-semibold" : ""}`}>{label}</span>
      </button>
    );
    return (
      <aside
        className="fixed left-0 top-0 h-full w-[56px] md:w-[72px] lg:w-[80px] flex flex-col items-center py-5 md:py-6 z-50"
        style={{ backgroundImage: "linear-gradient(180deg, #CA5223 0%, #E5741F 45%, #FA9D15 100%)" }}
      >
        {/* Logo */}
        <div className="pt-1.5 pb-4 md:pt-2 md:pb-5">
          <div className="rounded-full bg-white grid place-items-center h-9 w-9 md:h-11 md:w-11 lg:h-12 lg:w-12 overflow-hidden shadow-sm">
            <img src="/brand/doctorfizz-mark.png" alt="DoctorFizz" draggable="false" className="h-full w-full object-contain select-none p-0.5" />
          </div>
        </div>

        {/* Menu */}
        <nav className="w-full px-1.5 md:px-2 flex flex-col items-center">
          {railItem(BarChart2, "Info", infoActive, onInfoClick)}
          {railItem(PlusSquare, "New", false, () => {})}
          {railItem(History, "History", false, () => {})}
          <div className="my-2 w-8 border-t border-[#191A1A]/20" />
          {railItem(Grid, "Others", false, () => {})}
          {railItem(Globe, "My Website", myWebsiteOpen, () => { try { window.dispatchEvent(new Event("app:open-my-websites")); } catch {} })}
          {isAdmin && railItem(ShieldCheck, "Admin", adminOpen, openAdmin)}
        </nav>

        <div className="flex-1" />

        {/* Bottom actions */}
        <div className="w-full pb-5 md:pb-6 flex flex-col items-center text-[#191A1A]">
          <div className="flex flex-col items-center mb-3 md:mb-4 cursor-pointer group select-none">
            <div className="text-xl md:text-2xl leading-none transform transition-transform duration-300 group-hover:-translate-y-1 group-hover:scale-y-125 group-hover:scale-x-110">↑</div>
            <div className="text-[12px] md:text-[14px] font-medium">Upgrade</div>
          </div>
          <button
            type="button"
            aria-label="Open profile"
            data-account-trigger
            onClick={() => auth?.openAccountMenu?.()}
            className="group flex flex-col items-center cursor-pointer outline-none w-full"
          >
            <span
              className="h-10 w-10 md:h-11 md:w-11 rounded-full grid place-items-center overflow-hidden shadow-sm transition-colors duration-300"
              style={{ background: avatarUrl ? "#fff" : "#191A1A" }}
            >
              {avatarUrl ? (
                <img src={avatarUrl} alt="" draggable="false" className="h-full w-full object-cover" />
              ) : initials ? (
                <span className="text-[12px] md:text-[13px] font-semibold text-white">{initials}</span>
              ) : (
                <User className="h-5 w-5 md:h-6 md:w-6 text-white" />
              )}
            </span>
            <span className="mt-2 max-w-[68px] truncate text-[12px] md:text-[14px] text-[#191A1A]" title={displayName}>{displayName}</span>
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside
      className="fixed left-0 top-0 h-full
                 w-[56px] md:w-[72px] lg:w-[80px]
                 bg-[var(--card)] border-r border-[var(--border)]
                 shadow-[1px_0_4px_0_rgba(12,12,13,0.05)]
                 flex flex-col items-center py-5 md:py-6 z-50"
    >
      {/* Logo */}
      <div className="pt-1.5 pb-4 md:pt-2 md:pb-5">
        <div className="round-circle rounded-full bg-transparent flex border border-zinc-950">
          <div className="rounded-full bg-[#111827] flex justify-center items-center place-items-center h-9 w-9 md:h-11 md:w-11 lg:h-12 lg:w-12 overflow-hidden">
            <img
              src="/brand/doctorfizz-mark.png"
              alt="DoctorFizz"
              draggable="false"
              className="h-full w-full object-cover select-none"
            />
          </div>
        </div>
      </div>

      {/* Menu */}
      <nav className="w-full px-1.5 md:px-2">
        {variant === "default" ? (
          // Dashboard nav — matches Figma (Dashboard / Site Health / Backlinks /
          // Comp analysis / Reports). Backlinks, Comp analysis and Reports are
          // shown but inactive until their screens ship (greyed, as in Figma).
          <>
            <NavItem
              label="Dashboard"
              Icon={LayoutDashboard}
              active
              onClick={() => { try { window.dispatchEvent(new Event("content-editor:back")); } catch {} }}
            />
            <NavItem
              label="Site Health"
              Icon={Activity}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-site-health")); } catch {} }}
            />
            <NavItem
              label="Backlinks"
              Icon={Link2}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-backlinks")); } catch {} }}
            />
            <NavItem
              label="Comp analysis"
              Icon={LineChart}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-comp-analysis")); } catch {} }}
            />
            <NavItem
              label="Reports"
              Icon={BarChart2}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-reports")); } catch {} }}
            />
            <div className="my-2 mx-2 border-t border-[var(--border)]" />
            <NavItem
              label="Keyword Research"
              Icon={Search}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-keyword-research")); } catch {} }}
            />
            <NavItem
              label="Rank Tracker"
              Icon={TrendingUp}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-rank-tracker")); } catch {} }}
            />
            <NavItem
              label="Local SEO"
              Icon={MapPin}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-local-seo")); } catch {} }}
            />
            <NavItem
              label="Internal Linking"
              Icon={Network}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-internal-linking")); } catch {} }}
            />
            <NavItem
              label="CRO"
              Icon={Target}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-cro")); } catch {} }}
            />
            <div className="my-2 mx-2 border-t border-[var(--border)]" />
            <NavItem
              label="My Website"
              Icon={Globe}
              active={myWebsiteOpen}
              onClick={() => { try { window.dispatchEvent(new Event("app:open-my-websites")); } catch {} }}
            />
            {isAdmin && <NavItem label="Admin" Icon={ShieldCheck} active={adminOpen} onClick={openAdmin} />}
          </>
        ) : (
          // editor variant
          <>
            <NavItem
              label="Dashboard"
              Icon={LayoutDashboard}
              active
              onClick={() => {
                // Tell the app to go back to the dashboard view
                try { window.dispatchEvent(new Event("content-editor:back")); } catch {}
              }}
            />
            <NavItem label="Site Health" Icon={Activity} disabled />
            <NavItem label="Backlinks" Icon={Link2} disabled />
            <NavItem label="Comp analysis" Icon={LineChart} disabled />
            <NavItem label="Reports" Icon={BarChart2} disabled />
          </>
        )}
      </nav>

      <div className="flex-1" />

      {/* Bottom actions */}
      <div className="w-full pb-5 md:pb-6 flex flex-col items-center">
        {/* Upgrade with hover animation */}
        <div className="flex flex-col items-center mb-3 md:mb-4 text-[#D45427] cursor-pointer group select-none">
          <div
            className="text-xl md:text-2xl leading-none
                       transform transition-transform duration-300
                       group-hover:-translate-y-1 group-hover:scale-y-125 group-hover:scale-x-110"
          >
            ↑
          </div>
          <div className="text-[12px] md:text-[14px] font-medium">Upgrade</div>
        </div>

        {/* Profile – theme aware + invert on hover */}
        <button
          type="button"
          aria-label="Open profile"
          data-account-trigger
          onClick={() => auth?.openAccountMenu?.()}
          className="group flex flex-col items-center cursor-pointer outline-none w-full"
        >
          <span
            className="h-10 w-10 md:h-11 md:w-11 rounded-full grid place-items-center overflow-hidden shadow-sm
                       transition-colors duration-300
                       focus-visible:ring-2 focus-visible:ring-red-500
                       focus-visible:ring-offset-2 focus-visible:ring-offset-white
                       dark:focus-visible:ring-offset-[#1f2121]"
            style={{ background: avatarUrl ? "#fff" : "#D45427" }}
          >
            {avatarUrl ? (
              <img src={avatarUrl} alt="" draggable="false" className="h-full w-full object-cover" />
            ) : initials ? (
              <span className="text-[12px] md:text-[13px] font-semibold" style={{ color: "#fff" }}>{initials}</span>
            ) : (
              <User className="h-5 w-5 md:h-6 md:w-6 text-white" />
            )}
          </span>

          <span
            className="mt-2 max-w-[68px] truncate text-[12px] md:text-[14px] text-[var(--muted)]
                       transition-colors duration-200
                       group-hover:text-[var(--text)]"
            title={displayName}
          >
            {displayName}
          </span>
        </button>
      </div>
    </aside>
  );
}
