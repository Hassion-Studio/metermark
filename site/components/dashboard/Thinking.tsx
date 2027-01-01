"use client";
/**
 * Delivered thinking, charted: the distribution per invocation and per turn, how it moved over the
 * period, whether the move survives reweighting, how fragmented large turns are, and how thinking
 * scales with the text a turn received. Everything is
 * computed from the mergeable profiles on the period's sessions (@metermark/core/thinking), so the
 * model × effort selector re-cuts all four charts without another request.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { splitRegime, thinkingReport, TREND_BANDWIDTH_DAYS, type RegimeReport, type ThinkingReport, type ThinkingSummary } from "@metermark/core/thinking";
import { useDash } from "./ctx";
import { Badge, Card } from "./ui";
import { useWidth } from "./charts";
import { useTip } from "./Tooltip";
import { fmtNum, fmtPct, fmtSigned } from "@/lib/dashboard/format";

const ZERO = "var(--mm-ink3)";
const GRID = "var(--mm-line)";
/** One hue, light → dark with magnitude; the same token range is the same shade in every row. */
const rampColor = (below: number): string => {
  const t = Math.max(0, Math.min(1, (Math.log2(below) - 6) / 11)); // <64 … <131,072
  return `color-mix(in oklab, var(--mm-accent-deep) ${Math.round(12 + t * 88)}%, var(--mm-accent-tint))`;
};
const PCTL = [
  // an ordered set, not categories: ink for the median, the accent for P75, the accent dashed for P90 (shape, not a fainter shade)
  { key: "p50", name: "Median", color: "var(--mm-ink)", width: 2.5, dash: undefined },
  { key: "p75", name: "P75", color: "var(--mm-accent)", width: 2, dash: undefined },
  { key: "p90", name: "P90 (dashed)", color: "var(--mm-accent)", width: 2, dash: "5 4" },
] as const;
const tokens = (n: number | null | undefined) => (n == null ? "—" : fmtNum(Math.round(n)));
const bucketName = (below: number) => (below === 64 ? "under 64" : `${fmtNum(below / 2)} to ${fmtNum(below)}`);
const pct = (now: number | null, was: number | null): number | null => (now == null || !was ? null : (now / was - 1) * 100);

const ReportCtx = createContext<ThinkingReport | null>(null);
const useReport = () => useContext(ReportCtx)!;

/** The section: a model × effort selector over the summary card and the four charts. */
export function ThinkingSection({ summary }: { summary: ReactNode }) {
  const { st } = useDash();
  const [regime, setRegime] = useState("");
  const regimes = st.thinking.regimes;
  const report = useMemo(() => {
    if (!regime) return st.thinking;
    const mid = new Date((st.period.from.getTime() + st.period.to.getTime()) / 2).toISOString();
    return thinkingReport(st.sessions, { ...splitRegime(regime), splitAt: mid });
  }, [regime, st]);
  if (!st.thinking.coverage.measured) return <div className="mm-grid"><div className="c12">{summary}</div></div>;
  return (
    <ReportCtx.Provider value={report}>
      <div className="mm-grid">
        <div className="c12">{summary}</div>
        <div className="c12" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <label className="small muted" htmlFor="mm-regime">Charts below show</label>
          <select id="mm-regime" value={regime} onChange={(e) => setRegime(e.target.value)}>
            <option value="">every model and effort setting</option>
            {regimes.map((r) => <option key={r.regime} value={r.regime}>{r.model} · {r.effort} ({fmtNum(r.invocations)} invocations)</option>)}
          </select>
          <span className="small muted">{fmtNum(report.overall.invocations)} invocations · {fmtNum(report.overall.turns)} turns</span>
        </div>
        <div className="c12"><Distribution /></div>
        <div className="c7"><Trend /></div>
        <div className="c5" style={{ display: "flex", flexDirection: "column", gap: 12 }}><DriftBy /><Fragmentation /></div>
        <div className="c12"><InputScalingChart /></div>
      </div>
    </ReportCtx.Provider>
  );
}

// ---------- 1 · distribution ----------

interface Seg { label: string; count: number; color: string; below: number | null }

function merged(regimes: RegimeReport[], which: "invocation_buckets" | "turn_buckets"): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of regimes) for (const b of r[which]) m.set(b.below, (m.get(b.below) ?? 0) + b.count);
  return m;
}

function DistRow({ name, segs, median, width }: { name: string; segs: Seg[]; median: number | null; width: number }) {
  const tip = useTip();
  const total = segs.reduce((a, s) => a + s.count, 0) || 1;
  const H = 34, GAP = 2;
  let x = 0;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "92px 1fr", alignItems: "center", gap: 10 }}>
      <div style={{ fontSize: 12.5, fontWeight: 500 }}>{name}<div className="small muted" style={{ fontWeight: 400 }}>median {tokens(median)}</div></div>
      <svg width={width} height={H + 16} role="img" aria-label={`${name}: share by thinking tokens`} style={{ display: "block", overflow: "visible" }}>
        {segs.map((s) => {
          const w = (s.count / total) * width, x0 = x; x += w;
          if (w <= 0) return null;
          const share = s.count / total;
          return (
            <g key={s.label} tabIndex={0} {...tip.bind(<div><div className="h">{name} · {s.label}</div><div className="row"><span>share</span><b>{fmtPct(share, 1)}</b></div><div className="row"><span>count</span><b>{fmtNum(Math.round(s.count))}</b></div></div>)}>
              <rect x={x0} y={0} width={Math.max(0.5, w - GAP)} height={H} rx={3} fill={s.color} />
              {w > 62 ? <text x={x0 + (w - GAP) / 2} y={H + 12} textAnchor="middle" fontSize={10.5} fill="var(--mm-muted)">{s.below === null ? "zero" : `<${fmtNum(s.below)}`} · {fmtPct(share)}</text> : null}
            </g>
          );
        })}
        <line x1={width / 2} x2={width / 2} y1={-4} y2={H + 4} stroke="var(--mm-ink)" strokeWidth={1.5} strokeDasharray="3 3" />
      </svg>
    </div>
  );
}

/** Two 100% bars on one shade scale: where an invocation's thinking falls, and where a whole turn's does. */
export function Distribution() {
  const r = useReport();
  const [ref, width] = useWidth<HTMLDivElement>();
  const rows = useMemo(() => {
    const zeroInv = r.regimes.reduce((a, g) => a + (g.zero_share ?? 0) * g.invocations, 0), zeroTurn = r.regimes.reduce((a, g) => a + (g.turn_zero_share ?? 0) * g.turns, 0);
    const segs = (zero: number, m: Map<number, number>): Seg[] => [{ label: "zero thinking tokens", count: zero, color: ZERO, below: null }, ...[...m.entries()].sort((a, b) => a[0] - b[0]).map(([below, count]) => ({ label: `${bucketName(below)} tokens`, count, color: rampColor(below), below }))];
    return { inv: segs(zeroInv, merged(r.regimes, "invocation_buckets")), turn: segs(zeroTurn, merged(r.regimes, "turn_buckets")) };
  }, [r]);
  const o = r.overall;
  const w = Math.max(120, width - 102);
  const belows = [...new Set([...rows.inv, ...rows.turn].map((s) => s.below))].sort((a, b) => (a ?? 0) - (b ?? 0));
  const shareOf = (segs: Seg[], below: number | null) => { const t = segs.reduce((a, s) => a + s.count, 0) || 1; const s = segs.find((x) => x.below === below); return s ? { share: s.count / t, count: s.count } : null; };
  return (
    <Card title={`Half of invocations thought for ${tokens(o.p50)} tokens or fewer`} sub="Each bar is 100% of the period. Zero thinking is its own segment; the rest double in size left to right, on one shade scale for both bars. The dashed line is the halfway mark, so whatever it crosses holds the median." badges={<Badge kind="sessions" />}>
      <div ref={ref} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <DistRow name="Invocations" segs={rows.inv} median={o.p50} width={w} />
        <DistRow name="Turns" segs={rows.turn} median={o.turn_p50} width={w} />
      </div>
      <details>
        <summary className="small muted" style={{ cursor: "pointer" }}>Every bucket as a table</summary>
        <div className="mm-scroll"><table className="mm-table">
          <thead><tr><th>Thinking tokens</th><th className="num">Invocations</th><th className="num">share</th><th className="num">Turns</th><th className="num">share</th></tr></thead>
          <tbody>{belows.map((b) => { const i = shareOf(rows.inv, b), t = shareOf(rows.turn, b); return (
            <tr key={String(b)}><td><i style={{ display: "inline-block", width: 10, height: 10, borderRadius: 3, background: b === null ? ZERO : rampColor(b), marginRight: 8 }} />{b === null ? "zero" : bucketName(b)}</td>
              <td className="num">{i ? fmtNum(Math.round(i.count)) : "—"}</td><td className="num">{i ? fmtPct(i.share, 1) : "—"}</td><td className="num">{t ? fmtNum(Math.round(t.count)) : "—"}</td><td className="num">{t ? fmtPct(t.share, 1) : "—"}</td></tr>
          ); })}</tbody>
        </table></div>
      </details>
    </Card>
  );
}

// ---------- 2 · trend ----------

type TrendKey = "p50" | "p75" | "p90";
interface Panel { title: string; lines: { name: string; color: string; width: number; dash?: string; values: (number | null)[]; abs?: (number | null)[] }[]; fmt: (v: number) => string; zeroLine?: string; note?: string }

function TrendPanel({ panel, days, width, hover, setHover, showAxis }: { panel: Panel; days: string[]; width: number; hover: number | null; setHover: (i: number | null) => void; showAxis: boolean }) {
  const tip = useTip();
  const H = 150, padL = 46, padR = 58, padT = 10, padB = showAxis ? 22 : 8;
  const iw = Math.max(10, width - padL - padR), ih = H - padT - padB, n = days.length;
  const all = panel.lines.flatMap((l) => l.values).filter((v): v is number => v != null);
  const lo = Math.min(0, ...all), hi = Math.max(0, ...all);
  const span = hi - lo || 1, step = [5, 10, 20, 25, 50, 100].find((s) => span / s <= 5) ?? 100;
  const y0 = Math.floor(lo / step) * step, y1 = Math.ceil(hi / step) * step || step;
  const x = (i: number) => padL + (n > 1 ? (i / (n - 1)) * iw : iw / 2), y = (v: number) => padT + ih - ((v - y0) / (y1 - y0)) * ih;
  const ticks: number[] = []; for (let v = y0; v <= y1 + 1e-9; v += step) ticks.push(v);
  const path = (vs: (number | null)[]) => { let d = "", pen = false; vs.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true; }); return d; };
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1))));
    setHover(i);
    tip.show(e.clientX, e.clientY, <div><div className="h">{new Date(days[i] + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })} · {panel.title}</div>{panel.lines.map((l) => <div className="row" key={l.name}><span><i style={{ ["--c" as string]: l.color }} />{l.name}</span><b>{l.values[i] == null ? "—" : panel.fmt(l.values[i]!)}{l.abs ? ` · ${tokens(l.abs[i])} tokens` : ""}</b></div>)}</div>);
  };
  const ends = panel.lines.map((l) => { const i = l.values.findLastIndex((v) => v != null); return i < 0 ? null : { name: l.name, y: y(l.values[i]!) }; }).filter((e): e is { name: string; y: number } => !!e).sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12; // keep end labels from colliding
  return (
    <div>
      <div style={{ fontSize: 12.5, fontWeight: 500, marginBottom: 2 }}>{panel.title}{panel.note ? <span className="small muted" style={{ fontWeight: 400 }}> · {panel.note}</span> : null}</div>
      <svg width={width} height={H} role="img" aria-label={panel.title} style={{ display: "block" }}>
        {ticks.map((t) => <g key={t}><line x1={padL} x2={padL + iw} y1={y(t)} y2={y(t)} stroke={t === 0 && panel.zeroLine ? "var(--mm-ink3)" : GRID} strokeWidth={1} /><text x={padL - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} fill="var(--mm-muted)">{panel.fmt(t)}</text></g>)}
        {panel.zeroLine ? <text x={padL + iw + 6} y={y(0) + 3.5} fontSize={10.5} fill="var(--mm-muted)">{panel.zeroLine}</text> : null}
        {panel.lines.map((l) => <path key={l.name} d={path(l.values)} fill="none" stroke={l.color} strokeWidth={l.width} strokeDasharray={l.dash} strokeLinejoin="round" strokeLinecap="round" />)}
        {panel.lines.length > 1 ? ends.map((e) => <text key={e.name} x={padL + iw + 6} y={e.y + 3.5} fontSize={10.5} fill="var(--mm-ink-2)">{e.name.replace(" (dashed)", "")}</text>) : null}
        {hover != null ? <line x1={x(hover)} x2={x(hover)} y1={padT} y2={padT + ih} stroke="var(--mm-ink3)" strokeWidth={1} /> : null}
        {hover != null ? panel.lines.map((l) => (l.values[hover] == null ? null : <circle key={l.name} cx={x(hover)} cy={y(l.values[hover]!)} r={4} fill={l.color} stroke="var(--mm-card)" strokeWidth={2} />)) : null}
        {showAxis ? days.map((d, i) => (i % Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 70)))) === 0 ? <text key={d} x={x(i)} y={H - 6} textAnchor="middle" fontSize={10.5} fill="var(--mm-muted)">{new Date(d + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}</text> : null)) : null}
        <rect x={padL} y={padT} width={iw} height={ih} fill="transparent" onPointerMove={onMove} onPointerLeave={() => { setHover(null); tip.hide(); }} />
      </svg>
    </div>
  );
}

/** Three panels on one time axis: turn and invocation percentiles against the earlier half, and the zero-thinking share. */
export function Trend() {
  const r = useReport();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const days = r.trend.map((t) => t.day), base = r.drift?.earlier ?? null;
  const panels = useMemo((): Panel[] => {
    const lines = (prefix: "" | "turn_") => PCTL.map((p) => {
      const k = `${prefix}${p.key}` as TrendKey | `turn_${TrendKey}`;
      const was = base ? (base[k as keyof ThinkingSummary] as number | null) : null;
      return { name: p.name, color: p.color, width: p.width, dash: p.dash, abs: r.trend.map((t) => t[k]), values: r.trend.map((t) => pct(t[k], was)), was };
    });
    const zeroRef = (ls: ReturnType<typeof lines>) => { const z = ls.filter((l) => !l.was).map((l) => l.name); return z.length ? `${z.join(", ")} was 0 in the earlier half, so it has no percentage` : undefined; };
    const turn = lines("turn_"), inv = lines("");
    return [
      { title: "Turns", lines: turn.filter((l) => l.was), fmt: (v) => fmtSigned(v), zeroLine: "earlier half", note: zeroRef(turn) },
      { title: "Invocations", lines: inv.filter((l) => l.was), fmt: (v) => fmtSigned(v), zeroLine: "earlier half", note: zeroRef(inv) },
      { title: "Invocations with zero thinking", lines: [{ name: "Zero share", color: ZERO, width: 2, values: r.trend.map((t) => (t.zero_share == null ? null : t.zero_share * 100)) }], fmt: (v) => `${Math.round(v)}%` },
    ];
  }, [r, base]);
  return (
    <Card title="Did the same effort setting keep buying the same thinking?" sub={`Change in thinking tokens against each percentile's own value in the earlier half of the period. Centred Gaussian smoothing, ${TREND_BANDWIDTH_DAYS}-day bandwidth: bends are estimates, not dates.`} badges={<Badge kind="sessions" />}>
      <div className="mm-legend">{PCTL.map((p) => <span key={p.key}><i style={{ ["--c" as string]: p.color }} />{p.name}</span>)}</div>
      <div ref={ref} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {days.length < 3 ? <div className="small muted">Needs at least three measured days.</div> : panels.map((p, i) => <TrendPanel key={p.title} panel={p} days={days} width={width} hover={hover} setHover={setHover} showAxis={i === panels.length - 1} />)}
      </div>
    </Card>
  );
}

// ---------- 3 · does the drift survive reweighting ----------

const WEIGHTING: Record<string, [string, string]> = {
  turn: ["Turn", "every turn counts once"], day: ["Day", "every day counts equally"], session: ["Session", "every session counts equally"],
  project: ["Project", "every project counts equally"], invocation: ["Invocation", "single requests, not turns"],
};

export function DriftBy() {
  const r = useReport();
  const tip = useTip();
  const [ref, width] = useWidth<HTMLDivElement>();
  const rows = r.drift_by;
  const H = 170, padL = 40, padT = 14, padB = 8;
  const vals = rows.map((d) => (d.change == null ? 0 : d.change * 100));
  // one spare gridline past the furthest dot, so its value label never lands on the column names
  const lo = Math.min(-10, Math.floor(Math.min(...vals, 0) / 10) * 10 - 10), hi = Math.max(10, Math.ceil(Math.max(...vals, 0) / 10) * 10 + (Math.max(...vals, 0) > 0 ? 10 : 0));
  const ih = H - padT - padB, y = (v: number) => padT + ((hi - v) / (hi - lo)) * ih;
  const col = (i: number) => padL + ((i + 0.5) / rows.length) * Math.max(10, width - padL);
  const ticks: number[] = []; for (let v = lo; v <= hi; v += (hi - lo) / 10 > 10 ? 20 : 10) ticks.push(v);
  const same = rows.filter((d) => d.change != null).every((d) => Math.sign(d.change!) === Math.sign(rows.find((x) => x.change != null)!.change!));
  return (
    <Card title="Does the change survive reweighting?" sub="Later half against earlier half, median thinking. A busy day, a long session, or one big project can fake a trend; each column stops one of them from dominating." badges={<Badge kind="sessions" />}>
      <div ref={ref}>
        <svg width={width} height={H} role="img" aria-label="Change in median thinking by weighting" style={{ display: "block", overflow: "visible" }}>
          {ticks.map((t) => <g key={t}><line x1={padL} x2={width} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--mm-ink3)" : GRID} /><text x={padL - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} fill="var(--mm-muted)">{fmtSigned(t)}</text></g>)}
          {rows.length ? <line x1={(col(3) + col(4)) / 2} x2={(col(3) + col(4)) / 2} y1={padT} y2={H - padB} stroke={GRID} strokeDasharray="3 3" /> : null}
          {rows.map((d, i) => d.change == null ? <text key={d.weighting} x={col(i)} y={y(0) - 8} textAnchor="middle" fontSize={11} fill="var(--mm-muted)">n/a</text> : (
            <g key={d.weighting} tabIndex={0} {...tip.bind(<div><div className="h">{WEIGHTING[d.weighting][0]}-weighted · {WEIGHTING[d.weighting][1]}</div><div className="row"><span>earlier median</span><b>{tokens(d.earlier)}</b></div><div className="row"><span>later median</span><b>{tokens(d.later)}</b></div><div className="row"><span>groups</span><b>{fmtNum(Math.round(d.n_earlier))} → {fmtNum(Math.round(d.n_later))}</b></div></div>)}>
              <rect x={col(i) - 22} y={padT} width={44} height={ih} fill="transparent" />
              <line x1={col(i)} x2={col(i)} y1={y(0)} y2={y(d.change * 100)} stroke="var(--mm-ink4)" strokeWidth={3} strokeLinecap="round" />
              <circle cx={col(i)} cy={y(0)} r={4} fill="var(--mm-ink3)" stroke="var(--mm-card)" strokeWidth={2} />
              <circle cx={col(i)} cy={y(d.change * 100)} r={6} fill="var(--mm-accent)" stroke="var(--mm-card)" strokeWidth={2} />
              <text x={col(i)} y={y(d.change * 100) + (d.change < 0 ? 20 : -12)} textAnchor="middle" fontSize={12} fontWeight={500} fill="var(--mm-ink)">{fmtSigned(d.change * 100, 1)}</text>
            </g>
          ))}
        </svg>
        <div style={{ display: "grid", gridTemplateColumns: `${padL}px repeat(${rows.length || 1}, 1fr)`, fontSize: 11, textAlign: "center", marginTop: 4 }}>
          <span />{rows.map((d) => <span key={d.weighting} style={{ color: "var(--mm-ink-2)" }}>{WEIGHTING[d.weighting][0]}<div className="muted" style={{ fontVariantNumeric: "tabular-nums" }}>{fmtNum(Math.round(d.n_earlier))} → {fmtNum(Math.round(d.n_later))}</div></span>)}
        </div>
      </div>
      <div className="mm-card-foot"><span>{rows.some((d) => d.change != null) ? (same ? "Every way of counting points the same direction." : "The ways of counting disagree, so the workload changed at least as much as the thinking did.") : "Needs measured turns in both halves of the period."}</span></div>
    </Card>
  );
}

// ---------- 4 · fragmentation ----------

const MIN_TURNS = 10;

export function Fragmentation() {
  const r = useReport();
  const tip = useTip();
  const [ref, width] = useWidth<HTMLDivElement>();
  const rows = useMemo(() => {
    const m = new Map<number, { turns: number; total: number; largest: number; inv: number; thought: number }>();
    for (const g of r.regimes) for (const f of g.fragmentation) {
      if (f.turn_below < 512 || !f.largest_share) continue;
      const a = m.get(f.turn_below) ?? { turns: 0, total: 0, largest: 0, inv: 0, thought: 0 };
      a.turns += f.turns; a.largest += f.mean_largest * f.turns; a.total += (f.mean_largest * f.turns) / f.largest_share; a.inv += f.mean_invocations * f.turns; a.thought += f.mean_thinking_invocations * f.turns;
      m.set(f.turn_below, a);
    }
    // a turn size with a handful of turns is an anecdote, not a point on a curve
    return [...m.entries()].filter(([, a]) => a.turns >= MIN_TURNS).sort((a, b) => a[0] - b[0]).map(([below, a]) => ({ below, turns: a.turns, share: a.largest / a.total, largest: a.largest / a.turns, inv: a.inv / a.turns, thought: a.thought / a.turns }));
  }, [r]);
  const H = 150, padL = 40, padR = 10, padT = 10, padB = 22, iw = Math.max(10, width - padL - padR), ih = H - padT - padB;
  const x = (i: number) => padL + (rows.length > 1 ? (i / (rows.length - 1)) * iw : iw / 2), y = (v: number) => padT + (1 - v) * ih;
  const last = rows[rows.length - 1];
  return (
    <Card title={last ? `In the largest turns, ${fmtPct(last.share)} of the thinking was one uninterrupted run` : "Fragmentation"} sub="By turn size: the share of a turn's thinking that sat in its single largest invocation. The rest was spread between tool calls." badges={<Badge kind="sessions" />}>
      <div ref={ref}>
        {rows.length < 2 ? <div className="small muted">Needs at least {MIN_TURNS} turns at two or more sizes.</div> : (
          <svg width={width} height={H} role="img" aria-label="Largest invocation's share of turn thinking, by turn size" style={{ display: "block" }}>
            {[0, 0.5, 1].map((t) => <g key={t}><line x1={padL} x2={padL + iw} y1={y(t)} y2={y(t)} stroke={GRID} /><text x={padL - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} fill="var(--mm-muted)">{fmtPct(t)}</text></g>)}
            <path d={rows.map((f, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(f.share).toFixed(1)}`).join(" ")} fill="none" stroke="var(--mm-accent)" strokeWidth={2} strokeLinejoin="round" />
            {rows.map((f, i) => (
              <g key={f.below} tabIndex={0} {...tip.bind(<div><div className="h">Turns of {bucketName(f.below)} thinking tokens</div><div className="row"><span>in the largest run</span><b>{fmtPct(f.share)} · {tokens(f.largest)} tokens</b></div><div className="row"><span>invocations per turn</span><b>{f.inv.toFixed(1)} ({f.thought.toFixed(1)} thought)</b></div><div className="row"><span>turns</span><b>{fmtNum(Math.round(f.turns))}</b></div></div>)}>
                <rect x={x(i) - 14} y={padT} width={28} height={ih} fill="transparent" />
                <circle cx={x(i)} cy={y(f.share)} r={4.5} fill="var(--mm-accent)" stroke="var(--mm-card)" strokeWidth={2} />
                <text x={x(i)} y={H - 6} textAnchor="middle" fontSize={10.5} fill="var(--mm-muted)">{f.below >= 1024 ? `<${f.below / 1024}k` : `<${f.below}`}</text>
              </g>
            ))}
          </svg>
        )}
      </div>
      {rows.length >= 2 ? <div className="mm-card-foot"><span>Invocations per turn rise from {rows[0].inv.toFixed(1)} to {last.inv.toFixed(1)} across that range (sizes with under {MIN_TURNS} turns are left out). A turn's total overstates how long the model ever thought in one go.</span></div> : null}
    </Card>
  );
}

// ---------- 5 · thinking against incoming text ----------

interface LogLine { name: string; color: string; width: number; dash?: string; values: (number | null)[] }

/** Lines over the input-size buckets on a log y-axis: equal steps are equal ratios, which is the question being asked. */
function LogPanel({ title, lines, labels, fmt, width, tipFor, mark }: { title: string; lines: LogLine[]; labels: string[]; fmt: (v: number) => string; width: number; tipFor: (i: number) => ReactNode; mark?: { value: number; label: string } }) {
  const tip = useTip();
  const H = 190, padL = 50, padR = 24, padT = 10, padB = 22, iw = Math.max(10, width - padL - padR), ih = H - padT - padB, n = labels.length;
  const all = lines.flatMap((l) => l.values).filter((v): v is number => v != null && v > 0);
  const lo = Math.floor(Math.log2(Math.min(...all, mark?.value ?? Infinity))), hi = Math.ceil(Math.log2(Math.max(...all, mark?.value ?? 0))) || lo + 1;
  const x = (i: number) => padL + (n > 1 ? (i / (n - 1)) * iw : iw / 2), y = (v: number) => padT + ih - ((Math.log2(Math.max(v, 2 ** lo)) - lo) / Math.max(1, hi - lo)) * ih;
  const every = Math.max(1, Math.ceil((hi - lo) / 5)), ticks: number[] = []; for (let e = lo; e <= hi; e += every) ticks.push(2 ** e);
  const path = (vs: (number | null)[]) => { let d = "", pen = false; vs.forEach((v, i) => { if (v == null || v <= 0) { pen = false; return; } d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)} `; pen = true; }); return d; };
  return (
    <div style={{ flex: "1 1 320px", minWidth: 0 }}>
      <div style={{ fontSize: 12.5, fontWeight: 500, marginBottom: 2 }}>{title}</div>
      <svg width={width} height={H} role="img" aria-label={title} style={{ display: "block" }}>
        {ticks.map((t) => <g key={t}><line x1={padL} x2={padL + iw} y1={y(t)} y2={y(t)} stroke={GRID} /><text x={padL - 6} y={y(t) + 3.5} textAnchor="end" fontSize={10.5} fill="var(--mm-muted)">{fmt(t)}</text></g>)}
        {mark ? <g><line x1={padL} x2={padL + iw} y1={y(mark.value)} y2={y(mark.value)} stroke="var(--mm-ink3)" strokeDasharray="3 3" /><text x={padL + iw} y={y(mark.value) - 5} textAnchor="end" fontSize={10.5} fill="var(--mm-muted)">{mark.label}</text></g> : null}
        {lines.map((l) => <path key={l.name} d={path(l.values)} fill="none" stroke={l.color} strokeWidth={l.width} strokeDasharray={l.dash} strokeLinejoin="round" strokeLinecap="round" />)}
        {labels.map((lab, i) => (
          <g key={lab} tabIndex={0} {...tip.bind(() => tipFor(i))}>
            <rect x={x(i) - Math.max(8, iw / n / 2)} y={padT} width={Math.max(16, iw / n)} height={ih} fill="transparent" />
            {lines.map((l) => (l.values[i] == null || l.values[i]! <= 0 ? null : <circle key={l.name} cx={x(i)} cy={y(l.values[i]!)} r={l.dash ? 3 : 4} fill={l.color} stroke="var(--mm-card)" strokeWidth={2} />))}
            {i % Math.max(1, Math.ceil(n / Math.max(2, Math.floor(iw / 52)))) === 0 ? <text x={x(i)} y={H - 6} textAnchor="middle" fontSize={10.5} fill="var(--mm-muted)">{lab}</text> : null}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** More text in does not buy proportionally more thinking: median turn thinking, and thinking per 1,000 tokens received, by input size. */
export function InputScalingChart() {
  const r = useReport();
  const [ref, width] = useWidth<HTMLDivElement>();
  const rows = r.input_scaling.filter((x) => x.turns >= MIN_TURNS && x.input_below >= 64);
  const short = (n: number) => (n >= 1024 ? `<${n / 1024}k` : `<${n}`);
  const first = rows[0], last = rows[rows.length - 1];
  const textX = first && last ? last.mean_incoming / first.mean_incoming : null, thinkX = first?.p50 && last?.p50 ? last.p50 / first.p50 : null;
  const cross = rows.find((x) => x.per_1k != null && x.per_1k < 1000);
  const panelW = width >= 700 ? Math.floor((width - 16) / 2) : width;
  const halves = rows.some((x) => x.earlier_p50 != null && x.later_p50 != null);
  const tipFor = (i: number) => { const x = rows[i]; return <div><div className="h">Turns that received {bucketName(x.input_below)} tokens of text</div><div className="row"><span>median thinking</span><b>{tokens(x.p50)}</b></div>{halves ? <div className="row"><span>earlier → later half</span><b>{tokens(x.earlier_p50)} → {tokens(x.later_p50)}</b></div> : null}<div className="row"><span>thinking per 1,000 received</span><b>{tokens(x.per_1k)}</b></div><div className="row"><span>turns</span><b>{fmtNum(Math.round(x.turns))}</b></div></div>; };
  return (
    <Card title={textX && thinkX ? `${fmtNum(Math.round(textX))}× the incoming text bought ${thinkX.toFixed(1)}× the thinking` : "Thinking against incoming text"} sub="By how much text arrived during the turn: the prompt, tool results and attachments, measured as the growth of the context between requests. Not billed input, which re-counts the whole conversation every request. Both axes double at each step." badges={<Badge kind="sessions" />}>
      {rows.length < 3 ? <div className="small muted" ref={ref}>Needs at least {MIN_TURNS} turns at three or more input sizes. A session's first turn, turns with images, and turns across a compaction have no known size.</div> : (
        <>
          <div className="mm-legend"><span><i style={{ ["--c" as string]: "var(--mm-ink)" }} />Whole period</span>{halves ? <><span><i style={{ ["--c" as string]: "var(--mm-accent)" }} />Later half</span><span><i style={{ ["--c" as string]: "var(--mm-accent)" }} />Earlier half (dashed)</span></> : null}</div>
          <div ref={ref} style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
            <LogPanel title="Median thinking tokens per turn" width={panelW} labels={rows.map((x) => short(x.input_below))} fmt={(v) => fmtNum(v)} tipFor={tipFor}
              lines={[...(halves ? [{ name: "Earlier half", color: "var(--mm-accent)", width: 2, dash: "5 4", values: rows.map((x) => x.earlier_p50) }, { name: "Later half", color: "var(--mm-accent)", width: 2, values: rows.map((x) => x.later_p50) }] : []), { name: "Whole period", color: "var(--mm-ink)", width: 2.5, values: rows.map((x) => x.p50) }]} />
            <LogPanel title="Thinking tokens per 1,000 tokens received" width={panelW} labels={rows.map((x) => short(x.input_below))} fmt={(v) => fmtNum(v)} tipFor={tipFor}
              lines={[{ name: "Whole period", color: "var(--mm-ink)", width: 2.5, values: rows.map((x) => x.per_1k) }]} mark={{ value: 1000, label: "one thinking token per token received" }} />
          </div>
          <div className="mm-card-foot"><span>{cross ? `From about ${fmtNum(cross.input_below / 2)} tokens received, a turn gets less than one thinking token per token of input.` : "Every size here got more than one thinking token per token received."}</span><span>Covers {fmtNum(Math.round(rows.reduce((a, x) => a + x.turns, 0)))} turns. A session's first turn, turns with images, and turns across a compaction have no known size and are left out.</span></div>
        </>
      )}
    </Card>
  );
}
