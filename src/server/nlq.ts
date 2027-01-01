/**
 * Natural-language query over the session-record store.
 * Question → (model) → single read-only SQL → executed on a read-only connection.
 * The model sees the schema and aggregate hints, never any prompt content (there is none stored).
 */
import type { Database } from "bun:sqlite";
import { callJson, DEFAULT_NLQ_MODEL, type Backend } from "../classify/backends.ts";

export const SCHEMA_DOC = `
Table sessions — one row per AI assistant session across tools. SQLite.
  session_id TEXT, source TEXT ('claude-code-local' | 'claude-code-otel' | 'codex-local' | 'cursor-local' | 'cursor-cli-local')
  vendor TEXT (anthropic | openai | cursor | google | github), harness TEXT (claude-code | codex | cursor | cursor-cli)
  user_email TEXT, team TEXT
  started_at TEXT (ISO 8601 UTC), ended_at TEXT, duration_s INTEGER (wall clock), active_ms INTEGER (agent working time)
  human_turns INTEGER (prompts a person typed), assistant_turns INTEGER
  surface TEXT (cli, vscode…), auth_mode TEXT (oauth = subscription, api-key, bedrock…), app_version TEXT
  primary_model TEXT (e.g. claude-fable-5, claude-opus-5, gpt-5.5, gpt-5.6-sol), models_json TEXT (JSON: model → {requests,input,output,cache_write_5m,cache_write_1h,cache_read,cost_usd})
  input_tokens, output_tokens, cache_write_tokens, cache_read_tokens INTEGER
  cost_usd REAL — API-equivalent spend at list price; cost_basis TEXT ('list' = fully priced, 'partial' = some tokens unpriced e.g. Cursor samples, 'unpriced' = no price); subagent_cost_usd REAL is the part spent by subagents
  api_requests INTEGER, tool_calls INTEGER, tools_json TEXT (JSON: tool name → calls), subagent_count INTEGER
  thinking_json TEXT (delivered thinking tokens; NULL when the tool reports no counts. JSON {unmeasured, regimes: {"<model>|<effort>": {invocations, zero, tokens, max, turns, turn_zero, turn_max, input, …}}}: invocations = API requests measured, zero = those that did no thinking, tokens = thinking tokens summed, max = longest single run. Percentiles come from GET /api/thinking, not SQL)
  automated INTEGER (1 = started by a cron/SDK job, not a person; exclude with automated = 0 for any per-person question), automation_basis TEXT
  project TEXT, repo TEXT, git_branch TEXT, languages_json TEXT (JSON: file extension → edits)
  intent TEXT (build-feature, fix-bug, refactor, test-qa, infra-devops, data-analysis, research, writing-docs, product-planning, design, ops-admin, learning, other; NULL if unlabeled)
  intents_json TEXT (JSON array of {label, share}), topics_json TEXT (JSON array of strings)
  work_relatedness TEXT (work | personal | unattributed | NULL), work_confidence REAL, work_basis TEXT (correction | rule:… | org:… | root:… | personal-root:… | domain:… | model), label TEXT (short description)
  semantic_coverage TEXT (full | metadata | none)
  commits, pushes, prs, files_edited, lines_added, lines_removed INTEGER
  outcomes_json TEXT (JSON: non-git outputs by kind → count; kinds are docs, analyses, reviews, tickets, decisions, designs; '{}' when none or from an agent before profile v3)
  timeline_json TEXT (JSON {prompts: [seconds from started_at], tools: {name: [seconds]}}; NULL when not recorded)
Notes: use date(started_at) for daily grouping; json_each(topics_json) to expand topics; json_extract(models_json, '$."claude-opus-5".cost_usd') for per-model cost; json_each(thinking_json, '$.regimes') to expand regimes (key = 'model|effort', json_extract(value, '$.zero') etc.).

Table usage_days — org-tier rollups from vendor admin APIs, one row per user per day per source.
  source TEXT ('cursor-admin' | 'claude-code-analytics'), vendor TEXT, harness TEXT
  user_email TEXT (canonicalized — same person as sessions.user_email), team TEXT, day TEXT (YYYY-MM-DD)
  sessions INTEGER, requests INTEGER, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens INTEGER
  cost_usd REAL (vendor-reported; cost_basis 'actual' when billed/estimated by the vendor, else 'unpriced')
  models_json TEXT (JSON: model → usage), lines_added, lines_removed, commits, prs INTEGER
  tool_accepts, tool_rejects, tabs_shown, tabs_accepted INTEGER
Caution: usage_days (org view) and sessions (deep local view) overlap for people whose machines feed
local collectors — the same work can appear in both tables. Answer from ONE table per question; never
SUM cost or tokens across both. Team-wide questions → usage_days; intent/project questions → sessions.
`;

const SCHEMA = {
  type: "object", additionalProperties: false, required: ["sql", "explanation"],
  properties: {
    sql: { type: "string", description: "One SQLite SELECT (or WITH … SELECT) statement. No semicolons, no writes." },
    explanation: { type: "string", maxLength: 300, description: "One sentence on how the query answers the question and any assumption." },
  },
};

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|attach|detach|pragma|replace|vacuum|reindex|load_extension)\b/i;

export function guardSql(sql: string): string {
  let s = sql.trim().replace(/;\s*$/, "");
  if (s.includes(";")) throw new Error("multiple statements are not allowed");
  if (!/^\s*(select|with)\b/i.test(s)) throw new Error("only SELECT queries are allowed");
  if (FORBIDDEN.test(s)) throw new Error("query contains a forbidden keyword");
  if (!/\blimit\b/i.test(s)) s += " LIMIT 200";
  return s;
}

export interface NlqResult { sql: string; explanation: string; columns: string[]; rows: unknown[][]; ms: number }

export async function answer(question: string, ro: Database, opts: { model?: string; backend?: Backend } = {}): Promise<NlqResult> {
  const t0 = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const out = (await callJson({
    system: [
      "You translate questions about AI usage telemetry into a single SQLite SELECT statement.",
      "Return only the statement and a one-sentence explanation. Prefer readable column aliases. Round money to 2 decimals with round(). Order results meaningfully. Cap at 200 rows.",
      `Today is ${today}. 'Last week' means the trailing 7 days.`,
      "Schema:", SCHEMA_DOC,
    ].join("\n"),
    user: question,
    schema: SCHEMA,
    model: opts.model ?? DEFAULT_NLQ_MODEL,
    maxTokens: 1200,
  }, opts.backend)) as { sql: string; explanation: string };
  const sql = guardSql(out.sql);
  const stmt = ro.query(sql);
  const rows = stmt.values() as unknown[][];
  const columns = stmt.columnNames;
  return { sql, explanation: out.explanation, columns, rows, ms: Date.now() - t0 };
}
