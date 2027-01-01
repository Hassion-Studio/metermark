"use client";
import { useEffect, useMemo, useState } from "react";
import { AccountMenu } from "@/components/AccountMenu";
import type { AuditAction, AuditEntry, AuditPage } from "@/lib/audit";
import { computeStats, makePeriod, type PeriodKey } from "@/lib/dashboard/stats";
import type { Dataset } from "@/lib/dashboard/types";
import { fmtDate, fmtDateTime, fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";
import { harnessName, intentColor, intentName, ROLE_NAME } from "@/lib/dashboard/taxonomy";
import { shortModel } from "@/lib/dashboard/pricing";
import { directoryRows, personHref } from "@/lib/dashboard/person";
import { TooltipProvider } from "./Tooltip";
import { Avatar, Badge, Card, HarnessIcon, SectionHead } from "./ui";
import { PeriodSwitch, Sidebar, Skeleton, ThemeButton, useTheme } from "./shell";
import type { DashboardAccount } from "./DashboardApp";

type SortKey = "name" | "team" | "spend" | "sessions" | "outcomePer100" | "minutesPerPrompt" | "lastActive";

const ACTION_LABEL: Record<AuditAction, string> = {
  get_person: "opened their page",
  list_sessions: "listed their sessions",
  get_session: "opened one of their sessions",
  benchmarks: "benchmarked them",
  ask: "asked a question that named them",
  export: "exported the organization",
};

const VIA_LABEL: Record<AuditEntry["via"], string> = { api: "API", mcp: "MCP", dashboard: "dashboard" };

function actorLabel(e: AuditEntry): string {
  if (e.actor.user) return e.actor.user.name || e.actor.user.email;
  if (e.actor.api_key) return `key "${e.actor.api_key.name}" (${e.actor.api_key.prefix}…)`;
  return "a former member";
}

/**
 * Who read whose person-level detail, newest first — the same rows as `GET /api/v1/audit`. Shown to
 * owners and admins; reads of one's own page are never recorded, and members never appear as readers
 * because they only ever see themselves.
 */
function AccessLog({ log }: { log: AuditPage }) {
  return (
    <Card
      title="Access log"
      sub={`${fmtNum(log.total)} person-level ${log.total === 1 ? "read" : "reads"} of someone else's detail on record · newest first`}
      badges={<Badge kind="plain" text="audit_log" />}
      id="access-log"
    >
      <div className="mm-scroll">
        <table className="mm-table">
          <thead><tr><th>When</th><th>Who</th><th>Did what</th><th>Whose</th><th>Via</th></tr></thead>
          <tbody>
            {log.entries.map((e) => (
              <tr key={e.id}>
                <td style={{ whiteSpace: "nowrap" }}>{fmtDateTime(e.at)}</td>
                <td style={{ whiteSpace: "nowrap" }}>{actorLabel(e)}</td>
                <td>{ACTION_LABEL[e.action] ?? e.action}</td>
                <td className="mm-mono" style={{ whiteSpace: "nowrap" }}>
                  {e.subject.email ? <a href={personHref(e.subject.email)} className="mm-person-link">{e.subject.email}</a> : <span className="muted">—</span>}
                  {e.subject.session_id ? <small className="muted"> · {e.subject.session_id}</small> : null}
                </td>
                <td className="muted">{VIA_LABEL[e.via] ?? e.via}</td>
              </tr>
            ))}
            {!log.entries.length ? <tr><td colSpan={5} className="muted" style={{ textAlign: "center", padding: 28 }}>Nobody has read another person&rsquo;s detail yet.</td></tr> : null}
          </tbody>
        </table>
      </div>
      <div className="mm-card-foot"><span>Logged: opening a person, listing or opening their sessions, benchmarks centred on them, a question whose answer named them, an export. Never what was shown.</span><span>Full history: <code>GET /api/v1/audit</code>.</span></div>
    </Card>
  );
}

/** Everyone in the org, one row each, linking to their page. Ranked by spend by default; sortable. */
export function PeopleDirectory({ dataset, account, accessLog }: { dataset: Dataset; account?: DashboardAccount; accessLog?: AuditPage | null }) {
  const [ds, setDs] = useState<Dataset | null>(null);
  const [periodKey, setPeriodKey] = useState<PeriodKey>("30d");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<{ k: SortKey; d: 1 | -1 }>({ k: "spend", d: -1 });
  const [theme, cycleTheme] = useTheme();
  useEffect(() => { setDs(dataset); }, [dataset]);

  const st = useMemo(() => (ds ? computeStats(ds, makePeriod(periodKey, new Date(ds.generated_at))) : null), [ds, periodKey]);
  const rows = useMemo(() => (ds && st ? directoryRows(st, ds) : []), [ds, st]);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const r = needle ? rows.filter((x) => `${x.person.name} ${x.person.email} ${x.person.team}`.toLowerCase().includes(needle)) : rows;
    const val = (x: (typeof rows)[number]): string | number | null => {
      switch (sort.k) {
        case "name": return x.person.name;
        case "team": return x.person.team;
        case "spend": return x.spend;
        case "sessions": return x.sessions;
        case "outcomePer100": return x.outcomePer100;
        case "minutesPerPrompt": return x.minutesPerPrompt;
        case "lastActive": return x.lastActive;
      }
    };
    return [...r].sort((a, b) => { const x = val(a), y = val(b); return (x == null ? -1 : y == null ? 1 : x > y ? 1 : x < y ? -1 : 0) * sort.d; });
  }, [rows, q, sort]);
  const total = rows.reduce((a, r) => a + r.spend, 0);
  const active = rows.filter((r) => r.sessions > 0).length;
  const th = (k: SortKey, label: string, num = false) => <th className={num ? "num" : ""} onClick={() => setSort((s) => ({ k, d: s.k === k ? (s.d === 1 ? -1 : 1) : num ? -1 : 1 }))}>{label}{sort.k === k ? (sort.d < 0 ? " ↓" : " ↑") : ""}</th>;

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
            <div className="mm-topbar-l"><h1>People</h1>{ds ? <span className="muted">{ds.org.name}</span> : null}</div>
            <div className="mm-topbar-r">
              <PeriodSwitch value={periodKey} onChange={setPeriodKey} />
              <ThemeButton theme={theme} onClick={cycleTheme} />
              {account ? <AccountMenu email={account.email} name={account.name} orgName={account.orgName} /> : null}
            </div>
          </header>
          {ds && st ? (
            <main className="mm-wrap mm-main">
              <section className="mm-sec">
                <SectionHead n="" title="Everyone with a ledger" lede="Aggregate by default; individuals by drill-down. Open a person to see their receipt, spend, work patterns, sessions, and cross-tool timeline." id="people-head" />
                <Card
                  title="Directory"
                  sub={`${fmtNum(rows.length)} people known to ${ds.org.name} · ${fmtNum(active)} with sessions ${st.period.label.toLowerCase()} · ${fmtUsd(total)} list-equivalent`}
                  badges={<><Badge kind="sessions" /><Badge kind="usage_days" /><Badge kind="config" text="people: identity" /></>}
                >
                  <div className="mm-filters">
                    <input className="mm-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email, team" aria-label="Search people" style={{ maxWidth: 320 }} />
                    <span className="count num">{fmtNum(shown.length)} shown</span>
                  </div>
                  <div className="mm-scroll">
                    <table className="mm-table">
                      <thead><tr>{th("name", "Person")}{th("team", "Team")}<th>Tools</th>{th("sessions", "Sessions", true)}{th("spend", "Spend", true)}<th>Share</th><th>Top intent</th><th>Model</th>{th("outcomePer100", "Outcomes / $100", true)}{th("minutesPerPrompt", "Min / prompt", true)}{th("lastActive", "Last active")}</tr></thead>
                      <tbody>
                        {shown.map((r) => (
                          <tr key={r.person.email} className="row" onClick={() => { window.location.href = personHref(r.person.email); }}>
                            <td style={{ whiteSpace: "nowrap" }}>
                              <a href={personHref(r.person.email)} className="mm-person-link" onClick={(e) => e.stopPropagation()}>
                                <Avatar name={r.person.name} size={26} />
                                <span>{r.person.name}<small className="muted">{r.person.email}</small></span>
                              </a>
                            </td>
                            <td style={{ whiteSpace: "nowrap" }}>{r.person.team}<span className="muted"> · {ROLE_NAME[r.person.role]}</span></td>
                            <td><span style={{ display: "inline-flex", gap: 4 }}>{r.tools.map((h) => <span key={h} className="mm-chip" title={harnessName(h)}><HarnessIcon harness={h} size={12} />{harnessName(h)}</span>)}</span></td>
                            <td className="num">{r.sessions || <span className="muted">—</span>}</td>
                            <td className="num">{r.spend ? fmtUsd(r.spend) : <span className="muted">—</span>}</td>
                            <td><span className="mm-share" aria-label={fmtPct(r.share)}><i style={{ width: `${Math.round(r.share * 100)}%` }} /></span></td>
                            <td>{r.topIntent ? <span className="mm-chip"><i style={{ "--c": intentColor(r.topIntent) } as React.CSSProperties} />{intentName(r.topIntent)}</span> : <span className="muted">—</span>}</td>
                            <td className="muted" style={{ whiteSpace: "nowrap" }}>{r.topModel ? shortModel(r.topModel) : "—"}</td>
                            <td className="num">{r.outcomePer100 != null ? r.outcomePer100.toFixed(1) : <span className="muted">—</span>}</td>
                            <td className="num">{r.minutesPerPrompt != null ? r.minutesPerPrompt.toFixed(1) : <span className="muted">—</span>}</td>
                            <td style={{ whiteSpace: "nowrap" }}>{r.lastActive ? fmtDate(r.lastActive) : <span className="muted">—</span>}</td>
                          </tr>
                        ))}
                        {!shown.length ? <tr><td colSpan={11} className="muted" style={{ textAlign: "center", padding: 28 }}>Nobody matches.</td></tr> : null}
                      </tbody>
                    </table>
                  </div>
                  <div className="mm-card-foot"><span>Spend, sessions and profile numbers are for the selected period; last active is all-time.</span><span>People come from the org's identity config; anyone seen only on session rows is listed by email.</span></div>
                </Card>
                {accessLog ? <AccessLog log={accessLog} /> : null}
              </section>
            </main>
          ) : (
            <Skeleton label="Loading people" />
          )}
        </div>
      </TooltipProvider>
    </div>
  );
}
