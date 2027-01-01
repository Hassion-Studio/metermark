"use client";
import { useDash } from "./ctx";
import { Badge, Card, Delta } from "./ui";
import { Legend, LineChart, Scatter, Stacked100, type ScatterPoint } from "./charts";
import { Tip } from "./Tooltip";
import { fmtMin, fmtPct, fmtUsd, fmtLedger } from "@/lib/dashboard/format";
import { harnessName, intentColor, intentName } from "@/lib/dashboard/taxonomy";

/** Stacked area of spend by intent per bucket. Adoption was step one; this is what it's doing. */
export function IntentMixOverTime() {
  const { st, filter } = useDash();
  const series = st.intentOverTime.series.filter((s) => s.values.some((v) => v > 0));
  return (
    <Card title="Intent mix over time" sub={`Spend by intent per ${st.period.bucket}. Hover for every series at a point in time.`} badges={<Badge kind="sessions" />}>
      <LineChart buckets={st.intentOverTime.buckets} series={series} mode="stacked-area" height={230} onClickBucket={(i) => { const bs = st.intentOverTime.buckets; const from = bs[i].t; const to = bs[i + 1]?.t ?? st.period.to; filter({ from: from.toISOString(), to: to.toISOString() }); }} />
      <Legend items={series.map((s) => ({ name: s.name, color: s.color }))} />
    </Card>
  );
}

/** Active time × cost, colored by the top three intents. Deep-work marathons vs quick answers. */
export function SessionShapes() {
  const { st, openSession } = useDash();
  const colored = st.shapes.colored;
  const points: ScatterPoint[] = st.shapes.points.map((p) => ({
    id: p.id, x: Math.max(p.activeMin, 1), y: Math.max(p.cost, 0.1), color: p.intent && colored.includes(p.intent) ? intentColor(p.intent) : "var(--mm-other)", label: p.label, labelIt: p.labelIt,
    meta: <Tip title={p.label ?? (p.intent ? intentName(p.intent) : "Unlabeled session")} rows={[["Cost", fmtLedger(p.cost)], ["Active time", fmtMin(p.activeMin * 6e4)], ["Intent", intentName(p.intent), p.intent && colored.includes(p.intent) ? intentColor(p.intent) : "var(--mm-other)"], ["Tool", harnessName(p.harness)]]} note="Click to open the record" />,
  }));
  return (
    <Card title="Session shapes" sub="Every session as a dot: agent active time across, cost up, log scales. Outliers are labeled; click any dot for its record." badges={<Badge kind="sessions" />}>
      <Scatter points={points} height={260} xLabel="active time" yLabel="cost" onClick={(p) => openSession(p.id)} xTicks={[1, 3, 10, 30, 90, 240]} yTicks={[0.1, 1, 10, 100, 1000]} xFmt={(v) => (v >= 60 ? `${+(v / 60).toFixed(1)}h` : `${v}m`)} yFmt={(v) => (v < 1 ? `$${v.toFixed(2)}` : `$${v.toLocaleString("en-US")}`)} />
      <Legend items={[...colored.map((k) => ({ name: intentName(k), color: intentColor(k) })), { name: "Other / unlabeled", color: "var(--mm-other)" }]} />
    </Card>
  );
}

/** Calm aggregate tile. Never a per-person default view. */
export function WorkRelatedness() {
  const { st, filter } = useDash();
  const slices = st.work.slices.map((w, i) => ({ key: w.key, name: w.name, cost: w.cost, share: w.share, sessions: w.sessions, color: w.key === "unlabeled" ? "var(--mm-unlabeled)" : `var(--mm-ink${Math.min(5, i + 1)})` }));
  const conf = st.work.slices.filter((w) => w.confidence != null);
  const avgConf = conf.length ? conf.reduce((a, w) => a + w.confidence! * w.cost, 0) / conf.reduce((a, w) => a + w.cost, 0) : null;
  return (
    <Card title="Work relatedness" sub="Share of spend by the work / personal / unattributed call, with the classifier's confidence where it made the call." badges={<Badge kind="sessions" />}>
      <Stacked100 slices={slices} onClick={(s) => filter({ work: s.key })} height={30} textClass={(s, i) => (s.key === "unlabeled" ? "on-ink-light" : `ramp-${Math.min(4, i)}`)} />
      <div className="mm-privacy">
        {st.work.slices.map((w) => <div key={w.key}><span className="k">{w.name}</span><span className="v">{fmtPct(w.share)}</span><span className="small muted">{w.sessions} sessions{w.confidence != null ? ` · ${fmtPct(w.confidence)} confidence` : ""}</span></div>)}
      </div>
      <div className="mm-card-foot"><span>Aggregate by default. Individuals are reached by drill-down, never listed here.</span><span>{avgConf != null ? <>avg confidence <span className="num">{fmtPct(avgConf)}</span></> : null}</span></div>
    </Card>
  );
}

/** Topics gaining and fading vs the prior period. */
export function TopicDrift() {
  const { st, filter } = useDash();
  const max = Math.max(...st.topics.gaining.map((t) => Math.abs(t.delta)), ...st.topics.fading.map((t) => Math.abs(t.delta)), 1e-9);
  const List = ({ rows, title }: { rows: typeof st.topics.gaining; title: string }) => (
    <div>
      <h4>{title}</h4>
      {rows.length ? rows.map((t) => (
        <button key={t.topic} type="button" className="mm-trow" style={{ width: "100%", textAlign: "left" }} onClick={() => filter({ topic: t.topic })} title={`${t.topic}: ${fmtUsd(t.now)} now vs ${fmtUsd(t.prev)} prior`}>
          <span>{t.topic}</span>
          <span className="bar" aria-hidden="true"><i style={{ width: `${(Math.abs(t.delta) / max) * 100}%`, background: t.delta > 0 ? "var(--mm-accent)" : "var(--mm-ink4)" }} /></span>
          <span className="delta">{t.delta > 0 ? "+" : "−"}{fmtUsd(Math.abs(t.delta))}</span>
        </button>
      )) : <div className="small muted">Nothing moved.</div>}
    </div>
  );
  return (
    <Card title="Topic drift" sub={`Spend per topic tag, this period against the prior ${st.period.days} days. Click a topic to see its sessions.`} badges={<Badge kind="sessions" />}>
      <div className="mm-topics"><List rows={st.topics.gaining} title="Gaining" /><List rows={st.topics.fading} title="Fading" /></div>
    </Card>
  );
}

/** Tool calls per human turn over time: are agents being trusted more? */
export function AutonomyTrend() {
  const { st } = useDash();
  const a = st.autonomy;
  return (
    <Card title="Autonomy trend" sub="Tool calls the agent made per human prompt. Rising means people are handing over longer runs." badges={<Badge kind="sessions" />}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12 }}><span className="val num" style={{ fontSize: 30, fontWeight: 500, lineHeight: 1.1 }}>{a.current.toFixed(1)}</span><span className="small muted">tool calls per prompt</span><Delta value={a.prev ? ((a.current - a.prev) / a.prev) * 100 : null} label="vs prior" /></div>
      <LineChart buckets={a.buckets} series={[{ key: "autonomy", name: "calls / prompt", color: "var(--mm-accent)", values: a.values }]} height={150} fmt={(v) => v.toFixed(1)} tickFmt={(v) => String(v)} endLabels={false} />
    </Card>
  );
}
