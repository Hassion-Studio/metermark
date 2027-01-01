/**
 * Weekly recap numbers, computed from a `Dataset` (the same rows the dashboard reads) for one
 * UTC week. Pure functions: nothing here touches the database or the mailer.
 *
 *   computeOrgRecap(ds, week)             the org edition, for owners and admins
 *   computePersonalRecap(ds, email, week) one person's edition
 *
 * Framing follows the product: results per dollar and habits, never who spent most. People are
 * named only where the cohort is big enough (lib/query/benchmarks.ts MIN_N), and a person's own
 * recap compares them to the top quartile of their cohort without naming anyone.
 */
import { PRACTICE_KEYS, type Practice, type SessionRecord } from "@metermark/core/schema";
import type { Plan, Quota } from "@metermark/core/wire";
import { harnessName, intentName } from "@/lib/dashboard/taxonomy";
import type { Dataset } from "@/lib/dashboard/types";
import { benchSessions, cohorts, MIN_N, type BenchSession, type Cohort } from "@/lib/query/benchmarks";
import { dateRange, isoWeek } from "@/lib/email/format";
import type { HabitRow, LearnFrom, OrgRecap, PersonalRecap, RecapTotals, RecapWeek, SessionNote, ToolSlice, WorkSlice } from "./types";

const DAY = 86_400_000;
const lower = (s: string | null | undefined) => (s ?? "").trim().toLowerCase();
const sum = <T,>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
const outcomesOf = (s: SessionRecord) => (s.commits ?? 0) + (s.prs ?? 0);

/** The seven UTC days ending on `end` (inclusive), plus the seven before them. */
export function weekEnding(end: Date): RecapWeek & { prevFrom: Date } {
  const to = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate(), 23, 59, 59, 999));
  const from = new Date(to.getTime() - 7 * DAY + 1);
  const prevFrom = new Date(from.getTime() - 7 * DAY);
  return { from, to, prevFrom, key: isoWeek(to), label: dateRange(from, to) };
}

/** The most recent complete Monday–Sunday week before `now`. Recaps go out on Monday about the week that just ended. */
export function lastCompleteWeek(now: Date): RecapWeek & { prevFrom: Date } {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = today.getUTCDay(); // 0 = Sunday
  const daysSinceSunday = dow === 0 ? 7 : dow;
  const sunday = new Date(today.getTime() - daysSinceSunday * DAY);
  return weekEnding(sunday);
}

const inWindow = (s: SessionRecord, from: Date, to: Date) => {
  const t = new Date(s.started_at).getTime();
  return t >= from.getTime() && t <= to.getTime();
};

/** Sessions a recap counts: a person at a keyboard, not a cron. */
const human = (s: SessionRecord) => !s.automated;

function totals(cur: SessionRecord[], prev: SessionRecord[]): RecapTotals {
  const cost = sum(cur, (s) => s.cost_usd);
  const prevCost = sum(prev, (s) => s.cost_usd);
  const outcomes = sum(cur, outcomesOf);
  const prevOutcomes = sum(prev, outcomesOf);
  return {
    sessions: cur.length, prevSessions: prev.length,
    people: new Set(cur.map((s) => lower(s.user_email))).size, prevPeople: new Set(prev.map((s) => lower(s.user_email))).size,
    cost, prevCost, outcomes, prevOutcomes,
    costPerOutcome: outcomes ? cost / outcomes : null, prevCostPerOutcome: prevOutcomes ? prevCost / prevOutcomes : null,
    activeMs: sum(cur, (s) => s.active_ms), prevActiveMs: sum(prev, (s) => s.active_ms),
    turns: sum(cur, (s) => s.human_turns),
    daysActive: new Set(cur.map((s) => s.started_at.slice(0, 10))).size,
  };
}

function workSlices(cur: SessionRecord[], prev: SessionRecord[], limit = 5): WorkSlice[] {
  const labeled = cur.filter((s) => s.intent && s.work_relatedness !== "personal");
  const total = sum(labeled, (s) => s.cost_usd);
  const by = new Map<string, SessionRecord[]>();
  for (const s of labeled) (by.get(s.intent!) ?? by.set(s.intent!, []).get(s.intent!)!).push(s);
  const prevBy = new Map<string, number>();
  for (const s of prev) if (s.intent) prevBy.set(s.intent, (prevBy.get(s.intent) ?? 0) + 1);
  return [...by.entries()]
    .map(([label, ss]) => ({ label, name: intentName(label), sessions: ss.length, cost: sum(ss, (s) => s.cost_usd), share: total ? sum(ss, (s) => s.cost_usd) / total : 0, prevSessions: prevBy.get(label) ?? 0 }))
    .sort((a, b) => b.sessions - a.sessions || b.cost - a.cost)
    .slice(0, limit);
}

function toolSlices(cur: SessionRecord[]): ToolSlice[] {
  const by = new Map<string, SessionRecord[]>();
  for (const s of cur) (by.get(s.harness) ?? by.set(s.harness, []).get(s.harness)!).push(s);
  return [...by.entries()].map(([harness, ss]) => ({ harness, name: harnessName(harness), sessions: ss.length, cost: sum(ss, (s) => s.cost_usd) })).sort((a, b) => b.sessions - a.sessions);
}

function note(s: SessionRecord): SessionNote {
  return { label: s.label, intent: s.intent, cost: s.cost_usd, outcomes: outcomesOf(s), turns: s.human_turns, startedAt: s.started_at, harness: s.harness };
}

function practiceAverage(ss: SessionRecord[]): { scores: Record<keyof Practice, number> | null; n: number } {
  const scored = ss.filter((s) => s.practice);
  if (!scored.length) return { scores: null, n: 0 };
  const scores = Object.fromEntries(PRACTICE_KEYS.map((k) => [k, sum(scored, (s) => s.practice![k] ?? 0) / scored.length])) as Record<keyof Practice, number>;
  return { scores, n: scored.length };
}

function largestCohort(cs: Cohort[]): Cohort | null {
  const enough = cs.filter((c) => c.enough && c.top && c.rest);
  if (!enough.length) return null;
  return enough.sort((a, b) => b.n - a.n)[0];
}

/** The habit where `you` trails `top` the most (for `iterated_blind`, exceeds it the most). */
function widestGap(you: Record<keyof Practice, number>, top: Record<string, number> | null): { key: keyof Practice; you: number; top: number | null } | null {
  let best: { key: keyof Practice; you: number; top: number | null; gap: number } | null = null;
  for (const k of PRACTICE_KEYS) {
    const mine = you[k];
    const t = top?.[k] ?? null;
    const gap = t == null ? (k === "iterated_blind" ? mine : 1 - mine) : k === "iterated_blind" ? mine - t : t - mine;
    if (!best || gap > best.gap) best = { key: k, you: mine, top: t, gap };
  }
  return best && best.gap > 0.02 ? { key: best.key, you: best.you, top: best.top } : null;
}

// ---------- org ----------

export function computeOrgRecap(ds: Dataset, week: RecapWeek & { prevFrom: Date }, extra: { plan: Plan; quota: Quota | null; kind?: "personal" | "company" }): OrgRecap {
  const all = ds.sessions.filter(human);
  const cur = all.filter((s) => inWindow(s, week.from, week.to));
  const prev = all.filter((s) => inWindow(s, week.prevFrom, new Date(week.from.getTime() - 1)));
  const names = new Map(ds.people.map((p) => [lower(p.email), p.name]));
  const nameOf = (email: string) => names.get(lower(email)) || email;

  const teamOf = (email: string) => ds.people.find((p) => lower(p.email) === lower(email))?.team ?? null;
  const bench = benchSessions(cur, teamOf);
  const cs = cohorts(bench);
  const big = largestCohort(cs);

  const cohort = big && big.top && big.rest && big.differential
    ? {
      intent: big.intent, name: intentName(big.intent), n: big.n,
      costRatio: big.differential.cost_per_outcome_ratio, turnsRatio: big.differential.turns_per_outcome_ratio,
      biggestGap: (big.differential.biggest_gap as keyof Practice | null) ?? null,
      gap: big.differential.biggest_gap && big.differential.practice ? big.differential.practice[big.differential.biggest_gap] : null,
      top: big.top.practice, rest: big.rest.practice,
    }
    : null;

  // Learn from: within the big cohort, people ranked on outcomes per $100 with at least 3 sessions, top 3.
  const learnFrom: LearnFrom[] = [];
  if (big) {
    const byEmail = new Map<string, BenchSession[]>();
    for (const s of bench.filter((b) => b.intent === big.intent)) (byEmail.get(s.email) ?? byEmail.set(s.email, []).get(s.email)!).push(s);
    for (const [email, ss] of byEmail) {
      if (ss.length < 3) continue;
      const cost = sum(ss, (s) => s.cost);
      const outcomes = sum(ss, (s) => s.outcomes);
      if (!(cost > 0) || outcomes === 0) continue;
      const scored = ss.filter((s) => s.practice);
      let standout: keyof Practice | null = null;
      let standoutScore: number | null = null;
      if (scored.length && big.rest?.practice) {
        let bestGap = 0;
        for (const k of PRACTICE_KEYS) {
          const mine = sum(scored, (s) => s.practice![k] ?? 0) / scored.length;
          const rest = big.rest.practice[k] ?? 0;
          const gap = k === "iterated_blind" ? rest - mine : mine - rest;
          if (gap > bestGap) { bestGap = gap; standout = k; standoutScore = mine; }
        }
      }
      learnFrom.push({ email, name: nameOf(email), outcomesPer100: (outcomes / cost) * 100, sessions: ss.length, standout, standoutScore });
    }
    learnFrom.sort((a, b) => b.outcomesPer100 - a.outcomesPer100).splice(3);
  }

  const curPeople = new Set(cur.map((s) => lower(s.user_email)).filter(Boolean));
  const twoWeeksBefore = all.filter((s) => inWindow(s, new Date(week.from.getTime() - 14 * DAY), new Date(week.from.getTime() - 1)));
  const before = new Set(twoWeeksBefore.map((s) => lower(s.user_email)).filter(Boolean));
  const everBefore = new Set(all.filter((s) => new Date(s.started_at) < week.from).map((s) => lower(s.user_email)).filter(Boolean));
  const quiet = [...before].filter((e) => !curPeople.has(e)).map((email) => ({ email, name: nameOf(email) })).sort((a, b) => a.name.localeCompare(b.name));
  const newPeople = [...curPeople].filter((e) => !everBefore.has(e)).map((email) => ({ email, name: nameOf(email) })).sort((a, b) => a.name.localeCompare(b.name));

  return {
    week: { from: week.from, to: week.to, key: week.key, label: week.label },
    org: { name: ds.org.name, plan: extra.plan, kind: extra.kind ?? "company" },
    totals: totals(cur, prev),
    work: workSlices(cur, prev),
    tools: toolSlices(cur),
    cohort,
    learnFrom,
    quiet,
    newPeople,
    coverage: { syncing: curPeople.size, known: Math.max(ds.org.people, curPeople.size) },
    unlabeled: cur.filter((s) => !s.intent).length,
    quota: extra.quota,
  };
}

// ---------- personal ----------

export function computePersonalRecap(ds: Dataset, person: { email: string; name: string | null }, week: RecapWeek & { prevFrom: Date }, org: { name: string; kind: "personal" | "company" }): PersonalRecap {
  const me = lower(person.email);
  const all = ds.sessions.filter(human);
  const mineAll = all.filter((s) => lower(s.user_email) === me);
  const cur = mineAll.filter((s) => inWindow(s, week.from, week.to));
  const prev = mineAll.filter((s) => inWindow(s, week.prevFrom, new Date(week.from.getTime() - 1)));

  // Habits: my average this week, against the top quartile of my biggest cohort across the whole org's week.
  const orgCur = all.filter((s) => inWindow(s, week.from, week.to));
  const teamOf = (email: string) => ds.people.find((p) => lower(p.email) === lower(email))?.team ?? null;
  const cs = cohorts(benchSessions(orgCur, teamOf));
  const myIntents = new Map<string, number>();
  for (const s of cur) if (s.intent) myIntents.set(s.intent, (myIntents.get(s.intent) ?? 0) + 1);
  const myTopIntent = [...myIntents.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const cohort = myTopIntent ? cs.find((c) => c.intent === myTopIntent) ?? null : null;
  const compared = Boolean(cohort && cohort.enough && cohort.top?.practice && cohort.n >= MIN_N);
  const topPractice = compared ? cohort!.top!.practice : null;

  const { scores, n: scored } = practiceAverage(cur);
  const habits = scores
    ? {
      rows: PRACTICE_KEYS.map((k): HabitRow => ({ key: k, you: scores[k], top: topPractice?.[k] ?? null })),
      scored, cohortIntent: myTopIntent, cohortName: myTopIntent ? intentName(myTopIntent) : null, compared,
    }
    : null;
  const focus = scores ? widestGap(scores, topPractice) : null;

  const withOutcome = cur.filter((s) => outcomesOf(s) > 0 && s.cost_usd > 0);
  const best = withOutcome.length ? note([...withOutcome].sort((a, b) => outcomesOf(b) / b.cost_usd - outcomesOf(a) / a.cost_usd)[0]) : null;
  const noOutcome = cur.filter((s) => outcomesOf(s) === 0 && s.cost_usd >= 5 && s.human_turns >= 6 && (s.intent === "build-feature" || s.intent === "fix-bug" || s.intent === "refactor"));
  const slip = noOutcome.length ? note([...noOutcome].sort((a, b) => b.cost_usd - a.cost_usd)[0]) : null;

  const read = sum(cur, (s) => s.cache_read_tokens);
  const fresh = sum(cur, (s) => s.input_tokens);
  const write = sum(cur, (s) => s.cache_write_tokens);
  const hitRatio = read + fresh + write ? read / (read + fresh + write) : null;

  return {
    week: { from: week.from, to: week.to, key: week.key, label: week.label },
    person,
    org,
    totals: totals(cur, prev),
    work: workSlices(cur, prev),
    tools: toolSlices(cur),
    habits,
    focus,
    best,
    slip,
    cache: { hitRatio, savedUsd: 0 },
  };
}
