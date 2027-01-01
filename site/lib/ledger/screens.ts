/**
 * The answer screens: each is a question, a one-sentence verdict with a status, one chart, three facts,
 * and a board of library cards. The sentences are written from the period's Facts, so the rail, the
 * verdict and every card below it state the same numbers.
 */
import { fmtHrs, fmtNum, fmtUsd } from "@/lib/dashboard/format";
import { intentName } from "@/lib/dashboard/taxonomy";
import { outcomesOf, perBucket, type Basis, type Facts, type MeFacts, type Tone } from "./facts";
import { cap, change, pct, periodWord, type CardRef, type Chart } from "./cards";

export type AnswerKey = "adoption" | "cost" | "mix" | "thinking" | "trust" | "you";
export interface Fact { k: string; v: string }
export interface Also { k: string; v: string; note: string }
export interface Screen {
  key: AnswerKey; question: string; crumb: string; status: string; tone: Tone;
  verdict: string; verdictSub: string; chartLabel: string; chart: Chart | null; facts: Fact[];
  /** which facts the rail repeats under the question */
  railFacts: number[];
  gap: string; also?: Also[]; cards: CardRef[]; cta?: { label: string; card: string };
}

const usd0 = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const labels = (f: Facts) => { const n = f.buckets.length; return f.buckets.map((b, i) => (i === 0 || i === n - 1 || n <= 8 || i === Math.floor(n / 2) ? b.label : "")); };
const within = (f: Facts) => f.st.period.label.toLowerCase();
const peopleN = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

function alsoFigures(f: Facts): Also[] {
  const { st, outcomes: o, seat } = f;
  const out: Also[] = [
    { k: `Spend, ${st.period.days} days`, v: fmtUsd(st.receipt.total), note: change(st.receipt.total, st.receipt.prevTotal).text || "list-equivalent" },
    { k: "Cost per outcome", v: o.per != null ? fmtUsd(o.per, { cents: true }) : "—", note: o.prevPer != null && o.per != null ? change(o.per, o.prevPer).text : `${fmtNum(o.total)} finished things, ${o.total ? pct(o.git / o.total) : "0%"} of them in git` },
    { k: "Agent min / prompt", v: st.kpis.human.minutesPerPrompt.toFixed(1), note: `org-wide, over ${fmtNum(st.kpis.human.prompts)} prompts` },
    { k: "Labelled spend", v: pct(f.share.labelled), note: "the rest is priced but not yet read" },
    { k: "Work, not personal", v: pct(f.share.work), note: `${pct(f.share.personal)} personal, ${pct(f.share.unattributed)} unattributed` },
  ];
  if (seat) out.splice(2, 0, { k: "Return on money paid", v: `${(st.receipt.total / Math.max(1, seat.real)).toFixed(2)}×`, note: `${fmtUsd(st.receipt.total)} of work on ${usd0(seat.real)} actually paid` });
  return out;
}

export function adoption(f: Facts): Screen {
  const { st, covered } = f;
  const active = f.active.size, daily = f.bands[0].people.length, quiet = st.adoption.quiet;
  const ratio = covered ? active / covered : 0;
  const [status, tone]: [string, Tone] = !active ? ["No activity", "neutral"] : ratio >= 0.8 ? (daily / active >= 0.33 ? ["Healthy", "good"] : ["Broad, not deep", "warn"]) : ratio >= 0.5 ? ["Partial", "warn"] : ["Early", "warn"];
  const cmp = f.prevActive ? (active > f.prevActive ? `up from ${f.prevActive} the period before` : active < f.prevActive ? `down from ${f.prevActive} the period before` : "the same as the period before") : "the first period with data";
  const w = st.adoption.weekly;
  return {
    key: "adoption", question: "Is adoption healthy?", crumb: `${f.orgName} · ${within(f)}`, status, tone,
    verdict: `${active} of ${covered} people used an AI tool in the ${within(f)} — ${cmp}.`,
    verdictSub: `${daily} reached for it on most working days. ${quiet.length ? `${peopleN(quiet.length)} ${quiet.length === 1 ? "has" : "have"} been quiet 14 days or more${st.adoption.dormantUsd ? `, holding about ${usd0(st.adoption.dormantUsd)} a month of seats` : ""}.` : "Nobody has gone quiet for 14 days or more."}`,
    chartLabel: "Weekly active people", chart: w.length > 1 ? { kind: "columns", values: w.map((x) => x.users), labels: w.map((x, i) => (i === 0 || i === w.length - 1 || w.length <= 6 ? x.t.toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "")), fmt: "int" } : null,
    facts: [{ k: "Active", v: String(active) }, { k: "Daily users", v: String(daily) }, { k: "Quiet 14+ days", v: String(quiet.length) }], railFacts: [0, 2],
    gap: "Adoption here means activity, not outcome. Metermark does not know whether a session succeeded, how hard the work was, or why someone kept going.",
    also: alsoFigures(f),
    cards: [{ id: "adoption.depth" }, { id: "adoption.new" }, { id: "adoption.stalled" }, { id: "adoption.leverage" }],
    cta: quiet.length ? { label: `See the ${quiet.length === 1 ? "one person" : `${quiet.length} people`} →`, card: "adoption.stalled" } : undefined,
  };
}

export function cost(f: Facts, basis: Basis): Screen {
  const { st, outcomes: o, seat } = f;
  const plan = basis === "plan" && !!seat;
  const d = o.per != null && o.prevPer != null ? o.per / o.prevPer - 1 : null;
  if (plan && seat) {
    const use = perBucket(f, st.sessions, (s) => (seat.perSeat.has(s.harness) && !["api-key", "bedrock", "vertex", "foundry"].includes(s.auth_mode) ? s.cost_usd : 0));
    const perBucketCost = seat.monthly * (st.period.bucket === "day" ? 1 : 7) / 30;
    return {
      key: "cost", question: "What did it cost?", crumb: `Cost · ${within(f)}`, status: seat.use >= 1 ? "Seats pay for themselves" : "Seats under-used", tone: seat.use >= 1 ? "good" : "warn",
      verdict: `${usd0(seat.cost)} of subscription seats did ${fmtUsd(seat.equiv)} of work a metered account would have billed — ${pct(seat.use)} of what the plans cost.`,
      verdictSub: `${seat.metered ? `Only ${fmtUsd(seat.metered)} of the ${periodWord(st.period.days)} is metered.` : "Nothing this period was metered."} On a seat, a dollar figure is what the work would have cost on the API — never money anyone paid — so it is shown against the seat price instead.`,
      chartLabel: `Plan use per ${st.period.bucket}`, chart: { kind: "columns", values: use.map((v) => (v / perBucketCost) * 100), labels: labels(f), fmt: "pct" },
      facts: [{ k: "Plan use", v: pct(seat.use) }, { k: "Seat cost", v: usd0(seat.cost) }, { k: "Metered", v: fmtUsd(seat.metered) }], railFacts: [0],
      gap: "Plan use compares API-equivalent value against the seat price. It is not a rate-limit reading — no vendor exposes how much of a subscription's capacity you have consumed, so Metermark does not claim to know.",
      cards: [{ id: "cost.tier" }, { id: "cost.teams" }, { id: "cost.receipt" }, { id: "cost.cache" }, { id: "cost.seats" }, { id: "cost.projects" }],
    };
  }
  const [status, tone]: [string, Tone] = !o.total ? ["No outcomes yet", "neutral"] : d == null ? ["First period", "neutral"] : d < -0.03 ? ["Improving", "good"] : d > 0.03 ? ["Rising", "warn"] : ["Steady", "neutral"];
  const a = perBucket(f, st.sessions, (s) => s.cost_usd), b = perBucket(f, st.sessions, outcomesOf);
  return {
    key: "cost", question: "What did it cost?", crumb: `Cost · ${within(f)}`, status, tone,
    verdict: o.total ? `${fmtUsd(st.receipt.total)} of AI work finished ${fmtNum(o.total)} things${o.nonGit ? ` — ${pct(o.git / o.total)} of them in git, the rest written, analysed, reviewed or decided` : ""}.` : `${fmtUsd(st.receipt.total)} of list-equivalent AI work, with nothing finished counted yet.`,
    verdictSub: `${o.per != null ? `${fmtUsd(o.per, { cents: true })} an outcome${d != null ? `, ${Math.abs(Math.round(d * 100))}% ${d < 0 ? "cheaper" : "dearer"} than the period before` : ""}${o.perGit != null && o.nonGit ? ` — ${fmtUsd(o.perGit, { cents: true })} if you counted only commits and PRs` : ""}. ` : ""}${seat ? `Real money was ${usd0(seat.real)} — ${usd0(seat.cost)} of seats plus ${fmtUsd(seat.metered)} metered — so each dollar paid returned $${(st.receipt.total / Math.max(1, seat.real)).toFixed(2)} of list-equivalent work.` : "No seat prices are configured, so every figure here is list price, not what you paid."}`,
    chartLabel: "Spend against finished outcomes", chart: st.sessions.length ? { kind: "dual", a, b, labels: labels(f), aName: "Spend", bName: "Outcomes" } : null,
    facts: [{ k: "Spend", v: fmtUsd(st.receipt.total) }, { k: "Per outcome", v: o.per != null ? fmtUsd(o.per, { cents: true }) : "—" }, seat ? { k: "Return on money paid", v: `${(st.receipt.total / Math.max(1, seat.real)).toFixed(2)}×` } : { k: "Cache saved", v: fmtUsd(st.cache.savedUsd) }], railFacts: [1],
    gap: `Cost per outcome is not normalised for how hard the work was, or whether it mattered. A one-line commit, a throwaway query and a spec that changed the roadmap each count as one, so read this against the work mix rather than alone.${o.counted < 0.995 ? ` Non-git kinds come only from agents v0.2 and later — ${pct(o.counted)} of this period's sessions — so older rows count git alone.` : ""}`,
    cards: [{ id: "cost.tier" }, { id: "cost.teams" }, { id: "cost.receipt" }, { id: "cost.cache" }, ...(seat ? [{ id: "cost.seats" }] : []), { id: "cost.projects" }],
  };
}

export function mix(f: Facts): Screen {
  const { st } = f;
  const i = st.dollar.intent.filter((x) => x.key !== "unlabeled");
  const moving = st.topics.gaining.length + st.topics.fading.length;
  const all = perBucket(f, st.sessions, (s) => s.cost_usd), lab = perBucket(f, st.sessions, (s) => (s.intent ? s.cost_usd : 0));
  return {
    key: "mix", question: "What did the tokens buy?", crumb: `Work mix · ${within(f)}`, status: `${pct(f.share.work)} work`, tone: "neutral",
    verdict: i.length >= 2 ? `${i[0].name} and ${i[1].name.toLowerCase()} took ${pct(i[0].share + i[1].share)} of the spend${i[0].share > 0.4 ? ` — ${i[0].name.toLowerCase()} alone ${pct(i[0].share)}` : ""}.` : i.length ? `${i[0].name} took ${pct(i[0].share)} of the spend.` : "Nothing in this period has been labelled yet.",
    verdictSub: `${pct(f.share.labelled)} of spend carries an intent label. ${pct(f.share.work)} is work, ${pct(f.share.personal)} personal, ${pct(f.share.unattributed)} unattributed — personal is only recorded on positive evidence, never inferred from silence.`,
    chartLabel: "Labelled share of spend", chart: st.sessions.length ? { kind: "columns", values: all.map((v, j) => (v ? (lab[j] / v) * 100 : 0)), labels: labels(f), fmt: "pct" } : null,
    facts: [{ k: "Labelled", v: pct(f.share.labelled) }, { k: "Work related", v: pct(f.share.work) }, { k: "Topics moving", v: String(moving) }], railFacts: [0, 1],
    gap: "Topics and intent explain spend; they never rank people. Nothing here judges whether the work was worth doing.",
    cards: [{ id: "mix.intent" }, { id: "mix.topics" }, ...(f.ds.taxonomy?.dimensions ?? []).slice(0, 3).flatMap((d) => [{ id: `dim.${d.key}` }, { id: `dim.${d.key}.values` }]), { id: "mix.when" }, { id: "mix.records" }, { id: "mix.produced" }, { id: "mix.work" }, { id: "mix.autonomy" }, { id: "mix.delegation" }],
  };
}

export function thinking(f: Facts): Screen {
  const t = f.st.thinking;
  const base = { key: "thinking" as const, question: "What did the effort buy?", crumb: `Delivered thinking · ${within(f)}`, railFacts: [0],
    gap: "Token counts only, per invocation and per turn. How much a model reasons says nothing about whether the reasoning was right, and tools that do not report thinking are left unmeasured rather than counted as zero.",
    cards: [{ id: "think.regimes" }, { id: "think.drift" }, { id: "think.zero" }, { id: "think.turn" }, { id: "mix.autonomy" }] as CardRef[] };
  if (!t.coverage.measured || t.overall.p50 == null) return { ...base, status: "Not measured", tone: "neutral", verdict: "No delivered-thinking measurements in this period.", verdictSub: "Thinking is read from Claude Code and Codex session logs by agents on profile v2 or later. Older agents re-read their history within a day of updating.", chartLabel: "", chart: null, facts: [{ k: "Median / invocation", v: "—" }, { k: "Zero thinking", v: "—" }, { k: "Measured", v: "0" }] };
  const ch = t.drift && t.drift.earlier.p50 && t.drift.later.p50 != null ? t.drift.later.p50 / t.drift.earlier.p50 - 1 : null;
  const agree = t.drift_by.filter((x) => x.change != null);
  const sameWay = ch != null && agree.length ? agree.every((x) => Math.sign(x.change!) === Math.sign(ch)) : false;
  const [status, tone]: [string, Tone] = ch == null ? ["Measured", "neutral"] : Math.abs(ch) < 0.15 ? ["Steady", "good"] : [ch < 0 ? "Thinking less" : "Thinking more", "warn"];
  const vals = f.buckets.map(() => ({ s: 0, n: 0 }));
  for (const p of t.trend) { if (p.p50 == null) continue; const d = new Date(p.day + "T12:00:00"); let j = 0; while (j + 1 < f.buckets.length && f.buckets[j + 1].t <= d) j++; if (d >= f.buckets[0].t) { vals[j].s += p.p50; vals[j].n++; } }
  return {
    ...base, status, tone,
    verdict: `The median invocation thought for ${fmtNum(t.overall.p50)} tokens across ${fmtNum(t.overall.invocations)} invocations; ${pct(t.overall.zero_share ?? 0)} did no thinking at all.`,
    verdictSub: ch == null ? `${fmtNum(t.coverage.sessions_measured)} of ${fmtNum(t.coverage.sessions)} sessions carry a measurement.` : `From the first half of the period to the second, the median ${Math.abs(ch) < 0.05 ? "held" : `${ch < 0 ? "fell" : "rose"} ${Math.abs(Math.round(ch * 100))}%`}${agree.length ? sameWay ? ` — and it moved the same way under all ${agree.length} ways of counting` : " — but not every way of counting agrees, so read it as noise until it does" : ""}. The model name and the setting stayed the same; what they delivered may not have.`,
    chartLabel: "Median thinking tokens per invocation", chart: { kind: "columns", values: vals.map((v) => (v.n ? v.s / v.n : 0)), labels: labels(f), fmt: "tokens" },
    facts: [{ k: "Median / invocation", v: fmtNum(t.overall.p50) }, { k: "Zero thinking", v: pct(t.overall.zero_share ?? 0) }, { k: "Median / turn", v: fmtNum(t.overall.turn_p50 ?? 0) }],
  };
}

export function trust(f: Facts): Screen {
  const { st } = f;
  const full = st.kpis.coverage.full;
  const behind = st.agents.filter((a) => a.profile == null || (st.profileCurrent != null && a.profile < st.profileCurrent)).reduce((n, a) => n + a.people, 0);
  const all = perBucket(f, st.sessions, (s) => s.cost_usd), fl = perBucket(f, st.sessions, (s) => (s.semantic_coverage === "full" ? s.cost_usd : 0));
  return {
    key: "trust", question: "Can you trust these numbers?", crumb: `Coverage & trust · ${within(f)}`, status: full >= 0.8 ? "Well covered" : full >= 0.5 ? "Partly covered" : "Thin coverage", tone: full >= 0.8 ? "good" : "warn",
    verdict: `${pct(full)} of spend has full coverage — timing, cost and labels — and ${pct(st.kpis.coverage.metadata)} is metadata only. No prompt text is stored anywhere.`,
    verdictSub: `${fmtNum(st.privacy.sessionsTotal)} records, about ${Math.round(st.privacy.avgRecordBytes / 100) / 10} KB each. ${st.privacy.corrections} human corrections feed the classifier. ${behind ? `${peopleN(behind)} run an agent behind the newest analysis, so their newest fields are missing until it updates.` : "Every local row carries the newest fields."}`,
    chartLabel: "Share of spend with full coverage", chart: st.sessions.length ? { kind: "columns", values: all.map((v, j) => (v ? (fl[j] / v) * 100 : 0)), labels: labels(f), fmt: "pct" } : null,
    facts: [{ k: "Full coverage", v: pct(full) }, { k: "Prompts stored", v: "0" }, { k: "Corrections", v: fmtNum(st.privacy.corrections) }], railFacts: [0, 1],
    gap: "Coverage is a statement about what the taps can read, not about what people did with tools Metermark cannot see. The list of what nobody can see is shown verbatim below.",
    cards: [{ id: "trust.coverage" }, { id: "trust.privacy" }, { id: "trust.cannot" }, { id: "trust.agents" }, { id: "trust.reconcile" }, { id: "trust.org" }, { id: "trust.week" }],
  };
}

/** One person's week. `other` re-voices it for an admin looking at someone else, and drops the habits. */
export function you(f: Facts, me: MeFacts | null, other: boolean, basis: Basis): Screen {
  const who = other && me ? me.person.name.split(" ")[0] : "you";
  const Your = other ? "Their" : "Your";
  const base = { key: "you" as const, question: other ? "What their AI time bought" : "What your AI time bought", crumb: `${other && me ? me.person.name : "You"} · ${within(f)}`, railFacts: [0, 1],
    gap: "Habits are scored from the shape of a session — prompt order, scope, checks, re-tries — never from what anyone wrote.",
    cards: [{ id: "me.habits" }, { id: "me.change" }, { id: "me.produced" }, { id: "me.receipt" }, { id: "me.mix" }, { id: "me.stored" }, ...(basis === "plan" ? [{ id: "me.seat", span: 12 as const }] : []), { id: "me.records" }] as CardRef[] };
  if (!me || !me.sessions.length) return { ...base, status: "No sessions", tone: "neutral", verdict: other ? "No sessions from this person in the period." : "No sessions from you in this period.", verdictSub: "Sessions appear here within a sync of the agent running on the machine where the AI tools run.", chartLabel: "", chart: null, facts: [{ k: "Agent time", v: "—" }, { k: "Min / prompt", v: "—" }, { k: "Finished", v: "—" }] };
  const below = me.habits ? me.habits.filter((h) => (h.flaw ? h.me > h.med + 0.02 : h.me < h.med - 0.02)).length : 0;
  const d = me.prevMpp ? me.mpp / me.prevMpp - 1 : null;
  const [status, tone]: [string, Tone] = other ? [`${fmtNum(me.out)} finished`, "neutral"] : !me.habits ? ["Not scored yet", "neutral"] : below ? [`${below} to work on`, "neutral"] : ["On track", "good"];
  return {
    ...base, status, tone,
    verdict: `${fmtNum(me.prompts)} prompts bought ${fmtHrs(me.activeMs)} of agent work — ${me.mpp.toFixed(1)} minutes a prompt${d != null && Math.abs(d) >= 0.05 ? `, ${d > 0 ? "up" : "down"} from ${me.prevMpp.toFixed(1)}` : ""}.`,
    verdictSub: other
      ? `${cap(who)} ran ${me.sessions.length} sessions on ${me.tools.join(", ")}, finishing ${fmtNum(me.out)} things, ${fmtNum(me.out - me.commits - me.prs)} of them outside git. Habit scores are left out — they belong to the person.`
      : `${fmtNum(me.out)} finished things came out of it, ${fmtNum(me.out - me.commits - me.prs)} of them outside git, across ${me.sessions.length} sessions on ${me.tools.join(", ")}. ${me.habits ? below ? `${below} of the five habits ${below === 1 ? "sits" : "sit"} below your ${me.cohort}'s median.` : `All five habits sit at or above your ${me.cohort}'s median.` : "No session was scored for habits yet."}`,
    chartLabel: "Minutes of agent work per prompt", chart: me.mppSeries.some((v) => v > 0) ? { kind: "columns", values: me.mppSeries, labels: labels(f), fmt: "min" } : null,
    facts: [{ k: "Agent time", v: fmtHrs(me.activeMs) }, { k: "Min / prompt", v: me.mpp.toFixed(1) }, { k: "Finished", v: fmtNum(me.out) }],
    also: other ? undefined : [
      { k: `${Your} spend`, v: fmtUsd(me.spend), note: "list-equivalent, not billed to you" },
      { k: "Most time on", v: me.byIntent[0] ? intentName(me.byIntent[0].key === "unlabeled" ? null : me.byIntent[0].key) : "—", note: me.byIntent[0] ? `${pct(me.byIntent[0].share)} of agent time` : "" },
      { k: "Sessions", v: fmtNum(me.sessions.length), note: me.prev.length ? change(me.sessions.length, me.prev.length).text : "first period with data" },
    ],
  };
}

export function screenFor(key: AnswerKey, f: Facts, basis: Basis, me: MeFacts | null, other = false): Screen {
  switch (key) {
    case "adoption": return adoption(f);
    case "cost": return cost(f, basis);
    case "mix": return mix(f);
    case "thinking": return thinking(f);
    case "trust": return trust(f);
    case "you": return you(f, me, other, basis);
  }
}

export const ANSWERS: { key: AnswerKey; label: string }[] = [
  { key: "adoption", label: "Is adoption healthy?" },
  { key: "cost", label: "What did it cost?" },
  { key: "mix", label: "What did it buy?" },
  { key: "thinking", label: "What did the effort buy?" },
  { key: "trust", label: "Can you trust it?" },
  { key: "you", label: "Your week" },
];
