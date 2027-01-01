"use client";
import { useDash } from "./ctx";
import { Badge, Delta, Wire } from "./ui";
import { Sparkline } from "./charts";
import { Tip, useTip } from "./Tooltip";
import { fmtHrs, fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";

export function KpiBand() {
  const { st, ds } = useDash();
  const k = st.kpis;
  const tip = useTip();
  const pctDelta = (now: number | null, prev: number | null) => (now == null || !prev ? null : ((now - prev) / prev) * 100);
  return (
    <div className="mm-kpis" aria-label="Key figures">
      <div className="mm-kpi" {...tip.bind(<Tip title="Seat leverage" rows={[["List-equivalent work", fmtUsd(k.leverage.listTotal)], ["Seat cost this period", k.leverage.seatCost != null ? fmtUsd(k.leverage.seatCost) : "—"]]} note={ds.seats ? `${ds.seats.plans.map((p) => `${p.plan} × ${p.seats}`).join(" · ")}` : undefined} />)}>
        <div className="lbl"><span>Seat leverage</span>{k.leverage.source ? <Badge kind={k.leverage.source === "demo" ? "demo" : "config"} text={k.leverage.source === "demo" ? "seats: demo" : k.leverage.source === "seat_plans" ? "seat_plans" : "seats.json"} /> : <Badge kind="future" />}</div>
        {k.leverage.ratio != null ? (
          <>
            <div className="val">{k.leverage.ratio.toFixed(1)}<small>×</small></div>
            <div className="sub">{fmtUsd(k.leverage.listTotal)} of list-price work on {fmtUsd(k.leverage.seatCost!)} of seats</div>
          </>
        ) : (
          <>
            <div className="val">{fmtUsd(k.leverage.listTotal)}</div>
            <div className="sub">list-equivalent work this period</div>
            <Wire what="config/seats.json with plan × seat price; the tile then divides list-equivalent by seat cost." />
          </>
        )}
      </div>

      <div className="mm-kpi" {...tip.bind(<Tip title="Cost per shipped outcome" rows={[["Commits", fmtNum(k.outcome.commits)], ["PRs", fmtNum(k.outcome.prs)], ["Prior $/commit", k.outcome.prevPerCommit != null ? fmtUsd(k.outcome.prevPerCommit) : "—"]]} note="Outcomes come from git operations seen in the transcripts." />)}>
        <div className="lbl"><span>Cost per outcome</span><Delta value={pctDelta(k.outcome.perCommit, k.outcome.prevPerCommit)} goodUp={false} /></div>
        <div className="val">{k.outcome.perCommit != null ? fmtUsd(k.outcome.perCommit) : "—"}<small>/commit</small></div>
        <div className="sub">{k.outcome.perPr != null ? `${fmtUsd(k.outcome.perPr)} per PR · ` : ""}{fmtNum(k.outcome.commits)} commits, {fmtNum(k.outcome.prs)} PRs</div>
      </div>

      <div className="mm-kpi" {...tip.bind(<Tip title="Human leverage" rows={[["Agent active time", fmtHrs(k.human.activeMs)], ["Human prompts", fmtNum(k.human.prompts)], ["Prior", `${k.human.prevMinutesPerPrompt.toFixed(1)} min/prompt`]]} />)}>
        <div className="lbl"><span>Human leverage</span><Delta value={pctDelta(k.human.minutesPerPrompt, k.human.prevMinutesPerPrompt)} /></div>
        <div className="val">{k.human.minutesPerPrompt.toFixed(1)}<small>min</small></div>
        <div className="sub">of agent work bought by one human prompt · {fmtHrs(k.human.activeMs)} active over {fmtNum(k.human.prompts)} prompts</div>
      </div>

      <div className="mm-kpi" {...tip.bind(<Tip title="Semantic coverage of spend" rows={[["Full (prompts classified)", fmtPct(k.coverage.full), "var(--mm-accent)"], ["Metadata only", fmtPct(k.coverage.metadata), "var(--mm-ink4)"], ["None", fmtPct(k.coverage.none), "var(--mm-unlabeled)"]]} note={`${fmtNum(k.coverage.fullSessions)} of ${fmtNum(k.coverage.totalSessions)} sessions labeled`} />)}>
        <div className="lbl"><span>Semantic coverage</span></div>
        <div className="val">{fmtPct(k.coverage.full)}</div>
        <div className="sub">of spend carries an intent label; the rest is priced but unread</div>
        <div className="mm-meter" aria-hidden="true"><i style={{ width: `${k.coverage.full * 100}%`, background: "var(--mm-accent)" }} /><i style={{ width: `${k.coverage.metadata * 100}%`, background: "var(--mm-ink4)" }} /><i style={{ width: `${k.coverage.none * 100}%`, background: "var(--mm-unlabeled)" }} /></div>
      </div>

      <div className="mm-kpi" {...tip.bind(<Tip title="Delegation share" rows={[["This period", fmtPct(k.delegation.share, 1)], ["Prior period", fmtPct(k.delegation.prevShare, 1)]]} note="Share of spend executed by subagents. Trending up means the agent fleet is arriving in your own data." />)}>
        <div className="lbl"><span>Delegation share</span><Delta value={(k.delegation.share - k.delegation.prevShare) * 100} digits={1} suffix=" pts" /></div>
        <div className="val">{fmtPct(k.delegation.share, 1)}</div>
        <div className="sub">of spend executed by subagents</div>
        <Sparkline values={k.delegation.values} width={140} height={26} />
      </div>
    </div>
  );
}
