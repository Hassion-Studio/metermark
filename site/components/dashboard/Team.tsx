"use client";
import { useMemo, useState } from "react";
import { useDash } from "./ctx";
import { Badge, Card, HarnessIcon } from "./ui";
import { heatColor } from "./charts";
import { Tip, useTip } from "./Tooltip";
import { fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";
import { harnessName, ROLE_NAME } from "@/lib/dashboard/taxonomy";
import { timelineFor } from "@/lib/dashboard/stats";
import { personHref } from "@/lib/dashboard/person";

/** Org tier: what the vendor admin APIs report per person. Never mixed with the local sessions table. */
export function Roster() {
  const { st, ds, filter } = useDash();
  const [sort, setSort] = useState<{ k: keyof (typeof st.roster)[number]; d: 1 | -1 }>({ k: "daysActive", d: -1 });
  const rows = useMemo(() => [...st.roster].sort((a, b) => { const x = a[sort.k], y = b[sort.k]; return (x == null ? -1 : y == null ? 1 : x > y ? 1 : x < y ? -1 : 0) * sort.d; }), [st.roster, sort]);
  const th = (k: keyof (typeof st.roster)[number], label: string, num = false) => <th className={num ? "num" : ""} onClick={() => setSort((s) => ({ k, d: s.k === k ? (s.d === 1 ? -1 : 1) : -1 }))}>{label}{sort.k === k ? (sort.d < 0 ? " ↓" : " ↑") : ""}</th>;
  return (
    <Card title="Team roster" sub="One row per person from the admin APIs: days active, requests, tokens, vendor-reported dollars, accept rates. Per-source badges say which API saw what." badges={<><Badge kind="usage_days" />{st.reconciliation.fixture ? <Badge kind="fixture" /> : null}</>}>
      <div className="mm-scroll">
        <table className="mm-table">
          <thead><tr><th>Person</th><th>Sources</th>{th("daysActive", "Days active", true)}{th("requests", "Requests", true)}{th("tokens", "Tokens", true)}{th("vendorUsd", "Vendor $", true)}{th("acceptRate", "Accept rate", true)}{th("tabsAccepted", "Tabs accepted", true)}{th("commits", "Commits", true)}</tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.person.email} className="row" onClick={() => filter({ person: r.person.email })} title="Show this person's local sessions">
              <td>{ds.demo ? r.person.name : <a href={personHref(r.person.email)} className="mm-person-name" title="Open this person's page" onClick={(e) => e.stopPropagation()}>{r.person.name}</a>}<span className="muted"> · {r.person.team} · {ROLE_NAME[r.person.role]}</span></td>
              <td><span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>{r.sources.map((s) => <span key={s} className="mm-chip">{s}</span>)}</span></td>
              <td className="num">{r.daysActive}</td><td className="num">{fmtNum(r.requests)}</td><td className="num">{fmtNum(r.tokens)}</td><td className="num">{fmtUsd(r.vendorUsd)}</td>
              <td className="num">{r.acceptRate != null ? fmtPct(r.acceptRate) : "—"}</td><td className="num">{r.tabsAccepted ? fmtNum(r.tabsAccepted) : "—"}</td><td className="num">{r.commits || "—"}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="mm-card-foot"><span>cursor-admin bills per request and reports tabs; claude-code-analytics reports sessions, lines, commits and tool accept/reject. Codex has no admin tap yet.</span><span>{rows.length} people · {st.period.label.toLowerCase()}</span></div>
    </Card>
  );
}

/** One person, every tool, one timeline. Each band names the table it came from. */
export function CrossToolTimeline() {
  const { ds, st } = useDash();
  const tip = useTip();
  const people = useMemo(() => [...ds.people].sort((a, b) => a.name.localeCompare(b.name)), [ds.people]);
  const [email, setEmail] = useState(() => st.concentration.second?.person.email ?? people[0]?.email ?? "");
  const bands = useMemo(() => timelineFor(ds, st.period, email), [ds, st.period, email]);
  const person = people.find((p) => p.email === email);
  const days = bands[0]?.days.length ?? 0;
  return (
    <Card title="Cross-tool timeline" sub="One person, three tools, one timeline: the view no single vendor can show. Cell shade is requests per day." badges={<><Badge kind="usage_days" /><Badge kind="sessions" />{st.reconciliation.fixture ? <Badge kind="fixture" /> : null}</>}>
      <div className="mm-filters">
        <select value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Person">{people.map((p) => <option key={p.email} value={p.email}>{p.name} · {p.team}</option>)}</select>
        {person ? <span className="small muted">{ROLE_NAME[person.role]} · {bands.length} tools seen · {st.period.label.toLowerCase()}</span> : null}
      </div>
      <div className="mm-bands">
        {bands.length ? bands.map((b) => (
          <div key={b.harness + b.source} className="mm-band">
            <div className="lab"><span style={{ display: "flex", alignItems: "center", gap: 6 }}><HarnessIcon harness={b.harness} />{harnessName(b.harness)}</span><small>{b.table} · {b.source}</small></div>
            <div className="cells" style={{ gridTemplateColumns: `repeat(${days}, minmax(0, 1fr))` }}>
              {b.days.map((d) => <span key={d.key} className="cell" style={{ background: heatColor(d.value, b.max) }} {...tip.bind(<Tip title={new Date(d.key + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} rows={[["Requests", fmtNum(d.value)], ["Sessions", String(d.sessions)]]} note={`${b.table} · ${b.source}`} />)} />)}
            </div>
          </div>
        )) : <div className="small muted">No activity for this person in the period.</div>}
      </div>
      <div className="mm-card-foot"><span>Bands from usage_days come from the vendor's admin API; a band marked sessions is local-only because that tool has no org tap yet.</span><span>{bands[0] ? `${new Date(bands[0].days[0].key + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })} → today` : ""}</span></div>
    </Card>
  );
}
