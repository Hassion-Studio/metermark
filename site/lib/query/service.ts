/**
 * The read layer behind the Read API (`app/api/v1/*`) and the MCP tools (`lib/mcp/server.ts`):
 * pure functions over an org `Dataset` and a `Period`, computing exactly what the dashboard shows
 * (same `computeStats`, same person slicing, same benchmarks arithmetic) and shaping it as
 * JSON — snake_case like the wire contract, ISO strings for dates, no CSS colors, no Date objects.
 *
 * Nothing here can return content: the dataset holds labels and numbers only (§4), and the
 * three session fields that name places on a laptop (`source_path`, `cwd`) or carry the
 * classifier's raw audit blob (`classifier_raw`) are dropped from every session shape.
 *
 * Person-level reads of someone else are reported to the context's `audit` sink (lib/audit.ts)
 * here, next to the role checks, so every channel logs the same reads: a person's page, their
 * sessions, one of their sessions, benchmarks centred on them, a question whose rows named them.
 * A dataset scoped to one member never reports — members only ever read themselves.
 */
import type { Taxonomy } from "@metermark/core/classify";
import { PRACTICE_KEYS, type Practice, type SessionRecord } from "@metermark/core/schema";
import { thinkingReport, type ThinkingFilter, type ThinkingReport } from "@metermark/core/thinking";
import type { AuditAction, AuditSink, AuditSubject } from "@/lib/audit";
import { emptyHint, hiddenFrom, lowerEmail as lower, ORG_VIEWER } from "@/lib/dashboard/access";
import { CATALOGUE, askDemo, type NlqAnswer } from "@/lib/dashboard/nlq";
import { allPeople, directoryRows, findPerson, personDataset, personSummary } from "@/lib/dashboard/person";
import { computeStats, timelineFor, type Period, type PersonProfile, type Slice, type Stats, type TimelineBand } from "@/lib/dashboard/stats";
import { HARNESS_NAME, INTENT_BY_LABEL, WORK_KINDS } from "@/lib/dashboard/taxonomy";
import type { Dataset, Person } from "@/lib/dashboard/types";
import { HttpError } from "@/lib/http";
import { benchmarksOf, type Benchmarks } from "./benchmarks";
import { periodJson, type PeriodJson } from "./period";

export const SESSIONS_DEFAULT_LIMIT = 100;
export const SESSIONS_MAX_LIMIT = 500;

export interface QueryContext {
  ds: Dataset;
  period: Period;
  stats: Stats;
  /** Where cross-person reads are reported (lib/audit.ts). Absent in pure tests and the public demo: nothing is logged. */
  audit?: AuditSink;
}

export function contextFor(ds: Dataset, period: Period, audit?: AuditSink): QueryContext {
  return { ds, period, stats: computeStats(ds, period), audit };
}

/**
 * Report a person-level read. A dataset scoped to one member (`viewer.scope === "self"`) is never
 * reported: everything in it is theirs. The sink drops the actor's own email, so an owner or admin
 * reading their own page is not logged either.
 */
function audit(ctx: Pick<QueryContext, "ds" | "audit">, action: AuditAction, subjects: AuditSubject | AuditSubject[]): void {
  if (!ctx.audit || ctx.ds.viewer?.scope === "self") return;
  ctx.audit(action, subjects);
}

// ---------- shapes ----------

export interface ApiPerson { email: string; name: string; team: string; role: string }
export interface ApiSlice { key: string; name: string; cost: number; share: number; sessions: number }
/** A session as the API returns it: the wire `SessionRecord` minus laptop paths and the raw classifier blob. */
export type ApiSession = Omit<SessionRecord, "source_path" | "cwd" | "classifier_raw">;

export interface ApiProfile {
  spend: number; sessions: number; top_intent: string | null; top_model: string | null; commits: number; prs: number;
  outcome_per_100: number | null; minutes_per_prompt: number; accept_rate: number | null; leverage: number; harnesses: string[];
}

export interface ApiPracticeAverage { n: number; scores: Record<keyof Practice, number> }

const money = (n: number): number => Math.round(n * 100) / 100;
const share = (n: number): number => Math.round(n * 10_000) / 10_000;
const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The fixed 403 for a member asking about someone else. Never echoes the email asked for. */
export const forbiddenPerson = (): HttpError => new HttpError(403, "forbidden", "members see their own person-level data only; an owner or admin of the organization sees everyone's");

/** `hint` rides along on every read answer while the org has nothing ingested yet (lib/dashboard/access.ts). */
export const hintFor = (ds: Dataset): { hint?: string } => { const hint = emptyHint(ds); return hint ? { hint } : {}; };

export const personJson = (p: Person): ApiPerson => ({ email: p.email, name: p.name, team: p.team, role: p.role });
const sliceJson = (s: Slice): ApiSlice => ({ key: s.key, name: s.name, cost: money(s.cost), share: share(s.share), sessions: s.sessions });

export function sessionJson(s: SessionRecord): ApiSession {
  const { source_path: _path, cwd: _cwd, classifier_raw: _raw, ...rest } = s;
  return rest;
}

function profileJson(p: PersonProfile | null): ApiProfile | null {
  if (!p) return null;
  return {
    spend: money(p.spend), sessions: p.sessions, top_intent: p.topIntent, top_model: p.topModel, commits: p.commits, prs: p.prs,
    outcome_per_100: p.outcomePer100, minutes_per_prompt: p.minutesPerPrompt, accept_rate: p.acceptRate, leverage: p.leverage, harnesses: p.harnesses,
  };
}

/** Mean practice score per habit over the sessions the classifier scored; null when none were. */
export function practiceAverage(sessions: SessionRecord[]): ApiPracticeAverage | null {
  const scored = sessions.filter((s): s is SessionRecord & { practice: Practice } => !!s.practice);
  if (!scored.length) return null;
  const scores = Object.fromEntries(PRACTICE_KEYS.map((k) => [k, share(scored.reduce((a, s) => a + (s.practice[k] ?? 0), 0) / scored.length)])) as Record<keyof Practice, number>;
  return { n: scored.length, scores };
}

// ---------- overview ----------

export function overviewOf(ctx: QueryContext) {
  const { ds, period, stats: st } = ctx;
  return {
    period: periodJson(period),
    org: { name: ds.org.name, people: ds.org.people, tools: ds.org.tools },
    /** "org": every person's rows; "self": a member's view — aggregates are the org's, person-keyed lists are theirs alone. */
    access: ds.viewer ?? ORG_VIEWER,
    ...hintFor(ds),
    totals: {
      spend: money(st.receipt.total),
      prev_spend: money(st.receipt.prevTotal),
      sessions: st.receipt.sessions,
      people: st.receipt.people,
      tools: st.receipt.tools,
      personal: { cost: money(st.receipt.personal.cost), sessions: st.receipt.personal.sessions },
      unlabeled: { cost: money(st.receipt.unlabeled.cost), sessions: st.receipt.unlabeled.sessions },
      basis: { list: money(st.receipt.basis.list), partial: money(st.receipt.basis.partial), unpriced: money(st.receipt.basis.unpriced), unpriced_sessions: st.receipt.basis.unpricedSessions },
    },
    kpis: {
      leverage: { list_total: money(st.kpis.leverage.listTotal), seat_cost: st.kpis.leverage.seatCost == null ? null : money(st.kpis.leverage.seatCost), ratio: st.kpis.leverage.ratio, source: st.kpis.leverage.source },
      outcome: { per_commit: st.kpis.outcome.perCommit, per_pr: st.kpis.outcome.perPr, commits: st.kpis.outcome.commits, prs: st.kpis.outcome.prs, prev_per_commit: st.kpis.outcome.prevPerCommit },
      human: { minutes_per_prompt: st.kpis.human.minutesPerPrompt, active_ms: st.kpis.human.activeMs, prompts: st.kpis.human.prompts, prev_minutes_per_prompt: st.kpis.human.prevMinutesPerPrompt },
      coverage: { full: st.kpis.coverage.full, metadata: st.kpis.coverage.metadata, none: st.kpis.coverage.none, full_sessions: st.kpis.coverage.fullSessions, total_sessions: st.kpis.coverage.totalSessions },
      delegation: { share: share(st.kpis.delegation.share), prev_share: share(st.kpis.delegation.prevShare) },
    },
    spend_by: {
      intent: st.receipt.items.map(sliceJson),
      vendor: st.dollar.vendor.map(sliceJson),
      tier: st.dollar.tier.map(sliceJson),
      project: st.dollar.project.map(sliceJson),
      work: st.work.slices.map((s) => ({ key: s.key, name: s.name, cost: money(s.cost), share: share(s.share), sessions: s.sessions, confidence: s.confidence })),
    },
    work: { labeled_share: share(st.work.labeledShare) },
    daily: st.daily.map((d) => ({ day: dayKey(d.t), cost: money(d.cost), sessions: d.sessions })),
    cache: {
      saved_usd: money(st.cache.savedUsd), hit_ratio: share(st.cache.hitRatio), read_tokens: st.cache.readTokens, fresh_tokens: st.cache.freshTokens, write_tokens: st.cache.writeTokens,
      read_cost_usd: money(st.cache.readCostUsd), write_cost_usd: money(st.cache.writeCostUsd), wasted_5m_usd: money(st.cache.wasted5mUsd), wasted_sessions: st.cache.wastedSessions, spend_share: share(st.cache.spendShare),
    },
    adoption: {
      weekly: st.adoption.weekly.map((w) => ({ week: dayKey(w.t), users: w.users })),
      active_now: st.adoption.activeNow,
      covered: st.adoption.covered,
      new_people: st.adoption.newPeople.map(personJson),
      quiet: st.adoption.quiet.map((q) => ({ person: personJson(q.person), last_seen: q.lastSeen, days: q.days, seat_usd: money(q.seatUsd) })),
      dormant_usd: money(st.adoption.dormantUsd),
    },
    concentration: {
      top_decile_share: share(st.concentration.topDecileShare),
      top_decile: st.concentration.topDecile,
      top3_share: share(st.concentration.top3Share),
      ranked: st.concentration.ranked.map((r) => ({ person: personJson(r.person), spend: money(r.spend), share: share(r.share) })),
    },
    topics: st.topics,
    autonomy: { current: st.autonomy.current, prev: st.autonomy.prev },
    coverage: st.coverage.map((c) => ({ ...c, cost: money(c.cost) })),
    /** Local rows by the agent that produced them; `profile` below `profile_current` means that agent has not re-derived its history yet. */
    agents: st.agents.map((a) => ({ agent_version: a.agentVersion, profile: a.profile, sessions: a.sessions, people: a.people, last_at: a.lastAt })),
    profile_current: st.profileCurrent,
    classifier: ds.classifier,
    last_import: ds.last_import,
    generated_at: ds.generated_at,
    narrative: st.week,
  };
}
export type ApiOverview = ReturnType<typeof overviewOf>;

// ---------- people ----------

export function peopleOf(ctx: QueryContext) {
  return directoryRows(ctx.stats, ctx.ds).map((r) => ({
    person: personJson(r.person),
    spend: money(r.spend), share: share(r.share), sessions: r.sessions,
    top_intent: r.topIntent, top_model: r.topModel, outcome_per_100: r.outcomePer100, minutes_per_prompt: r.minutesPerPrompt,
    tools: r.tools, last_active: r.lastActive,
  }));
}
export type ApiPersonRow = ReturnType<typeof peopleOf>[number];

export function personOf(ctx: QueryContext, email: string) {
  const { ds, period, stats } = ctx;
  if (hiddenFrom(ds, email)) throw forbiddenPerson();
  const person = findPerson(ds, email);
  if (!person) return null;
  const summary = personSummary(stats, ds, person);
  const own = computeStats(personDataset(ds, person), period);
  const mine = stats.sessions.filter((s) => lower(s.user_email) === lower(person.email));
  const timeline: TimelineBand[] = timelineFor(ds, period, person.email);
  audit(ctx, "get_person", { email: person.email });
  return {
    period: periodJson(period),
    person: personJson(person),
    rank: summary.rank, of: summary.of,
    spend: money(summary.spend), share: share(summary.share), sessions: summary.sessions,
    tools: summary.tools, first_seen: summary.firstSeen, last_active: summary.lastActive,
    profile: profileJson(summary.profile),
    spend_by: { intent: own.receipt.items.map(sliceJson), project: own.dollar.project.map(sliceJson), vendor: own.dollar.vendor.map(sliceJson), tier: own.dollar.tier.map(sliceJson) },
    work: { slices: own.work.slices.map((s) => ({ key: s.key, name: s.name, cost: money(s.cost), share: share(s.share), sessions: s.sessions })), labeled_share: share(own.work.labeledShare) },
    outcome: { per_commit: own.kpis.outcome.perCommit, per_pr: own.kpis.outcome.perPr, commits: own.kpis.outcome.commits, prs: own.kpis.outcome.prs },
    human: { minutes_per_prompt: own.kpis.human.minutesPerPrompt, active_ms: own.kpis.human.activeMs, prompts: own.kpis.human.prompts },
    cache: { saved_usd: money(own.cache.savedUsd), hit_ratio: share(own.cache.hitRatio) },
    practice: practiceAverage(mine),
    timeline: timeline.map((b) => ({ harness: b.harness, table: b.table, source: b.source, max: b.max, days: b.days })),
  };
}
export type ApiPersonDetail = NonNullable<ReturnType<typeof personOf>>;

// ---------- sessions ----------

export interface SessionFilter {
  email?: string | null; intent?: string | null; harness?: string | null; project?: string | null;
  work?: "work" | "personal" | "unattributed" | null; automated?: boolean | null;
  limit?: number | null; offset?: number | null;
}

export function intParam(q: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const raw = q.get(name);
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(422, "invalid_request", `\`${name}\` must be an integer between ${min} and ${max}`);
  return n;
}

export function sessionFilterFromSearch(q: URLSearchParams): SessionFilter {
  const work = q.get("work");
  if (work && !["work", "personal", "unattributed"].includes(work)) throw new HttpError(422, "invalid_request", "`work` must be work, personal, or unattributed");
  const automated = q.get("automated");
  if (automated && !["true", "false"].includes(automated)) throw new HttpError(422, "invalid_request", "`automated` must be true or false");
  return {
    email: q.get("email"), intent: q.get("intent"), harness: q.get("harness"), project: q.get("project"),
    work: (work as SessionFilter["work"]) ?? null, automated: automated ? automated === "true" : null,
    limit: intParam(q, "limit", SESSIONS_DEFAULT_LIMIT, 1, SESSIONS_MAX_LIMIT), offset: intParam(q, "offset", 0, 0, Number.MAX_SAFE_INTEGER),
  };
}

export function sessionsOf(ctx: QueryContext, f: SessionFilter = {}) {
  let rows = ctx.stats.sessions; // in period, newest first; already the caller's own when the dataset is scoped to them
  const email = lower(f.email);
  if (email && hiddenFrom(ctx.ds, email)) throw forbiddenPerson();
  if (email) {
    rows = rows.filter((s) => lower(s.user_email) === email);
    // A filter that matched nobody's rows disclosed nothing, and would log whatever string was typed.
    if (rows.length) audit(ctx, "list_sessions", { email });
  }
  if (f.intent?.trim()) rows = rows.filter((s) => s.intent === f.intent!.trim());
  if (f.harness?.trim()) rows = rows.filter((s) => s.harness === f.harness!.trim());
  if (f.project?.trim()) rows = rows.filter((s) => lower(s.project) === lower(f.project));
  if (f.work) rows = rows.filter((s) => s.work_relatedness === f.work);
  if (f.automated != null) rows = rows.filter((s) => s.automated === f.automated);
  const limit = Math.min(Math.max(f.limit ?? SESSIONS_DEFAULT_LIMIT, 1), SESSIONS_MAX_LIMIT);
  const offset = Math.max(f.offset ?? 0, 0);
  return { period: periodJson(ctx.period), total: rows.length, limit, offset, sessions: rows.slice(offset, offset + limit).map(sessionJson) };
}
export type ApiSessionPage = ReturnType<typeof sessionsOf>;

export function sessionOf(ctx: Pick<QueryContext, "ds" | "audit">, id: string): ApiSession | null {
  const { ds } = ctx;
  const key = id.trim();
  if (!key) return null;
  const s = ds.sessions.find((x) => x.session_id === key);
  if (!s) return null;
  if (hiddenFrom(ds, s.user_email)) throw forbiddenPerson();
  audit(ctx, "get_session", { email: s.user_email, sessionId: s.session_id });
  return sessionJson(s);
}

// ---------- benchmarks ----------

export function benchmarksFor(ctx: QueryContext, opts: { team?: string | null; intent?: string | null; email?: string | null }): Benchmarks & { period: PeriodJson } {
  const { ds, period } = ctx;
  if (opts.email?.trim() && hiddenFrom(ds, opts.email)) throw forbiddenPerson();
  const teams = new Map(allPeople(ds).map((p) => [lower(p.email), p.team && p.team !== "—" ? p.team : null]));
  const teamOf = (email: string) => teams.get(lower(email)) ?? null;
  // Cohorts are an org aggregate, so a member's benchmarks still compare against everyone in the
  // period (pseudonymous rows carry their numbers); only the named rows are held back to themselves.
  const from = period.from.getTime(), to = period.to.getTime();
  const sessions = ds.viewer?.scope === "self"
    ? ds.sessions.filter((s) => { const t = new Date(s.started_at).getTime(); return t >= from && t <= to; })
    : ctx.stats.sessions;
  const b = benchmarksOf(sessions, { ...opts, teamOf });
  const people = ds.viewer?.scope === "self" ? b.people.filter((p) => !hiddenFrom(ds, p.email)) : b.people;
  const centre = lower(opts.email);
  if (centre && sessions.some((s) => lower(s.user_email) === centre)) audit(ctx, "benchmarks", { email: centre });
  return { period: periodJson(period), ...b, people };
}

// ---------- thinking ----------

/**
 * Delivered thinking for the period: per model × effort, how much the model reasoned per invocation
 * and per turn, how often it did not reason at all, and how that moved day by day. An org aggregate
 * with no person in it, so a member's answer covers everyone in the period, as benchmarks do.
 */
export function thinkingOf(ctx: QueryContext, opts: ThinkingFilter = {}): ThinkingReport & { period: PeriodJson } {
  const { ds, period } = ctx;
  const from = period.from.getTime(), to = period.to.getTime();
  const sessions = ds.viewer?.scope === "self"
    ? ds.sessions.filter((s) => { const t = new Date(s.started_at).getTime(); return t >= from && t <= to; })
    : ctx.stats.sessions;
  const r = thinkingReport(sessions, { ...opts, splitAt: new Date((from + to) / 2).toISOString() });
  const shares = <T extends { zero_share: number | null; turn_zero_share?: number | null }>(x: T): T =>
    ({ ...x, zero_share: x.zero_share === null ? null : share(x.zero_share), ...(x.turn_zero_share == null ? {} : { turn_zero_share: share(x.turn_zero_share) }) });
  return {
    period: periodJson(period), coverage: r.coverage, overall: shares(r.overall),
    drift: r.drift && { at: r.drift.at, earlier: shares(r.drift.earlier), later: shares(r.drift.later) },
    regimes: r.regimes.map((g) => ({ ...shares(g), fragmentation: g.fragmentation.map((f) => ({ ...f, largest_share: share(f.largest_share), mean_largest: Math.round(f.mean_largest), mean_invocations: money(f.mean_invocations), mean_thinking_invocations: money(f.mean_thinking_invocations) })) })),
    input_scaling: r.input_scaling.map((x) => ({ ...x, turns: Math.round(x.turns), mean_incoming: Math.round(x.mean_incoming), per_1k: x.per_1k === null ? null : money(x.per_1k) })),
    drift_by: r.drift_by.map((d) => ({ ...d, change: d.change === null ? null : share(d.change), n_earlier: Math.round(d.n_earlier), n_later: Math.round(d.n_later) })),
    trend: r.trend.map((p) => ({ ...p, weight: Math.round(p.weight), zero_share: p.zero_share === null ? null : share(p.zero_share) })),
    series: r.series.map(shares),
  };
}

// ---------- ask ----------

/**
 * A member's questions are answered over their own sessions: the catalogue mixes org aggregates
 * with session-level rows, and splitting it per entry would make "the same question" mean two
 * things depending on who asks. `scope` says which it was.
 */
export function askOf(ctx: QueryContext, question: string): NlqAnswer & { period: PeriodJson; scope: "org" | "self"; catalogue?: string[] } {
  const scope = ctx.ds.viewer?.scope ?? "org";
  // Catalogue entries read aggregates from `Stats` and rows from `sessions`, so a member's answer is
  // computed from a dataset that is theirs alone — both halves agree, and nothing else's rows leak.
  const own = (r: { user_email: string | null }) => !hiddenFrom(ctx.ds, r.user_email);
  const ds = scope === "self" ? { ...ctx.ds, sessions: ctx.ds.sessions.filter(own), usageDays: ctx.ds.usageDays.filter(own) } : ctx.ds;
  const stats = scope === "self" ? computeStats(ds, ctx.period) : ctx.stats;
  const answer = askDemo(question, stats, ds);
  // Rows that name people are a person-level read of each of them; the question itself is never recorded.
  if (answer.matched && answer.rows.length) audit(ctx, "ask", peopleNamed(ds, answer.rows));
  return answer.matched
    ? { period: periodJson(ctx.period), scope, ...answer }
    : { period: periodJson(ctx.period), scope, ...answer, catalogue: CATALOGUE.map((e) => e.q) };
}

/** The people whose email appears in an answer's cells — the only way a catalogue row can name someone. */
export function peopleNamed(ds: Dataset, rows: (string | number)[][]): AuditSubject[] {
  const known = new Set(allPeople(ds).map((p) => lower(p.email)));
  const named = new Set<string>();
  for (const row of rows) for (const cell of row) {
    if (typeof cell !== "string") continue;
    const k = lower(cell);
    if (known.has(k)) named.add(k);
  }
  return [...named].map((email) => ({ email }));
}

// ---------- taxonomy ----------

const PRACTICE_DESCRIPTION: Record<keyof Practice, string> = {
  specified_upfront: "Stated the goal, constraints, or acceptance criteria before asking for work.",
  scoped_small: "Asked for bounded steps rather than one giant \"do everything\".",
  used_tests: "Asked for or ran tests / checks as part of the work.",
  verified_result: "Checked the outcome (ran it, read the diff, asked for proof) instead of accepting it.",
  iterated_blind: "Inverse habit: kept re-prompting the same ask without new information.",
};

export function taxonomyOf(tax: Taxonomy) {
  return {
    version: tax.version,
    intents: tax.intents.map((i) => ({ label: i.label, name: INTENT_BY_LABEL[i.label]?.name ?? i.label, description: i.description })),
    work_definition: tax.work_definition,
    work_kinds: WORK_KINDS,
    practice: PRACTICE_KEYS.map((k) => ({ key: k, description: PRACTICE_DESCRIPTION[k] })),
    harnesses: Object.entries(HARNESS_NAME).map(([key, name]) => ({ key, name })),
    /** The org's own label dimensions (@metermark/core/dimensions); the agent caches these to classify with a local model. */
    dimensions: tax.dimensions ?? [],
  };
}
export type ApiTaxonomy = ReturnType<typeof taxonomyOf>;
