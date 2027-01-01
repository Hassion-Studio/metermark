/**
 * The Metermark MCP server: the read API as tools, so any MCP client — Claude, Cursor, ChatGPT,
 * an agent your team already runs — can ask the org's ledger questions. One server per request
 * (stateless streamable HTTP; see app/api/mcp/route.ts), scoped to the authenticated principal's
 * org. Every tool is read-only; every answer is labels and numbers computed by the same code as
 * the dashboard, and there is no prompt content anywhere to return.
 *
 * Errors surface as tool errors with the API's fixed messages — never an input value, never a
 * stack trace.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AuthError, type Principal } from "@/lib/auth/request";
import { loadTaxonomyContext } from "@/lib/classify/service";
import { auditSink } from "@/lib/audit";
import { datasetForPrincipal } from "@/lib/data/access";
import type { Dataset } from "@/lib/dashboard/types";
import { HttpError } from "@/lib/http";
import { resolvePeriod } from "@/lib/query/period";
import {
  askOf, benchmarksFor, thinkingOf, contextFor, hintFor, overviewOf, peopleOf, personOf, SESSIONS_MAX_LIMIT, sessionOf, sessionsOf, taxonomyOf, type QueryContext,
} from "@/lib/query/service";

export const MCP_SERVER_NAME = "metermark";
export const MCP_SERVER_VERSION = "1.0.0";

export const MCP_TOOLS = [
  "get_overview", "list_people", "get_person", "list_sessions", "get_session", "query_benchmarks", "get_thinking", "ask", "get_taxonomy",
] as const;
export type McpToolName = (typeof MCP_TOOLS)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const periodShape = {
  period: z.enum(["7d", "30d", "90d"]).optional().describe("Preset window ending today: 7d, 30d (default), or 90d. Ignored when from/to are given."),
  from: z.string().regex(DAY).optional().describe("First day of an explicit range, YYYY-MM-DD."),
  to: z.string().regex(DAY).optional().describe("Last day of an explicit range, YYYY-MM-DD (default: today)."),
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

function ok(result: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], structuredContent: result as Record<string, unknown> };
}

function fail(err: unknown): CallToolResult {
  const known = err instanceof HttpError || err instanceof AuthError;
  if (!known) console.error("[mcp] tool error", { error: err instanceof Error ? err.name : typeof err });
  return { content: [{ type: "text", text: known ? err.message : "internal error" }], isError: true };
}

async function run(fn: () => Promise<object>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export function buildMcpServer(principal: Principal, opts: { requestId?: string | null } = {}): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      instructions:
        `Metermark is ${principal.org.name}'s AI usage ledger: cost, outcomes, intent, and practice for every AI coding session, across every tool. ` +
        "Everything is labels and numbers; there is no prompt or transcript content to retrieve. " +
        "Start with get_overview for the period's totals, list_people to see who is in the org, get_person for one person, " +
        "query_benchmarks to find who the rest should learn from and which habit they are missing, get_thinking for how much reasoning each model actually delivered at each effort setting and whether that is moving, ask for a plain-English question with the query it ran, " +
        "and list_sessions / get_session for the ledger itself. Every answer names the period it covers; cohorts under the minimum size never name people. " +
        "Answers carry `access`: \"org\" when the caller is an owner or admin (or on a personal account), \"self\" when they are a member — then aggregates are the organization's but people, sessions and benchmarks name only the caller, and asking about anyone else is refused. " +
        "While nothing has been ingested yet every answer also carries a `hint` with the commands to run on the laptop; this server cannot ingest on anyone's behalf.",
    },
  );

  // The dataset arrives already shaped for the caller's role (lib/data/access.ts): a member of a
  // company org gets org aggregates and only their own person-level rows; nothing here re-checks.
  const dataset = (): Promise<Dataset> => datasetForPrincipal(principal);
  // Cross-person reads are reported by the query layer; this is the only place that names the channel.
  const audit = auditSink(principal, { via: "mcp", requestId: opts.requestId ?? null });
  const context = async (p: { period?: string; from?: string; to?: string }): Promise<QueryContext> =>
    contextFor(await dataset(), resolvePeriod(p), audit);
  // While the org is empty every answer carries the same `hint`: what to run, and that this server cannot ingest.
  const withHint = <T extends object>(ds: Dataset, result: T): T & { hint?: string } => ({ ...result, ...hintFor(ds) });

  server.registerTool("get_overview", {
    title: "Org overview",
    description: "The organization's ledger for a period: spend and the previous period's, sessions, people, tools, spend by intent / vendor / model tier / project / work kind, the KPIs the dashboard leads with (seat leverage, cost per outcome, minutes per prompt, coverage, delegation), cache economics, adoption, spend concentration, topics gaining and fading, and the week's narrative.",
    inputSchema: periodShape,
    annotations: READ_ONLY,
  }, (args) => run(async () => overviewOf(await context(args))));

  server.registerTool("list_people", {
    title: "People in the org",
    description: "Everyone the ledger knows about for the period, one row each: spend and share, sessions, top intent and model, outcomes per $100, minutes per prompt, tools, last active. Sorted by spend.",
    inputSchema: periodShape,
    annotations: READ_ONLY,
  }, (args) => run(async () => { const ctx = await context(args); return withHint(ctx.ds, { access: ctx.ds.viewer ?? { scope: "org", email: null }, people: peopleOf(ctx) }); }));

  server.registerTool("get_person", {
    title: "One person",
    description: "One person's ledger for the period and where they sit in the org: rank and share, profile (outcomes per $100, minutes per prompt, accept rate, leverage), spend by intent / project / vendor, practice habits averaged over their sessions, and a per-day timeline per tool.",
    inputSchema: { email: z.string().trim().min(3).describe("The person's email, as it appears in list_people."), ...periodShape },
    annotations: READ_ONLY,
  }, (args) => run(async () => {
    const ctx = await context(args);
    const person = personOf(ctx, args.email);
    if (!person) throw new HttpError(404, "not_found", "no such person in this organization");
    return withHint(ctx.ds, person);
  }));

  server.registerTool("list_sessions", {
    title: "Session ledger",
    description: "Sessions in the period, newest first, with filters. Each row is labels and numbers: who, when, tool, model mix, tokens, cost, intent and topics, work relatedness, an eight-word label, the practice rubric, and outcomes (commits, PRs, files, lines). Paged.",
    inputSchema: {
      ...periodShape,
      email: z.string().trim().optional().describe("Only this person's sessions."),
      intent: z.string().trim().optional().describe("Only this intent label (see get_taxonomy)."),
      harness: z.string().trim().optional().describe("Only this tool, e.g. claude-code, codex, cursor."),
      project: z.string().trim().optional().describe("Only this mapped project."),
      work: z.enum(["work", "personal", "unattributed"]).optional().describe("Only this work relatedness."),
      automated: z.boolean().optional().describe("true: only automated (cron/SDK) sessions; false: only people. Default: both."),
      limit: z.number().int().min(1).max(SESSIONS_MAX_LIMIT).optional().describe(`Rows per page (default 100, max ${SESSIONS_MAX_LIMIT}).`),
      offset: z.number().int().min(0).optional().describe("Rows to skip."),
    },
    annotations: READ_ONLY,
  }, (args) => run(async () => { const ctx = await context(args); return withHint(ctx.ds, sessionsOf(ctx, args)); }));

  server.registerTool("get_session", {
    title: "One session",
    description: "One session record by id: every label and number the ledger holds for it. There is no transcript to fetch.",
    inputSchema: { session_id: z.string().trim().min(1) },
    annotations: READ_ONLY,
  }, (args) => run(async () => {
    const ds = await dataset();
    const session = sessionOf({ ds, audit }, args.session_id);
    if (!session) throw new HttpError(404, "not_found", "no such session in this organization");
    return withHint(ds, session);
  }));

  server.registerTool("query_benchmarks", {
    title: "Benchmarks: who to learn from",
    description: "Per intent cohort, the top quartile by outcomes per dollar against the rest: cost and turns per outcome, premium-model, cache and subagent share, the practice rubric, and the differential — including the single habit with the widest gap. Optionally narrowed to a team or an intent, or centred on one person (their cohorts and the sessions where each habit slipped). Cohorts under min_n sessions name nobody.",
    inputSchema: {
      ...periodShape,
      team: z.string().trim().optional().describe("Only people on this team."),
      intent: z.string().trim().optional().describe("Only this intent cohort."),
      email: z.string().trim().optional().describe("Centre the answer on this person."),
    },
    annotations: READ_ONLY,
  }, (args) => run(async () => { const ctx = await context(args); return withHint(ctx.ds, benchmarksFor(ctx, args)); }));

  server.registerTool("get_thinking", {
    title: "Delivered thinking",
    description: "How much reasoning the models actually performed, per model × effort setting: thinking tokens per invocation (one uninterrupted run) and per turn (the sum across a turn's invocations) at p50 / p75 / p90, the longest run, the share of invocations and turns with zero thinking, power-of-two distributions, how fragmented a turn's thinking is as turns grow, the earlier half of the period against the later (`drift`), that change recomputed with every turn, day, session, or project weighted equally (`drift_by`: if they agree, the workload did not fake it), `input_scaling` (median turn thinking and thinking per 1,000 incoming tokens by how much text arrived during the turn: thinking that grows slower than the input is reasoning dilution), a smoothed daily `trend`, and the raw daily `series`. `coverage.unmeasured` counts invocations whose tool reported no thinking count: unknown, never zero. Token counts only; no reasoning text exists here.",
    inputSchema: {
      ...periodShape,
      model: z.string().trim().optional().describe("Only this model, as named in the answer's `regimes[].model` (e.g. claude-fable-5)."),
      effort: z.string().trim().optional().describe("Only this effort setting: low, medium, high, xhigh, max, or unknown."),
    },
    annotations: READ_ONLY,
  }, (args) => run(async () => { const ctx = await context(args); return withHint(ctx.ds, thinkingOf(ctx, args)); }));

  server.registerTool("ask", {
    title: "Ask in plain English",
    description: "A plain-English question about the period, answered from the ledger: the query it maps to, a one-line explanation, the columns and rows. Covers the questions the dashboard answers (most expensive project, spend by intent, cache savings, who is most efficient, and so on); an unmatched question returns the catalogue so you can rephrase.",
    inputSchema: { question: z.string().trim().min(1).max(500), ...periodShape },
    annotations: READ_ONLY,
  }, (args) => run(async () => { const ctx = await context(args); return withHint(ctx.ds, askOf(ctx, args.question)); }));

  server.registerTool("get_taxonomy", {
    title: "Taxonomy",
    description: "The labels this organization's sessions are classified into: intents with descriptions, work kinds, the practice rubric, and the tools the ledger names.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => run(async () => withHint(await dataset(), taxonomyOf((await loadTaxonomyContext(principal.orgId)).taxonomy))));

  return server;
}
