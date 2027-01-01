"use client";
/**
 * The ten shapes, rendered. A card never computes anything: it draws what lib/ledger/cards.ts built.
 * Charts are authored at a logical width and scaled into their column, so they cannot overflow it.
 */
import { useContext, type ReactNode } from "react";
import { fmtNum } from "@/lib/dashboard/format";
import type { Action, Card, Chart, ChartFmt, Placed } from "@/lib/ledger/cards";
import { LedgerCtx } from "./ctx";

const fmtV = (v: number, f: ChartFmt): string => (f === "usd" ? `$${fmtNum(v)}` : f === "pct" ? `${Math.round(v)}%` : f === "min" ? `${v.toFixed(1)} min` : f === "tokens" ? fmtNum(Math.round(v)) : fmtNum(Math.round(v)));

export function Columns({ values, labels, fmt, W = 520, H = 170, label }: { values: number[]; labels: string[]; fmt: ChartFmt; W?: number; H?: number; label?: string }) {
  const max = Math.max(1e-9, ...values) * 1.12;
  const n = values.length, padB = 22, ih = H - padB - 18, gap = n > 20 ? 3 : 6;
  const bw = Math.max(3, (W - gap * (n - 1)) / n);
  const last = n - 1;
  return (
    <svg className="lg-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" style={{ maxWidth: W }} role="img" aria-label={label ?? `Last value ${fmtV(values[last] ?? 0, fmt)}`}>
      {values.map((v, i) => {
        const h = Math.max(v > 0 ? 3 : 1, (v / max) * ih), x = i * (bw + gap), y = 18 + ih - h;
        return (
          <g key={i}>
            <rect x={x} y={y} width={bw} height={h} rx={Math.min(6, bw / 2)} className={i === last ? "bar now" : "bar"}><title>{`${labels[i] || ""} ${fmtV(v, fmt)}`.trim()}</title></rect>
            {i === last ? <text x={x + bw / 2} y={y - 7} textAnchor="middle" className="val">{fmtV(v, fmt)}</text> : null}
            {labels[i] ? <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="lab">{labels[i]}</text> : null}
          </g>
        );
      })}
    </svg>
  );
}

export function Dual({ a, b, labels, aName, bName, W = 520, H = 190 }: { a: number[]; b: number[]; labels: string[]; aName: string; bName: string; W?: number; H?: number }) {
  const padL = 6, padB = 22, padT = 12, iw = Math.max(20, W - padL - 6), ih = H - padB - padT, n = labels.length;
  const maxA = Math.max(1e-9, ...a) * 1.1, maxB = Math.max(1e-9, ...b) * 1.15;
  const X = (i: number) => padL + (n > 1 ? (i / (n - 1)) * iw : iw / 2);
  const YA = (v: number) => padT + ih - (v / maxA) * ih, YB = (v: number) => padT + ih - (v / maxB) * ih;
  const dA = a.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${YA(v).toFixed(1)}`).join(" ");
  const dB = b.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${YB(v).toFixed(1)}`).join(" ");
  return (
    <div>
      <svg className="lg-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" style={{ maxWidth: W }} role="img" aria-label={`${aName} as an area, ${bName} as a dashed line`}>
        <path d={`${dA} L${X(n - 1).toFixed(1)},${padT + ih} L${X(0).toFixed(1)},${padT + ih} Z`} className="area" />
        <path d={dA} className="line" />
        <path d={dB} className="line2" />
        {n ? <circle cx={X(n - 1)} cy={YA(a[n - 1])} r={4} className="dot" /> : null}
        {labels.map((lb, i) => (lb ? <text key={i} x={X(i)} y={H - 5} textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"} className="lab">{lb}</text> : null))}
      </svg>
      <div className="lg-legend"><span><i className="sw area" />{aName}</span><span><i className="sw dash" />{bName}</span></div>
    </div>
  );
}

export function ChartView({ chart, H }: { chart: Chart; H?: number }) {
  return chart.kind === "columns" ? <Columns values={chart.values} labels={chart.labels} fmt={chart.fmt} H={H} /> : <Dual {...chart} H={H ? H + 20 : undefined} />;
}

function Row({ action, className, children }: { action?: Action; className: string; children: ReactNode }) {
  // Outside the app (a marketing illustration) there is nothing to navigate to, so rows are plain.
  const api = useContext(LedgerCtx);
  if (!action || !api) return <div className={className}>{children}</div>;
  return <button type="button" className={`${className} lg-clickable`} onClick={() => api.act(action)}>{children}</button>;
}

/** Everything inside a card below its head, by shape. */
export function CardBody({ card }: { card: Card }) {
  switch (card.shape) {
    case "figure": return (
      <div className="lg-figure">
        <div className="big">{card.value}</div>
        <div className="meta">{card.delta ? <span className={`delta ${card.good === true ? "good" : card.good === false ? "warn" : ""}`}>{card.delta}</span> : null}{card.foot ? <span className="foot">{card.foot}</span> : null}</div>
      </div>
    );
    case "trend": return <div className="lg-trend"><ChartView chart={card.chart} /></div>;
    case "split": return (
      <div className="lg-split">
        {card.rows.map((r, i) => (
          <div key={i} className="row">
            <div className="head"><span className="name">{r.name}</span><span className="n">{r.n}</span></div>
            <div className="track"><i style={{ width: `${Math.max(0, Math.min(1, r.w)) * 100}%`, background: r.color }} /></div>
            {r.note ? <div className="note">{r.note}</div> : null}
          </div>
        ))}
      </div>
    );
    case "roster": return (
      <div className="lg-roster">
        {card.rows.map((r, i) => (
          <Row key={i} action={r.action} className={`row${r.ini ? " av" : ""}`}>
            {r.ini ? <span className="ini" aria-hidden="true">{r.ini}</span> : null}
            <span className="who"><span className="name">{r.name}</span>{r.sub ? <span className="sub">{r.sub}</span> : null}</span>
            <span className="val"><span className={`v ${r.tone ?? ""}`}>{r.v}</span><i className="track"><i className={card.bar === "warn" ? "warn" : ""} style={{ width: `${Math.max(0, Math.min(1, r.w)) * 100}%` }} /></i></span>
          </Row>
        ))}
      </div>
    );
    case "receipt": return (
      <div className="lg-receipt">
        {card.rows.map((r, i) => <div key={i} className="line"><span className="lbl">{r.color ? <i style={{ background: r.color }} /> : null}{r.name}</span><span className="dots" /><span className="amt">{r.v}</span></div>)}
        <div className="total"><span className="k">{card.totalLabel}</span><span className="v">{card.total}</span></div>
      </div>
    );
    case "habits": return (
      <div className="lg-habits">
        {card.rows.map((h, i) => {
          const ok = h.flaw ? h.me <= h.med : h.me >= h.med;
          return (
            <div key={i} className="row">
              <div className="head"><span className="name">{h.name}{h.flaw ? <small>lower is better</small> : null}</span><span className={`n ${ok ? "good" : "warn"}`}>{Math.round(h.me * 100)}%</span></div>
              <div className="track"><i className={ok ? "good" : "warn"} style={{ width: `${Math.round(h.me * 100)}%` }} /><b title={`${card.cohort} median ${Math.round(h.med * 100)}%`} style={{ left: `${Math.round(h.med * 100)}%` }} /></div>
            </div>
          );
        })}
      </div>
    );
    case "grid": return (
      <div className="lg-grid">
        {card.rows.map((row, i) => (
          <div key={i} className="row"><span className="lab">{row.label}</span><span className="cells">{row.cells.map((c, j) => <i key={j} style={{ opacity: c ? 0.07 + c * 0.88 : 0.05 }} title={`${row.label} ${j}:00`} />)}</span></div>
        ))}
        <div className="row axis"><span /><span className="hours"><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>11p</span></span></div>
      </div>
    );
    case "note": return <div className="lg-note">{card.body.map((p, i) => <p key={i}>{p}</p>)}</div>;
    case "stored": return <div className="lg-stored">{card.rows.map((r, i) => <div key={i} className="row"><span className={r.ok ? "ok" : "no"}>{r.ok ? "✓" : "×"}</span><span>{r.text}</span></div>)}</div>;
    case "records": return (
      <div className="lg-records">
        {card.rows.map((r) => (
          <Row key={r.id} action={{ kind: "session", id: r.id }} className="row">
            <span className="when">{r.when}</span>
            <span className="label">{r.label}</span>
            <span className="intent"><i style={{ background: r.color }} />{r.intent}</span>
            <span className="v">{r.v}</span>
          </Row>
        ))}
      </div>
    );
  }
}

export function CardView({ p, controls }: { p: Placed; controls?: ReactNode }) {
  const c = p.card;
  return (
    <section className={`lg-card${c.fill ? ` fill-${c.fill}` : ""}`} data-shape={c.shape} data-card={p.def.id} style={{ ["--sp" as string]: p.span }}>
      {controls}
      <div className="lg-card-head"><h3>{c.title}</h3>{c.sub ? <p>{c.sub}</p> : null}</div>
      <CardBody card={c} />
      {c.foot2 ? <div className="lg-card-foot">{c.foot2}</div> : null}
    </section>
  );
}
