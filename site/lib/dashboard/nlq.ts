/**
 * "Ask your usage anything" — demo edition. In the product a question becomes one read-only
 * SELECT written by the query model and run on a read-only connection (src/server/nlq.ts). The demo
 * has no model behind it, so it answers a fixed catalogue: each entry carries the SQL the product
 * would run and computes the same rows from the in-memory dataset, so numbers agree with the cards.
 */
import { fmtLedger } from "./format";
import { intentName } from "./taxonomy";
import type { Stats } from "./stats";
import type { Dataset } from "./types";

export interface NlqAnswer { question: string; sql: string; explanation: string; columns: string[]; rows: (string | number)[][]; matched: boolean; ms: number }

interface Entry { q: string; keywords: string[]; sql: string; explanation: string; run: (st: Stats, ds: Dataset) => { columns: string[]; rows: (string | number)[][] } }

const money = (n: number) => +n.toFixed(2);
const sum = <T,>(a: T[], f: (x: T) => number) => a.reduce((s, x) => s + f(x), 0);

export const CATALOGUE: Entry[] = [
  {
    q: "Which project cost the most this period?",
    keywords: ["project", "cost", "most", "expensive"],
    sql: `SELECT COALESCE(project,'(unmapped)') AS project, ROUND(SUM(cost_usd),2) AS spend_usd, COUNT(*) AS sessions, SUM(commits) AS commits\nFROM sessions WHERE started_at >= :from\nGROUP BY 1 ORDER BY 2 DESC LIMIT 10`,
    explanation: "Sums list-equivalent spend per mapped project for sessions in the period.",
    run: (st) => ({ columns: ["project", "spend_usd", "sessions", "commits"], rows: st.dollar.project.slice(0, 10).map((p) => [p.name, money(p.cost), p.sessions, sum(st.sessions.filter((s) => (s.project ?? "(unmapped)") === p.key), (s) => s.commits)]) }),
  },
  {
    q: "Spend by intent for work sessions only",
    keywords: ["intent", "work", "kind"],
    sql: `SELECT intent, ROUND(SUM(cost_usd),2) AS spend_usd, COUNT(*) AS sessions\nFROM sessions WHERE started_at >= :from AND work_relatedness = 'work' AND intent IS NOT NULL\nGROUP BY 1 ORDER BY 2 DESC`,
    explanation: "Restricts to labeled sessions placed as work (by rule, remote, or the classifier), then groups by intent.",
    run: (st) => { const ss = st.sessions.filter((s) => s.intent && s.work_relatedness === "work"); const m = new Map<string, { c: number; n: number }>(); for (const s of ss) { const v = m.get(s.intent!) ?? { c: 0, n: 0 }; v.c += s.cost_usd; v.n++; m.set(s.intent!, v); } return { columns: ["intent", "spend_usd", "sessions"], rows: [...m.entries()].sort((a, b) => b[1].c - a[1].c).map(([k, v]) => [k, money(v.c), v.n]) }; },
  },
  {
    q: "Which sessions produced the most commits per dollar?",
    keywords: ["commits", "dollar", "sessions", "produced", "efficient"],
    sql: `SELECT label, project, commits, ROUND(cost_usd,2) AS spend_usd, ROUND(commits/cost_usd,2) AS commits_per_usd\nFROM sessions WHERE started_at >= :from AND commits > 0 AND cost_usd > 1\nORDER BY commits_per_usd DESC LIMIT 10`,
    explanation: "Ranks labeled sessions with at least one commit by commits per dollar; tiny sessions are excluded to avoid noise.",
    run: (st) => ({ columns: ["label", "project", "commits", "spend_usd", "commits_per_usd"], rows: st.sessions.filter((s) => s.commits > 0 && s.cost_usd > 1).map((s) => [s.label ?? "(unlabeled)", s.project ?? "—", s.commits, money(s.cost_usd), +(s.commits / s.cost_usd).toFixed(2)] as (string | number)[]).sort((a, b) => (b[4] as number) - (a[4] as number)).slice(0, 10) }),
  },
  {
    q: "How much did subagents cost per project?",
    keywords: ["subagent", "subagents", "agents", "delegation", "project"],
    sql: `SELECT COALESCE(project,'(unmapped)') AS project, ROUND(SUM(subagent_cost_usd),2) AS subagent_usd, ROUND(SUM(cost_usd),2) AS total_usd,\n       ROUND(100.0*SUM(subagent_cost_usd)/SUM(cost_usd),1) AS pct\nFROM sessions WHERE started_at >= :from GROUP BY 1 HAVING SUM(subagent_cost_usd) > 0 ORDER BY 2 DESC`,
    explanation: "Subagent spend is the part of each session's cost executed by spawned agents; shown next to the project's total.",
    run: (st) => { const m = new Map<string, { s: number; t: number }>(); for (const x of st.sessions) { const k = x.project ?? "(unmapped)"; const v = m.get(k) ?? { s: 0, t: 0 }; v.s += x.subagent_cost_usd; v.t += x.cost_usd; m.set(k, v); } return { columns: ["project", "subagent_usd", "total_usd", "pct"], rows: [...m.entries()].filter(([, v]) => v.s > 0).sort((a, b) => b[1].s - a[1].s).map(([k, v]) => [k, money(v.s), money(v.t), +((100 * v.s) / v.t).toFixed(1)]) }; },
  },
  {
    q: "Daily spend for the last 14 days",
    keywords: ["daily", "day", "days", "14", "trend"],
    sql: `SELECT date(started_at,'localtime') AS day, ROUND(SUM(cost_usd),2) AS spend_usd, COUNT(*) AS sessions, COUNT(DISTINCT user_email) AS people\nFROM sessions WHERE started_at >= date('now','-14 days') GROUP BY 1 ORDER BY 1 DESC`,
    explanation: "One row per local calendar day for the trailing two weeks.",
    run: (st, ds) => { const from = new Date(st.period.to.getTime() - 14 * 86400_000); const m = new Map<string, { c: number; n: number; p: Set<string> }>(); for (const s of ds.sessions) { const d = new Date(s.started_at); if (d < from) continue; const k = d.toLocaleDateString(undefined, { month: "short", day: "numeric" }); const v = m.get(k) ?? { c: 0, n: 0, p: new Set() }; v.c += s.cost_usd; v.n++; if (s.user_email) v.p.add(s.user_email); m.set(k, v); } return { columns: ["day", "spend_usd", "sessions", "people"], rows: [...m.entries()].map(([k, v]) => [k, money(v.c), v.n, v.p.size]) }; },
  },
  {
    q: "What share of spend is cache reads vs output tokens?",
    keywords: ["cache", "reads", "output", "tokens", "share"],
    sql: `WITH m AS (SELECT j.key AS model, SUM(json_extract(j.value,'$.cache_read')) AS cr, SUM(json_extract(j.value,'$.output')) AS out, SUM(json_extract(j.value,'$.input')) AS inp\n           FROM sessions s, json_each(s.models_json) j WHERE s.started_at >= :from GROUP BY 1)\nSELECT model, cr AS cache_read_tokens, out AS output_tokens, inp AS input_tokens FROM m ORDER BY cr DESC`,
    explanation: "Expands models_json per session and sums token classes by model; prices are applied client-side from src/pricing.ts.",
    run: (st) => { const m = new Map<string, { cr: number; out: number; inp: number }>(); for (const s of st.sessions) for (const [k, u] of Object.entries(s.models)) { const v = m.get(k) ?? { cr: 0, out: 0, inp: 0 }; v.cr += u.cache_read; v.out += u.output; v.inp += u.input; m.set(k, v); } return { columns: ["model", "cache_read_tokens", "output_tokens", "input_tokens"], rows: [...m.entries()].sort((a, b) => b[1].cr - a[1].cr).map(([k, v]) => [k, v.cr, v.out, v.inp]) }; },
  },
  {
    q: "Which team spends the most on research?",
    keywords: ["team", "research", "spends"],
    sql: `SELECT team, ROUND(SUM(cost_usd),2) AS research_usd, COUNT(*) AS sessions\nFROM sessions WHERE started_at >= :from AND intent = 'research' GROUP BY 1 ORDER BY 2 DESC`,
    explanation: "Filters to sessions labeled research and groups by each person's team.",
    run: (st) => { const m = new Map<string, { c: number; n: number }>(); for (const s of st.sessions.filter((x) => x.intent === "research")) { const k = s.team ?? "—"; const v = m.get(k) ?? { c: 0, n: 0 }; v.c += s.cost_usd; v.n++; m.set(k, v); } return { columns: ["team", "research_usd", "sessions"], rows: [...m.entries()].sort((a, b) => b[1].c - a[1].c).map(([k, v]) => [k, money(v.c), v.n]) }; },
  },
  {
    q: "Compare vendor-reported dollars with our local estimate by tool",
    keywords: ["vendor", "reported", "admin", "compare", "local", "estimate", "drift", "reconcile"],
    sql: `SELECT u.harness, ROUND(SUM(u.cost_usd),2) AS admin_usd, ROUND(SUM(l.local_usd),2) AS local_usd\nFROM usage_days u JOIN (SELECT user_email, harness, date(started_at,'localtime') AS day, SUM(cost_usd) AS local_usd FROM sessions GROUP BY 1,2,3) l\n  ON l.user_email = u.user_email AND l.harness = u.harness AND l.day = u.day\nWHERE u.day >= :from GROUP BY 1`,
    explanation: "Joins the two tables on person + tool + day and shows both figures side by side. They are compared, never summed.",
    run: (st) => { const m = new Map<string, { a: number; l: number }>(); for (const r of st.reconciliation.rows) { const v = m.get(r.harness) ?? { a: 0, l: 0 }; v.a += r.adminUsd; v.l += r.localUsd; m.set(r.harness, v); } return { columns: ["harness", "admin_usd", "local_usd"], rows: [...m.entries()].map(([k, v]) => [k, money(v.a), money(v.l)]) }; },
  },
];

export function askDemo(question: string, st: Stats, ds: Dataset): NlqAnswer {
  const t0 = performance.now();
  const words = question.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let best: Entry | null = null, bestScore = 0;
  for (const e of CATALOGUE) {
    const exact = e.q.toLowerCase() === question.trim().toLowerCase();
    const score = exact ? 100 : e.keywords.filter((k) => words.includes(k)).length;
    if (score > bestScore) { best = e; bestScore = score; }
  }
  if (!best || bestScore < 2) {
    return { question, matched: false, sql: "", explanation: "", columns: [], rows: [], ms: performance.now() - t0 };
  }
  const { columns, rows } = best.run(st, ds);
  return { question, matched: true, sql: best.sql.replace(/:from/g, `'${st.period.from.toISOString()}'`), explanation: best.explanation, columns, rows, ms: performance.now() - t0 };
}

export const isMoneyColumn = (c: string): boolean => /usd|cost|spend/i.test(c);
export const fmtCell = (v: string | number, col: string): string => (typeof v === "number" ? (isMoneyColumn(col) ? fmtLedger(v) : Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(2)) : col === "intent" ? intentName(v) : v);
