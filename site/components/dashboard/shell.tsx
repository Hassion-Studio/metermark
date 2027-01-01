"use client";
/**
 * Pieces of the dashboard chrome shared by the org view (DashboardApp), the people directory and
 * the per-person pages: theme, the period switch, the sidebar, and the daily-burn line.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Wordmark } from "@/components/Logo";
import type { PeriodKey } from "@/lib/dashboard/stats";
import { fmtUsd } from "@/lib/dashboard/format";
import { harnessName } from "@/lib/dashboard/taxonomy";
import { Badge, Card } from "./ui";
import { LineChart } from "./charts";

export type Theme = "light" | "dark" | "system";

/** Saved theme (localStorage `mm-theme`) applied to <html data-theme>; the layout's inline script does the same before first paint. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => {
    try { const t = localStorage.getItem("mm-theme"); if (t === "dark" || t === "light") setTheme(t); } catch { /* storage unavailable */ }
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme"); else root.setAttribute("data-theme", theme);
    try { if (theme === "system") localStorage.removeItem("mm-theme"); else localStorage.setItem("mm-theme", theme); } catch { /* ignore */ }
  }, [theme]);
  const cycle = () => setTheme((t) => (t === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "light" : "dark") : t === "dark" ? "light" : "dark"));
  return [theme, cycle];
}

export function ThemeButton({ theme, onClick }: { theme: Theme; onClick: () => void }) {
  return <button type="button" className="mm-iconbtn" onClick={onClick} aria-label="Toggle theme" title={`Theme: ${theme}`}>{theme === "dark" ? "☾" : theme === "light" ? "☀" : "◐"}</button>;
}

export function PeriodSwitch({ value, onChange }: { value: PeriodKey; onChange: (k: PeriodKey) => void }) {
  return (
    <div className="mm-segmented" role="group" aria-label="Period">
      {(["7d", "30d", "90d"] as PeriodKey[]).map((k) => <button key={k} type="button" aria-pressed={value === k} onClick={() => onChange(k)}>{k === "90d" ? "Quarter" : k === "30d" ? "30 days" : "7 days"}</button>)}
    </div>
  );
}

export interface SideLink { href: string; label: string; current?: boolean }

/** The left rail: brand, the org card, a nav, and the trust badges. Links are plain anchors (hash links on the org view, paths elsewhere). */
export function Sidebar({ org, links, demo, children }: { org: { name: string; people: number; tools: string[] } | null; links: SideLink[]; demo: boolean; children?: ReactNode }) {
  return (
    <aside className="mm-side" aria-label="Dashboard navigation">
      <a href="/" className="mm-brand" aria-label="Metermark home"><Wordmark size={24} /></a>
      {org ? (
        <div className="mm-orgcard">
          <span className="mm-avatar mm-avatar-org" aria-hidden="true">{org.name[0]}</span>
          <span><b>{org.name}</b><small>{org.people} {org.people === 1 ? "person" : "people"} · {org.tools.map(harnessName).join(", ")}</small></span>
        </div>
      ) : null}
      <nav className="mm-sidenav">
        {links.map((l) => <a key={l.href} href={l.href} aria-current={l.current ? "page" : undefined}>{l.label}</a>)}
      </nav>
      {children}
      <div className="mm-side-foot">
        {demo ? <Badge kind="demo" text="Demo · synthetic org" /> : <Badge kind="config" text="Live · your org's ledger" />}
        <span className="mm-badge"><i style={{ background: "var(--mm-green)" }} />0 prompts stored</span>
      </div>
    </aside>
  );
}

export function DailyBurn({ daily }: { daily: { t: Date; cost: number; sessions: number }[] }) {
  const buckets = daily.map((d) => ({ t: d.t, label: d.t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) }));
  const peak = daily.reduce((a, d) => (d.cost > a.cost ? d : a), daily[0]);
  const avg = daily.length ? daily.reduce((a, d) => a + d.cost, 0) / daily.length : 0;
  return (
    <Card title="Daily burn" sub="List-equivalent spend per local day across every tool." badges={<Badge kind="sessions" />}>
      <LineChart buckets={buckets} series={[{ key: "cost", name: "Spend", color: "var(--mm-accent)", values: daily.map((d) => d.cost) }]} height={170} endLabels={false} />
      <div className="mm-card-foot"><span>avg <span className="num">{fmtUsd(avg)}</span>/day</span><span>peak <span className="num">{fmtUsd(peak?.cost ?? 0)}</span> on {peak ? peak.t.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "—"}</span></div>
    </Card>
  );
}

/** The skeleton painted before the browser-side stats exist. */
export function Skeleton({ label }: { label: string }) {
  return <main className="mm-wrap mm-skeleton" aria-busy="true" aria-label={label}><div style={{ height: 360 }} /><div /><div /></main>;
}
