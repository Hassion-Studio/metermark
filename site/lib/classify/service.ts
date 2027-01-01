/**
 * POST /api/v1/classify, behind the route.
 *
 * Order of operations, and why:
 *   1. validate (zod; paths only in errors)                 — free
 *   2. reserve quota                                        — one atomic upsert; fails before any model call
 *   3. load the org taxonomy + last 20 corrections           — labels only, never content
 *   4. build prompts, call the backend (8 in flight), clamp — prompt text lives only in these frames
 *   5. write classify_events (counts), return the body       — the reservation stands
 *   on model failure after 2: release the reservation and surface 502
 *   shadow, if configured: fires per call, never blocks; eval_runs written when it settles
 *
 * Nothing in this module logs or persists the request, the prompts, or any string derived from
 * them other than the clamped labels the model returned.
 */
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  buildSystemPrompt, buildUserPrompt, classificationSchema, clampClassification, DEFAULT_TAXONOMY, samplePrompts,
  type Taxonomy, type TaxonomyExample,
} from "@metermark/core/classify";
import { CLASSIFY_MAX_SESSIONS, type ClassifyRequest, type ClassifyResponse } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import type { Principal } from "@/lib/auth/request";
import { HttpError } from "@/lib/http";
import { shadow as shadowWrap, type ShadowedBackend } from "@/lib/model/shadow";
import { ModelError, type ModelBackend, type ModelCall } from "@/lib/model/types";
import { releaseQuota, reserveQuota } from "@/lib/quota";
import { storedDimensions, taxonomyState } from "@/lib/taxonomy/service";
import type { Labels } from "@metermark/core/dimensions";

export const CLASSIFY_CONCURRENCY = 8;
export const CLASSIFY_MAX_TOKENS = 1024;
export const CORRECTION_EXAMPLES = 20;

// ---------- validation ----------

const optionalText = (max: number) => z.string().max(max).nullable().optional().transform((v) => v ?? null);
const nonneg = z.number().finite().nonnegative();
const countMap = z.record(z.string().max(128), z.number().finite()).optional().transform((v) => v ?? {});

export const recordMetaSchema = z.object({
  session_id: z.string().min(1).max(256),
  repo: optionalText(512),
  project: optionalText(512),
  cwd: optionalText(1024),
  git_branch: optionalText(512),
  duration_s: nonneg,
  human_turns: nonneg,
  assistant_turns: nonneg,
  tools: countMap,
  files_edited: nonneg,
  lines_added: nonneg,
  lines_removed: nonneg,
  commits: nonneg,
  languages: countMap,
});

export const classifyRequestSchema = z.object({
  taxonomy_version: z.number().int().optional(),
  sessions: z
    .array(z.object({ record: recordMetaSchema, prompts: z.array(z.string()).max(10_000) }))
    .min(1)
    .max(CLASSIFY_MAX_SESSIONS),
});

/** 413 for an oversize batch (checked before zod so it is not reported as a generic 422), then zod. */
export function validateClassifyRequest(input: unknown): ClassifyRequest {
  if (input && typeof input === "object" && Array.isArray((input as { sessions?: unknown }).sessions)) {
    const n = (input as { sessions: unknown[] }).sessions.length;
    if (n > CLASSIFY_MAX_SESSIONS) throw new HttpError(413, "too_many_sessions", `at most ${CLASSIFY_MAX_SESSIONS} sessions per request`);
  }
  return classifyRequestSchema.parse(input) as ClassifyRequest;
}

// ---------- taxonomy + corrections ----------

function isTaxonomy(v: unknown): v is Taxonomy {
  if (!v || typeof v !== "object") return false;
  const t = v as Partial<Taxonomy>;
  return Array.isArray(t.intents) && t.intents.length > 0
    && t.intents.every((i) => i && typeof i.label === "string" && typeof i.description === "string")
    && typeof t.work_definition === "string";
}

export interface TaxonomyContext { taxonomy: Taxonomy; examples: TaxonomyExample[]; version: number }

/** The org's taxonomy (or the core default) and its most recent corrections as few-shot examples. Context strings are stored labels, never content. */
export async function loadTaxonomyContext(orgId: string): Promise<TaxonomyContext> {
  const db = getDb();
  const { taxonomies, corrections, sessions } = schema;

  const [taxRow] = await db.select({ taxonomy: taxonomies.taxonomy, version: taxonomies.version }).from(taxonomies).where(eq(taxonomies.orgId, orgId));
  const stored: Taxonomy = taxRow && isTaxonomy(taxRow.taxonomy) ? { ...taxRow.taxonomy, version: taxRow.version } : taxRow ? { ...DEFAULT_TAXONOMY, version: taxRow.version } : DEFAULT_TAXONOMY;
  // Dimensions are re-validated on every read: a stored value that no longer passes is dropped, never sent to a model.
  const dimensions = storedDimensions((taxRow?.taxonomy as { dimensions?: unknown } | undefined)?.dimensions);
  const taxonomy: Taxonomy = dimensions.length ? { ...stored, dimensions } : stored;

  const rows = await db
    .select({
      field: corrections.field, newValue: corrections.newValue, note: corrections.note,
      label: sessions.label, intent: sessions.intent, work: sessions.workRelatedness, repo: sessions.repo, labels: sessions.labels,
    })
    .from(corrections)
    .leftJoin(sessions, and(eq(sessions.orgId, corrections.orgId), eq(sessions.sessionId, corrections.sessionId)))
    .where(eq(corrections.orgId, orgId))
    .orderBy(desc(corrections.createdAt), desc(corrections.id))
    .limit(CORRECTION_EXAMPLES);

  const examples: TaxonomyExample[] = rows.map((r) => ({
    context: r.label ?? (r.repo ? `work in ${r.repo}` : "a prior session"),
    intent: r.field === "intent" ? r.newValue : (r.intent ?? "other"),
    work_relatedness: r.field === "work_relatedness" ? r.newValue : (r.work ?? "unattributed"),
    note: r.note ? r.note.slice(0, 200) : null,
    ...(dimensions.length ? { labels: Object.fromEntries(dimensions.map((d) => [d.key, r.field === `label:${d.key}` ? r.newValue : (r.labels as Labels | null)?.[d.key]?.v ?? "unassigned"])) } : {}),
  }));

  return { taxonomy, examples, version: taxonomy.version };
}

// ---------- the call ----------

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function withOneRetry<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) {
    if (err instanceof ModelError && err.retryable) return fn();
    throw err;
  }
}

interface EvalRow { sessionId: string; primaryModel: string; shadowModel: string; primaryRaw: unknown; shadowRaw: unknown | null }

export interface ClassifyOutcome {
  body: ClassifyResponse;
  /** Resolves when shadow calls have finished and eval_runs is written. The route defers this past the response. */
  settled: Promise<void>;
}

export async function classifyForOrg(principal: Principal, input: unknown, backend: ModelBackend, shadowBackend?: ModelBackend | null): Promise<ClassifyOutcome> {
  const req = validateClassifyRequest(input);
  const n = req.sessions.length;
  const startedAt = Date.now();
  const db = getDb();

  // 2. Reserve first: a refused batch costs nothing, a failed model call gives it back.
  const quota = await reserveQuota(principal.orgId, principal.org.quotaOverride, n);

  let results: { session_id: string; classification: ReturnType<typeof clampClassification>; model: string; usage: { input: number; output: number; cache_read: number } }[];
  const evalRows: EvalRow[] = [];
  let shadowed: ShadowedBackend | null = null;

  try {
    const { taxonomy, examples } = await loadTaxonomyContext(principal.orgId);
    const system = buildSystemPrompt(taxonomy, examples);
    const jsonSchema = classificationSchema(taxonomy);

    const sessionOfCall = new WeakMap<ModelCall, string>();
    if (shadowBackend) {
      shadowed = shadowWrap(backend, shadowBackend, (ev, call) => {
        evalRows.push({ sessionId: sessionOfCall.get(call) ?? "", primaryModel: ev.primaryModel, shadowModel: ev.shadowModel, primaryRaw: ev.primaryRaw, shadowRaw: ev.shadowRaw });
      });
    }
    const model: ModelBackend = shadowed ?? backend;

    results = await mapLimit(req.sessions, CLASSIFY_CONCURRENCY, async (s) => {
      // Defense in depth: the agent samples before sending; sample again so an oversize client cannot push more through.
      const sample = samplePrompts(s.prompts);
      const call: ModelCall = { system, user: buildUserPrompt(s.record, sample), schema: jsonSchema, maxTokens: CLASSIFY_MAX_TOKENS };
      sessionOfCall.set(call, s.record.session_id);
      const r = await withOneRetry(() => model.classify(call));
      return {
        session_id: s.record.session_id,
        classification: clampClassification(r.raw, taxonomy, r.model, s.prompts.length, s.record),
        model: r.model,
        usage: r.usage,
      };
    });
  } catch (err) {
    await releaseQuota(principal.orgId, n).catch(() => {});
    throw err;
  }

  const primaryModel = results[0]?.model ?? backend.model ?? backend.name;
  const body: ClassifyResponse = {
    results: results.map(({ session_id, classification }) => ({ session_id, classification })),
    model: primaryModel,
    quota,
    taxonomy: await taxonomyState(principal.orgId).catch(() => undefined),
  };

  // 5. Metering — counts only. A failed metering write must not fail a batch the org has already paid for.
  const totals = results.reduce((a, r) => ({ input: a.input + r.usage.input, output: a.output + r.usage.output, cache_read: a.cache_read + r.usage.cache_read }), { input: 0, output: 0, cache_read: 0 });
  try {
    await db.insert(schema.classifyEvents).values({
      orgId: principal.orgId,
      apiKeyId: principal.apiKeyId,
      userId: principal.userId,
      sessions: n,
      backend: backend.name,
      model: primaryModel,
      inputTokens: totals.input,
      outputTokens: totals.output,
      cacheReadTokens: totals.cache_read,
      latencyMs: Date.now() - startedAt,
      shadowModel: shadowBackend ? (shadowBackend.model ?? shadowBackend.name) : null,
    });
  } catch (err) {
    console.error("[classify] classify_events insert failed", { error: err instanceof Error ? err.name : typeof err });
  }

  const settled = shadowed
    ? shadowed.settled().then(async () => {
      const rows = evalRows.filter((r) => r.sessionId);
      if (!rows.length) return;
      await db.insert(schema.evalRuns).values(rows.map((r) => ({
        orgId: principal.orgId, sessionId: r.sessionId, primaryModel: r.primaryModel, shadowModel: r.shadowModel,
        primaryRaw: r.primaryRaw as Record<string, unknown> | null, shadowRaw: r.shadowRaw as Record<string, unknown> | null,
      })));
    }).catch((err) => {
      console.error("[classify] eval_runs insert failed", { error: err instanceof Error ? err.name : typeof err });
    })
    : Promise.resolve();

  return { body, settled };
}
