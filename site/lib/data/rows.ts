/**
 * Postgres row ⇄ core record. The Drizzle schema is camelCase with jsonb leaves; the wire and UI
 * contract is `SessionRecord` / `UsageDay` from @metermark/core (snake_case, ISO timestamps).
 * `sessions.vendor_org_id` is the record's `org_id` (the AI vendor's org); `sessions.org_id` is
 * the Metermark tenant and never appears in a record.
 */
import type { IntentShare, ModelUsage, Practice, SessionRecord, UsageDay } from "@metermark/core/schema";
import type { Labels } from "@metermark/core/dimensions";
import type { Outcomes, Timeline } from "@metermark/core/outcomes";
import type { ThinkingProfile } from "@metermark/core/thinking";
import type { schema } from "@/db/client";

type SessionInsert = typeof schema.sessions.$inferInsert;
type SessionRow = typeof schema.sessions.$inferSelect;
type UsageDayInsert = typeof schema.usageDays.$inferInsert;
type UsageDayRow = typeof schema.usageDays.$inferSelect;

/**
 * Postgres renders timestamptz as `2026-08-06 12:49:25.446+00` (or `…-07`, `…+05:30`); JavaScript's
 * Date parser is not reliable on that shape, so normalise to RFC 3339 before parsing. Already-ISO
 * strings pass straight through.
 */
export function pgToIso(value: string | Date | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const m = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/);
  if (!m) { const d = new Date(value); return Number.isNaN(d.getTime()) ? value : d.toISOString(); }
  let tz = m[3] ?? "Z";
  if (/^[+-]\d{2}$/.test(tz)) tz += ":00";
  else if (/^[+-]\d{4}$/.test(tz)) tz = `${tz.slice(0, 3)}:${tz.slice(3)}`;
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return Number.isNaN(d.getTime()) ? value : d.toISOString();
}

const num = (v: unknown): number => (typeof v === "number" ? v : v == null ? 0 : Number(v));
const obj = <T,>(v: unknown, fallback: T): T => (v && typeof v === "object" ? (v as T) : fallback);

export function sessionToRow(orgId: string, r: SessionRecord): SessionInsert {
  return {
    orgId, sessionId: r.session_id, source: r.source, vendor: r.vendor, sourcePath: r.source_path,
    userEmail: r.user_email, userId: r.user_id, vendorOrgId: r.org_id, team: r.team,
    startedAt: r.started_at, endedAt: r.ended_at, durationS: r.duration_s, activeMs: r.active_ms, humanTurns: r.human_turns, assistantTurns: r.assistant_turns,
    harness: r.harness, surface: r.surface, authMode: r.auth_mode, appVersion: r.app_version, agentVersion: r.agent_version ?? null, profileVersion: r.profile_version ?? null,
    models: r.models, primaryModel: r.primary_model, inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheWriteTokens: r.cache_write_tokens, cacheReadTokens: r.cache_read_tokens,
    costUsd: r.cost_usd, costBasis: r.cost_basis, apiRequests: r.api_requests, toolCalls: r.tool_calls, tools: r.tools, subagentCount: r.subagent_count, subagentCostUsd: r.subagent_cost_usd, thinking: r.thinking ?? null, timeline: r.timeline ?? null,
    automated: r.automated, automationBasis: r.automation_basis,
    project: r.project, repo: r.repo, cwd: r.cwd, gitBranch: r.git_branch, gitRemote: r.git_remote, languages: r.languages,
    intent: r.intent, intents: r.intents, topics: r.topics, workRelatedness: r.work_relatedness, workConfidence: r.work_confidence, workBasis: r.work_basis,
    label: r.label, practice: r.practice as Record<string, number> | null, classifierModel: r.classifier_model, classifierConfidence: r.classifier_confidence, classifierRaw: r.classifier_raw, classifiedAt: r.classified_at,
    semanticCoverage: r.semantic_coverage, labels: r.labels ?? {}, taxonomyVersion: r.taxonomy_version ?? null,
    commits: r.commits, pushes: r.pushes, prs: r.prs, filesEdited: r.files_edited, linesAdded: r.lines_added, linesRemoved: r.lines_removed, outcomes: r.outcomes ?? {},
    custom: r.custom, recordBytes: Buffer.byteLength(JSON.stringify(r)), contentHash: null, importedAt: r.imported_at,
  };
}

export function rowToSession(row: SessionRow): SessionRecord {
  return {
    session_id: row.sessionId, source: row.source as SessionRecord["source"], vendor: row.vendor as SessionRecord["vendor"], source_path: row.sourcePath,
    user_email: row.userEmail, user_id: row.userId, org_id: row.vendorOrgId, team: row.team,
    started_at: pgToIso(row.startedAt)!, ended_at: pgToIso(row.endedAt)!, duration_s: num(row.durationS), active_ms: num(row.activeMs), human_turns: num(row.humanTurns), assistant_turns: num(row.assistantTurns),
    harness: row.harness, surface: row.surface, auth_mode: row.authMode as SessionRecord["auth_mode"], app_version: row.appVersion, agent_version: row.agentVersion ?? null, profile_version: row.profileVersion ?? null,
    models: obj<Record<string, ModelUsage>>(row.models, {}), primary_model: row.primaryModel,
    input_tokens: num(row.inputTokens), output_tokens: num(row.outputTokens), cache_write_tokens: num(row.cacheWriteTokens), cache_read_tokens: num(row.cacheReadTokens),
    cost_usd: num(row.costUsd), cost_basis: row.costBasis as SessionRecord["cost_basis"], api_requests: num(row.apiRequests), tool_calls: num(row.toolCalls), tools: obj<Record<string, number>>(row.tools, {}),
    subagent_count: num(row.subagentCount), subagent_cost_usd: num(row.subagentCostUsd), thinking: row.thinking ? (row.thinking as ThinkingProfile) : null, timeline: row.timeline ? (row.timeline as Timeline) : null,
    automated: !!row.automated, automation_basis: row.automationBasis,
    project: row.project, repo: row.repo, cwd: row.cwd, git_branch: row.gitBranch, git_remote: row.gitRemote, languages: obj<Record<string, number>>(row.languages, {}),
    intent: row.intent, intents: obj<IntentShare[]>(row.intents, []), topics: obj<string[]>(row.topics, []),
    work_relatedness: row.workRelatedness as SessionRecord["work_relatedness"], work_confidence: row.workConfidence, work_basis: row.workBasis,
    label: row.label, practice: row.practice ? (row.practice as unknown as Practice) : null,
    classifier_model: row.classifierModel, classifier_confidence: row.classifierConfidence, classifier_raw: row.classifierRaw, classified_at: pgToIso(row.classifiedAt),
    semantic_coverage: row.semanticCoverage as SessionRecord["semantic_coverage"], labels: obj<Labels>(row.labels, {}), taxonomy_version: row.taxonomyVersion ?? null,
    commits: num(row.commits), pushes: num(row.pushes), prs: num(row.prs), files_edited: num(row.filesEdited), lines_added: num(row.linesAdded), lines_removed: num(row.linesRemoved), outcomes: obj<Outcomes>(row.outcomes, {}),
    custom: obj<SessionRecord["custom"]>(row.custom, {}), imported_at: pgToIso(row.importedAt)!,
  };
}

export function usageDayToRow(orgId: string, u: UsageDay): UsageDayInsert {
  return {
    orgId, source: u.source, vendor: u.vendor, harness: u.harness, userEmail: u.user_email, team: u.team, day: u.day,
    sessions: u.sessions, requests: u.requests, inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheWriteTokens: u.cache_write_tokens, cacheReadTokens: u.cache_read_tokens,
    costUsd: u.cost_usd, costBasis: u.cost_basis, models: u.models,
    linesAdded: u.lines_added, linesRemoved: u.lines_removed, commits: u.commits, prs: u.prs,
    toolAccepts: u.tool_accepts, toolRejects: u.tool_rejects, tabsShown: u.tabs_shown, tabsAccepted: u.tabs_accepted,
    custom: u.custom, importedAt: u.imported_at,
  };
}

export function rowToUsageDay(row: UsageDayRow): UsageDay {
  return {
    source: row.source, vendor: row.vendor as UsageDay["vendor"], harness: row.harness, user_email: row.userEmail, team: row.team, day: row.day,
    sessions: num(row.sessions), requests: num(row.requests), input_tokens: num(row.inputTokens), output_tokens: num(row.outputTokens), cache_write_tokens: num(row.cacheWriteTokens), cache_read_tokens: num(row.cacheReadTokens),
    cost_usd: num(row.costUsd), cost_basis: row.costBasis as UsageDay["cost_basis"], models: obj<Record<string, ModelUsage>>(row.models, {}),
    lines_added: num(row.linesAdded), lines_removed: num(row.linesRemoved), commits: num(row.commits), prs: num(row.prs),
    tool_accepts: num(row.toolAccepts), tool_rejects: num(row.toolRejects), tabs_shown: num(row.tabsShown), tabs_accepted: num(row.tabsAccepted),
    custom: obj<UsageDay["custom"]>(row.custom, {}), imported_at: pgToIso(row.importedAt)!,
  };
}
