"use client";
import { useDash } from "./ctx";
import { Avatar, Badge, Card } from "./ui";
import { Legend, Sparkline } from "./charts";
import { Tip, useTip } from "./Tooltip";
import { fmtDate, fmtNum, fmtPct, fmtUsd } from "@/lib/dashboard/format";
import { INTENTS, ROLE_NAME, intentColor, intentName } from "@/lib/dashboard/taxonomy";
import { shortModel } from "@/lib/dashboard/pricing";
import { personHref } from "@/lib/dashboard/person";

/** Weekly active users, new this month, gone quiet — the dormant-seat dollars. */
export function AdoptionPulse() {
  const { st, filter } = useDash();
  const a = st.adoption;
  return (
    <Card title="Adoption pulse" sub="Who is actually using the seats you pay for." badges={<><Badge kind="sessions" /><Badge kind="usage_days" /></>}>
      <div className="mm-privacy">
        <div><span className="k">Active in the last 7 days</span><span className="v">{a.activeNow}<span className="muted" style={{ fontSize: 13 }}> / {a.covered}</span></span><Sparkline values={a.weekly.map((w) => w.users)} width={120} height={24} /><span className="small muted">weekly active, {st.period.label.toLowerCase()}</span></div>
        <div><span className="k">Dormant-seat dollars</span><span className="v">{fmtUsd(a.dormantUsd)}<span className="muted" style={{ fontSize: 13 }}>/mo</span></span><span className="small muted">{a.quiet.length} {a.quiet.length === 1 ? "person" : "people"} quiet 14+ days</span></div>
      </div>
      <div>
        <div className="small muted" style={{ marginBottom: 4 }}>New this month</div>
        <div className="mm-examples">{a.newPeople.length ? a.newPeople.map((p) => <button key={p.email} type="button" onClick={() => filter({ person: p.email })}>{p.name} · {p.team}</button>) : <span className="small muted">Nobody new in 30 days.</span>}</div>
      </div>
      <div>
        <div className="small muted" style={{ marginBottom: 4 }}>Gone quiet (14+ days)</div>
        <div className="mm-examples">{a.quiet.length ? a.quiet.map((q) => <button key={q.person.email} type="button" onClick={() => filter({ person: q.person.email })}>{q.person.name} · last seen {fmtDate(q.lastSeen)}</button>) : <span className="small muted">Everyone covered has been active.</span>}</div>
      </div>
    </Card>
  );
}

/** Per-person cards ranked by leverage, never volume. Learn from, don't watch. */
export function LeverageProfiles() {
  const { st, ds, filter } = useDash();
  const tip = useTip();
  const top = st.profiles.slice(0, 8);
  const best = Math.max(...top.map((p) => p.outcomePer100 ?? 0), 1e-9);
  return (
    <Card
      title="Leverage profiles"
      sub="Ranked by outcomes per dollar among role peers, not by spend — so this is who to learn from."
      badges={<><Badge kind="sessions" /><Badge kind="usage_days" text="accept rate: usage_days" /></>}
      className="mm-card-list"
    >
      <div className="mm-rows mm-people">
        {top.map((p, i) => (
          <div
            key={p.person.email}
            role="button"
            tabIndex={0}
            className="mm-row mm-person"
            onClick={() => filter({ person: p.person.email })}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); filter({ person: p.person.email }); } }}
            {...tip.bind(<Tip title={p.person.name} rows={[["Sessions", String(p.sessions)], ["Spend", fmtUsd(p.spend)], ["Commits · PRs", `${p.commits} · ${p.prs}`], ["Accept rate", p.acceptRate != null ? fmtPct(p.acceptRate) : "—"], ["Top model", shortModel(p.topModel)], ["Tools", p.harnesses.join(", ")]]} note="Click to see their sessions" />)}
          >
            <span className="mm-row-rank">{i + 1}</span>
            <Avatar name={p.person.name} size={30} />
            <span className="mm-row-id">
              {ds.demo ? p.person.name : <a href={personHref(p.person.email)} className="mm-person-name" title="Open this person's page" onClick={(e) => e.stopPropagation()}>{p.person.name}</a>}
              <small>{p.person.team} · {ROLE_NAME[p.person.role]}</small>
            </span>
            <span className="mm-chip">
              <i style={{ background: intentColor(p.topIntent) }} />
              {intentName(p.topIntent)}
            </span>
            <span className="mm-row-spark"><Sparkline values={p.spend7} width={104} height={26} /></span>
            <span className="mm-row-stat">
              <b>{p.minutesPerPrompt.toFixed(1)}</b>
              <small>agent min / prompt</small>
            </span>
            <span className="mm-row-lead">
              <b>{p.outcomePer100 != null ? p.outcomePer100.toFixed(1) : "—"}</b>
              <small>outcomes / $100</small>
              <i aria-hidden="true" style={{ "--w": `${Math.max(0.06, (p.outcomePer100 ?? 0) / best)}` } as React.CSSProperties} />
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
}


/** Share of spend by the top decile, and the founding-story callout. */
export function Concentration() {
  const { st, filter } = useDash();
  const c = st.concentration;
  const tip = useTip();
  const segs = [
    { name: `Top ${c.topDecile} (top decile)`, share: c.topDecileShare, color: "var(--mm-ink1)" },
    { name: "Next 7", share: c.ranked.slice(c.topDecile, c.topDecile + 7).reduce((a, r) => a + r.share, 0), color: "var(--mm-ink3)" },
    { name: "Everyone else", share: Math.max(0, 1 - c.topDecileShare - c.ranked.slice(c.topDecile, c.topDecile + 7).reduce((a, r) => a + r.share, 0)), color: "var(--mm-ink5)" },
  ];
  const second = c.second;
  return (
    <Card title="Concentration" sub="How much of the spend sits with the heaviest users." badges={<><Badge kind="sessions" /><Badge kind="config" text="teams: identity.json" /></>}>
      <div><div className="val num" style={{ fontSize: 30, fontWeight: 500, lineHeight: 1.1 }}>{fmtPct(c.topDecileShare)}</div><div className="small muted">of spend from the top decile ({c.topDecile} of {c.ranked.length} people)</div></div>
      <div className="mm-stack" style={{ height: 22 }} role="img" aria-label={segs.map((s) => `${s.name} ${fmtPct(s.share)}`).join(", ")}>
        {segs.map((s) => <span key={s.name} className="mm-seg" style={{ width: `${s.share * 100}%`, background: s.color, color: s.color === "var(--mm-ink5)" ? "var(--mm-ink)" : "var(--mm-card)" }} {...tip.bind(<Tip title={s.name} rows={[["Share of spend", fmtPct(s.share)]]} />)}>{s.share > 0.14 ? fmtPct(s.share) : ""}</span>)}
      </div>
      <Legend items={segs.map((s) => ({ name: s.name, color: s.color }))} />
      {second ? (
        <div className="mm-wire" style={{ borderStyle: "solid", background: "var(--mm-accent-tint)", borderColor: "transparent", color: "var(--mm-ink)" }}>
          <b style={{ color: "var(--mm-accent-deep)" }}>#2 spender</b>
          <span>is in <strong>{second.person.team}</strong> — {ROLE_NAME[second.person.role].toLowerCase()} <button type="button" className="mm-chip" style={{ verticalAlign: "middle" }} onClick={() => filter({ person: second.person.email })}>{second.person.name} · {fmtUsd(second.spend)}</button>. The heaviest users are rarely where the engineering tools look.</span>
        </div>
      ) : null}
    </Card>
  );
}

/** Small multiples: intent mix + hours of day per person. Same spend, different fingerprint = the enablement conversation. */
export function HabitFingerprints() {
  const { st, filter } = useDash();
  const tip = useTip();
  const slotted = INTENTS.filter((i) => i.slot);
  return (
    <Card title="Habit fingerprints" sub="One row per person, sorted by spend so neighbors are comparable: the intent mix on top, hours of day below." badges={<Badge kind="sessions" />}>
      <Legend items={[...slotted.map((i) => ({ name: i.name, color: intentColor(i.label) })), { name: "Other intents", color: "var(--mm-other)" }, { name: "Unlabeled", color: "var(--mm-unlabeled)" }]} />
      <div className="mm-fps">
        {st.fingerprints.map((f) => (
          <button key={f.person.email} type="button" className="mm-fp" onClick={() => filter({ person: f.person.email })} {...tip.bind(<Tip title={`${f.person.name} · ${f.person.team}`} rows={f.mix.filter((m) => m.share > 0.01).map((m) => [m.label === "other" ? "Other intents" : m.label === "unlabeled" ? "Unlabeled" : intentName(m.label), fmtPct(m.share), m.color])} note={`${fmtUsd(f.spend)} this period · click for sessions`} />)}>
            <div className="name"><span>{f.person.name}</span><b>{fmtUsd(f.spend)}</b></div>
            <div className="mix" aria-hidden="true">{f.mix.map((m) => (m.share > 0 ? <i key={m.label} style={{ width: `${m.share * 100}%`, background: m.color }} /> : null))}</div>
            <div className="hours" aria-hidden="true">{f.hours.map((h, i) => <i key={i} style={{ height: `${Math.max(4, h * 100)}%`, opacity: h ? 0.85 : 0.15 }} />)}</div>
          </button>
        ))}
      </div>
      <div className="mm-card-foot"><span>Hours run midnight → midnight, local time.</span><span>{fmtNum(st.fingerprints.length)} people with sessions this period</span></div>
    </Card>
  );
}
