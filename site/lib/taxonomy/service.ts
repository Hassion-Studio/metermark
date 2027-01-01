/**
 * The org's label schema: org-defined dimensions on top of the built-in intents (@metermark/core/dimensions).
 * Behind GET | PUT | POST | DELETE /api/v1/taxonomy and POST /api/v1/taxonomy/draft.
 *
 *   read      anyone in the org: the published schema, the draft (owners and admins), and label coverage
 *   draft     owners and admins: edit dimensions without touching a single session
 *   publish   owners and admins: the draft becomes version n+1. Rule values are applied to every stored
 *             session at once (they read metadata only); described values need prompt text, so agents
 *             label them as they classify, and re-label sessions started inside the backfill window whose
 *             logs are still on disk, BACKFILL_PER_RUN a run (src/pipeline.ts). Backfill counts against quota.
 *   suggest   owners and admins: one model call turns a plain-words description into a draft dimension,
 *             previewed against recent sessions by its rules. Nothing is saved until the person adds it.
 *
 * No prompt text is read here. The suggestion sees only the admin's own description.
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { z } from "zod";
import { DEFAULT_TAXONOMY, type Taxonomy } from "@metermark/core/classify";
import { applyRules, DimensionError, draftFromWords, mergeLabels, validateDimensions, type Dimension, type Labels } from "@metermark/core/dimensions";
export { draftFromWords };
import type { TaxonomyState } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import { isoTimestamp } from "@/lib/auth/account";
import type { Principal } from "@/lib/auth/request";
import { HttpError } from "@/lib/http";
import type { ModelBackend } from "@/lib/model/types";

export const BACKFILL_CHOICES = [0, 30, 90] as const;
const APPLY_BATCH = 500;

const isAdmin = (p: Principal) => p.role === "owner" || p.role === "admin";
function requireAdmin(p: Principal, what: string): void {
  if (!isAdmin(p)) throw new HttpError(403, "forbidden", `only owners and admins can ${what} the label schema`);
  if (p.via === "api_key" && p.scope === "ingest") throw new HttpError(403, "forbidden", "an enrollment key cannot change the label schema");
}
function dims(input: unknown): Dimension[] {
  try { return validateDimensions(input); }
  catch (e) { if (e instanceof DimensionError) throw new HttpError(422, "invalid_request", e.message, { issues: [{ path: e.path, code: "invalid" }] }); throw e; }
}
/** Dimensions read back from storage: re-validated, and dropped whole if a stored value no longer passes. */
export function storedDimensions(v: unknown): Dimension[] {
  try { return validateDimensions(v ?? []); } catch { return []; }
}

type Row = typeof schema.taxonomies.$inferSelect;
async function rowOf(orgId: string): Promise<Row | null> {
  const [row] = await getDb().select().from(schema.taxonomies).where(eq(schema.taxonomies.orgId, orgId));
  return row ?? null;
}
const baseOf = (row: Row | null): Taxonomy => {
  const t = row?.taxonomy as Partial<Taxonomy> | undefined;
  return t && Array.isArray(t.intents) && t.intents.length && typeof t.work_definition === "string" ? { ...(t as Taxonomy), version: row!.version } : { ...DEFAULT_TAXONOMY, version: row?.version ?? DEFAULT_TAXONOMY.version };
};
const iso = (v: string | null | undefined) => (v ? isoTimestamp(v) : null);

/** The published schema's dimensions and version, for the dataset, the classifier and the upload. */
export async function publishedDimensions(orgId: string): Promise<{ version: number; dimensions: Dimension[]; published_at: string | null; backfill_from: string | null }> {
  const row = await rowOf(orgId);
  return { version: row?.version ?? DEFAULT_TAXONOMY.version, dimensions: storedDimensions((row?.taxonomy as { dimensions?: unknown } | undefined)?.dimensions), published_at: iso(row?.publishedAt), backfill_from: iso(row?.backfillFrom) };
}

/** What the agent needs to know (MeResponse.taxonomy, ClassifyResponse.taxonomy). */
export async function taxonomyState(orgId: string): Promise<TaxonomyState> {
  const p = await publishedDimensions(orgId);
  return { version: p.version, published_at: p.published_at, backfill_from: p.backfill_from, dimensions: p.dimensions.length };
}

export interface SchemaView {
  version: number; published_at: string | null; backfill_from: string | null;
  dimensions: Dimension[];
  draft: Dimension[] | null; draft_updated_at: string | null;
  can_edit: boolean;
  /** Label coverage for the published version, over the last 90 days. */
  coverage: { sessions: number; at_version: number; classified: number; by_dimension: Record<string, { assigned: number; rule: number; described: number; correction: number }> };
}

export async function schemaView(p: Principal): Promise<SchemaView> {
  const row = await rowOf(p.orgId);
  const pub = await publishedDimensions(p.orgId);
  const since = new Date(Date.now() - 90 * 86400_000).toISOString();
  const db = getDb();
  const [c] = await db.select({
    sessions: sql<number>`count(*)::int`,
    atVersion: sql<number>`count(*) filter (where ${schema.sessions.taxonomyVersion} >= ${pub.version})::int`,
    classified: sql<number>`count(*) filter (where ${schema.sessions.classifiedAt} is not null)::int`,
  }).from(schema.sessions).where(and(eq(schema.sessions.orgId, p.orgId), gte(schema.sessions.startedAt, since)));
  const by: SchemaView["coverage"]["by_dimension"] = {};
  for (const d of pub.dimensions) {
    const rows = await db.execute<{ m: string | null; assigned: number; n: number }>(sql`
      select labels->${d.key}->>'m' as m, count(*) filter (where labels->${d.key}->>'v' is not null)::int as assigned, count(*)::int as n
      from sessions where org_id = ${p.orgId} and started_at >= ${since} group by 1`);
    const t = { assigned: 0, rule: 0, described: 0, correction: 0 };
    for (const r of rows.rows) { t.assigned += r.assigned; if (r.m === "rule" || r.m === "described" || r.m === "correction") t[r.m] += r.assigned; }
    by[d.key] = t;
  }
  return {
    version: pub.version, published_at: pub.published_at, backfill_from: pub.backfill_from, dimensions: pub.dimensions,
    draft: isAdmin(p) && row?.draft ? storedDimensions(row.draft) : null, draft_updated_at: isAdmin(p) ? iso(row?.draftUpdatedAt) : null,
    can_edit: isAdmin(p),
    coverage: { sessions: c?.sessions ?? 0, at_version: c?.atVersion ?? 0, classified: c?.classified ?? 0, by_dimension: by },
  };
}

export async function saveDraft(p: Principal, input: unknown): Promise<SchemaView> {
  requireAdmin(p, "edit");
  const body = z.object({ dimensions: z.array(z.unknown()).max(64) }).strict().parse(input);
  const draft = dims(body.dimensions);
  const now = new Date().toISOString();
  await getDb().insert(schema.taxonomies).values({ orgId: p.orgId, version: DEFAULT_TAXONOMY.version, taxonomy: { ...DEFAULT_TAXONOMY }, draft: draft as unknown as Record<string, unknown>[], draftUpdatedAt: now })
    .onConflictDoUpdate({ target: schema.taxonomies.orgId, set: { draft: draft as unknown as Record<string, unknown>[], draftUpdatedAt: now } });
  return schemaView(p);
}

export async function discardDraft(p: Principal): Promise<SchemaView> {
  requireAdmin(p, "edit");
  await getDb().update(schema.taxonomies).set({ draft: null, draftUpdatedAt: null }).where(eq(schema.taxonomies.orgId, p.orgId));
  return schemaView(p);
}

export interface PublishResult { version: number; backfill_from: string | null; sessions_updated: number; rule_assigned: number }

export async function publish(p: Principal, input: unknown): Promise<PublishResult & { view: SchemaView }> {
  requireAdmin(p, "publish");
  const body = z.object({ backfill_days: z.union([z.literal(0), z.literal(30), z.literal(90)]).default(30) }).strict().parse(input ?? {});
  const row = await rowOf(p.orgId);
  if (!row?.draft) throw new HttpError(422, "invalid_request", "there is no draft to publish");
  const next = dims(row.draft);
  const version = (row.version ?? DEFAULT_TAXONOMY.version) + 1;
  const now = new Date();
  const backfillFrom = body.backfill_days ? new Date(now.getTime() - body.backfill_days * 86400_000).toISOString() : null;
  await getDb().update(schema.taxonomies).set({
    version, taxonomy: { ...baseOf(row), version, dimensions: next } as unknown as Record<string, unknown>, updatedAt: now.toISOString(),
    draft: null, draftUpdatedAt: null, publishedAt: now.toISOString(), publishedBy: p.userId, backfillFrom,
  }).where(eq(schema.taxonomies.orgId, p.orgId));
  const applied = await applyRulesToHistory(p.orgId, next);
  return { version, backfill_from: backfillFrom, ...applied, view: await schemaView(p) };
}

/**
 * Re-derive every stored session's labels under `dimensions`: rules re-applied from metadata, described
 * answers and corrections kept where their value still exists, everything else unassigned. Batched,
 * and only rows whose labels change are written.
 */
export async function applyRulesToHistory(orgId: string, dimensions: Dimension[]): Promise<{ sessions_updated: number; rule_assigned: number }> {
  const db = getDb();
  let cursor = "", updated = 0, ruled = 0;
  for (;;) {
    const rows = await db.select({ id: schema.sessions.sessionId, repo: schema.sessions.repo, project: schema.sessions.project, branch: schema.sessions.gitBranch, cwd: schema.sessions.cwd, remote: schema.sessions.gitRemote, labels: schema.sessions.labels })
      .from(schema.sessions).where(and(eq(schema.sessions.orgId, orgId), sql`${schema.sessions.sessionId} > ${cursor}`)).orderBy(schema.sessions.sessionId).limit(APPLY_BATCH);
    if (!rows.length) break;
    cursor = rows[rows.length - 1].id;
    const changes: { id: string; labels: Labels }[] = [];
    for (const r of rows) {
      const prev = (r.labels ?? {}) as Labels;
      const rules = applyRules(dimensions, { repo: r.repo, project: r.project, git_branch: r.branch, cwd: r.cwd, git_remote: r.remote });
      ruled += Object.keys(rules).length ? 1 : 0;
      const next = mergeLabels(dimensions, { rules, described: prev, previous: prev });
      if (JSON.stringify(next) !== JSON.stringify(prev)) changes.push({ id: r.id, labels: next });
    }
    if (changes.length) {
      await db.execute(sql`update sessions s set labels = v.labels::jsonb
        from (values ${sql.join(changes.map((c) => sql`(${c.id}, ${JSON.stringify(c.labels)})`), sql`, `)}) as v(id, labels)
        where s.org_id = ${orgId} and s.session_id = v.id`);
      updated += changes.length;
    }
    if (rows.length < APPLY_BATCH) break;
  }
  return { sessions_updated: updated, rule_assigned: ruled };
}

// ---------- drafting a dimension from a description ----------

const SUGGEST_SCHEMA = {
  type: "object", additionalProperties: false, required: ["name", "description", "values"],
  properties: {
    name: { type: "string", maxLength: 60 },
    description: { type: "string", maxLength: 300 },
    values: {
      type: "array", minItems: 2, maxItems: 8,
      items: {
        type: "object", additionalProperties: false, required: ["name", "description", "rules"],
        properties: {
          name: { type: "string", maxLength: 60 },
          description: { type: "string", maxLength: 300, description: "One sentence: what a session in this value is about. For a rule value, what the rule captures." },
          rules: {
            type: "array", maxItems: 4, description: "Empty unless the description names something in session metadata (a repo, project, branch prefix, path or git remote) that decides this value.",
            items: { type: "object", additionalProperties: false, required: ["field", "op", "value"], properties: { field: { type: "string", enum: ["repo", "project", "branch", "cwd", "remote"] }, op: { type: "string", enum: ["equals", "prefix", "contains", "glob"] }, value: { type: "string", maxLength: 120 } } },
          },
        },
      },
    },
  },
};
const SUGGEST_SYSTEM = [
  "You design one classification dimension for Metermark, which labels AI-assisted work sessions.",
  "A session carries metadata (repo name, project, git branch, working directory, git remote) and the classifier can also read what the person asked for.",
  "Turn the admin's description into one dimension with 2 to 8 values. Give a value rules only when the description ties it to metadata (e.g. 'the billing-web repo', 'branches starting with acme/'); otherwise leave rules empty and write a description the classifier can match.",
  "Never invent repo or project names the admin did not mention. Do not add an 'Other' or 'Unassigned' value: sessions that match nothing stay unassigned on their own.",
].join("\n");

export interface Suggestion { dimension: Dimension; source: "model" | "fallback"; preview: { sessions: number; by_value: Record<string, number>; described_values: number } }

export async function suggestDimension(p: Principal, input: unknown, backend: ModelBackend): Promise<Suggestion> {
  requireAdmin(p, "draft");
  const { description } = z.object({ description: z.string().trim().min(8).max(600) }).strict().parse(input);
  let dimension: Dimension | null = null, source: Suggestion["source"] = "model";
  try {
    const r = await backend.classify({ system: SUGGEST_SYSTEM, user: `Describe one dimension for: ${description}\nReturn the JSON.`, schema: SUGGEST_SCHEMA, maxTokens: 900 });
    const raw = r.raw as { name?: unknown; description?: unknown; values?: unknown } | null;
    if (raw && typeof raw.name === "string" && Array.isArray(raw.values)) {
      const [d] = validateDimensions([{ name: raw.name, description: raw.description ?? description, values: raw.values }]);
      if (d.values.length >= 2) dimension = d;
    }
  } catch { /* the model is down or answered badly: fall through to the offline draft */ }
  if (!dimension) { dimension = validateDimensions([draftFromWords(description)])[0]; source = "fallback"; }
  // Avoid a key an existing dimension already uses.
  const existing = new Set([...(await publishedDimensions(p.orgId)).dimensions.map((d) => d.key), ...((await rowOf(p.orgId))?.draft ? storedDimensions((await rowOf(p.orgId))!.draft).map((d) => d.key) : [])]);
  let key = dimension.key, n = 2;
  while (existing.has(key)) key = `${dimension.key.slice(0, 28)}_${n++}`;
  dimension = { ...dimension, key };
  // Preview: how the rule values would place the org's last 500 sessions. Described values need prompts, so they are counted, not previewed.
  const recent = await getDb().select({ repo: schema.sessions.repo, project: schema.sessions.project, branch: schema.sessions.gitBranch, cwd: schema.sessions.cwd, remote: schema.sessions.gitRemote })
    .from(schema.sessions).where(eq(schema.sessions.orgId, p.orgId)).orderBy(desc(schema.sessions.startedAt)).limit(500);
  const by: Record<string, number> = {};
  for (const r of recent) { const l = applyRules([dimension], { repo: r.repo, project: r.project, git_branch: r.branch, cwd: r.cwd, git_remote: r.remote })[dimension.key]; if (l?.v) by[l.v] = (by[l.v] ?? 0) + 1; }
  return { dimension, source, preview: { sessions: recent.length, by_value: by, described_values: dimension.values.filter((v) => !v.rules?.length).length } };
}
