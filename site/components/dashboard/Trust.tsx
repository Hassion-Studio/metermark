"use client";
import { useDash } from "./ctx";
import { Badge, Card, HarnessIcon, Wire } from "./ui";
import { fmtBytes, fmtDateTime, fmtNum, fmtUsd } from "@/lib/dashboard/format";
import type { CoverageTap } from "@/lib/dashboard/types";

const DEPTH_LABEL: Record<string, string> = { content: "A · content", metadata: "B · metadata", aggregate: "C · aggregate", none: "D · nothing" };
const TIER_LABEL: Record<CoverageTap["tier"], string> = { local: "Local taps → sessions", org: "Org taps → usage_days", discovery: "Discovery only" };

/** Every tap, its depth grade, what is in the store, and the list of what we cannot see — verbatim. */
export function CoverageMap() {
  const { ds, st, filter } = useDash();
  const stat = new Map(st.coverage.map((c) => [c.id, c]));
  const tiers: CoverageTap["tier"][] = ["local", "org", "discovery"];
  return (
    <Card title="Coverage map" sub="What each tap can see, how deep, and what landed in the store this period. Honest gaps beat overclaimed visibility." badges={<><Badge kind="sessions" /><Badge kind="usage_days" /></>}>
      {tiers.map((t) => (
        <div key={t}>
          <div className="small muted" style={{ textTransform: "uppercase", letterSpacing: "0.08em", fontSize: 11, marginBottom: 4 }}>{TIER_LABEL[t]}</div>
          {ds.coverage.filter((c) => c.tier === t).map((c) => {
            const s = stat.get(c.id);
            const status = !c.present ? "Not present on any covered machine" : c.writes === "sessions" && s?.sessions ? `${fmtNum(s.sessions)} sessions · ${fmtUsd(s.cost)}${s.labeled ? ` · ${fmtNum(s.labeled)} labeled` : ""} · ${s.users} people` : c.writes === "usage_days" && s?.rows ? `${fmtNum(s.rows)} person-days · ${fmtUsd(s.cost)} vendor-reported · ${s.users} people` : c.present ? "Present · nothing to read" : "";
            const clickable = c.writes === "sessions" && (s?.sessions ?? 0) > 0;
            return (
              <div key={c.id} className="mm-cov-row" role={clickable ? "button" : undefined} tabIndex={clickable ? 0 : undefined} onClick={clickable ? () => filter({ source: c.id }) : undefined} style={{ cursor: clickable ? "pointer" : "default" }}>
                <span className="name"><HarnessIcon harness={c.harness} />{c.label}{c.fixture ? <span className="mm-badge mm-badge-fixture" style={{ marginLeft: 4 }}>fixture</span> : null}</span>
                <span className="stat">{status}</span>
                <span className={`mm-depth ${c.present ? `mm-depth-${c.depth}` : "mm-depth-absent"}`}>{DEPTH_LABEL[c.depth]}</span>
                <span className="note">{c.tap} — {c.note}</span>
              </div>
            );
          })}
        </div>
      ))}
    </Card>
  );
}

/**
 * Which agent version produced the period's local rows. An agent behind the newest profile version has not
 * re-derived its history, so a new analysis (delivered thinking, for one) is missing for those people until
 * their agent updates — a different gap from a tool that cannot record the number at all.
 */
export function AgentVersions() {
  const { st } = useDash();
  const rows = st.agents, current = st.profileCurrent;
  if (!rows.length) return null;
  const behind = rows.filter((a) => a.profile == null || (current != null && a.profile < current));
  const behindPeople = behind.reduce((n, a) => n + a.people, 0);
  return (
    <Card title="Agent versions" sub="The Metermark agent behind each local row. An agent behind the newest analysis has not re-read its history yet; it updates itself within a day of running." badges={<Badge kind="sessions" />}>
      <div className="mm-privacy" style={{ gridTemplateColumns: "1fr 1fr" }}>
        <div><span className="k">Newest analysis</span><span className="v">{current == null ? "—" : `profile v${current}`}</span></div>
        <div><span className="k">Behind it</span><span className={`v ${behindPeople ? "" : "zero"}`}>{behindPeople ? `${behindPeople} ${behindPeople === 1 ? "person" : "people"}` : "nobody"}</span><span className="small muted">{behindPeople ? `${fmtNum(behind.reduce((n, a) => n + a.sessions, 0))} sessions without the newest fields` : "every local row carries the newest fields"}</span></div>
      </div>
      <table className="mm-table">
        <thead><tr><th>Agent</th><th>Analysis</th><th className="num">Sessions</th><th className="num">People</th><th>Last seen</th></tr></thead>
        <tbody>{rows.map((a) => (
          <tr key={`${a.agentVersion}|${a.profile}`}>
            <td className="mm-mono">{a.agentVersion ?? "before 0.2"}</td>
            <td>{a.profile == null ? <span className="mm-chip">unversioned</span> : a.profile < (current ?? 0) ? <span className="mm-chip">v{a.profile} · behind</span> : <span className="mm-chip">v{a.profile}</span>}</td>
            <td className="num">{fmtNum(a.sessions)}</td><td className="num">{a.people}</td><td className="small muted">{fmtDateTime(a.lastAt)}</td>
          </tr>
        ))}</tbody>
      </table>
    </Card>
  );
}

/** Rendered verbatim, always visible. Honesty is the differentiator. */
export function CannotSee() {
  const { ds } = useDash();
  return (
    <Card title="What we cannot see" sub="Stated plainly, so the coverage number is one you can repeat to your board." badges={<span className="mm-badge">verbatim</span>}>
      <ul className="mm-cannot">{ds.cannotSee.map((x) => <li key={x}>{x}</li>)}</ul>
    </Card>
  );
}

/** The architecture as UI: what is stored, what is not, who labeled it and when. */
export function PrivacyReceipt() {
  const { ds, st } = useDash();
  const p = st.privacy;
  return (
    <Card title="Privacy receipt" sub="Prompt content is read where it lives, classified, and discarded. Only labels land in the record." badges={<Badge kind="sessions" />}>
      <div className="mm-privacy">
        <div><span className="k">Prompts stored</span><span className="v zero">0</span><span className="small muted">transcripts, responses, tool I/O: none, ever</span></div>
        <div><span className="k">Average record</span><span className="v">{fmtBytes(p.avgRecordBytes)}</span><span className="small muted">{fmtNum(p.sessionsTotal)} sessions → {fmtBytes(p.storeBytes)} total</span></div>
        <div><span className="k">Classifier</span><span className="v" style={{ fontSize: 14 }}>{ds.classifier.model}</span><span className="small muted">runs at the edge on the customer's own login or key</span></div>
        <div><span className="k">Labels last computed</span><span className="v" style={{ fontSize: 14 }}>{ds.classifier.last_classified_at ? fmtDateTime(ds.classifier.last_classified_at) : "never"}</span><span className="small muted">last import {ds.last_import ? fmtDateTime(ds.last_import) : "never"}</span></div>
        <div><span className="k">Corrections</span><span className="v">{p.corrections}</span><span className="small muted">human fixes fed back as classifier examples</span></div>
        <div><span className="k">Label constraint</span><span className="v" style={{ fontSize: 14 }}>≤ 8 words</span><span className="small muted">never quotes content, names, secrets or URLs</span></div>
      </div>
      <div className="mm-card-foot"><span>Session labels shown on this page are classifier output, not prompt text.</span></div>
    </Card>
  );
}

/** The exec email that writes itself — templated today, prose from the query model later. */
export function WeekInAI() {
  const { st } = useDash();
  return (
    <Card title="This week in AI" sub="Five bullets with numbers: biggest mover, anomaly, new model or tool, dormant seats, cache savings." badges={<><Badge kind="sessions" /><Badge kind="future" text="future: NLQ backend" /></>} empty>
      <ul className="mm-bullets">
        {st.week.map((b) => <li key={b.kind}><span className="k">{b.kind}</span><span>{b.text} <span className="mm-badge mm-badge-future" style={{ marginLeft: 6 }}>template</span></span></li>)}
      </ul>
      <Wire what="hand the weekly diff (these five facts) to the query model and let it write the prose; today each bullet is a template filled from the stats, so the numbers are real and the sentences are not yet." />
    </Card>
  );
}
