/**
 * The team view: one row per person, across every tap that can see them.
 *
 * Two sides that never sum. `sessions` is the deep local view (people whose machines feed a tap):
 * spend, outcomes, intent mix, practice. `usage_days` is the org view from vendor admin APIs:
 * billed dollars, accept rates, lines — for everyone, but with no idea what the work was. Both
 * are keyed by the canonical email from config/identity.json, so one human is one row whichever
 * side sees them, and each row says which sides did.
 *
 * "Effective" is deliberately two axes — volume (what they got done) and efficiency (what it took) —
 * rather than one opaque score. The practice rubric is the why.
 */
import type { Database } from "bun:sqlite";
import { PRICES, canonicalModel } from "../pricing.ts";
import type { IdentityConfig } from "../identity.ts";
import { personOf } from "../identity.ts";
import { PRACTICE_KEYS } from "../schema.ts";

/** A model is "premium" when its output list price is in the top tier — the ones worth reserving for hard work. */
const PREMIUM_OUTPUT_PER_M = 20;
export const isPremium = (model: string): boolean => (PRICES[canonicalModel(model) ?? model]?.output ?? 0) >= PREMIUM_OUTPUT_PER_M;

export interface TeamRow {
  email: string; person: string | null; team: string | null;
  sources: string[]; harnesses: string[];
  // local side (sessions, people only)
  sessions: number; cost: number; active_ms: number; human_turns: number; api_requests: number;
  commits: number; prs: number; lines_added: number; lines_removed: number; files_edited: number;
  input_tokens: number; output_tokens: number; cache_read_tokens: number;
  premium_cost: number; labeled: number;
  intents: { label: string; cost: number; share: number }[];
  practice: Record<string, number> | null; practice_scored: number;
  weekly: { week: string; cost: number }[];
  first_at: string | null; last_at: string | null;
  // org side (usage_days)
  admin: { sources: string[]; days: number; cost_actual: number; cost_estimated: number; sessions: number; lines_added: number; commits: number; prs: number; accept_rate: number | null; tab_accept_rate: number | null } | null;
  // derived
  outcomes: number; cost_per_outcome: number | null; turns_per_outcome: number | null; outcomes_per_100: number | null;
  cache_share: number | null; premium_share: number | null; cost_per_active_hour: number | null;
}

export function teamRows(db: Database, opts: { from?: string | null; to?: string | null; idcfg: IdentityConfig | null }): TeamRow[] {
  const parts: string[] = ["automated = 0"]; const params: string[] = [];
  if (opts.from) { parts.push("started_at >= ?"); params.push(opts.from); }
  if (opts.to) { parts.push("started_at < ?"); params.push(opts.to); }
  const where = parts.join(" AND ");
  const q = <T>(sql: string, p: unknown[] = params) => db.query(sql).all(...(p as never[])) as T[];

  const rows = new Map<string, TeamRow>();
  const row = (email: string): TeamRow => {
    let r = rows.get(email);
    if (!r) {
      const p = personOf(email, opts.idcfg);
      r = { email, person: p?.person ?? null, team: p?.team ?? null, sources: [], harnesses: [], sessions: 0, cost: 0, active_ms: 0, human_turns: 0, api_requests: 0, commits: 0, prs: 0, lines_added: 0, lines_removed: 0, files_edited: 0,
        input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, premium_cost: 0, labeled: 0, intents: [], practice: null, practice_scored: 0, weekly: [], first_at: null, last_at: null, admin: null,
        outcomes: 0, cost_per_outcome: null, turns_per_outcome: null, outcomes_per_100: null, cache_share: null, premium_share: null, cost_per_active_hour: null };
      rows.set(email, r);
    }
    return r;
  };

  // local side
  for (const s of q<any>(`SELECT COALESCE(user_email,'unknown') email, COUNT(*) sessions, SUM(cost_usd) cost, SUM(active_ms) active_ms, SUM(human_turns) human_turns, SUM(api_requests) api_requests,
      SUM(commits) commits, SUM(prs) prs, SUM(lines_added) lines_added, SUM(lines_removed) lines_removed, SUM(files_edited) files_edited,
      SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens, SUM(cache_read_tokens) cache_read_tokens, SUM(classified_at IS NOT NULL) labeled,
      MIN(started_at) first_at, MAX(ended_at) last_at, GROUP_CONCAT(DISTINCT source) sources, GROUP_CONCAT(DISTINCT harness) harnesses
    FROM sessions WHERE ${where} GROUP BY 1`)) {
    const r = row(s.email);
    Object.assign(r, { sessions: s.sessions, cost: s.cost, active_ms: s.active_ms, human_turns: s.human_turns, api_requests: s.api_requests, commits: s.commits, prs: s.prs, lines_added: s.lines_added, lines_removed: s.lines_removed, files_edited: s.files_edited,
      input_tokens: s.input_tokens, output_tokens: s.output_tokens, cache_read_tokens: s.cache_read_tokens, labeled: s.labeled, first_at: s.first_at, last_at: s.last_at,
      sources: String(s.sources ?? "").split(",").filter(Boolean), harnesses: String(s.harnesses ?? "").split(",").filter(Boolean) });
  }
  for (const m of q<any>(`SELECT COALESCE(user_email,'unknown') email, j.key model, SUM(json_extract(j.value,'$.cost_usd')) cost FROM sessions s, json_each(s.models_json) j WHERE ${where} GROUP BY 1, 2`))
    if (isPremium(m.model)) row(m.email).premium_cost += m.cost;
  const intentsBy = new Map<string, { label: string; cost: number }[]>();
  for (const i of q<any>(`SELECT COALESCE(user_email,'unknown') email, intent, SUM(cost_usd) cost FROM sessions WHERE ${where} AND intent IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC`))
    (intentsBy.get(i.email) ?? intentsBy.set(i.email, []).get(i.email)!).push({ label: i.intent, cost: i.cost });
  for (const [email, list] of intentsBy) { const tot = list.reduce((a, x) => a + x.cost, 0) || 1; row(email).intents = list.slice(0, 4).map((x) => ({ ...x, share: x.cost / tot })); }
  for (const p of q<any>(`SELECT COALESCE(user_email,'unknown') email, COUNT(*) scored, ${PRACTICE_KEYS.map((k) => `AVG(json_extract(practice_json,'$.${k}')) ${k}`).join(", ")} FROM sessions WHERE ${where} AND practice_json IS NOT NULL GROUP BY 1`)) {
    const r = row(p.email); r.practice_scored = p.scored; r.practice = Object.fromEntries(PRACTICE_KEYS.map((k) => [k, p[k]]));
  }
  for (const w of q<any>(`SELECT COALESCE(user_email,'unknown') email, strftime('%Y-W%W', started_at) week, SUM(cost_usd) cost FROM sessions WHERE ${where} GROUP BY 1, 2 ORDER BY 2`)) row(w.email).weekly.push({ week: w.week, cost: w.cost });

  // org side
  const dparts: string[] = []; const dparams: string[] = [];
  if (opts.from) { dparts.push("day >= ?"); dparams.push(opts.from.slice(0, 10)); }
  if (opts.to) { dparts.push("day < ?"); dparams.push(opts.to.slice(0, 10)); }
  const dwhere = dparts.length ? dparts.join(" AND ") : "1=1";
  for (const d of q<any>(`SELECT user_email email, COUNT(DISTINCT day) days, GROUP_CONCAT(DISTINCT source) sources, SUM(CASE WHEN cost_basis='actual' THEN cost_usd ELSE 0 END) cost_actual, SUM(CASE WHEN cost_basis!='actual' THEN cost_usd ELSE 0 END) cost_estimated,
      SUM(sessions) sessions, SUM(lines_added) lines_added, SUM(commits) commits, SUM(prs) prs, SUM(tool_accepts) acc, SUM(tool_rejects) rej, SUM(tabs_shown) tabs, SUM(tabs_accepted) tabs_acc
    FROM usage_days WHERE ${dwhere} GROUP BY 1`, dparams)) {
    const r = row(d.email);
    r.admin = { sources: String(d.sources ?? "").split(",").filter(Boolean), days: d.days, cost_actual: d.cost_actual, cost_estimated: d.cost_estimated, sessions: d.sessions, lines_added: d.lines_added, commits: d.commits, prs: d.prs,
      accept_rate: d.acc + d.rej > 0 ? d.acc / (d.acc + d.rej) : null, tab_accept_rate: d.tabs > 0 ? d.tabs_acc / d.tabs : null };
  }

  // derived
  for (const r of rows.values()) {
    r.outcomes = r.commits + r.prs;
    r.cost_per_outcome = r.outcomes ? r.cost / r.outcomes : null;
    r.turns_per_outcome = r.outcomes ? r.human_turns / r.outcomes : null;
    r.outcomes_per_100 = r.cost > 0 ? (r.outcomes / r.cost) * 100 : null;
    const ctx = r.input_tokens + r.cache_read_tokens;
    r.cache_share = ctx > 0 ? r.cache_read_tokens / ctx : null;
    r.premium_share = r.cost > 0 ? r.premium_cost / r.cost : null;
    r.cost_per_active_hour = r.active_ms > 0 ? r.cost / (r.active_ms / 3.6e6) : null;
  }
  return [...rows.values()].sort((a, b) => b.outcomes - a.outcomes || b.cost - a.cost);
}
