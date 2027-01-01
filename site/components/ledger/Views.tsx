"use client";
import { useMemo, type ReactNode } from "react";
import { ThinkingSection } from "@/components/dashboard/Thinking";
import type { PeriodKey } from "@/lib/dashboard/stats";
import { fmtHrs, fmtNum, fmtUsd, initials } from "@/lib/dashboard/format";
import { intentColor, intentName } from "@/lib/dashboard/taxonomy";
import { computeMe, KINDS } from "@/lib/ledger/facts";
import { change, countedNote, pct, place, type CardRef, type Placed } from "@/lib/ledger/cards";
import { screenFor, type AnswerKey } from "@/lib/ledger/screens";
import { CardView, ChartView } from "./Card";
import { useLedger } from "./ctx";
import { LedgerTable } from "./Sessions";

// ---------- shared chrome ----------
export function Seg<T extends string>({ items, value, onChange, label, small }: { items: [string, T][]; value: T; onChange: (v: T) => void; label: string; small?: boolean }) {
  return (
    <div className={`lg-seg${small ? " small" : ""}`} role="group" aria-label={label}>
      {items.map(([name, v]) => <button key={v} type="button" aria-pressed={value === v} onClick={() => onChange(v)}>{name}</button>)}
    </div>
  );
}
export function PeriodSeg({ small }: { small?: boolean }) {
  const { period, setPeriod } = useLedger();
  return <Seg<PeriodKey> label="Period" small={small} items={[["Week", "7d"], ["Month", "30d"], ["Quarter", "90d"]]} value={period} onChange={setPeriod} />;
}
export function BasisSeg({ small }: { small?: boolean }) {
  const { f, basis, setBasis } = useLedger();
  if (!f.seat) return null;
  return (
    <div title={`${pct(f.seat.share)} of sessions ran on a subscription seat, detected from each tool's auth mode. Plan use avoids quoting dollars nobody paid.`}>
      <Seg label="Cost basis" small={small} items={[["Plan use", "plan"], ["API $", "api"]]} value={basis} onChange={setBasis} />
    </div>
  );
}
export function Head({ crumb, title, sub, right, wide }: { crumb: string; title: string; sub?: ReactNode; right?: ReactNode; wide?: boolean }) {
  return (
    <div className="lg-head">
      <div className={`t${wide ? " wide" : ""}`}>
        <div className="lg-crumb">{crumb}</div>
        <h1 className="lg-h1">{title}</h1>
        {sub ? <p className="lg-lede">{sub}</p> : null}
      </div>
      {right ? <div className="r">{right}</div> : null}
    </div>
  );
}

/** A board of placed cards on the 12-column grid. `controls` lets the builder add its edit strip per card. */
export function BoardGrid({ placed, controls }: { placed: Placed[]; controls?: (p: Placed, i: number) => ReactNode }) {
  return <div className="lg-board">{placed.map((p, i) => <CardView key={`${p.def.id}-${i}`} p={p} controls={controls?.(p, i)} />)}</div>;
}

// ---------- overview ----------
export function OverviewView() {
  const { f, basis, go, ds } = useLedger();
  const { st, outcomes: o, seat } = f;
  const k = st.kpis.human;
  const sess = change(st.receipt.sessions, f.prev.length);
  const figs = [
    { k: "Sessions", v: fmtNum(st.receipt.sessions), d: sess.text || "first period with data", tone: sess.good ? "good" : "", note: `${fmtNum(f.active.size)} people across ${st.receipt.tools.length} ${st.receipt.tools.length === 1 ? "tool" : "tools"}` },
    { k: "Agent work", v: fmtHrs(k.activeMs), d: `${k.minutesPerPrompt.toFixed(1)} min a prompt`, tone: change(k.minutesPerPrompt, k.prevMinutesPerPrompt).good ? "good" : "", note: "time the agents spent working" },
    basis === "plan" && seat
      ? { k: "Plan use", v: pct(seat.use), d: `on ${fmtUsd(seat.cost)} of seats`, tone: seat.use >= 1 ? "good" : "warn", note: `${fmtUsd(seat.equiv)} of API-equivalent work` }
      : { k: "Spend", v: fmtUsd(st.receipt.total), d: change(st.receipt.total, st.receipt.prevTotal).text || "list-equivalent", tone: "", note: seat ? `${fmtUsd(seat.real)} actually paid` : "list-equivalent, not an invoice" },
    { k: "Active people", v: `${f.active.size} of ${f.covered}`, d: st.adoption.quiet.length ? `${st.adoption.quiet.length} quiet for 14+ days` : "nobody quiet for 14+ days", tone: st.adoption.quiet.length ? "warn" : "good", note: `${f.bands[0].people.length} use it on most working days` },
  ];
  const out = KINDS.map((x) => ({ name: x.name, n: o.byKind[x.key] ?? 0 })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  const outTop = Math.max(1, ...out.map((x) => x.n));
  const ms = new Map<string, number>();
  for (const s of st.sessions) ms.set(s.intent ?? "unlabeled", (ms.get(s.intent ?? "unlabeled") ?? 0) + s.active_ms);
  const totalMs = [...ms.values()].reduce((a, b) => a + b, 0) || 1;
  const ranked = [...ms.entries()].filter(([key]) => key !== "unlabeled").sort((a, b) => b[1] - a[1]);
  const mix = [...ranked.slice(0, 6).map(([key, v]) => ({ name: intentName(key), v, color: intentColor(key) })), { name: "Everything else", v: ranked.slice(6).reduce((a, [, v]) => a + v, 0) + (ms.get("unlabeled") ?? 0), color: "var(--mm-unlabeled)" }].filter((x) => x.v > 0);
  const mixTop = Math.max(1, ...mix.map((x) => x.v));
  return (
    <>
      <Head crumb={`${f.orgName} · ${st.period.label.toLowerCase()}`} title={`${fmtNum(st.receipt.sessions)} sessions, ${fmtHrs(k.activeMs).replace(" ", "\u00a0")} of agent work.`}
        sub={`${fmtNum(o.total)} finished things came out of it${o.nonGit ? ` — ${fmtNum(o.nonGit)} of them outside git` : ""}${o.per != null ? `, at ${fmtUsd(o.per, { cents: true })} each` : ""} — on ${fmtUsd(st.receipt.total)} of list-equivalent spend${seat ? ` (${fmtUsd(seat.real)} actually paid)` : ""}.`}
        right={<><BasisSeg /><PeriodSeg /><button type="button" className="lg-btn outline" onClick={() => go({ v: "build", key: null })}>Customize</button></>} />
      <section className="lg-figs">
        {figs.map((x) => <div key={x.k} className="fig"><div className="k">{x.k}</div><div className="v">{x.v}</div><div className={`d ${x.tone}`}>{x.d}</div><div className="n">{x.note}</div></div>)}
      </section>
      <div className="lg-pair">
        <section className="lg-panel">
          <div><h3>What came out</h3><p>Every kind of finished thing, not just git.</p></div>
          <div className="lg-bars">{out.map((x) => <div key={x.name} className="row"><div><div className="name">{x.name}</div><div className="track"><i style={{ width: `${(x.n / outTop) * 100}%` }} /></div></div><b>{fmtNum(x.n)}</b></div>)}</div>
          <div className="lg-panel-foot">{countedNote(f) ?? `${fmtNum(o.total)} outcomes, ${o.total ? pct(o.git / o.total) : "0%"} of them in git.`} <button type="button" className="lg-link" onClick={() => go({ v: "answer", key: "cost" })}>What did it cost? →</button></div>
        </section>
        <section className="lg-panel">
          <div><h3>Where the agent time went</h3><p>Share of active agent hours, by intent.</p></div>
          <div className="lg-bars">{mix.map((x) => <div key={x.name} className="row"><div><div className="name">{x.name}</div><div className="track"><i style={{ width: `${(x.v / mixTop) * 100}%`, background: x.color }} /></div></div><b>{pct(x.v / totalMs)}</b></div>)}</div>
          <div className="lg-panel-foot">From {fmtNum(st.sessions.length)} sessions in the period. {ms.get("unlabeled") ? `${pct((ms.get("unlabeled") ?? 0) / totalMs)} is unlabelled and waits on the next classify run.` : ""} <button type="button" className="lg-link" onClick={() => go({ v: "answer", key: "mix" })}>What did it buy? →</button></div>
        </section>
      </div>
      <LedgerTable rows={st.sessions.slice(0, 8)} title="Latest sessions" onAll={() => go({ v: "sessions" })} total={ds.sessions.length} />
    </>
  );
}

// ---------- an answer ----------
export function AnswerView({ answer, person }: { answer: AnswerKey; person?: string }) {
  const { f, basis, ctx, me, go, admin } = useLedger();
  const target = useMemo(() => (person ? computeMe(f, person) : me), [person, f, me]);
  const other = !!person && person.toLowerCase() !== me?.person.email.toLowerCase();
  const s = screenFor(answer, f, basis, target, other);
  const cctx = { ...ctx, me: target, other };
  const placed = place(s.cards, cctx);
  const scrollTo = (id: string) => { const n = document.querySelector(`[data-card="${id}"]`); if (n) window.scrollTo({ top: n.getBoundingClientRect().top + window.scrollY - 90, behavior: "smooth" }); };
  const customize = () => go({ v: "build", key: `answer:${answer}` });
  if (person && !target) return <div className="lg-empty">Nobody with that email has sessions in this org. <button type="button" className="lg-link" onClick={() => go({ v: "people" })}>Back to people</button></div>;
  return (
    <>
      {person && other && target ? (
        <div className="lg-personbar">
          <span className="ini" aria-hidden="true">{initials(target.person.name)}</span>
          <span className="t">Viewing <b>{target.person.name}</b> · {target.person.team}. Their habits are theirs and are left out here.</span>
          {admin ? <button type="button" className="lg-btn outline small" onClick={() => go({ v: "people" })}>← All people</button> : null}
        </div>
      ) : null}
      <Head crumb={s.crumb} title={s.question} right={<><BasisSeg /><PeriodSeg /><button type="button" className="lg-btn outline" onClick={customize} title="Open this screen in the builder">Customize</button></>} />
      <section className="lg-verdict">
        <div className="l">
          <div className={`lg-status ${s.tone}`}><i />{s.status}</div>
          <p className="lg-verdict-text">{s.verdict}</p>
          <p className="lg-verdict-sub">{s.verdictSub}</p>
          {s.cta ? <button type="button" className="lg-btn ink" onClick={() => scrollTo(s.cta!.card)}>{s.cta.label}</button> : null}
        </div>
        <div className="r">
          {s.chart ? <><div className="lg-chartlabel">{s.chartLabel}</div><ChartView chart={s.chart} H={156} /></> : null}
          <div className="lg-facts">{s.facts.map((x) => <div key={x.k}><div className="k">{x.k}</div><div className="v">{x.v}</div></div>)}</div>
        </div>
      </section>
      <BoardGrid placed={placed} />
      {answer === "thinking" && f.st.thinking.coverage.measured ? (
        <details className="lg-detail">
          <summary>The full distribution<span>per invocation and per turn, drift, fragmentation, input scaling</span></summary>
          <div className="lg-legacy"><ThinkingSection summary={null} /></div>
        </details>
      ) : null}
      {s.also?.length ? (
        <details className="lg-also">
          <summary>Also worth knowing<span>{s.also.length} more figures</span></summary>
          <div className="grid">{s.also.map((a) => <div key={a.k}><div className="k">{a.k}</div><div className="v">{a.v}</div><div className="n">{a.note}</div></div>)}</div>
        </details>
      ) : null}
      <div className="lg-gap"><b>Not measured</b><span>{s.gap}</span></div>
    </>
  );
}

export const refsOfAnswer = (key: AnswerKey, c: ReturnType<typeof useLedger>): CardRef[] => screenFor(key, c.f, c.basis, c.me).cards;
