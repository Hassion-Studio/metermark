/**
 * POST /api/v1/sessions — the agent's `sync`.
 *
 * Rows are labels and numbers. A row carrying any content-shaped key (FORBIDDEN_UPLOAD_FIELDS) at
 * the top level or inside `custom` is refused with 422 before validation; unknown keys are dropped;
 * `custom` is capped at CUSTOM_MAX_BYTES of JSON. Upserts by (org_id, session_id) and
 * (org_id, source, user_email, day), 100 rows a statement, all-or-nothing per request.
 *
 * `SessionRecord.org_id` is the AI vendor's org id and lands in `sessions.vendor_org_id`; the tenant
 * `org_id` is always the authenticated principal's.
 */
import { createHash } from "node:crypto";
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { CUSTOM_MAX_BYTES, type SessionRecord, type UsageDay } from "@metermark/core/schema";
import { FORBIDDEN_UPLOAD_FIELDS, UPLOAD_MAX_ROWS, type SessionsUploadResponse } from "@metermark/core/wire";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { getDb, schema } from "@/db/client";
import { applyRules, mergeLabels, type Labels } from "@metermark/core/dimensions";
import { publishedDimensions } from "@/lib/taxonomy/service";
import { HttpError, type ValidationIssue } from "@/lib/http";

const BATCH = 100;
const INT_MAX = 2_147_483_647;

// ---------- validation ----------

const int = z.number().finite().transform((v) => Math.max(-INT_MAX, Math.min(INT_MAX, Math.round(v))));
const intDefault0 = int.default(0);
const num = z.number().finite();
const text = (max: number) => z.string().max(max);
const optText = (max: number) => z.string().max(max).nullable().optional().transform((v) => v ?? null);
const iso = z.iso.datetime({ offset: true });
const optIso = iso.nullable().optional().transform((v) => v ?? null);
const numberMap = z.record(z.string().max(128), num).optional().transform((v) => v ?? {});
const modelsMap = z.record(z.string().max(128), z.record(z.string().max(64), num)).optional().transform((v) => v ?? {});
const customValue = z.union([z.string().max(CUSTOM_MAX_BYTES), z.number().finite(), z.boolean()]);
const custom = z.record(z.string().max(64), customValue).optional().transform((v) => capCustom(v ?? {}));
// Delivered thinking (@metermark/core/thinking): counts keyed by bucket number, per `model|effort`. Closed shape, bounded size.
const count = z.number().finite().nonnegative();
const bucketKey = z.string().regex(/^\d{1,3}$/);
const hist = z.record(bucketKey, count).refine((h) => Object.keys(h).length <= 128, "too many buckets");
const thinkingRegime = z.object({
  invocations: count, zero: count, tokens: count, max: count, hist,
  turns: count, turn_zero: count, turn_max: count, turn_hist: hist,
  frag: z.record(bucketKey, z.tuple([count, count, count, count, count])).refine((f) => Object.keys(f).length <= 32, "too many buckets"),
  input: z.record(bucketKey, z.object({ turns: count, zero: count, incoming: count, thinking: count, hist })).refine((f) => Object.keys(f).length <= 32, "too many buckets").optional(),
});
const thinking = z.object({ unmeasured: count.default(0), regimes: z.record(z.string().min(1).max(160), thinkingRegime).refine((r) => Object.keys(r).length <= 32, "too many regimes") })
  .nullable().optional().transform((v) => v ?? null);

// Outcome kinds and the timeline (@metermark/core/outcomes): closed key sets, counts and second offsets only — never a name
// or path. Unknown kinds are dropped, offsets are capped per series, and tool names are length-limited.
const OUTCOME_KEYS = ["docs", "analyses", "reviews", "tickets", "decisions", "designs"] as const;
const outcomes = z.record(z.string(), z.unknown()).optional().transform((v) => {
  const out: Record<string, number> = {};
  for (const k of OUTCOME_KEYS) { const n = v?.[k]; if (typeof n === "number" && Number.isFinite(n) && n > 0) out[k] = Math.min(INT_MAX, Math.round(n)); }
  return out;
});
const offsets = z.array(z.number().finite().nonnegative().transform((v) => Math.min(INT_MAX, Math.round(v)))).max(200);
const timeline = z.object({ prompts: offsets, tools: z.record(z.string().min(1).max(64), offsets).refine((t) => Object.keys(t).length <= 8, "too many tools") })
  .nullable().optional().transform((v) => v ?? null);

// Org dimensions (@metermark/core/dimensions): keys and values are slugs, the method a closed set. The upload re-merges
// them against the org's published schema (rules re-applied, unknown values dropped), so this only bounds the shape.
const labelKey = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const labels = z.record(labelKey, z.object({ v: labelKey.nullable(), m: z.enum(["rule", "described", "correction", "fallback"]), c: z.number().finite().min(0).max(1).nullable() }))
  .refine((l) => Object.keys(l).length <= 16, "too many dimensions").optional().transform((v) => v ?? {});

export const sessionRecordSchema = z.object({
  session_id: text(256).min(1),
  source: text(64).min(1),
  vendor: text(64).default("anthropic"),
  source_path: optText(2048),
  user_email: optText(320),
  user_id: optText(256),
  org_id: optText(256),
  team: optText(256),
  started_at: iso,
  ended_at: iso,
  duration_s: intDefault0,
  active_ms: intDefault0,
  human_turns: intDefault0,
  assistant_turns: intDefault0,
  harness: text(64).min(1),
  surface: text(64).default("cli"),
  auth_mode: text(32).default("unknown"),
  app_version: optText(64),
  agent_version: optText(32),
  profile_version: int.nullable().optional().transform((v) => v ?? null),
  models: modelsMap,
  primary_model: optText(128),
  input_tokens: intDefault0,
  output_tokens: intDefault0,
  cache_write_tokens: intDefault0,
  cache_read_tokens: intDefault0,
  cost_usd: num.default(0),
  cost_basis: text(16).default("list"),
  api_requests: intDefault0,
  tool_calls: intDefault0,
  tools: numberMap,
  subagent_count: intDefault0,
  subagent_cost_usd: num.default(0),
  thinking,
  timeline,
  automated: z.boolean().default(false),
  automation_basis: optText(256),
  project: optText(512),
  repo: optText(512),
  cwd: optText(1024),
  git_branch: optText(512),
  git_remote: optText(512),
  languages: numberMap,
  intent: optText(64),
  intents: z.array(z.object({ label: text(64), share: num })).max(8).optional().transform((v) => v ?? []),
  topics: z.array(text(64)).max(12).optional().transform((v) => v ?? []),
  work_relatedness: optText(32),
  work_confidence: num.nullable().optional().transform((v) => v ?? null),
  work_basis: optText(256),
  label: optText(200),
  practice: z.record(z.string().max(64), num).nullable().optional().transform((v) => v ?? null),
  classifier_model: optText(128),
  classifier_confidence: num.nullable().optional().transform((v) => v ?? null),
  classifier_raw: optText(4096),
  classified_at: optIso,
  semantic_coverage: text(16).default("none"),
  labels,
  taxonomy_version: int.nullable().optional().transform((v) => v ?? null),
  commits: intDefault0,
  pushes: intDefault0,
  prs: intDefault0,
  files_edited: intDefault0,
  lines_added: intDefault0,
  lines_removed: intDefault0,
  outcomes,
  custom,
  imported_at: iso.optional().transform((v) => v ?? new Date().toISOString()),
});

export const usageDaySchema = z.object({
  source: text(64).min(1),
  vendor: text(64).default("unknown"),
  harness: text(64).min(1),
  user_email: text(320).min(1),
  team: optText(256),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  sessions: intDefault0,
  requests: intDefault0,
  input_tokens: intDefault0,
  output_tokens: intDefault0,
  cache_write_tokens: intDefault0,
  cache_read_tokens: intDefault0,
  cost_usd: num.default(0),
  cost_basis: text(16).default("unpriced"),
  models: modelsMap,
  lines_added: intDefault0,
  lines_removed: intDefault0,
  commits: intDefault0,
  prs: intDefault0,
  tool_accepts: intDefault0,
  tool_rejects: intDefault0,
  tabs_shown: intDefault0,
  tabs_accepted: intDefault0,
  custom,
  imported_at: iso.optional().transform((v) => v ?? new Date().toISOString()),
});

type ParsedSession = z.output<typeof sessionRecordSchema>;
type ParsedUsageDay = z.output<typeof usageDaySchema>;

/** Keep `custom` under CUSTOM_MAX_BYTES of JSON by dropping trailing entries. */
export function capCustom(c: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const entries = Object.entries(c);
  while (entries.length && byteLength(JSON.stringify(Object.fromEntries(entries))) > CUSTOM_MAX_BYTES) entries.pop();
  return Object.fromEntries(entries);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).byteLength;
}

const FORBIDDEN = new Set<string>(FORBIDDEN_UPLOAD_FIELDS.map((f) => f.toLowerCase()));

/** Content-shaped keys, at the top level or inside `custom`, are refused outright — before any parsing. */
function forbiddenKeyIssues(rows: unknown[], list: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  rows.forEach((row, i) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return;
    for (const k of Object.keys(row)) if (FORBIDDEN.has(k.toLowerCase())) issues.push({ path: `${list}.${i}.${k}`, code: "forbidden_field" });
    const c = (row as { custom?: unknown }).custom;
    if (c && typeof c === "object" && !Array.isArray(c)) {
      for (const k of Object.keys(c)) if (FORBIDDEN.has(k.toLowerCase())) issues.push({ path: `${list}.${i}.custom.${k}`, code: "forbidden_field" });
    }
  });
  return issues;
}

/** Pass 1 — shape only, so length and forbidden-key checks run on the raw rows before any field parsing. */
const uploadShape = z.object({
  sessions: z.array(z.unknown()).optional(),
  usage_days: z.array(z.unknown()).optional(),
});

/** Pass 2 — full row validation; issue paths carry the `sessions.<i>.` / `usage_days.<i>.` prefix. */
const uploadSchema = z.object({
  sessions: z.array(sessionRecordSchema).optional(),
  usage_days: z.array(usageDaySchema).optional(),
});

export interface ValidatedUpload { sessions: ParsedSession[]; usageDays: ParsedUsageDay[] }

export function validateUpload(input: unknown): ValidatedUpload {
  const shape = uploadShape.parse(input);
  const rawSessions = shape.sessions ?? [];
  const rawDays = shape.usage_days ?? [];
  if (rawSessions.length > UPLOAD_MAX_ROWS) throw new HttpError(413, "too_many_sessions", `at most ${UPLOAD_MAX_ROWS} sessions per request`);
  if (rawDays.length > UPLOAD_MAX_ROWS) throw new HttpError(413, "too_many_sessions", `at most ${UPLOAD_MAX_ROWS} usage_days per request`);

  const forbidden = [...forbiddenKeyIssues(rawSessions, "sessions"), ...forbiddenKeyIssues(rawDays, "usage_days")];
  if (forbidden.length) throw new HttpError(422, "invalid_request", "content-shaped fields are not accepted", { issues: forbidden });

  const parsed = uploadSchema.parse(input);
  return { sessions: parsed.sessions ?? [], usageDays: parsed.usage_days ?? [] };
}

// ---------- mapping ----------

type SessionInsert = typeof schema.sessions.$inferInsert;
type UsageDayInsert = typeof schema.usageDays.$inferInsert;

export function toSessionRow(orgId: string, r: ParsedSession): SessionInsert {
  return {
    orgId,
    sessionId: r.session_id,
    source: r.source,
    vendor: r.vendor,
    sourcePath: r.source_path,
    userEmail: r.user_email,
    userId: r.user_id,
    vendorOrgId: r.org_id,
    team: r.team,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationS: r.duration_s,
    activeMs: r.active_ms,
    humanTurns: r.human_turns,
    assistantTurns: r.assistant_turns,
    harness: r.harness,
    surface: r.surface,
    authMode: r.auth_mode,
    appVersion: r.app_version,
    agentVersion: r.agent_version,
    profileVersion: r.profile_version,
    models: r.models,
    primaryModel: r.primary_model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    cacheReadTokens: r.cache_read_tokens,
    costUsd: r.cost_usd,
    costBasis: r.cost_basis,
    apiRequests: r.api_requests,
    toolCalls: r.tool_calls,
    tools: r.tools,
    subagentCount: r.subagent_count,
    subagentCostUsd: r.subagent_cost_usd,
    thinking: r.thinking,
    timeline: r.timeline,
    automated: r.automated,
    automationBasis: r.automation_basis,
    project: r.project,
    repo: r.repo,
    cwd: r.cwd,
    gitBranch: r.git_branch,
    gitRemote: r.git_remote,
    languages: r.languages,
    intent: r.intent,
    intents: r.intents,
    topics: r.topics,
    workRelatedness: r.work_relatedness,
    workConfidence: r.work_confidence,
    workBasis: r.work_basis,
    label: r.label,
    practice: r.practice,
    classifierModel: r.classifier_model,
    classifierConfidence: r.classifier_confidence,
    classifierRaw: r.classifier_raw,
    classifiedAt: r.classified_at,
    semanticCoverage: r.semantic_coverage,
    labels: r.labels as Labels,
    taxonomyVersion: r.taxonomy_version,
    commits: r.commits,
    pushes: r.pushes,
    prs: r.prs,
    filesEdited: r.files_edited,
    linesAdded: r.lines_added,
    linesRemoved: r.lines_removed,
    outcomes: r.outcomes,
    custom: r.custom,
    recordBytes: byteLength(JSON.stringify(r)),
    contentHash: contentHash(r),
    importedAt: r.imported_at,
  };
}

/**
 * What the row says, minus when it was said: the same session re-imported unchanged (a profile-version
 * re-read that derived nothing new, `import --force`) hashes the same, and the upsert leaves it alone.
 */
export function contentHash(r: ParsedSession): string {
  const { imported_at: _at, ...rest } = r;
  return createHash("sha256").update(JSON.stringify(rest, Object.keys(rest).sort())).digest("hex");
}

export function toUsageDayRow(orgId: string, u: ParsedUsageDay): UsageDayInsert {
  return {
    orgId,
    source: u.source,
    vendor: u.vendor,
    harness: u.harness,
    userEmail: u.user_email,
    team: u.team,
    day: u.day,
    sessions: u.sessions,
    requests: u.requests,
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheWriteTokens: u.cache_write_tokens,
    cacheReadTokens: u.cache_read_tokens,
    costUsd: u.cost_usd,
    costBasis: u.cost_basis,
    models: u.models,
    linesAdded: u.lines_added,
    linesRemoved: u.lines_removed,
    commits: u.commits,
    prs: u.prs,
    toolAccepts: u.tool_accepts,
    toolRejects: u.tool_rejects,
    tabsShown: u.tabs_shown,
    tabsAccepted: u.tabs_accepted,
    custom: u.custom,
    importedAt: u.imported_at,
  };
}

/** `SET col = excluded.col` for every column that is not part of the conflict key; synced_at = now(). Sessions: only when the content changed. */
function excludedSet<T extends typeof schema.sessions | typeof schema.usageDays>(table: T, keyNames: Set<string>): Record<string, SQL> {
  const set: Record<string, SQL> = {};
  for (const [prop, col] of Object.entries(getTableColumns(table))) {
    if (keyNames.has(prop)) continue;
    set[prop] = prop === "syncedAt" ? sql`now()` : sql`excluded.${sql.identifier(col.name)}`;
  }
  return set;
}

// A person's correction to an org dimension outlives every re-upload: the stored `correction` entries win over the incoming row.
const SESSION_SET = { ...excludedSet(schema.sessions, new Set(["orgId", "sessionId"])),
  labels: sql`excluded.labels || coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(${schema.sessions.labels}) as e where e.value->>'m' = 'correction'), '{}'::jsonb)` };
const USAGE_SET = excludedSet(schema.usageDays, new Set(["orgId", "source", "userEmail", "day"]));

function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Last row wins when a request repeats a key — Postgres refuses to touch the same row twice in one INSERT. */
function dedupe<T>(rows: T[], key: (r: T) => string): T[] {
  const m = new Map<string, T>();
  for (const r of rows) m.set(key(r), r);
  return [...m.values()];
}

// ---------- the upload ----------

/** What the first upload into an empty org carried — enough for the "first sync landed" email (lib/email/notify.ts). */
export interface FirstSyncSummary { sessions: number; usageDays: number; harnesses: string[]; span: { from: string; to: string } | null; people: number; labeled: number }

export type UploadResult = SessionsUploadResponse & { /** Set when this upload was the org's first rows; the route emails it after the response. */ firstSync: FirstSyncSummary | null };

async function orgHasRows(db: ReturnType<typeof getDb>, orgId: string): Promise<boolean> {
  const [s] = await db.select({ id: schema.sessions.sessionId }).from(schema.sessions).where(sql`${schema.sessions.orgId} = ${orgId}`).limit(1);
  if (s) return true;
  const [u] = await db.select({ day: schema.usageDays.day }).from(schema.usageDays).where(sql`${schema.usageDays.orgId} = ${orgId}`).limit(1);
  return Boolean(u);
}

function summarize(sessions: ParsedSession[], usageDays: ParsedUsageDay[]): FirstSyncSummary {
  const stamps = sessions.map((s) => s.started_at).sort();
  const people = new Set([...sessions.map((s) => s.user_email), ...usageDays.map((u) => u.user_email)].filter((e): e is string => Boolean(e)).map((e) => e.toLowerCase()));
  return {
    sessions: sessions.length,
    usageDays: usageDays.length,
    harnesses: [...new Set([...sessions.map((s) => s.harness), ...usageDays.map((u) => u.harness)])],
    span: stamps.length ? { from: stamps[0], to: stamps[stamps.length - 1] } : null,
    people: people.size,
    labeled: sessions.filter((s) => s.intent).length,
  };
}

export async function uploadForOrg(orgId: string, input: unknown): Promise<UploadResult> {
  const valid = validateUpload(input);
  const { usageDays } = valid;
  // Org dimensions: rules re-applied from the row's own metadata, the agent's described answers kept where the value still exists.
  const { dimensions } = valid.sessions.length ? await publishedDimensions(orgId) : { dimensions: [] };
  const sessions = valid.sessions.map((s) => ({ ...s, labels: dimensions.length ? mergeLabels(dimensions, { rules: applyRules(dimensions, s), described: s.labels as Labels }) : {} }));
  const sessionRows = dedupe(sessions.map((s) => toSessionRow(orgId, s)), (r) => r.sessionId);
  const dayRows = dedupe(usageDays.map((u) => toUsageDayRow(orgId, u)), (r) => `${r.source} ${r.userEmail} ${r.day}`);
  if (!sessionRows.length && !dayRows.length) return { sessions: 0, usage_days: 0, profile_version: PROFILE_VERSION, firstSync: null };

  const db = getDb();
  const first = !(await orgHasRows(db, orgId));
  let written = 0;
  await db.transaction(async (tx) => {
    for (const batch of chunk(sessionRows, BATCH)) {
      // A row whose content matches what is stored is not rewritten (no synced_at bump, no dead tuple): the re-read
      // after a profile bump, and any --force re-import, re-sends a month of rows that mostly say the same thing.
      const r = await tx.insert(schema.sessions).values(batch)
        .onConflictDoUpdate({ target: [schema.sessions.orgId, schema.sessions.sessionId], set: SESSION_SET, setWhere: sql`${schema.sessions.contentHash} IS DISTINCT FROM excluded.content_hash` })
        .returning({ id: schema.sessions.sessionId });
      written += r.length;
    }
    for (const batch of chunk(dayRows, BATCH)) {
      await tx.insert(schema.usageDays).values(batch)
        .onConflictDoUpdate({ target: [schema.usageDays.orgId, schema.usageDays.source, schema.usageDays.userEmail, schema.usageDays.day], set: USAGE_SET });
    }
  });

  return { sessions: sessionRows.length, unchanged: sessionRows.length - written, usage_days: dayRows.length, profile_version: PROFILE_VERSION, firstSync: first ? summarize(sessions, usageDays) : null };
}

export type { SessionRecord, UsageDay };
