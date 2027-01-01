/**
 * Delivered thinking — how much reasoning the model actually performed, per invocation and per turn,
 * under the effort setting that was selected. Numbers only: a thinking-token *count* is read from each
 * API response's usage block; thinking text is never read, let alone kept.
 *
 * Two units, never interchangeable:
 *   invocation  one API request. Its thinking count is one uninterrupted run of reasoning.
 *   turn        one prompt through to the terminal reply (main thread). Its thinking is the sum over
 *               its invocations, usually fragmented between tool calls.
 *
 * A session keeps a mergeable profile rather than rows: per regime (model × effort), sparse
 * quarter-octave histograms of invocation and turn thinking, the zero counts beside them (zero is
 * its own bucket, never folded into "<64"), and per power-of-two turn size how much of the turn's
 * thinking sat in its largest invocation. Profiles add, so any period, person, or org is one merge;
 * four sub-buckets collapse exactly into the power-of-two buckets the public write-ups chart, and
 * percentiles interpolate within a bucket (a few percent of error, bounded at 2^(1/4)).
 *
 * "Not reported" is not zero. A response whose usage block carries no thinking count (Claude Code
 * before 2.1.239, other harnesses) is counted in `unmeasured` and enters no distribution.
 */

/**
 * What the agent's collectors derive from a transcript, versioned. The agent bumps it whenever a collector
 * starts deriving something new from files it already read (src/db.ts explains the re-read); the endpoint
 * advertises the version its upload validator understands (/api/health, /api/v1/me, every upload ack), so
 * an agent can tell when a row landed on a site that could not yet keep its newest fields.
 *
 *   1  thinking: delivered thinking per model × effort (invocations, turns, fragmentation)
 *   2  thinking.regimes[].input: turn thinking by incoming-text size
 *   3  outcomes (non-git outputs by kind) and timeline (prompt and tool timing), ./outcomes.ts; Codex and Cursor transcripts re-read too
 */
export const PROFILE_VERSION = 3;

/** Sub-buckets per doubling. Bucket b holds counts in [2^(b/4), 2^((b+1)/4)). */
export const THINKING_SUBBUCKETS = 4;
/** Counts past 2^24 land in the last bucket; nothing a model emits in one response is near it. */
const MAX_BUCKET = 24 * THINKING_SUBBUCKETS;

export type Hist = Record<string, number>;
/** Per power-of-two turn size: [turns, thinking, thinking in the largest invocation, invocations, invocations that thought]. */
export type FragRow = [number, number, number, number, number];

/**
 * Turns of one incoming-text size. "Incoming" is what arrived during the turn (the prompt, tool results,
 * attachments), in the API's own tokens: the growth of the context between consecutive requests, less what
 * the model itself wrote. It is not billed input, which re-counts the whole conversation on every request.
 */
export interface InputRow { turns: number; zero: number; incoming: number; thinking: number; hist: Hist }

export interface ThinkingRegime {
  invocations: number; // measured invocations, zero-thinking ones included
  zero: number; // … of which thought for 0 tokens
  tokens: number; // thinking tokens over all measured invocations
  max: number; // longest uninterrupted run of thinking in one invocation
  hist: Hist; // invocation thinking > 0, quarter-octave buckets
  turns: number; // complete main-thread turns whose every invocation was measured
  turn_zero: number; // … of which no invocation thought at all
  turn_max: number;
  turn_hist: Hist; // turn thinking > 0
  frag: Record<string, FragRow>; // keyed by floor(log2(turn thinking))
  /** Turn thinking by incoming-text size, keyed by floor(log2(incoming tokens)). Only turns whose incoming size is known. */
  input?: Record<string, InputRow>;
}

export interface ThinkingProfile {
  /** Invocations whose response reported no thinking count — unknown, not zero. */
  unmeasured: number;
  /** Keyed `model|effort` (see regimeKey). */
  regimes: Record<string, ThinkingRegime>;
}

export const UNKNOWN_EFFORT = "unknown";

export function regimeKey(model: string, effort: string | null | undefined): string {
  const e = (effort ?? "").trim().toLowerCase().slice(0, 16);
  return `${model}|${e || UNKNOWN_EFFORT}`;
}

export function splitRegime(key: string): { model: string; effort: string } {
  const i = key.lastIndexOf("|");
  return i < 0 ? { model: key, effort: UNKNOWN_EFFORT } : { model: key.slice(0, i), effort: key.slice(i + 1) };
}

export function emptyRegime(): ThinkingRegime {
  return { invocations: 0, zero: 0, tokens: 0, max: 0, hist: {}, turns: 0, turn_zero: 0, turn_max: 0, turn_hist: {}, frag: {} };
}

export function emptyThinking(): ThinkingProfile {
  return { unmeasured: 0, regimes: {} };
}

/** Bucket of a positive count. Math.log2 can land a hair under an exact edge, so the edges are re-checked. */
export function bucketOf(n: number): number {
  let b = Math.floor(THINKING_SUBBUCKETS * Math.log2(n));
  while (bucketFloor(b + 1) <= n) b += 1;
  while (b > 0 && bucketFloor(b) > n) b -= 1;
  return Math.max(0, Math.min(MAX_BUCKET, b));
}

export function bucketFloor(b: number): number {
  return 2 ** (b / THINKING_SUBBUCKETS);
}

function bumpHist(h: Hist, n: number, by = 1) {
  const k = String(bucketOf(n));
  h[k] = (h[k] ?? 0) + by;
}

const regimeOf = (p: ThinkingProfile, key: string) => (p.regimes[key] ??= emptyRegime());

/** One measured invocation. `thinking` is the count its response reported (0 is a measurement). */
export function addInvocation(p: ThinkingProfile, key: string, thinking: number): void {
  const r = regimeOf(p, key);
  const n = Math.max(0, Math.round(thinking));
  r.invocations += 1;
  if (n === 0) { r.zero += 1; return; }
  r.tokens += n;
  if (n > r.max) r.max = n;
  bumpHist(r.hist, n);
}

/**
 * One complete turn: the thinking count of each of its invocations, in order. Filed under the regime of its first.
 * `incoming` is the text that arrived during the turn, in tokens; leave it out when it cannot be known
 * (a session's first turn carries the system prompt, a compaction shrinks the context, an image is not text).
 */
export function addTurn(p: ThinkingProfile, key: string, invocationThinking: number[], incoming?: number | null): void {
  if (!invocationThinking.length) return;
  const r = regimeOf(p, key);
  let total = 0, largest = 0, thought = 0;
  for (const t of invocationThinking) { const n = Math.max(0, Math.round(t)); total += n; if (n > largest) largest = n; if (n > 0) thought += 1; }
  r.turns += 1;
  if (incoming != null && incoming >= 1) {
    const row = ((r.input ??= {})[String(Math.floor(Math.log2(incoming)))] ??= { turns: 0, zero: 0, incoming: 0, thinking: 0, hist: {} });
    row.turns += 1; row.incoming += Math.round(incoming); row.thinking += total;
    if (total === 0) row.zero += 1; else bumpHist(row.hist, total);
  }
  if (total === 0) { r.turn_zero += 1; return; }
  if (total > r.turn_max) r.turn_max = total;
  bumpHist(r.turn_hist, total);
  const f = (r.frag[String(Math.floor(bucketOf(total) / THINKING_SUBBUCKETS))] ??= [0, 0, 0, 0, 0]);
  f[0] += 1; f[1] += total; f[2] += largest; f[3] += invocationThinking.length; f[4] += thought;
}

function mergeHist(into: Hist, from: Hist, w = 1) {
  for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v * w;
}

/** Add `from` into `into`, scaled by `w`: a weight below 1 is how smoothing and equal-weight groupings are built. */
export function mergeRegime(into: ThinkingRegime, from: ThinkingRegime, w = 1): ThinkingRegime {
  into.invocations += from.invocations * w; into.zero += from.zero * w; into.tokens += from.tokens * w; into.max = Math.max(into.max, from.max);
  into.turns += from.turns * w; into.turn_zero += from.turn_zero * w; into.turn_max = Math.max(into.turn_max, from.turn_max);
  mergeHist(into.hist, from.hist ?? {}, w); mergeHist(into.turn_hist, from.turn_hist ?? {}, w);
  for (const [k, f] of Object.entries(from.frag ?? {})) {
    const t = (into.frag[k] ??= [0, 0, 0, 0, 0]);
    for (let i = 0; i < 5; i++) t[i] += (f[i] ?? 0) * w;
  }
  for (const [k, f] of Object.entries(from.input ?? {})) {
    const t = ((into.input ??= {})[k] ??= { turns: 0, zero: 0, incoming: 0, thinking: 0, hist: {} });
    t.turns += f.turns * w; t.zero += f.zero * w; t.incoming += f.incoming * w; t.thinking += f.thinking * w; mergeHist(t.hist, f.hist ?? {}, w);
  }
  return into;
}

export function mergeThinking(into: ThinkingProfile, from: ThinkingProfile | null | undefined): ThinkingProfile {
  if (!from) return into;
  into.unmeasured += from.unmeasured ?? 0;
  for (const [k, r] of Object.entries(from.regimes ?? {})) mergeRegime(regimeOf(into, k), r);
  return into;
}

/**
 * The q-quantile of a distribution held as (zero count, histogram of the positive values). Zeros
 * sort first; inside a bucket the value is interpolated on the log scale the buckets are cut on.
 * Null when nothing was measured.
 */
export function quantile(hist: Hist, zero: number, q: number): number | null {
  const buckets = Object.entries(hist).map(([k, v]) => [Number(k), v] as const).filter(([, v]) => v > 0).sort((a, b) => a[0] - b[0]);
  const n = zero + buckets.reduce((s, [, v]) => s + v, 0);
  if (n <= 0) return null;
  const rank = Math.min(n, Math.max(0, q * n));
  if (rank <= zero) return 0;
  let seen = zero;
  for (const [b, v] of buckets) {
    if (rank <= seen + v) {
      const lo = bucketFloor(b), hi = bucketFloor(b + 1);
      const x = Math.round(lo * (hi / lo) ** ((rank - seen) / v));
      return Math.max(Math.ceil(lo), Math.min(x, Math.ceil(hi) - 1)); // stay on an integer the bucket can hold
    }
    seen += v;
  }
  return Math.round(bucketFloor(buckets[buckets.length - 1][0] + 1));
}

/** The histogram collapsed to power-of-two buckets: `[{ below: 64, count }, { below: 128, count }, …]`, first bucket is everything under 64. */
export function octaves(hist: Hist): { below: number; count: number }[] {
  const by = new Map<number, number>();
  for (const [k, v] of Object.entries(hist)) {
    const o = Math.max(5, Math.floor(Number(k) / THINKING_SUBBUCKETS)); // 2^5..2^6 and everything smaller reads "<64"
    by.set(o, (by.get(o) ?? 0) + v);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([o, count]) => ({ below: 2 ** (o + 1), count }));
}

// ---------- the report (what the APIs return) ----------

export interface ThinkingSummary {
  invocations: number;
  zero_share: number | null; // share of invocations that did no thinking
  p50: number | null; p75: number | null; p90: number | null; // thinking tokens per invocation
  max: number; // longest uninterrupted run
  tokens: number;
  turns: number;
  turn_zero_share: number | null;
  turn_p50: number | null; turn_p75: number | null; turn_p90: number | null; // thinking tokens per turn
  turn_max: number;
}

export interface RegimeReport extends ThinkingSummary {
  regime: string; model: string; effort: string;
  /** Power-of-two distribution of invocation and turn thinking; `zero` sits beside it, not in it. */
  invocation_buckets: { below: number; count: number }[];
  turn_buckets: { below: number; count: number }[];
  /** Per turn size: how concentrated the turn's thinking was. `largest_share` is thinking in the largest invocation ÷ thinking in the turn. */
  fragmentation: { turn_below: number; turns: number; largest_share: number; mean_largest: number; mean_invocations: number; mean_thinking_invocations: number }[];
}

export interface ThinkingReport {
  /** Invocations with a reported count vs without. Unmeasured is unknown, never zero. */
  coverage: { measured: number; unmeasured: number; sessions: number; sessions_measured: number };
  overall: ThinkingSummary;
  regimes: RegimeReport[]; // most invocations first
  /**
   * The same measures for the sessions that started before `at` and from `at` on, all regimes together:
   * the plainest test of whether one effort setting kept buying the same thinking. Null without a split.
   */
  drift: { at: string; earlier: ThinkingSummary; later: ThinkingSummary } | null;
  /** Turn thinking by how much text arrived during the turn, all regimes together; see InputScaling. */
  input_scaling: InputScaling[];
  /** The earlier-vs-later change in median thinking under each way of counting; see DriftBy. Empty without a split. */
  drift_by: DriftBy[];
  /** Every day from the first measured to the last, smoothed; see TrendPoint. */
  trend: TrendPoint[];
  /** Per day (of session start) per regime. Days with nothing measured are absent. */
  series: ({ day: string; regime: string } & Pick<ThinkingSummary, "invocations" | "zero_share" | "p50" | "p90" | "turns" | "turn_p50">)[];
}

/**
 * One way of asking "did the median move?". The turn-based rows reweight the same turns so that every
 * turn, day, session, or project counts equally within its half: if the change survives all of them,
 * it is not an artefact of one busy day or one long project. `invocation` is a separate comparison of
 * single requests. `change` is later ÷ earlier − 1; null when either half is empty or the earlier median is 0.
 */
/**
 * One incoming-text size (tokens in [input_below / 2, input_below)): the median turn thinking it got, and
 * thinking tokens per 1,000 incoming. Thinking that grows slower than the input is reasoning dilution.
 * `earlier_p50` / `later_p50` are the same median either side of the split; null without one or without turns.
 */
export interface InputScaling { input_below: number; turns: number; mean_incoming: number; p50: number | null; per_1k: number | null; earlier_p50: number | null; later_p50: number | null }

export interface DriftBy { weighting: "turn" | "day" | "session" | "project" | "invocation"; earlier: number | null; later: number | null; change: number | null; n_earlier: number; n_later: number }

/**
 * A day on the smoothed timeline: every measured day contributes with a centred Gaussian weight
 * (TREND_BANDWIDTH_DAYS), so a day with three invocations cannot swing the line. Bends are estimates,
 * not dates of change.
 */
export interface TrendPoint extends Pick<ThinkingSummary, "p50" | "p75" | "p90" | "turn_p50" | "turn_p75" | "turn_p90" | "zero_share"> { day: string; /** effective invocations behind the point */ weight: number }
export const TREND_BANDWIDTH_DAYS = 3.5;

const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);

export function summarize(r: ThinkingRegime): ThinkingSummary {
  return {
    invocations: r.invocations, zero_share: share(r.zero, r.invocations),
    p50: quantile(r.hist, r.zero, 0.5), p75: quantile(r.hist, r.zero, 0.75), p90: quantile(r.hist, r.zero, 0.9),
    max: r.max, tokens: r.tokens,
    turns: r.turns, turn_zero_share: share(r.turn_zero, r.turns),
    turn_p50: quantile(r.turn_hist, r.turn_zero, 0.5), turn_p75: quantile(r.turn_hist, r.turn_zero, 0.75), turn_p90: quantile(r.turn_hist, r.turn_zero, 0.9),
    turn_max: r.turn_max,
  };
}

function regimeReport(key: string, r: ThinkingRegime): RegimeReport {
  return {
    regime: key, ...splitRegime(key), ...summarize(r),
    invocation_buckets: octaves(r.hist), turn_buckets: octaves(r.turn_hist),
    fragmentation: Object.entries(r.frag).map(([o, f]) => ({ o: Number(o), f })).sort((a, b) => a.o - b.o).filter(({ f }) => f[0] > 0 && f[1] > 0).map(({ o, f }) => ({
      turn_below: 2 ** (o + 1), turns: f[0], largest_share: f[2] / f[1], mean_largest: f[2] / f[0], mean_invocations: f[3] / f[0], mean_thinking_invocations: f[4] / f[0],
    })),
  };
}

export interface ThinkingFilter { model?: string | null; effort?: string | null; /** ISO instant to split `drift` at (usually the period's midpoint). */ splitAt?: string | null }

/** The profile narrowed to the regimes a filter names. `unmeasured` has no regime, so it survives only an empty filter. */
function narrow(p: ThinkingProfile, f: ThinkingFilter): ThinkingProfile {
  const model = f.model?.trim().toLowerCase(), effort = f.effort?.trim().toLowerCase();
  if (!model && !effort) return p;
  const keep = Object.entries(p.regimes ?? {}).filter(([k]) => { const r = splitRegime(k); return (!model || r.model === model) && (!effort || r.effort === effort); });
  return { unmeasured: 0, regimes: Object.fromEntries(keep) };
}

const DAY_MS = 86_400_000;

function trendOf(days: Map<string, ThinkingRegime>): TrendPoint[] {
  const measured = [...days.entries()].map(([day, r]) => ({ t: Date.parse(`${day}T00:00:00Z`), r })).sort((a, b) => a.t - b.t);
  if (!measured.length) return [];
  const out: TrendPoint[] = [];
  for (let t = measured[0].t; t <= measured[measured.length - 1].t; t += DAY_MS) {
    const acc = emptyRegime();
    for (const m of measured) {
      const d = (m.t - t) / DAY_MS / TREND_BANDWIDTH_DAYS;
      if (Math.abs(d) <= 3) mergeRegime(acc, m.r, Math.exp(-0.5 * d * d));
    }
    const s = summarize(acc);
    out.push({ day: new Date(t).toISOString().slice(0, 10), weight: acc.invocations, p50: s.p50, p75: s.p75, p90: s.p90, turn_p50: s.turn_p50, turn_p75: s.turn_p75, turn_p90: s.turn_p90, zero_share: s.zero_share });
  }
  return out;
}

type Half = { key: Record<"day" | "session" | "project", string>; r: ThinkingRegime };

function driftByOf(halves: [Half[], Half[]]): DriftBy[] {
  const change = (a: number | null, b: number | null) => (a && b != null ? b / a - 1 : null);
  const out: DriftBy[] = [];
  for (const weighting of ["turn", "day", "session", "project"] as const) {
    const side = (rows: Half[]) => {
      const groups = new Map<string, ThinkingRegime>();
      for (const h of rows) {
        if (h.r.turns <= 0) continue;
        const k = weighting === "turn" ? "" : h.key[weighting];
        let g = groups.get(k);
        if (!g) groups.set(k, (g = emptyRegime()));
        mergeRegime(g, h.r);
      }
      const acc = emptyRegime();
      for (const g of groups.values()) mergeRegime(acc, g, weighting === "turn" ? 1 : 1 / g.turns); // every group sums to one turn's worth
      const turns = rows.reduce((a, h) => a + h.r.turns, 0);
      return { median: quantile(acc.turn_hist, acc.turn_zero, 0.5), n: weighting === "turn" ? turns : groups.size };
    };
    const a = side(halves[0]), b = side(halves[1]);
    out.push({ weighting, earlier: a.median, later: b.median, change: change(a.median, b.median), n_earlier: a.n, n_later: b.n });
  }
  const inv = halves.map((rows) => { const acc = emptyRegime(); for (const h of rows) mergeRegime(acc, h.r); return acc; });
  const a = quantile(inv[0].hist, inv[0].zero, 0.5), b = quantile(inv[1].hist, inv[1].zero, 0.5);
  out.push({ weighting: "invocation", earlier: a, later: b, change: change(a, b), n_earlier: inv[0].invocations, n_later: inv[1].invocations });
  return out;
}

/** Merge the profiles of any set of sessions into one report. Sessions without a profile only count toward coverage. */
export function thinkingReport(sessions: { started_at: string; thinking?: ThinkingProfile | null; session_id?: string; project?: string | null }[], filter: ThinkingFilter = {}): ThinkingReport {
  const all = emptyThinking();
  const days = new Map<string, ThinkingProfile>();
  const split = filter.splitAt ? new Date(filter.splitAt).getTime() : NaN;
  const halves = [emptyRegime(), emptyRegime()];
  const halfRows: [Half[], Half[]] = [[], []];
  const dayAll = new Map<string, ThinkingRegime>();
  let measuredSessions = 0;
  for (const session of sessions) {
    if (!session.thinking) continue;
    const s = { started_at: session.started_at, thinking: narrow(session.thinking, filter) };
    mergeThinking(all, s.thinking);
    if (!Object.keys(s.thinking.regimes ?? {}).length) continue;
    measuredSessions += 1;
    const day = s.started_at.slice(0, 10);
    const whole = emptyRegime();
    for (const r of Object.values(s.thinking.regimes)) mergeRegime(whole, r);
    mergeRegime(dayAll.get(day) ?? dayAll.set(day, emptyRegime()).get(day)!, whole);
    if (!Number.isNaN(split)) {
      const h = new Date(s.started_at).getTime() < split ? 0 : 1;
      mergeRegime(halves[h], whole);
      halfRows[h].push({ key: { day, session: session.session_id ?? `${day}#${halfRows[h].length}`, project: session.project ?? "(none)" }, r: whole });
    }
    let d = days.get(day);
    if (!d) days.set(day, (d = emptyThinking()));
    mergeThinking(d, s.thinking);
  }
  const overall = emptyRegime();
  for (const r of Object.values(all.regimes)) mergeRegime(overall, r);
  const series: ThinkingReport["series"] = [];
  for (const [day, p] of [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (const [regime, r] of Object.entries(p.regimes)) {
      const s = summarize(r);
      series.push({ day, regime, invocations: s.invocations, zero_share: s.zero_share, p50: s.p50, p90: s.p90, turns: s.turns, turn_p50: s.turn_p50 });
    }
  }
  const inputRow = (r: ThinkingRegime, k: string) => { const row = r.input?.[k]; return row && row.turns > 0 ? quantile(row.hist, row.zero, 0.5) : null; };
  const input_scaling: InputScaling[] = Object.entries(overall.input ?? {}).map(([k, row]) => ({ k, row })).sort((a, b) => Number(a.k) - Number(b.k)).map(({ k, row }) => ({
    input_below: 2 ** (Number(k) + 1), turns: row.turns, mean_incoming: row.incoming / row.turns,
    p50: inputRow(overall, k), per_1k: row.incoming > 0 ? (row.thinking / row.incoming) * 1000 : null,
    earlier_p50: Number.isNaN(split) ? null : inputRow(halves[0], k), later_p50: Number.isNaN(split) ? null : inputRow(halves[1], k),
  }));
  return {
    input_scaling,
    coverage: { measured: overall.invocations, unmeasured: all.unmeasured, sessions: sessions.length, sessions_measured: measuredSessions },
    overall: summarize(overall),
    regimes: Object.entries(all.regimes).map(([k, r]) => regimeReport(k, r)).sort((a, b) => b.invocations - a.invocations),
    drift: Number.isNaN(split) ? null : { at: new Date(split).toISOString(), earlier: summarize(halves[0]), later: summarize(halves[1]) },
    drift_by: Number.isNaN(split) ? [] : driftByOf(halfRows),
    trend: trendOf(dayAll),
    series,
  };
}
