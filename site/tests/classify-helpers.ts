/**
 * Shared fixtures for the WP M tests (classify / sessions / corrections). Import this FIRST in a
 * test file: it pins the environment before any lazy env read happens.
 *
 * Database: TEST_DATABASE_URL, else DATABASE_URL (Bun loads site/.env.local), else the docker
 * default with a dedicated `metermark_m` database:
 *   docker exec metermark-postgres createdb -U metermark metermark_m
 *   DATABASE_URL=postgres://metermark:metermark@localhost:5499/metermark_m bun run db/migrate.ts
 */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgres://metermark:metermark@localhost:5499/metermark_m";
process.env.MODEL_BACKEND = "mock";
delete process.env.VERCEL;
delete process.env.AUTH_DEV_BYPASS;
delete process.env.MODEL_SHADOW_BACKEND;
delete process.env.MODEL_SHADOW_NAME;

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { emptyRecord, type SessionRecord, type UsageDay } from "@metermark/core/schema";
import type { ClassifyRecordMeta } from "@metermark/core/classify";
import type { Plan } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import type { Principal } from "@/lib/auth/request";

export interface TestOrg {
  org: typeof schema.orgs.$inferSelect;
  apiKeyId: string;
  apiKey: string;
  headers: Record<string, string>;
  principal: Principal;
}

export async function seedOrg(opts: { plan?: Plan; quotaOverride?: number | null } = {}): Promise<TestOrg> {
  const db = getDb();
  const slug = `test-m-${randomUUID().slice(0, 8)}`;
  const [org] = await db
    .insert(schema.orgs)
    .values({ slug, name: `Test ${slug}`, plan: opts.plan ?? "free", quotaOverride: opts.quotaOverride ?? null })
    .returning();
  const k = generateApiKey();
  const [key] = await db.insert(schema.apiKeys).values({ orgId: org.id, name: "test", prefix: k.prefix, hash: k.hash }).returning({ id: schema.apiKeys.id });
  return {
    org,
    apiKeyId: key.id,
    apiKey: k.key,
    headers: { authorization: `Bearer ${k.key}`, "content-type": "application/json" },
    principal: {
      orgId: org.id,
      org: { id: org.id, slug: org.slug, name: org.name, plan: org.plan, kind: org.kind, quotaOverride: org.quotaOverride, seatCount: org.seatCount },
      userId: null, role: null, apiKeyId: key.id, via: "api_key",
    },
  };
}

/** Cascades to api_keys, sessions, usage_days, corrections, quota_usage, classify_events, eval_runs. */
export async function dropOrg(orgId: string): Promise<void> {
  await getDb().delete(schema.orgs).where(eq(schema.orgs.id, orgId));
}

export function post(handler: (req: Request) => Promise<Response>, path: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  return handler(new Request(`http://localhost${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
}

export function meta(session_id: string, overrides: Partial<ClassifyRecordMeta> = {}): ClassifyRecordMeta {
  return {
    session_id,
    repo: "metermark", project: "Metermark", cwd: "/home/dev/work/metermark", git_branch: "main",
    duration_s: 1800, human_turns: 12, assistant_turns: 14,
    tools: { Edit: 6, Bash: 4, Read: 9 }, files_edited: 5, lines_added: 120, lines_removed: 30, commits: 1,
    languages: { ts: 5, json: 1 },
    ...overrides,
  };
}

export function prompts(n: number, prefix = "please"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix} do step ${i + 1} of the work`);
}

export function sessionRecord(session_id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  const r = emptyRecord(session_id, "claude-code-local");
  return {
    ...r,
    user_email: "dev@example.test", org_id: "vendor-org-1",
    duration_s: 600, human_turns: 5, assistant_turns: 6, input_tokens: 5000, output_tokens: 800, cost_usd: 0.12,
    repo: "metermark", project: "Metermark", intent: "build-feature", intents: [{ label: "build-feature", share: 1 }],
    topics: ["typescript"], work_relatedness: "work", work_confidence: 0.9, work_basis: "model", label: "Build classify endpoint",
    classifier_model: "mock", classifier_confidence: 0.8, classifier_raw: "{}", classified_at: r.imported_at,
    ...overrides,
  };
}

export function usageDay(user_email: string, day: string, overrides: Partial<UsageDay> = {}): UsageDay {
  return {
    source: "cursor-admin", vendor: "cursor", harness: "cursor", user_email, team: null, day,
    sessions: 3, requests: 40, input_tokens: 10_000, output_tokens: 2_000, cache_write_tokens: 0, cache_read_tokens: 0,
    cost_usd: 0.5, cost_basis: "actual", models: {}, lines_added: 50, lines_removed: 10, commits: 2, prs: 0,
    tool_accepts: 10, tool_rejects: 2, tabs_shown: 100, tabs_accepted: 30, custom: {}, imported_at: new Date().toISOString(),
    ...overrides,
  };
}
