/**
 * Benchmarks over an org dataset: what the best are doing, per cohort, as a differential.
 * A port of the agent's src/server/benchmarks.ts onto the server `Dataset`, so the API and the
 * MCP tool answer with the same arithmetic the laptop does.
 *
 * "Best" only means something inside a cohort. Across every session, "used tests" looks like the
 * strongest habit there is — because research sessions have no commits and no tests, and they
 * sink the bottom quartile. Cohort by intent first, then compare.
 *
 * Within a cohort, sessions are ranked on outcomes per dollar (commits + PRs per $100, ties to
 * fewer turns); the top quartile is "the best". The differential is every measurable thing the
 * top quartile does differently: $/outcome, turns/outcome, the practice rubric, premium-model
 * share, cache share, subagent share. Labels and numbers only — nothing here needs content.
 *
 * Guards: a cohort needs MIN_N sessions or it reads "not enough" and names nobody; per-person
 * cells the same. Commits are the outcome signal we have, not the outcome — every number is
 * paired with the practice that got it.
 */
import { PRACTICE_KEYS, type Practice, type SessionRecord } from "@metermark/core/schema";
import { tierOf } from "@/lib/dashboard/pricing";

export const MIN_N = 8;

export interface BenchSession {
  session_id: string; email: string; intent: string; cost: number; turns: number; outcomes: number; active_ms: number;
  premium: number; cache_share: number | null; subagent_share: number; practice: Practice | null;
  label: string | null; started_at: string; harness: string; project: string | null; team: string | null;
}

export interface Metrics {
  n: number; cost: number; outcomes: number; turns: number;
  cost_per_outcome: number | null; turns_per_outcome: number | null; outcomes_per_100: number | null;
  premium_share: number | null; cache_share: number | null; subagent_share: number | null;
  practice: Record<string, number> | null; practice_n: number;
}

export interface Differential {
  /** rest ÷ top: > 1 means the rest of the cohort pays more per outcome than the best. */
  cost_per_outcome_ratio: number | null;
  turns_per_outcome_ratio: number | null;
  /** top − rest per habit (rest − top for `iterated_blind`, the inverse habit); positive = the best do more of it. */
  practice: Record<string, number> | null;
  /** The habit with the widest gap — "the thing the rest are missing". */
  biggest_gap: string | null;
}

export interface Cohort {
  intent: string; n: number; enough: boolean;
  all: Metrics; top: Metrics | null; rest: Metrics | null; differential: Differential | null; top_ids: string[];
}

export interface PersonCohort {
  email: string; intent: string; n: number; enough: boolean; mine: Metrics; top: Metrics | null;
  delta: { cost_per_outcome: number | null; turns_per_outcome: number | null; practice: Record<string, number> | null };
}

export interface Slip { session_id: string; started_at: string; intent: string; label: string | null; cost: number; turns: number; outcomes: number; score: number }

export interface Benchmarks {
  min_n: number;
  sessions: number;
  filters: { team: string | null; intent: string | null; email: string | null };
  cohorts: Cohort[];
  people: PersonCohort[];
  person: { email: string; cohorts: PersonCohort[]; slips: Record<string, Slip[]> } | null;
}

const round = (n: number | null, p = 4): number | null => (n == null ? null : Math.round(n * 10 ** p) / 10 ** p);

/** Sessions a benchmark can learn from: a person at a keyboard, labeled, priced. */
export function benchSessions(sessions: SessionRecord[], teamOf: (email: string) => string | null): BenchSession[] {
  const out: BenchSession[] = [];
  for (const s of sessions) {
    if (s.automated || !s.intent || !(s.cost_usd > 0) || !(s.human_turns > 0)) continue;
    const email = (s.user_email ?? "unknown").toLowerCase();
    const premium = Object.entries(s.models).filter(([m]) => tierOf(m) === "frontier").reduce((a, [, u]) => a + (u.cost_usd ?? 0), 0);
    const ctx = s.input_tokens + s.cache_read_tokens;
    out.push({
      session_id: s.session_id, email, intent: s.intent, cost: s.cost_usd, turns: s.human_turns, outcomes: s.commits + s.prs, active_ms: s.active_ms,
      premium, cache_share: ctx > 0 ? s.cache_read_tokens / ctx : null, subagent_share: s.cost_usd > 0 ? (s.subagent_cost_usd ?? 0) / s.cost_usd : 0,
      practice: s.practice, label: s.label, started_at: s.started_at, harness: s.harness, project: s.project, team: teamOf(email),
    });
  }
  return out;
}

function metrics(g: BenchSession[]): Metrics {
  const cost = g.reduce((a, s) => a + s.cost, 0);
  const outcomes = g.reduce((a, s) => a + s.outcomes, 0);
  const turns = g.reduce((a, s) => a + s.turns, 0);
  const premium = g.reduce((a, s) => a + s.premium, 0);
  const withCache = g.filter((s) => s.cache_share != null);
  const scored = g.filter((s) => s.practice);
  const practice = scored.length
    ? Object.fromEntries(PRACTICE_KEYS.map((k) => [k, round(scored.reduce((a, s) => a + (s.practice![k] ?? 0), 0) / scored.length)!]))
    : null;
  return {
    n: g.length, cost: round(cost, 2)!, outcomes, turns,
    cost_per_outcome: outcomes ? round(cost / outcomes, 2) : null,
    turns_per_outcome: outcomes ? round(turns / outcomes, 2) : null,
    outcomes_per_100: cost > 0 ? round((outcomes / cost) * 100, 2) : null,
    premium_share: cost > 0 ? round(premium / cost) : null,
    cache_share: withCache.length ? round(withCache.reduce((a, s) => a + s.cache_share!, 0) / withCache.length) : null,
    subagent_share: cost > 0 ? round(g.reduce((a, s) => a + s.subagent_share * s.cost, 0) / cost) : null,
    practice, practice_n: scored.length,
  };
}

/** Rank: outcomes per dollar, then fewer turns per outcome, then cheaper. Sessions with no outcome rank last. */
const rank = (a: BenchSession, b: BenchSession): number => {
  const ea = a.cost > 0 ? a.outcomes / a.cost : 0;
  const eb = b.cost > 0 ? b.outcomes / b.cost : 0;
  if (eb !== ea) return eb - ea;
  if (a.outcomes && b.outcomes) return a.turns / a.outcomes - b.turns / b.outcomes;
  return a.cost - b.cost;
};

function differential(top: Metrics, rest: Metrics): Differential {
  const practice = top.practice && rest.practice
    ? Object.fromEntries(PRACTICE_KEYS.map((k) => [k, round(k === "iterated_blind" ? rest.practice![k] - top.practice![k] : top.practice![k] - rest.practice![k])!]))
    : null;
  let biggest: string | null = null;
  if (practice) for (const [k, v] of Object.entries(practice)) if (biggest == null || v > practice[biggest]) biggest = k;
  return {
    cost_per_outcome_ratio: rest.cost_per_outcome != null && top.cost_per_outcome ? round(rest.cost_per_outcome / top.cost_per_outcome, 2) : null,
    turns_per_outcome_ratio: rest.turns_per_outcome != null && top.turns_per_outcome ? round(rest.turns_per_outcome / top.turns_per_outcome, 2) : null,
    practice,
    biggest_gap: biggest,
  };
}

export function cohorts(sessions: BenchSession[]): Cohort[] {
  const by = new Map<string, BenchSession[]>();
  for (const s of sessions) (by.get(s.intent) ?? by.set(s.intent, []).get(s.intent)!).push(s);
  const out: Cohort[] = [];
  for (const [intent, g] of by) {
    const sorted = [...g].sort(rank);
    const enough = g.length >= MIN_N;
    const q = Math.max(1, Math.floor(sorted.length / 4));
    const top = sorted.slice(0, q);
    const rest = sorted.slice(q);
    const topM = enough ? metrics(top) : null;
    const restM = enough && rest.length ? metrics(rest) : null;
    out.push({ intent, n: g.length, enough, all: metrics(g), top: topM, rest: restM, differential: topM && restM ? differential(topM, restM) : null, top_ids: enough ? top.map((s) => s.session_id) : [] });
  }
  return out.sort((a, b) => b.n - a.n);
}

/** Each person against the top quartile of each cohort they have sessions in. Ratios > 1 on cost/turns mean "more than the best". */
export function people(sessions: BenchSession[], cs: Cohort[]): PersonCohort[] {
  const out: PersonCohort[] = [];
  const by = new Map<string, BenchSession[]>();
  for (const s of sessions) { const k = `${s.email}\t${s.intent}`; (by.get(k) ?? by.set(k, []).get(k)!).push(s); }
  for (const [k, g] of by) {
    const [email, intent] = k.split("\t");
    const c = cs.find((x) => x.intent === intent)!;
    const mine = metrics(g);
    const top = c.top;
    out.push({
      email, intent, n: g.length, enough: g.length >= MIN_N && c.enough, mine, top,
      delta: {
        cost_per_outcome: mine.cost_per_outcome != null && top?.cost_per_outcome ? round(mine.cost_per_outcome / top.cost_per_outcome, 2) : null,
        turns_per_outcome: mine.turns_per_outcome != null && top?.turns_per_outcome ? round(mine.turns_per_outcome / top.turns_per_outcome, 2) : null,
        practice: mine.practice && top?.practice ? Object.fromEntries(PRACTICE_KEYS.map((k) => [k, round(mine.practice![k] - top.practice![k])!])) : null,
      },
    });
  }
  return out.sort((a, b) => b.n - a.n);
}

/** The sessions where a person's habit slipped most — the ones to look at. */
export function worstSessions(sessions: BenchSession[], email: string, key: keyof Practice, limit = 5): Slip[] {
  return sessions.filter((s) => s.email === email && s.practice)
    .sort((a, b) => (key === "iterated_blind" ? b.practice![key] - a.practice![key] : a.practice![key] - b.practice![key]))
    .slice(0, limit)
    .map((s) => ({ session_id: s.session_id, started_at: s.started_at, intent: s.intent, label: s.label, cost: round(s.cost, 2)!, turns: s.turns, outcomes: s.outcomes, score: s.practice![key] }));
}

export interface BenchmarkOptions { team?: string | null; intent?: string | null; email?: string | null; teamOf: (email: string) => string | null }

export function benchmarksOf(all: SessionRecord[], opts: BenchmarkOptions): Benchmarks {
  const team = opts.team?.trim().toLowerCase() || null;
  const intent = opts.intent?.trim() || null;
  const email = opts.email?.trim().toLowerCase() || null;
  let sessions = benchSessions(all, opts.teamOf);
  if (team) sessions = sessions.filter((s) => (s.team ?? "").toLowerCase() === team);
  if (intent) sessions = sessions.filter((s) => s.intent === intent);
  const cs = cohorts(sessions);
  const ps = people(sessions, cs);
  // Nobody is named below the minimum group size: person rows only for cohorts that are big enough.
  const named = ps.filter((p) => p.enough);
  const person = email
    ? { email, cohorts: ps.filter((p) => p.email === email), slips: Object.fromEntries(PRACTICE_KEYS.map((k) => [k, worstSessions(sessions, email, k)])) }
    : null;
  return { min_n: MIN_N, sessions: sessions.length, filters: { team, intent, email }, cohorts: cs, people: named, person };
}
