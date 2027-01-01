/**
 * The derived layer under the Ledger dashboard. `Stats` (lib/dashboard/stats.ts) already holds every
 * number the old dashboard drew; this adds the handful of figures the answer screens state in a
 * sentence — adoption bands, seat use, team rankings, one person's week — so a card or a verdict never
 * computes its own copy of a number another card also states. Pure functions over the Dataset.
 */
import type { Bucket, Stats } from "@/lib/dashboard/stats";
import type { Dataset, Person, SessionRecord } from "@/lib/dashboard/types";
import { intentColor, intentName, harnessName } from "@/lib/dashboard/taxonomy";
import { PRACTICE_KEYS, type Practice } from "@metermark/core/schema";
import { OUTCOME_KINDS, outcomeTotal } from "@metermark/core/outcomes";

export type Basis = "plan" | "api";
export type Tone = "good" | "warn" | "neutral";

const sum = <T,>(arr: T[], f: (x: T) => number): number => arr.reduce((a, x) => a + f(x), 0);
const lower = (e: string | null | undefined) => (e ?? "").toLowerCase();
const inRange = (s: SessionRecord, from: Date, to: Date): boolean => { const t = new Date(s.started_at).getTime(); return t >= from.getTime() && t <= to.getTime(); };
export const bucketIndex = (bs: Bucket[], iso: string): number => { const t = new Date(iso).getTime(); let i = 0; while (i + 1 < bs.length && bs[i + 1].t.getTime() <= t) i++; return i; };
/**
 * Every finished thing a session left behind, counted one way everywhere: commits and PRs from git, plus
 * the six non-git kinds agents on profile v3 count (@metermark/core/outcomes). A session from an older
 * agent has no non-git kinds yet, which is why `outcomes.counted` says how much of the period is covered.
 */
export const outcomesOf = (s: Pick<SessionRecord, "commits" | "prs"> & { outcomes?: SessionRecord["outcomes"] }): number => s.commits + s.prs + outcomeTotal(s.outcomes);
export const KINDS: { key: string; name: string; where: string; git: boolean }[] = [
  { key: "commits", name: "Commits", where: "git, in the repo the session ran in", git: true },
  { key: "prs", name: "Pull requests", where: "opened from a session", git: true },
  ...OUTCOME_KINDS.map((k) => ({ ...k, git: false })),
];
export const kindCount = (s: Pick<SessionRecord, "commits" | "prs" | "outcomes">, key: string): number => (key === "commits" ? s.commits : key === "prs" ? s.prs : (s.outcomes as Record<string, number> | undefined)?.[key] ?? 0);
/** Sessions whose agent counts non-git outcomes: transcript sources on profile v3 or later. OTel and org pollers never will. */
export const countsOutcomes = (s: Pick<SessionRecord, "source" | "profile_version">): boolean => s.source !== "claude-code-otel" && (s.profile_version ?? 0) >= 3;

/** Auth modes that bill per token even when the harness also sells seats. */
const METERED_AUTH = new Set(["api-key", "bedrock", "vertex", "foundry"]);

export interface SeatPlanUse { harness: string; plan: string; seats: number; perSeat: number; equiv: number; cost: number; use: number }
/**
 * Seat economics for the window. A session counts as seat work when its harness has a seat plan and it
 * did not authenticate with a metered key; its list-equivalent cost is then what the work *would* have
 * cost metered, never money paid. Seat cost is the monthly price pro-rated to the window.
 */
export interface SeatUse {
  monthly: number; cost: number; equiv: number; use: number; metered: number; real: number;
  /** share of the window's sessions that ran on a seat — what picks the default basis */
  share: number;
  plans: SeatPlanUse[];
  perSeat: Map<string, number>;
}

export interface Band { key: "daily" | "weekly" | "occasional" | "dormant"; name: string; people: Person[]; note: string }
export interface TeamRow { team: string; people: number; spend: number; commits: number; prs: number; out: number; per100: number | null; topIntent: string | null }
export interface HabitRow { key: keyof Practice; name: string; me: number; med: number; flaw: boolean }

export const HABIT_NAME: Record<keyof Practice, string> = {
  specified_upfront: "Said what you wanted up front",
  scoped_small: "Kept the ask small",
  used_tests: "Gave it a way to check the work",
  verified_result: "Checked the result",
  iterated_blind: "Iterated without new information",
};

export interface Facts {
  ds: Dataset; st: Stats;
  prev: SessionRecord[];
  buckets: Bucket[];
  seat: SeatUse | null;
  defaultBasis: Basis;
  personByEmail: Map<string, Person>;
  covered: number;
  active: Set<string>;
  prevActive: number;
  bands: Band[];
  teams: TeamRow[];
  outcomes: {
    commits: number; prs: number; pushes: number; files: number; added: number; removed: number;
    /** every kind, git and not */ total: number; prevTotal: number; git: number; nonGit: number;
    byKind: Record<string, number>; per: number | null; prevPer: number | null; perGit: number | null;
    /** share of the period's sessions whose agent counts non-git kinds */ counted: number;
  };
  activeMs: number; prompts: number;
  share: { labelled: number; work: number; personal: number; unattributed: number; unlabeledWork: number };
  /** the org's own name for the crumb, or the demo's */
  orgName: string;
}

export function computeFacts(ds: Dataset, st: Stats): Facts {
  const period = st.period;
  const cur = st.sessions;
  const all = ds.sessions;
  const prev = all.filter((s) => inRange(s, period.prevFrom, period.from) && new Date(s.started_at) < period.from);
  const personByEmail = new Map(ds.people.map((p) => [lower(p.email), p]));
  const buckets = st.intentOverTime.buckets;

  // ---- seats
  let seat: SeatUse | null = null;
  const plans = ds.seats?.plans.filter((p) => p.seats > 0 && p.per_seat_month > 0) ?? [];
  if (plans.length) {
    const byHarness = new Map(plans.map((p) => [p.harness, p]));
    const onSeat = (s: SessionRecord) => byHarness.has(s.harness) && !METERED_AUTH.has(s.auth_mode);
    const win = period.days / 30;
    const rows: SeatPlanUse[] = plans.map((p) => {
      const equiv = sum(cur.filter((s) => s.harness === p.harness && onSeat(s)), (s) => s.cost_usd);
      const cost = p.per_seat_month * p.seats * win;
      return { harness: p.harness, plan: p.plan, seats: p.seats, perSeat: p.per_seat_month, equiv, cost, use: cost ? equiv / cost : 0 };
    });
    const monthly = sum(plans, (p) => p.per_seat_month * p.seats);
    const cost = monthly * win;
    const equiv = sum(rows, (r) => r.equiv);
    const metered = sum(cur.filter((s) => METERED_AUTH.has(s.auth_mode)), (s) => s.cost_usd);
    seat = { monthly, cost, equiv, use: cost ? equiv / cost : 0, metered, real: cost + metered, share: cur.length ? cur.filter(onSeat).length / cur.length : 0, plans: rows, perSeat: new Map(plans.map((p) => [p.harness, p.per_seat_month])) };
  }

  // ---- people
  const active = new Set(cur.map((s) => lower(s.user_email)).filter(Boolean));
  const prevActive = new Set(prev.map((s) => lower(s.user_email)).filter(Boolean)).size;
  const roster = new Map<string, Person>(personByEmail);
  for (const s of cur) { const e = lower(s.user_email); if (e && !roster.has(e)) roster.set(e, { email: e, name: s.user_email ?? e, team: s.team ?? "—", role: "eng" }); }
  const covered = Math.max(ds.org.people, roster.size);
  // Days active, per person, against the window's working days: a band is a habit, not a count of sessions.
  const days = new Map<string, Set<string>>();
  for (const s of cur) { const e = lower(s.user_email); if (!e) continue; const d = days.get(e) ?? new Set<string>(); d.add(s.started_at.slice(0, 10)); days.set(e, d); }
  const workDays = Math.max(1, Math.round((period.days * 5) / 7));
  const weeks = Math.max(1, period.days / 7);
  const band = (e: string): Band["key"] => { const n = days.get(e)?.size ?? 0; return n === 0 ? "dormant" : n / workDays >= 0.6 ? "daily" : n / weeks >= 1 ? "weekly" : "occasional"; };
  const self = ds.viewer?.scope === "self";
  const members = self ? [...active].map((e) => roster.get(e)!).filter(Boolean) : [...roster.values()];
  const bandPeople = (k: Band["key"]) => members.filter((p) => band(lower(p.email)) === k);
  const teamNote = (ps: Person[]) => { const m = new Map<string, number>(); for (const p of ps) m.set(p.team, (m.get(p.team) ?? 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => `${t} ${n}`).join(", "); };
  const daily = bandPeople("daily"), weekly = bandPeople("weekly"), occasional = bandPeople("occasional"), dormant = self ? [] : bandPeople("dormant");
  const bands: Band[] = [
    { key: "daily", name: "Daily — it is how they work", people: daily, note: teamNote(daily) || "nobody yet" },
    { key: "weekly", name: "Weekly — reaching for it", people: weekly, note: "the band with the most to gain" },
    { key: "occasional", name: "Occasional — a few sessions", people: occasional, note: `under one active day a week` },
    { key: "dormant", name: "Dormant — covered, not using", people: dormant, note: st.adoption.dormantUsd ? `about $${Math.round(st.adoption.dormantUsd).toLocaleString("en-US")} / mo of seats` : "no sessions this period" },
  ];

  // ---- teams, ranked on git outcomes per $100 of list-equivalent work (metadata only)
  const byTeam = new Map<string, SessionRecord[]>();
  for (const s of cur) { const t = personByEmail.get(lower(s.user_email))?.team ?? s.team ?? null; if (!t) continue; const a = byTeam.get(t) ?? []; a.push(s); byTeam.set(t, a); }
  const teams: TeamRow[] = [...byTeam.entries()].map(([team, ss]) => {
    const spend = sum(ss, (s) => s.cost_usd), commits = sum(ss, (s) => s.commits), prs = sum(ss, (s) => s.prs), out = sum(ss, outcomesOf);
    const im = new Map<string, number>(); for (const s of ss) if (s.intent) im.set(s.intent, (im.get(s.intent) ?? 0) + s.cost_usd);
    return { team, people: new Set(ss.map((s) => lower(s.user_email))).size, spend, commits, prs, per100: spend > 0 ? out / (spend / 100) : null, out, topIntent: [...im.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null };
  }).sort((a, b) => (b.per100 ?? -1) - (a.per100 ?? -1));

  // ---- outcomes
  const commits = sum(cur, (s) => s.commits), prs = sum(cur, (s) => s.prs);
  const total = st.receipt.total, prevTotal = st.receipt.prevTotal;
  const prevOut = sum(prev, outcomesOf);
  const byKind = Object.fromEntries(KINDS.map((k) => [k.key, sum(cur, (s) => kindCount(s, k.key))]));
  const allOut = sum(cur, outcomesOf);
  const outcomes = {
    commits, prs, pushes: sum(cur, (s) => s.pushes), files: sum(cur, (s) => s.files_edited), added: sum(cur, (s) => s.lines_added), removed: sum(cur, (s) => s.lines_removed),
    total: allOut, prevTotal: prevOut, git: commits + prs, nonGit: allOut - commits - prs, byKind,
    per: allOut ? total / allOut : null, prevPer: prevOut ? prevTotal / prevOut : null, perGit: commits + prs ? total / (commits + prs) : null,
    counted: cur.length ? cur.filter(countsOutcomes).length / cur.length : 0,
  };

  const w = st.work.slices;
  const shareOf = (k: string) => w.find((x) => x.key === k)?.share ?? 0;
  return {
    ds, st, prev, buckets, seat, defaultBasis: seat && seat.share >= 0.5 ? "plan" : "api", personByEmail, covered, active, prevActive, bands, teams, outcomes,
    activeMs: st.kpis.human.activeMs, prompts: st.kpis.human.prompts,
    share: { labelled: st.work.labeledShare, work: shareOf("work"), personal: shareOf("personal"), unattributed: shareOf("unattributed"), unlabeledWork: shareOf("unlabeled") },
    orgName: ds.org.name,
  };
}

/** One person's window: what the "Your week" screen and a profile opened from People both read. */
export interface MeFacts {
  person: Person;
  sessions: SessionRecord[];
  prev: SessionRecord[];
  activeMs: number; prompts: number; mpp: number; prevMpp: number;
  commits: number; prs: number; pushes: number; files: number; added: number; spend: number;
  /** every kind, git and not, and each kind's count */ out: number; byKind: Record<string, number>;
  seatEquiv: number; seatPrice: number | null; seatPlan: string | null;
  mppSeries: number[];
  byIntent: { key: string; name: string; ms: number; share: number; prevShare: number; color: string }[];
  habits: HabitRow[] | null; habitSessions: number; cohort: "team" | "org";
  newTopics: string[];
  tools: string[];
  avgBytes: number;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export function computeMe(f: Facts, email: string): MeFacts | null {
  const e = lower(email);
  const { ds, st } = f;
  const person = f.personByEmail.get(e) ?? (ds.sessions.some((s) => lower(s.user_email) === e) ? { email: e, name: email, team: "—", role: "eng" as const } : null);
  if (!person) return null;
  const mine = (s: SessionRecord) => lower(s.user_email) === e;
  const sessions = ds.sessions.filter((s) => mine(s) && inRange(s, st.period.from, st.period.to));
  const prev = f.prev.filter(mine);
  const activeMs = sum(sessions, (s) => s.active_ms), prompts = sum(sessions, (s) => s.human_turns);
  const pActive = sum(prev, (s) => s.active_ms), pPrompts = sum(prev, (s) => s.human_turns);
  const mppVals = f.buckets.map(() => ({ ms: 0, p: 0 }));
  for (const s of sessions) { const i = bucketIndex(f.buckets, s.started_at); mppVals[i].ms += s.active_ms; mppVals[i].p += s.human_turns; }

  const tMs = new Map<string, number>(), pMs = new Map<string, number>();
  for (const s of sessions) tMs.set(s.intent ?? "unlabeled", (tMs.get(s.intent ?? "unlabeled") ?? 0) + s.active_ms);
  for (const s of prev) pMs.set(s.intent ?? "unlabeled", (pMs.get(s.intent ?? "unlabeled") ?? 0) + s.active_ms);
  const byIntent = [...tMs.entries()].filter(([, ms]) => ms > 0).map(([k, ms]) => ({ key: k, name: intentName(k === "unlabeled" ? null : k), ms, share: activeMs ? ms / activeMs : 0, prevShare: pActive ? (pMs.get(k) ?? 0) / pActive : 0, color: intentColor(k === "unlabeled" ? null : k) })).sort((a, b) => b.ms - a.ms);

  // Habits: this person's mean per practice against the median of their team's means (org when the team is under three people).
  const scored = sessions.filter((s) => s.practice);
  let habits: HabitRow[] | null = null;
  let cohort: "team" | "org" = "team";
  if (scored.length) {
    const byPerson = new Map<string, Practice[]>();
    for (const s of ds.sessions) { if (!s.practice || !inRange(s, st.period.from, st.period.to)) continue; const k = lower(s.user_email); if (!k) continue; const a = byPerson.get(k) ?? []; a.push(s.practice); byPerson.set(k, a); }
    let peers = [...byPerson.keys()].filter((k) => f.personByEmail.get(k)?.team === person.team);
    if (peers.length < 3) { peers = [...byPerson.keys()]; cohort = "org"; }
    habits = PRACTICE_KEYS.map((k) => ({
      key: k, name: HABIT_NAME[k], flaw: k === "iterated_blind",
      me: mean(scored.map((s) => s.practice![k])),
      med: median(peers.map((p) => mean(byPerson.get(p)!.map((x) => x[k])))),
    }));
  }

  const plan = f.ds.seats?.plans.find((p) => sessions.some((s) => s.harness === p.harness)) ?? null;
  const seatEquiv = plan ? sum(sessions.filter((s) => s.harness === plan.harness && !METERED_AUTH.has(s.auth_mode)), (s) => s.cost_usd) : 0;
  const prevTopics = new Set(prev.flatMap((s) => s.topics));
  const newTopics = [...new Set(sessions.flatMap((s) => s.topics))].filter((t) => !prevTopics.has(t)).slice(0, 4);
  return {
    person, sessions: [...sessions].sort((a, b) => (a.started_at < b.started_at ? 1 : -1)), prev,
    activeMs, prompts, mpp: prompts ? activeMs / 6e4 / prompts : 0, prevMpp: pPrompts ? pActive / 6e4 / pPrompts : 0,
    out: sum(sessions, outcomesOf), byKind: Object.fromEntries(KINDS.map((k) => [k.key, sum(sessions, (s) => kindCount(s, k.key))])),
    commits: sum(sessions, (s) => s.commits), prs: sum(sessions, (s) => s.prs), pushes: sum(sessions, (s) => s.pushes), files: sum(sessions, (s) => s.files_edited), added: sum(sessions, (s) => s.lines_added), spend: sum(sessions, (s) => s.cost_usd),
    seatEquiv, seatPrice: plan?.per_seat_month ?? null, seatPlan: plan ? `${plan.plan} · ${harnessName(plan.harness)}` : null,
    mppSeries: mppVals.map((v) => (v.p ? v.ms / 6e4 / v.p : 0)),
    byIntent, habits, habitSessions: scored.length, cohort, newTopics,
    tools: [...new Set(sessions.map((s) => harnessName(s.harness)))],
    avgBytes: sessions.length ? sum(sessions, (s) => JSON.stringify(s).length) / sessions.length : 0,
  };
}

/** Who "you" is: the signed-in account when it has rows; on the demo, the person with the most sessions. */
export function pickMe(f: Facts, email: string | null | undefined): string | null {
  const e = lower(email);
  if (e && f.ds.sessions.some((s) => lower(s.user_email) === e)) return e;
  if (f.ds.viewer?.scope === "self") return f.ds.viewer.email;
  if (!f.ds.demo) return e || null;
  const top = f.st.profiles[0];
  return top ? lower(top.person.email) : null;
}

/** Sessions that deserve a second look: never labelled, or labelled below 0.8 confidence. */
export const needsReview = (s: SessionRecord): boolean => !s.intent || (s.classifier_confidence != null && s.classifier_confidence < 0.8);

/** Values per bucket for any per-session measure. */
export function perBucket(f: Facts, ss: SessionRecord[], val: (s: SessionRecord) => number): number[] {
  const out = f.buckets.map(() => 0);
  for (const s of ss) out[bucketIndex(f.buckets, s.started_at)] += val(s);
  return out;
}
