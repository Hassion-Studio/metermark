"use client";
import { useMemo } from "react";
import { useDash } from "./ctx";
import { Badge, Card, Delta, Wire } from "./ui";
import { Stacked100, heatColor, Legend } from "./charts";
import { Tip, useTip } from "./Tooltip";
import { DOW, fmtHour, fmtLedger, fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";
import { INTENT_BY_LABEL, harnessName } from "@/lib/dashboard/taxonomy";
import type { Slice } from "@/lib/dashboard/stats";

const intentSegClass = (s: Slice) => { const slot = INTENT_BY_LABEL[s.key]?.slot; return s.key === "unlabeled" ? "on-ink-light" : slot == null ? "on-white" : slot <= 2 ? "on-white" : "on-ink"; };
const tierSegClass = (s: Slice) => ({ frontier: "ord-3", mid: "ord-2", small: "ord-1", unpriced: "on-ink-light" })[s.key] ?? "";

/** Four 100% bars, same width: the whole cost structure in one glance. */
export function DollarBars() {
  const { st, filter } = useDash();
  const d = st.dollar;
  return (
    <Card title="Where a dollar goes" sub="Each bar is 100% of this period's spend, split a different way. Click a segment to see those sessions." badges={<Badge kind="sessions" />}>
      <div className="mm-dollar">
        <div className="mm-dollar-row"><div className="dim">By vendor<small>who bills</small></div><Stacked100 slices={d.vendor} onClick={(s) => filter({ vendor: s.key })} textClass={(_, i) => `ramp-${Math.min(4, i)}`} /></div>
        <div className="mm-dollar-row"><div className="dim">By model tier<small>from list price</small></div><Stacked100 slices={d.tier} onClick={(s) => filter({ tier: s.key })} textClass={tierSegClass} /></div>
        <div className="mm-dollar-row"><div className="dim">By project<small>mapping.json</small></div><Stacked100 slices={d.project} onClick={(s) => filter({ project: s.key })} textClass={(_, i) => `ramp-${Math.min(4, i)}`} /></div>
        <div className="mm-dollar-row"><div className="dim">By intent<small>edge-classified</small></div><Stacked100 slices={d.intent} onClick={(s) => (s.key === "unlabeled" ? filter({ unlabeled: true }) : filter({ intent: s.key }))} textClass={intentSegClass} /></div>
      </div>
      <div className="mm-card-foot"><span>Tier is derived from each model's list input price: frontier ≥ $4/M, mid ≥ $1.5/M, small below; Cursor-native models stay unpriced.</span><span>Segments too narrow for a label still answer on hover.</span></div>
    </Card>
  );
}

/** Day × hour heatmap of spend. When does this org think? */
export function BurnCalendar() {
  const { st, filter } = useDash();
  const tip = useTip();
  const order = [1, 2, 3, 4, 5, 6, 0];
  const counts = useMemo(() => { const g: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]); for (const s of st.sessions) { const d = new Date(s.started_at); g[d.getDay()][d.getHours()]++; } return g; }, [st.sessions]);
  const peak = useMemo(() => { let b = { d: 0, h: 0, v: 0 }; st.burn.grid.forEach((row, d) => row.forEach((v, h) => { if (v > b.v) b = { d, h, v }; })); return b; }, [st.burn.grid]);
  const weekend = st.burn.grid[0].reduce((a, b) => a + b, 0) + st.burn.grid[6].reduce((a, b) => a + b, 0);
  const afterHours = st.burn.grid.reduce((a, row) => a + row.slice(0, 8).reduce((x, y) => x + y, 0) + row.slice(19).reduce((x, y) => x + y, 0), 0);
  return (
    <Card title="Burn calendar" sub="Spend by local day of week and hour. Click a cell to see those sessions." badges={<Badge kind="sessions" />}>
      <div className="mm-heat" role="img" aria-label="Spend by weekday and hour">
        {order.map((d) => (
          <div key={d} style={{ display: "contents" }}>
            <div className="rowlab">{DOW[d]}</div>
            <div className="cells">{st.burn.grid[d].map((v, h) => (
              <button key={h} type="button" className="cell" style={{ background: heatColor(v, st.burn.max) }} onClick={() => filter({ dow: d, hour: h })} aria-label={`${DOW[d]} ${fmtHour(h)}: ${fmtUsd(v)}`}
                {...tip.bind(<Tip title={`${DOW[d]} · ${fmtHour(h)}–${fmtHour((h + 1) % 24)}`} rows={[["Spend", fmtLedger(v)], ["Sessions", String(counts[d][h])]]} note="Click to filter the session table" />)} />
            ))}</div>
          </div>
        ))}
        <div />
        <div className="hours">{Array.from({ length: 24 }, (_, h) => <span key={h}>{h % 3 === 0 ? fmtHour(h) : ""}</span>)}</div>
      </div>
      <div className="mm-card-foot">
        <span>Peak: <span className="num">{DOW[peak.d]} {fmtHour(peak.h)}</span> · after-hours <span className="num">{fmtPct(st.burn.total ? afterHours / st.burn.total : 0)}</span> · weekends <span className="num">{fmtPct(st.burn.total ? weekend / st.burn.total : 0)}</span></span>
        <span className="mm-heat-scale">less {[1, 3, 5, 7].map((i) => <i key={i} style={{ background: `var(--mm-heat${i})` }} />)} more</span>
      </div>
    </Card>
  );
}

const pctChange = (now: number | null, was: number | null): number | null => (now == null || !was ? null : ((now - was) / was) * 100);

/** What the effort setting actually bought: thinking per invocation and per turn, by model × effort, and whether it is moving. */
export function DeliveredThinking() {
  const { st } = useDash();
  const t = st.thinking, o = t.overall, d = t.drift;
  const reported = t.coverage.measured + t.coverage.unmeasured;
  const behindAgents = st.agents.filter((a) => a.profile == null || (st.profileCurrent != null && a.profile < st.profileCurrent)).reduce((n, a) => n + a.people, 0);
  if (!t.coverage.measured) {
    return (
      <Card title="Delivered thinking" sub="How much the model reasoned, per invocation and per turn, at the effort you selected." badges={<Badge kind="sessions" />}>
        <div className="small muted">No session in this period reported thinking-token counts. Claude Code reports them from 2.1.239 on; they arrive with the next sync after a transcript import.</div>
      </Card>
    );
  }
  // Turns of 8,192+ thinking tokens, pooled: how much of their thinking sat in the single largest run.
  const bigTurns = (r: (typeof t.regimes)[number]) => {
    const rows = r.fragmentation.filter((f) => f.turn_below > 8192 && f.largest_share > 0);
    const turns = rows.reduce((a, f) => a + f.turns, 0), largest = rows.reduce((a, f) => a + f.mean_largest * f.turns, 0), total = rows.reduce((a, f) => a + (f.mean_largest * f.turns) / f.largest_share, 0);
    return turns && total ? { turns, share: largest / total, invocations: rows.reduce((a, f) => a + f.mean_invocations * f.turns, 0) / turns } : null;
  };
  return (
    <Card title="Delivered thinking" sub="How much the model actually reasoned at the effort you selected. An invocation is one uninterrupted run of thinking; a turn adds up every invocation between your prompt and the reply." badges={<Badge kind="sessions" />}>
      <div>
        <div className="val num" style={{ fontSize: 30, fontWeight: 500, lineHeight: 1.1 }}>{fmtNum(o.p50 ?? 0)} <span className="muted" style={{ fontSize: 14, fontFamily: "var(--mm-font-body)" }}>thinking tokens in the median invocation</span> {d ? <Delta value={pctChange(d.later.p50, d.earlier.p50)} label="later half vs earlier" /> : null}</div>
        <div className="small muted" style={{ marginTop: 4 }}>{fmtPct(o.zero_share ?? 0)} of {fmtNum(o.invocations)} invocations did no thinking at all. The longest single run was {fmtNum(o.max)} tokens.</div>
      </div>
      <div className="mm-privacy" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
        <div><span className="k">Median turn</span><span className="v">{fmtNum(o.turn_p50 ?? 0)}</span><span className="small muted">tokens across {fmtNum(o.turns)} turns {d ? <Delta value={pctChange(d.later.turn_p50, d.earlier.turn_p50)} /> : null}</span></div>
        <div><span className="k">P90 invocation</span><span className="v">{fmtNum(o.p90 ?? 0)}</span><span className="small muted">one in ten runs is longer</span></div>
        <div><span className="k">Zero-thinking share</span><span className="v">{fmtPct(o.zero_share ?? 0)}</span><span className="small muted">{d && d.earlier.zero_share != null && d.later.zero_share != null ? `${fmtPct(d.earlier.zero_share)} earlier, ${fmtPct(d.later.zero_share)} later` : "of measured invocations"}</span></div>
        <div><span className="k">Measured</span><span className="v">{fmtPct(reported ? t.coverage.measured / reported : 0)}</span><span className="small muted">of invocations reported a count; the rest are unknown, not zero.{t.coverage.sessions > t.coverage.sessions_measured ? ` ${fmtNum(t.coverage.sessions - t.coverage.sessions_measured)} of ${fmtNum(t.coverage.sessions)} sessions carry no profile at all` : ""}{behindAgents ? ` · ${behindAgents} ${behindAgents === 1 ? "person's agent has" : "people's agents have"} not re-read their history yet (Coverage & trust)` : ""}</span></div>
      </div>
      <div className="mm-scroll">
        <table className="mm-table">
          <thead><tr><th>Model</th><th>Effort</th><th className="num">Invocations</th><th className="num">Zero</th><th className="num">P50</th><th className="num">P90</th><th className="num">Longest run</th><th className="num">Turn P50</th><th className="num">Turn P90</th><th className="num">Largest run, turns ≥ 8k</th></tr></thead>
          <tbody>
            {t.regimes.slice(0, 8).map((r) => { const f = bigTurns(r); return (
              <tr key={r.regime}>
                <td className="mm-mono" style={{ whiteSpace: "nowrap" }}>{r.model}</td><td><span className="mm-chip">{r.effort}</span></td>
                <td className="num">{fmtNum(r.invocations)}</td><td className="num">{fmtPct(r.zero_share ?? 0)}</td>
                <td className="num">{fmtNum(r.p50 ?? 0)}</td><td className="num">{fmtNum(r.p90 ?? 0)}</td><td className="num">{fmtNum(r.max)}</td>
                <td className="num">{r.turns ? fmtNum(r.turn_p50 ?? 0) : "—"}</td><td className="num">{r.turns ? fmtNum(r.turn_p90 ?? 0) : "—"}</td>
                <td className="num" title={f ? `${fmtNum(f.turns)} turns, ${f.invocations.toFixed(1)} invocations each` : undefined}>{f ? fmtPct(f.share) : "—"}</td>
              </tr>
            ); })}
          </tbody>
        </table>
      </div>
      <div className="mm-card-foot"><span>Token counts only, read from each response's usage block; no reasoning text is read or kept.</span><span>Last column: in turns of 8,192 thinking tokens or more, the share of the turn's thinking that sat in one uninterrupted run. The rest was spread between tool calls.</span></div>
    </Card>
  );
}

/** Real money nobody else shows: what prompt caching saved, and what expired unread. */
export function CacheEconomics() {
  const { st } = useDash();
  const c = st.cache;
  const fullPrice = c.savedUsd + c.readCostUsd;
  return (
    <Card title="Cache economics" sub="Cache reads priced at the full input rate minus what they actually cost." badges={<Badge kind="sessions" />}>
      <div>
        <div className="val num" style={{ fontSize: 30, fontWeight: 500, lineHeight: 1.1 }}>{fmtUsd(c.savedUsd)} <span className="muted" style={{ fontSize: 14, fontFamily: "var(--mm-font-body)" }}>saved by cache reads</span></div>
        <div className="small muted" style={{ marginTop: 4 }}>{fmtNum(c.readTokens)} cached tokens re-read for {fmtUsd(c.readCostUsd)} instead of {fmtUsd(fullPrice)} at the fresh-input rate.</div>
      </div>
      <div className="mm-privacy">
        <div><span className="k">Cache hit ratio</span><span className="v">{fmtPct(c.hitRatio)}</span><span className="small muted">of all input tokens were cache reads</span></div>
        <div><span className="k">Cache share of spend</span><span className="v">{fmtPct(c.spendShare)}</span><span className="small muted">reads + writes as a share of total</span></div>
        <div><span className="k">Cache writes cost</span><span className="v">{fmtUsd(c.writeCostUsd)}</span><span className="small muted">{fmtNum(c.writeTokens)} tokens written at 1.25–2× input</span></div>
        <div><span className="k">Wasted 5-minute writes</span><span className="v">{fmtUsd(c.wasted5mUsd)}</span><span className="small muted">{c.wastedSessions} one-shot sessions wrote cache that expired unread</span></div>
      </div>
      <div className="mm-meter" aria-hidden="true"><i style={{ width: `${c.hitRatio * 100}%`, background: "var(--mm-accent)" }} /></div>
    </Card>
  );
}

/** Designed empty state: the method is honest about what it needs. */
export function RightSizing() {
  const { st } = useDash();
  const rows = st.dollar.intent.filter((i) => i.key !== "unlabeled").slice(0, 5);
  return (
    <Card title="Right-sizing candidates" sub="Intents where cheaper models produced similar outcomes per dollar to frontier models." badges={<><Badge kind="sessions" /><Badge kind="future" text="future: quality proxy" /></>} empty>
      <div className="mm-ghost" aria-hidden="true">
        <table className="mm-table">
          <thead><tr><th>Intent</th><th className="num">Frontier $/outcome</th><th className="num">Mid $/outcome</th><th className="num">Est. downshiftable</th></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={r.key}><td>{r.name}</td><td className="num">${(7 + i * 1.3).toFixed(2)}</td><td className="num">${(5.4 + i * 0.9).toFixed(2)}</td><td className="num">{fmtUsd(r.cost * 0.18)}/mo</td></tr>)}</tbody>
        </table>
        <div className="small muted" style={{ marginTop: 8 }}>est. <span className="num">{fmtUsd(st.receipt.total * 0.11)}</span>/mo downshiftable · sample-shaped placeholder</div>
      </div>
      <Wire what="a quality proxy per session — PR merged without revert, tests passing after the change, or the human edit rate following an AI edit. Today's record carries cost and outcome counts but no quality signal, so comparing cheap and frontier sessions on $/outcome alone would simply reward cheapness. Once the proxy lands, this card ranks intents by the gap." />
    </Card>
  );
}

/** Where a person+day exists in both tables: vendor dollars vs local estimate. The ledger brand doing audit work. */
export function Reconciliation() {
  const { st, filter } = useDash();
  const r = st.reconciliation;
  const rows = r.rows.slice(0, 8);
  const bySource = useMemo(() => { const m = new Map<string, { a: number; l: number; n: number; basis: string }>(); for (const x of r.rows) { const v = m.get(x.source) ?? { a: 0, l: 0, n: 0, basis: x.localBasis }; v.a += x.adminUsd; v.l += x.localUsd; v.n++; m.set(x.source, v); } return [...m.entries()]; }, [r.rows]);
  return (
    <Card title="Reconciliation" sub="The same person and day seen by the vendor's admin API and by the local tap. Compared, never summed." badges={<><Badge kind="usage_days" /><Badge kind="sessions" />{r.fixture ? <Badge kind="fixture" /> : null}<Badge kind="future" text="future: real admin keys" /></>}>
      <div className="mm-privacy">
        <div><span className="k">Admin API (vendor-actual)</span><span className="v">{fmtUsd(r.adminTotal)}</span></div>
        <div><span className="k">Local estimate (list)</span><span className="v">{fmtUsd(r.localTotal)}</span></div>
        <div><span className="k">Drift</span><span className={`v ${Math.abs(r.drift) < 0.1 ? "pos" : "neg"}`}>{r.drift >= 0 ? "+" : "−"}{fmtPct(Math.abs(r.drift), 1)}</span><span className="small muted">on fully-priced pairs</span></div>
        <div><span className="k">Person-days matched</span><span className="v">{fmtNum(r.pairs)}</span></div>
      </div>
      <div className="mm-scroll">
        <table className="mm-table">
          <thead><tr><th>Day</th><th>Person</th><th>Source</th><th className="num">Admin $</th><th className="num">Local $</th><th className="num">Drift</th></tr></thead>
          <tbody>{rows.map((x, i) => (
            <tr key={i} className="row" onClick={() => filter({ person: x.email, harness: x.harness })}>
              <td className="mm-mono" style={{ whiteSpace: "nowrap" }}>{new Date(x.day + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}</td><td>{x.name}</td><td><span className="mm-chip">{x.source}</span></td>
              <td className="num">{fmtLedger(x.adminUsd)}</td><td className="num">{fmtLedger(x.localUsd)}{x.localBasis !== "list" ? <span className="muted" title={`local basis: ${x.localBasis}`}>*</span> : ""}</td><td className={`num ${Math.abs(x.drift) > 0.25 ? "neg" : ""}`}>{x.drift >= 0 ? "+" : "−"}{fmtPct(Math.abs(x.drift))}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="mm-card-foot">
        <span>{bySource.map(([s, v]) => <span key={s} style={{ marginRight: 14 }}>{s}: <span className="num">{fmtUsd(v.a)}</span> vs <span className="num">{fmtUsd(v.l)}</span>{v.basis !== "list" ? ` (* local basis ${v.basis}: drift expected)` : ""}</span>)}</span>
        <span>{harnessName("codex")}: no admin poller yet, nothing to reconcile.</span>
      </div>
    </Card>
  );
}
