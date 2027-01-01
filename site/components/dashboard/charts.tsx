"use client";
/**
 * Hand-rolled SVG/HTML chart primitives. Rules: one axis per plot, hairline solid gridlines,
 * 2px lines, ≥8px markers with a surface ring, 2px surface gaps between fills, direct end-labels
 * when ≤4 series, a hover layer on every plot, and text always in text tokens.
 */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Tip, useTip } from "./Tooltip";
import { fmtUsd } from "@/lib/dashboard/format";
import type { Bucket, Series, Slice } from "@/lib/dashboard/stats";

export function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver((entries) => { for (const e of entries) setW(Math.round(e.contentRect.width)); });
    ro.observe(el); setW(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export function niceTicks(max: number, n = 4): number[] {
  if (max <= 0) return [0];
  const raw = max / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? mag * 10;
  const ticks: number[] = []; for (let v = 0; v <= max + 1e-9; v += step) ticks.push(+v.toFixed(6));
  if (ticks[ticks.length - 1] < max) ticks.push(+(ticks[ticks.length - 1] + step).toFixed(6));
  return ticks;
}
const tickUsd = (v: number) => (v >= 1000 ? `$${+(v / 1000).toFixed(1)}k` : `$${v}`);
const CHAR_W = 6.3;

export function Legend({ items }: { items: { name: string; color: string; kind?: "rect" | "line" }[] }) {
  return <div className="mm-legend" aria-label="Legend">{items.map((it) => <span key={it.name}><i className={it.kind === "line" ? "line" : ""} style={{ "--c": it.color } as React.CSSProperties} />{it.name}</span>)}</div>;
}

/** 100%-wide stacked bar. Labels render inside a segment only when they fit; the tooltip and table carry the rest. */
export function Stacked100({ slices, onClick, height = 28, fmt = (s: Slice) => fmtUsd(s.cost), textClass }: { slices: Slice[]; onClick?: (s: Slice) => void; height?: number; fmt?: (s: Slice) => string; textClass?: (s: Slice, i: number) => string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const tip = useTip();
  const total = slices.reduce((a, s) => a + s.cost, 0) || 1;
  return (
    <div ref={ref} className="mm-stack" style={{ height }} role="img" aria-label={slices.map((s) => `${s.name} ${Math.round((s.cost / total) * 100)}%`).join(", ")}>
      {width > 0 && slices.map((s, i) => {
        const share = s.cost / total;
        const px = share * width - 2;
        if (px <= 0.5) return null;
        const pct = `${Math.round(share * 100)}%`;
        const full = `${s.name} ${pct}`;
        const label = px >= full.length * CHAR_W + 14 ? full : px >= pct.length * CHAR_W + 10 ? pct : "";
        return (
          <button key={s.key} type="button" className={`mm-seg ${textClass ? textClass(s, i) : ""}`} style={{ width: `${share * 100}%`, background: s.color }} onClick={onClick ? () => onClick(s) : undefined}
            {...tip.bind(<Tip title={s.name} rows={[["Spend", fmt(s), s.color], ["Share", `${(share * 100).toFixed(1)}%`], ["Sessions", s.sessions.toLocaleString("en-US")]]} note={onClick ? "Click to filter the session table" : undefined} />)}>
            {label ? <span>{label}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

const HEAT = ["var(--mm-paper)", "var(--mm-heat1)", "var(--mm-heat2)", "var(--mm-heat3)", "var(--mm-heat4)", "var(--mm-heat5)", "var(--mm-heat6)", "var(--mm-heat7)"];
export const heatColor = (v: number, max: number): string => (v <= 0 || max <= 0 ? HEAT[0] : HEAT[Math.min(7, Math.max(1, Math.ceil(Math.sqrt(v / max) * 7)))]);

export function Sparkline({ values, width = 120, height = 28, color = "var(--mm-accent)", area = true }: { values: number[]; width?: number; height?: number; color?: string; area?: boolean }) {
  const max = Math.max(...values, 1e-9), n = values.length;
  const pts = values.map((v, i) => [n > 1 ? (i / (n - 1)) * (width - 6) + 3 : width / 2, height - 3 - (v / max) * (height - 8)] as const);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg className="spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {area ? <path d={`${d} L${last[0].toFixed(1)},${height} L${pts[0][0].toFixed(1)},${height} Z`} fill={color} opacity={0.1} /> : null}
      <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={last[0]} cy={last[1]} r={3.5} fill={color} stroke="var(--mm-card)" strokeWidth={2} />
    </svg>
  );
}

interface LineChartProps {
  buckets: Bucket[]; series: Series[]; mode?: "line" | "stacked-area"; height?: number;
  fmt?: (v: number) => string; tickFmt?: (v: number) => string; onClickBucket?: (i: number) => void; yMaxHint?: number; endLabels?: boolean; totalLabel?: string;
}
/** Line or stacked-area over time buckets with a crosshair that snaps to the nearest x and reads every series. */
export function LineChart({ buckets, series, mode = "line", height = 200, fmt = fmtUsd, tickFmt, onClickBucket, yMaxHint, endLabels = true, totalLabel = "Total" }: LineChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const tip = useTip();
  const [hover, setHover] = useState<number | null>(null);
  const n = buckets.length;
  const padL = 44, padR = endLabels && mode === "line" && series.length <= 4 ? 70 : 12, padT = 12, padB = 24;
  const geom = useMemo(() => {
    const iw = Math.max(10, width - padL - padR), ih = height - padT - padB;
    const totals = buckets.map((_, i) => series.reduce((a, s) => a + s.values[i], 0));
    const rawMax = mode === "stacked-area" ? Math.max(...totals, 0) : Math.max(...series.flatMap((s) => s.values), 0);
    const ticks = niceTicks(Math.max(rawMax, yMaxHint ?? 0));
    const top = ticks[ticks.length - 1] || 1;
    const x = (i: number) => padL + (n > 1 ? (i / (n - 1)) * iw : iw / 2);
    const y = (v: number) => padT + ih - (v / top) * ih;
    return { iw, ih, ticks, top, x, y, totals };
  }, [width, height, buckets, series, mode, n, padR, yMaxHint]);
  if (!n) return <div ref={ref} className="mm-chart muted small">No data in range.</div>;
  const { ticks, x, y, totals } = geom;
  const tf = tickFmt ?? (fmt === fmtUsd ? tickUsd : (v: number) => fmt(v));
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - r.left;
    let best = 0, bd = Infinity;
    for (let i = 0; i < n; i++) { const d = Math.abs(x(i) - px); if (d < bd) { bd = d; best = i; } }
    setHover(best);
    const rows = series.map((s) => [s.name, fmt(s.values[best]), s.color] as [string, string, string]).filter((_, i) => series[i].values[best] > 0 || series.length === 1);
    tip.show(e.clientX, e.clientY, <Tip title={buckets[best].t.toLocaleDateString(undefined, { month: "short", day: "numeric" })} rows={mode === "stacked-area" && series.length > 1 ? [[totalLabel, fmt(totals[best])], ...rows] : rows} note={onClickBucket ? "Click to filter the session table" : undefined} />);
  };
  const onLeave = () => { setHover(null); tip.hide(); };
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(geom.iw / 56))));
  // stacked bands
  let bands: ReactNode = null;
  if (mode === "stacked-area") {
    const cum = buckets.map(() => 0);
    bands = series.map((s) => {
      const lower = [...cum];
      for (let i = 0; i < n; i++) cum[i] += s.values[i];
      const upper = [...cum];
      const d = upper.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ") + " " + lower.map((v, i) => `L${x(n - 1 - i).toFixed(1)},${y(lower[n - 1 - i]).toFixed(1)}`).join(" ") + " Z";
      return <path key={s.key} d={d} fill={s.color} stroke="var(--mm-card)" strokeWidth={2} strokeLinejoin="round" />;
    }).reverse();
  }
  // end labels with simple collision push
  const ends = mode === "line" && endLabels && series.length <= 4 ? series.map((s) => ({ s, yv: y(s.values[n - 1]) })).sort((a, b) => a.yv - b.yv) : [];
  for (let i = 1; i < ends.length; i++) if (ends[i].yv - ends[i - 1].yv < 12) ends[i].yv = ends[i - 1].yv + 12;
  return (
    <div ref={ref} className="mm-chart">
      {width > 0 && (
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" onPointerMove={onMove} onPointerLeave={onLeave} onClick={() => hover != null && onClickBucket?.(hover)} style={{ cursor: onClickBucket ? "pointer" : "default" }}>
          {ticks.map((t) => <g key={t}><line className="grid" x1={padL} x2={width - padR} y1={y(t)} y2={y(t)} /><text x={padL - 6} y={y(t) + 3.5} textAnchor="end">{tf(t)}</text></g>)}
          <line className="axis" x1={padL} x2={width - padR} y1={y(0)} y2={y(0)} />
          {bands}
          {mode === "line" && series.map((s) => (
            <g key={s.key}>
              <path d={s.values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ")} fill="none" stroke={s.color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
              {series.length === 1 ? <path d={s.values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ") + ` L${x(n - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`} fill={s.color} opacity={0.08} /> : null}
              <circle cx={x(n - 1)} cy={y(s.values[n - 1])} r={4} fill={s.color} stroke="var(--mm-card)" strokeWidth={2} />
            </g>
          ))}
          {ends.map(({ s, yv }) => <text key={s.key} className="lab" x={width - padR + 8} y={yv + 4}>{s.name}</text>)}
          {buckets.map((b, i) => {
            // label every k-th bucket plus the last one, unless it would sit on top of the previous label
            const last = i === n - 1, regular = i % labelEvery === 0;
            const prevLabeled = last ? Math.floor((n - 2) / labelEvery) * labelEvery : i - labelEvery;
            if (!regular && !last) return null;
            if (last && !regular && x(i) - x(Math.max(0, prevLabeled)) < 52) return null;
            return <text key={i} x={x(i)} y={height - 6} textAnchor={i === 0 ? "start" : last ? "end" : "middle"}>{b.label}</text>;
          })}
          {hover != null ? <g pointerEvents="none"><line x1={x(hover)} x2={x(hover)} y1={padT} y2={y(0)} stroke="var(--mm-ink)" strokeWidth={1} opacity={0.5} />
            {mode === "line" ? series.map((s) => <circle key={s.key} cx={x(hover)} cy={y(s.values[hover])} r={4.5} fill={s.color} stroke="var(--mm-card)" strokeWidth={2} />) : null}</g> : null}
        </svg>
      )}
    </div>
  );
}

export interface ScatterPoint { id: string; x: number; y: number; color: string; label: string | null; labelIt: boolean; meta: ReactNode }
/** Log–log scatter with ≥8px marks, a surface ring, nearest-point hover, and leader-lined labels for outliers. */
export function Scatter({ points, height = 260, xLabel, yLabel, onClick, xTicks, yTicks, xFmt, yFmt }: { points: ScatterPoint[]; height?: number; xLabel: string; yLabel: string; onClick?: (p: ScatterPoint) => void; xTicks: number[]; yTicks: number[]; xFmt: (v: number) => string; yFmt: (v: number) => string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const tip = useTip();
  const [near, setNear] = useState<string | null>(null);
  const padL = 48, padR = 16, padT = 14, padB = 30;
  const iw = Math.max(10, width - padL - padR), ih = height - padT - padB;
  const xs = points.map((p) => Math.log10(Math.max(p.x, xTicks[0]))), ys = points.map((p) => Math.log10(Math.max(p.y, yTicks[0])));
  const xmin = Math.log10(xTicks[0]), xmax = Math.max(Math.log10(xTicks[xTicks.length - 1]), ...xs), ymin = Math.log10(yTicks[0]), ymax = Math.max(Math.log10(yTicks[yTicks.length - 1]), ...ys);
  const X = (v: number) => padL + ((Math.log10(Math.max(v, xTicks[0])) - xmin) / (xmax - xmin || 1)) * iw;
  const Y = (v: number) => padT + ih - ((Math.log10(Math.max(v, yTicks[0])) - ymin) / (ymax - ymin || 1)) * ih;
  const find = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(); const px = e.clientX - r.left, py = e.clientY - r.top;
    let best: ScatterPoint | null = null, bd = 24 * 24;
    for (const p of points) { const dx = X(p.x) - px, dy = Y(p.y) - py; const d = dx * dx + dy * dy; if (d < bd) { bd = d; best = p; } }
    return best;
  };
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => { const p = find(e); setNear(p?.id ?? null); if (p) tip.show(e.clientX, e.clientY, p.meta); else tip.hide(); };
  const labeled = points.filter((p) => p.labelIt && p.label);
  return (
    <div ref={ref} className="mm-chart">
      {width > 0 && (
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${yLabel} by ${xLabel}`} onPointerMove={onMove} onPointerLeave={() => { setNear(null); tip.hide(); }} onClick={(e) => { const p = find(e); if (p && onClick) onClick(p); }} style={{ cursor: onClick ? "pointer" : "default" }}>
          {yTicks.map((t) => <g key={`y${t}`}><line className="grid" x1={padL} x2={width - padR} y1={Y(t)} y2={Y(t)} /><text x={padL - 6} y={Y(t) + 3.5} textAnchor="end">{yFmt(t)}</text></g>)}
          {xTicks.map((t) => <g key={`x${t}`}><line className="grid" x1={X(t)} x2={X(t)} y1={padT} y2={padT + ih} /><text x={X(t)} y={height - 10} textAnchor="middle">{xFmt(t)}</text></g>)}
          <line className="axis" x1={padL} x2={width - padR} y1={padT + ih} y2={padT + ih} />
          <text className="lab" x={width - padR} y={padT + 8} textAnchor="end" style={{ fontSize: 10.5 }}>{xLabel} →</text>
          <text className="lab" x={padL + 4} y={padT + 8} style={{ fontSize: 10.5 }}>{yLabel} ↑</text>
          {points.map((p) => <circle key={p.id} className="mark" cx={X(p.x)} cy={Y(p.y)} r={near === p.id ? 6 : 4.5} fill={p.color} stroke="var(--mm-card)" strokeWidth={2} opacity={near && near !== p.id ? 0.55 : 0.9} />)}
          {labeled.map((p, i) => { const lx = Math.min(X(p.x) + 14, width - padR - 150); const ly = Math.max(padT + 22 + (i % 3) * 14, Y(p.y) - 14 - (i % 2) * 14); return <g key={`l${p.id}`} pointerEvents="none"><line x1={X(p.x)} y1={Y(p.y)} x2={lx - 2} y2={ly + 3} stroke="var(--mm-muted)" strokeWidth={1} /><text className="lab" x={lx} y={ly + 3}>{p.label!.length > 26 ? p.label!.slice(0, 25) + "…" : p.label}</text></g>; })}
        </svg>
      )}
    </div>
  );
}
