"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccountMenu } from "@/components/AccountMenu";
import { computeStats, makePeriod, type PeriodKey } from "@/lib/dashboard/stats";
import type { Dataset, Person } from "@/lib/dashboard/types";
import { fmtDate, fmtDateTime, fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";
import { harnessName, intentColor, intentName, ROLE_NAME } from "@/lib/dashboard/taxonomy";
import { shortModel } from "@/lib/dashboard/pricing";
import { personDataset, personSummary } from "@/lib/dashboard/person";
import { DashCtx, type Filters } from "./ctx";
import { TooltipProvider } from "./Tooltip";
import { Avatar, Badge, Card, HarnessIcon, SectionHead } from "./ui";
import { DailyBurn, PeriodSwitch, Sidebar, Skeleton, ThemeButton, useTheme } from "./shell";
import { Receipt } from "./Receipt";
import { KpiBand } from "./Kpis";
import { BurnCalendar, CacheEconomics, DollarBars } from "./Spend";
import { AutonomyTrend, IntentMixOverTime, SessionShapes, TopicDrift, WorkRelatedness } from "./Work";
import { CrossToolTimeline } from "./Team";
import { RecordDrawer, SessionsPanel } from "./Sessions";
import type { DashboardAccount } from "./DashboardApp";

type CorrectionField = "intent" | "work_relatedness";

/**
 * One person's ledger: the org dataset narrowed to them, rendered by the same cards as the org
 * view. The header places them in the org (rank, share, leverage among role peers); everything
 * below is theirs alone. Corrections post to the API exactly as on the org view.
 */
export function PersonApp({ dataset, person, account }: { dataset: Dataset; person: Person; account?: DashboardAccount }) {
  const [ds, setDs] = useState<Dataset | null>(null);
  const dsRef = useRef<Dataset | null>(null);
  dsRef.current = ds;
  const [periodKey, setPeriodKey] = useState<PeriodKey>("30d");
  const [filters, setFiltersState] = useState<Filters>({});
  const [drawer, setDrawer] = useState<string | null>(null);
  const [theme, cycleTheme] = useTheme();

  useEffect(() => { setDs(dataset); }, [dataset]);

  const period = useMemo(() => (ds ? makePeriod(periodKey, new Date(ds.generated_at)) : null), [ds, periodKey]);
  const orgStats = useMemo(() => (ds && period ? computeStats(ds, period) : null), [ds, period]);
  const pds = useMemo(() => (ds ? personDataset(ds, person) : null), [ds, person]);
  const pst = useMemo(() => (pds && period ? computeStats(pds, period) : null), [pds, period]);
  const summary = useMemo(() => (ds && orgStats ? personSummary(orgStats, ds, person) : null), [ds, orgStats, person]);

  const setFilters = useCallback((f: Filters) => setFiltersState(f), []);
  const filter = useCallback((f: Filters) => {
    setFiltersState(f);
    requestAnimationFrame(() => document.getElementById("sessions")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }, []);
  const openSession = useCallback((id: string) => setDrawer(id), []);

  const correct = useCallback((id: string, field: CorrectionField, value: string, note: string | null) => {
    const before = dsRef.current?.sessions.find((x) => x.session_id === id);
    if (!before) return;
    const old = before[field] ?? null;
    const apply = (d: Dataset, v: string | null, revert: boolean): Dataset => {
      const sessions = d.sessions.map((x) => (x.session_id === id ? { ...x, [field]: v } : x));
      if (revert) {
        const i = d.corrections.findIndex((c) => c.session_id === id && c.field === field && c.id < 0);
        return { ...d, sessions, corrections: i < 0 ? d.corrections : d.corrections.filter((_, j) => j !== i) };
      }
      const optimistic = { id: -Date.now(), session_id: id, field, old_value: old, new_value: v ?? "", note, created_at: new Date().toISOString() };
      return { ...d, sessions, corrections: [optimistic, ...d.corrections] };
    };
    setDs((d) => (d ? apply(d, value, false) : d));
    if (dataset.demo) return;
    fetch("/api/v1/corrections", {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: id, field, value, note }),
    })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); })
      .catch((err: unknown) => {
        console.warn("correction was not saved; reverting", err);
        setDs((d) => (d ? apply(d, old, true) : d));
      });
  }, [dataset.demo]);

  const links = [
    { href: "/dashboard", label: "Overview" },
    { href: "/dashboard/people", label: "People", current: true },
    { href: "/dashboard#work", label: "Work" },
    { href: "/dashboard#sessions", label: "Sessions" },
    { href: "/dashboard#team", label: "Team" },
    { href: "/dashboard#coverage", label: "Coverage" },
  ];

  return (
    <div className="mm">
      <TooltipProvider>
        <Sidebar org={ds ? ds.org : null} links={links} demo={dataset.demo} />
        <div className="mm-content">
          <header className="mm-topbar">
            <div className="mm-topbar-l"><a href="/dashboard/people" className="muted" style={{ fontSize: 13 }}>People</a><span className="muted">/</span><h1>{person.name}</h1></div>
            <div className="mm-topbar-r">
              <PeriodSwitch value={periodKey} onChange={setPeriodKey} />
              <ThemeButton theme={theme} onClick={cycleTheme} />
              {account ? <AccountMenu email={account.email} name={account.name} orgName={account.orgName} /> : null}
            </div>
          </header>

          {ds && pds && pst && summary && orgStats ? (
            <DashCtx.Provider value={{ ds: pds, st: pst, filters, filter, setFilters, openSession, correct }}>
              <main className="mm-wrap mm-main">
                <section className="mm-sec mm-hero" id="profile">
                  <PersonHeader summary={summary} orgName={ds.org.name} periodLabel={pst.period.label} />
                  {pst.sessions.length ? (
                    <>
                      <div className="mm-grid">
                        <div className="c5"><Receipt /></div>
                        <div className="c7" style={{ display: "flex", flexDirection: "column", gap: 16 }}><StandingCard summary={summary} peers={orgStats.profiles.length} /><DailyBurn daily={pst.daily} /></div>
                      </div>
                      <KpiBand />
                    </>
                  ) : (
                    <Card title="No sessions in this period" sub={`${person.name} has no local sessions ${pst.period.label.toLowerCase()}. Try a longer period, or check the cross-tool timeline below for admin-API activity.`} empty />
                  )}
                </section>

                {pst.sessions.length ? (
                  <>
                    <section className="mm-sec" id="spend">
                      <SectionHead n="01" title="Spend" lede="Where this person's tokens go, when they burn, and what caching gives back. List-equivalent unless a badge says otherwise." id="spend-head" />
                      <div className="mm-grid">
                        <div className="c7"><DollarBars /></div>
                        <div className="c5"><CacheEconomics /></div>
                        <div className="c12"><BurnCalendar /></div>
                      </div>
                    </section>

                    <section className="mm-sec" id="work">
                      <SectionHead n="02" title="Work patterns" lede="What their sessions were for, how they are shaped, and what is gaining or fading in their topics." id="work-head" />
                      <div className="mm-grid">
                        <div className="c8"><IntentMixOverTime /></div>
                        <div className="c4"><AutonomyTrend /></div>
                        <div className="c7"><SessionShapes /></div>
                        <div className="c5"><WorkRelatedness /></div>
                        <div className="c12"><TopicDrift /></div>
                      </div>
                    </section>
                  </>
                ) : null}

                <section className="mm-sec" id="sessions">
                  <SectionHead n="03" title="Sessions" lede="Every record for this person. Open one to see exactly what is stored and to correct a label." id="sessions-head" />
                  <SessionsPanel />
                </section>

                <section className="mm-sec" id="timeline">
                  <SectionHead n="04" title="Across tools" lede="One person, every tool, one timeline. Bands from usage_days come from the vendor's admin API; bands marked sessions are local-only." id="timeline-head" />
                  <div className="mm-grid"><div className="c12"><CrossToolTimeline /></div></div>
                </section>

                <footer className="mm-footer">
                  <span>No transcripts stored, ever. Prompt content is classified in memory and discarded; only labels are written.</span>
                  <span className="num">{fmtNum(pds.sessions.length)} records · {person.email} · {ds.org.name}</span>
                </footer>
              </main>
              {drawer ? <RecordDrawer id={drawer} onClose={() => setDrawer(null)} /> : null}
            </DashCtx.Provider>
          ) : (
            <Skeleton label="Loading this person's ledger" />
          )}
        </div>
      </TooltipProvider>
    </div>
  );
}

function PersonHeader({ summary, orgName, periodLabel }: { summary: ReturnType<typeof personSummary>; orgName: string; periodLabel: string }) {
  const p = summary.person;
  return (
    <div className="mm-card mm-person-head">
      <Avatar name={p.name} size={52} />
      <div className="mm-person-id">
        <h2>{p.name}</h2>
        <div className="muted">{p.team !== "—" ? `${p.team} · ` : ""}{ROLE_NAME[p.role]} · <span className="mm-mono">{p.email}</span></div>
        <div className="mm-person-tools">
          {summary.tools.map((h) => <span key={h} className="mm-chip"><HarnessIcon harness={h} size={12} />{harnessName(h)}</span>)}
          {summary.tools.length === 0 ? <span className="small muted">No tool has reported this person yet.</span> : null}
        </div>
      </div>
      <dl className="mm-person-facts">
        <div><dt>Spend · {periodLabel.toLowerCase()}</dt><dd className="num">{fmtUsd(summary.spend)}</dd><small>{summary.share ? `${fmtPct(summary.share)} of ${orgName}` : "—"}</small></div>
        <div><dt>Sessions</dt><dd className="num">{fmtNum(summary.sessions)}</dd><small>{summary.rank ? `#${summary.rank} of ${summary.of} by spend` : "none this period"}</small></div>
        <div><dt>Last active</dt><dd className="num">{summary.lastActive ? fmtDate(summary.lastActive) : "—"}</dd><small>{summary.firstSeen ? `first seen ${fmtDate(summary.firstSeen, { month: "short", day: "numeric", year: "numeric" })}` : ""}</small></div>
      </dl>
    </div>
  );
}

/** Where they stand among role peers: the leverage profile the org view ranks by. */
function StandingCard({ summary, peers }: { summary: ReturnType<typeof personSummary>; peers: number }) {
  const pr = summary.profile;
  return (
    <Card title="Standing" sub={`Outcomes per dollar among role peers — the number the org view ranks people by. ${peers} people profiled this period.`} badges={<><Badge kind="sessions" /><Badge kind="usage_days" text="accept rate: usage_days" /></>}>
      {pr ? (
        <div className="mm-standing">
          <div><span className="k">Outcomes / $100</span><span className="v num">{pr.outcomePer100 != null ? pr.outcomePer100.toFixed(1) : "—"}</span><small>commits + PRs per $100 of list-equivalent work</small></div>
          <div><span className="k">Agent min / prompt</span><span className="v num">{pr.minutesPerPrompt.toFixed(1)}</span><small>how much agent time one human prompt buys</small></div>
          <div><span className="k">Accept rate</span><span className="v num">{pr.acceptRate != null ? fmtPct(pr.acceptRate) : "—"}</span><small>from the vendor admin API when present</small></div>
          <div><span className="k">Top intent</span><span className="v"><span className="mm-chip"><i style={{ "--c": intentColor(pr.topIntent) } as React.CSSProperties} />{intentName(pr.topIntent)}</span></span><small>{pr.commits} commits · {pr.prs} PRs</small></div>
          <div><span className="k">Top model</span><span className="v">{shortModel(pr.topModel)}</span><small>{pr.harnesses.map(harnessName).join(", ")}</small></div>
        </div>
      ) : (
        <div className="small muted">No profile this period: a profile needs sessions in the window.</div>
      )}
      <div className="mm-card-foot"><span>Enablement, not surveillance: this page exists to find what works and spread it.</span><span>{summary.lastActive ? `last active ${fmtDateTime(summary.lastActive)}` : ""}</span></div>
    </Card>
  );
}
