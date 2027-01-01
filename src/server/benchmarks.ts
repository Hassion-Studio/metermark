/**
 * Benchmarks: what the best are doing, per cohort, as a differential.
 *
 * "Best" only means something inside a cohort. Across every session, "used tests" looks like the
 * strongest habit there is — because research sessions have no commits and no tests, and they sink
 * the bottom quartile. Cohort by intent first, then compare, or you teach the wrong thing.
 *
 * Within a cohort, sessions are ranked on outcomes per dollar (commits + PRs per $100, ties to
 * fewer turns); the top quartile is "the best". The differential is every measurable thing the top
 * quartile does differently: $/outcome, turns/outcome, the practice rubric, premium-model share,
 * cache share, subagent share. All labels and numbers — nothing here needs content, so it can be
 * shown org-wide and written up centrally.
 *
 * Guards: a cohort needs MIN_N sessions or it reads "not enough"; per-person cells the same.
 * People see themselves against their cohort; the team view shows the team. Commits are the
 * outcome signal we have, not the outcome — every number is paired with the practice that got it.
 */
import type { Database } from "bun:sqlite";
import { PRACTICE_KEYS } from "../schema.ts";
import { isPremium } from "./team.ts";

export const MIN_N = 8;
export const CODING_INTENTS = ["build-feature", "fix-bug", "infra-devops", "test-qa", "refactor"];

export interface S { session_id: string; email: string; intent: string; cost: number; turns: number; outcomes: number; active_ms: number; premium: number; cache_share: number | null; subagent_share: number; practice: Record<string, number> | null; label: string | null; started_at: string; harness: string; project: string | null }

export interface Metrics { n: number; cost: number; outcomes: number; turns: number; cost_per_outcome: number | null; turns_per_outcome: number | null; outcomes_per_100: number | null; premium_share: number | null; cache_share: number | null; subagent_share: number | null; practice: Record<string, number> | null; practice_n: number }

function metrics(g: S[]): Metrics {
  const cost = g.reduce((a, s) => a + s.cost, 0), outcomes = g.reduce((a, s) => a + s.outcomes, 0), turns = g.reduce((a, s) => a + s.turns, 0);
  const premium = g.reduce((a, s) => a + s.premium, 0);
  const withCache = g.filter((s) => s.cache_share != null);
  const scored = g.filter((s) => s.practice);
  const practice = scored.length ? Object.fromEntries(PRACTICE_KEYS.map((k) => [k, scored.reduce((a, s) => a + (s.practice![k] ?? 0), 0) / scored.length])) : null;
  return { n: g.length, cost, outcomes, turns,
    cost_per_outcome: outcomes ? cost / outcomes : null, turns_per_outcome: outcomes ? turns / outcomes : null, outcomes_per_100: cost > 0 ? (outcomes / cost) * 100 : null,
    premium_share: cost > 0 ? premium / cost : null,
    cache_share: withCache.length ? withCache.reduce((a, s) => a + s.cache_share!, 0) / withCache.length : null,
    subagent_share: cost > 0 ? g.reduce((a, s) => a + s.subagent_share * s.cost, 0) / cost : null,
    practice, practice_n: scored.length };
}

/** Rank: outcomes per dollar, then fewer turns per outcome, then cheaper. Sessions with no outcome rank last. */
const rank = (a: S, b: S) => {
  const ea = a.cost > 0 ? a.outcomes / a.cost : 0, eb = b.cost > 0 ? b.outcomes / b.cost : 0;
  if (eb !== ea) return eb - ea;
  if (a.outcomes && b.outcomes) return a.turns / a.outcomes - b.turns / b.outcomes;
  return a.cost - b.cost;
};

export function loadSessions(db: Database, opts: { from?: string | null; to?: string | null }): S[] {
  const parts = ["automated = 0", "intent IS NOT NULL", "cost_usd > 0", "human_turns > 0"]; const params: string[] = [];
  if (opts.from) { parts.push("started_at >= ?"); params.push(opts.from); }
  if (opts.to) { parts.push("started_at < ?"); params.push(opts.to); }
  const rows = db.query(`SELECT session_id, COALESCE(user_email,'unknown') email, intent, cost_usd cost, human_turns turns, commits + prs outcomes, active_ms, subagent_cost_usd, input_tokens, cache_read_tokens, models_json, practice_json, label, started_at, harness, project
    FROM sessions WHERE ${parts.join(" AND ")}`).all(...(params as never[])) as any[];
  return rows.map((r) => {
    const models = JSON.parse(r.models_json || "{}") as Record<string, { cost_usd: number }>;
    const premium = Object.entries(models).filter(([m]) => isPremium(m)).reduce((a, [, u]) => a + (u.cost_usd ?? 0), 0);
    const ctx = r.input_tokens + r.cache_read_tokens;
    return { session_id: r.session_id, email: r.email, intent: r.intent, cost: r.cost, turns: r.turns, outcomes: r.outcomes, active_ms: r.active_ms, premium,
      cache_share: ctx > 0 ? r.cache_read_tokens / ctx : null, subagent_share: r.cost > 0 ? (r.subagent_cost_usd ?? 0) / r.cost : 0,
      practice: r.practice_json ? JSON.parse(r.practice_json) : null, label: r.label, started_at: r.started_at, harness: r.harness, project: r.project };
  });
}

export interface Cohort { intent: string; n: number; enough: boolean; top: Metrics | null; rest: Metrics | null; all: Metrics; top_ids: string[] }

export function cohorts(sessions: S[]): Cohort[] {
  const by = new Map<string, S[]>();
  for (const s of sessions) (by.get(s.intent) ?? by.set(s.intent, []).get(s.intent)!).push(s);
  const out: Cohort[] = [];
  for (const [intent, g] of by) {
    const sorted = [...g].sort(rank);
    const enough = g.length >= MIN_N;
    const q = Math.max(1, Math.floor(sorted.length / 4));
    const top = sorted.slice(0, q), rest = sorted.slice(q);
    out.push({ intent, n: g.length, enough, all: metrics(g), top: enough ? metrics(top) : null, rest: enough ? metrics(rest) : null, top_ids: enough ? top.map((s) => s.session_id) : [] });
  }
  return out.sort((a, b) => b.n - a.n);
}

export interface PersonCohort { email: string; intent: string; n: number; enough: boolean; mine: Metrics; top: Metrics | null; delta: { cost_per_outcome: number | null; turns_per_outcome: number | null; practice: Record<string, number> | null } }

/** Each person against the top quartile of each cohort they have sessions in. Ratios > 1 on cost/turns mean "more than the best". */
export function people(sessions: S[], cs: Cohort[]): PersonCohort[] {
  const out: PersonCohort[] = [];
  const by = new Map<string, S[]>();
  for (const s of sessions) { const k = `${s.email}\t${s.intent}`; (by.get(k) ?? by.set(k, []).get(k)!).push(s); }
  for (const [k, g] of by) {
    const [email, intent] = k.split("\t");
    const c = cs.find((x) => x.intent === intent)!;
    const mine = metrics(g);
    const top = c.top;
    const delta = {
      cost_per_outcome: mine.cost_per_outcome != null && top?.cost_per_outcome ? mine.cost_per_outcome / top.cost_per_outcome : null,
      turns_per_outcome: mine.turns_per_outcome != null && top?.turns_per_outcome ? mine.turns_per_outcome / top.turns_per_outcome : null,
      practice: mine.practice && top?.practice ? Object.fromEntries(PRACTICE_KEYS.map((k) => [k, mine.practice![k] - top.practice![k]])) : null,
    };
    out.push({ email, intent, n: g.length, enough: g.length >= MIN_N && c.enough, mine, top, delta });
  }
  return out.sort((a, b) => b.n - a.n);
}

/** The sessions where a person's habit slipped most — the ones to look at. */
export function worstSessions(sessions: S[], email: string, key: string, limit = 5) {
  return sessions.filter((s) => s.email === email && s.practice)
    .sort((a, b) => key === "iterated_blind" ? b.practice![key] - a.practice![key] : a.practice![key] - b.practice![key])
    .slice(0, limit).map((s) => ({ session_id: s.session_id, started_at: s.started_at, intent: s.intent, label: s.label, cost: s.cost, turns: s.turns, outcomes: s.outcomes, score: s.practice![key] }));
}

export interface Exemplar { session_id: string; intent: string; email: string; label: string | null; started_at: string; harness: string; project: string | null; cost: number; turns: number; outcomes: number; practice: Record<string, number> | null; trace_stored: boolean }

/**
 * Exemplar sessions: the top of each cohort, restricted to sessions a person could actually learn
 * from — a real outcome, enough prompts to show practice, and practice scored. These are the
 * "here is how Alice opens a fix-bug" sessions. Their content, if any, lives only in the
 * customer-plane trace store; this endpoint says whether it is there, never what it says.
 */
export function exemplars(db: Database, opts: { from?: string | null; to?: string | null; limit?: number; hasTrace?: (id: string) => boolean }): { intent: string; n: number; exemplars: Exemplar[] }[] {
  const sessions = loadSessions(db, opts);
  const cs = cohorts(sessions);
  const byId = new Map(sessions.map((s) => [s.session_id, s]));
  const limit = opts.limit ?? 3;
  return cs.filter((c) => c.enough).map((c) => ({
    intent: c.intent, n: c.n,
    exemplars: c.top_ids.map((id) => byId.get(id)!).filter((s) => s.outcomes >= 1 && s.turns >= 3 && s.practice).slice(0, limit)
      .map((s) => ({ session_id: s.session_id, intent: s.intent, email: s.email, label: s.label, started_at: s.started_at, harness: s.harness, project: s.project, cost: s.cost, turns: s.turns, outcomes: s.outcomes, practice: s.practice, trace_stored: opts.hasTrace ? opts.hasTrace(s.session_id) : false })),
  })).filter((c) => c.exemplars.length);
}

export function benchmarks(db: Database, opts: { from?: string | null; to?: string | null; email?: string | null }) {
  const sessions = loadSessions(db, opts);
  const cs = cohorts(sessions);
  const ps = people(sessions, cs);
  const person = opts.email ? {
    email: opts.email,
    cohorts: ps.filter((p) => p.email === opts.email),
    slips: Object.fromEntries(PRACTICE_KEYS.map((k) => [k, worstSessions(sessions, opts.email!, k)])),
  } : null;
  return { min_n: MIN_N, sessions: sessions.length, cohorts: cs, people: ps, person };
}
