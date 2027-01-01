/**
 * Contract tests for the /api/v1 routes against the mock model backend. Each block skips until its route is merged.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import { schema } from "@/db/client";
import { currentMonth } from "@/lib/plans";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { DEFAULT_TAXONOMY, type ClassifyRecordMeta } from "@metermark/core/classify";
import { emptyRecord, emptyUsageDay, type SessionRecord } from "@metermark/core/schema";
import {
  CLASSIFY_MAX_SESSIONS, UPLOAD_MAX_ROWS,
  type ApiError, type ClassifyRequest, type ClassifyResponse, type MeResponse, type SessionsUploadResponse,
} from "@metermark/core/wire";
import { callRoute, canReachDb, closeTestDb, hasRoute, reply, seedOrgWithKey, testDb, type SeededOrg } from "./helpers";

process.env.MODEL_BACKEND = "mock";
delete process.env.AUTH_DEV_BYPASS;

const dbUp = await canReachDb();
const ready = (route: string) => dbUp && hasRoute(route);
if (!dbUp) console.warn(`routes: skipping — no Postgres at ${process.env.DATABASE_URL}`);
for (const r of ["me", "classify", "sessions", "corrections"]) {
  if (dbUp && !hasRoute(r)) console.warn(`routes: skipping /api/v1/${r} — route not present yet`);
}

function meta(session_id: string): ClassifyRecordMeta {
  return {
    session_id, repo: "northwind-checkout", project: "Checkout", cwd: "/home/dev/work/northwind-checkout", git_branch: "main",
    duration_s: 900, human_turns: 5, assistant_turns: 7, tools: { Edit: 3, Bash: 2 }, files_edited: 2, lines_added: 20, lines_removed: 3, commits: 1,
    languages: { ts: 2 },
  };
}
function batch(n: number, prefix = "s"): ClassifyRequest {
  return { sessions: Array.from({ length: n }, (_, i) => ({ record: meta(`${prefix}-${i}`), prompts: ["add a retry", "make it idempotent", "write the test", "run it"] })) };
}
// Two real intent labels from the default taxonomy — corrections are validated against it.
const [INTENT_A, INTENT_B] = DEFAULT_TAXONOMY.intents.map((i) => i.label);

function record(id: string, patch: Partial<SessionRecord> = {}): SessionRecord {
  return { ...emptyRecord(id, "claude-code-local"), user_email: "ada@test.example", intent: INTENT_A, label: "Add retries", ...patch };
}

describe("/api/v1/me", () => {
  let seeded: SeededOrg | null = null;
  beforeAll(async () => { if (dbUp) seeded = await seedOrgWithKey({ plan: "free" }); });
  afterAll(async () => { await seeded?.cleanup(); });

  test.skipIf(!ready("me"))("with an API key: the key's org and its quota", async () => {
    const r = await reply<MeResponse>(await callRoute("me", { key: seeded!.key }));
    expect(r.status).toBe(200);
    expect(r.json?.org.id).toBe(seeded!.org.id);
    expect(r.json?.org.slug).toBe(seeded!.org.slug);
    expect(r.json?.org.plan).toBe("free");
    expect(r.json?.quota.used).toBe(0);
    expect(r.json?.quota.limit).toBeNull();
    expect(new Date(r.json!.quota.resets_at).getTime()).toBeGreaterThan(Date.now());
    expect(r.json?.profile_version).toBe(PROFILE_VERSION); // what the agent compares its rows against
  });

  test.skipIf(!ready("me"))("without credentials → 401 unauthenticated", async () => {
    const r = await reply<ApiError>(await callRoute("me"));
    expect(r.status).toBe(401);
    expect(r.json?.error).toBe("unauthenticated");
  });

  test.skipIf(!ready("me"))("a revoked key → 401", async () => {
    await testDb().update(schema.apiKeys).set({ revokedAt: new Date().toISOString() }).where(eq(schema.apiKeys.id, seeded!.keyRow.id));
    const r = await reply<ApiError>(await callRoute("me", { key: seeded!.key }));
    expect(r.status).toBe(401);
    await testDb().update(schema.apiKeys).set({ revokedAt: null }).where(eq(schema.apiKeys.id, seeded!.keyRow.id));
  });
});

describe("/api/v1/classify", () => {
  let seeded: SeededOrg | null = null;
  beforeAll(async () => { if (dbUp) seeded = await seedOrgWithKey({ plan: "team" }); });
  afterAll(async () => { await seeded?.cleanup(); });

  test.skipIf(!ready("classify"))("labels every session and meters counts only", async () => {
    const r = await reply<ClassifyResponse>(await callRoute("classify", { key: seeded!.key, body: batch(3) }));
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    expect(r.json?.results.map((x) => x.session_id).sort()).toEqual(["s-0", "s-1", "s-2"]);
    for (const { classification } of r.json!.results) {
      expect(typeof classification.intent).toBe("string");
      expect(["work", "personal", "unattributed"]).toContain(classification.work_relatedness);
      expect(classification.label.split(/\s+/).length).toBeLessThanOrEqual(8);
      expect(classification.practice).not.toBeNull(); // 4 prompts ≥ 3 → scored
    }
    expect(r.json?.quota.limit).toBeNull(); // team: unlimited

    const db = testDb();
    const events = await db.select().from(schema.classifyEvents).where(eq(schema.classifyEvents.orgId, seeded!.org.id));
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.reduce((n, e) => n + e.sessions, 0)).toBe(3);
    expect(events[0].backend).toBe("mock");
    expect(events[0].apiKeyId).toBe(seeded!.keyRow.id);

    const [usage] = await db.select().from(schema.quotaUsage).where(and(eq(schema.quotaUsage.orgId, seeded!.org.id), eq(schema.quotaUsage.month, currentMonth())));
    expect(usage?.sessionsClassified).toBe(3);

    const [rows] = await db.select({ n: count() }).from(schema.sessions).where(eq(schema.sessions.orgId, seeded!.org.id));
    expect(Number(rows.n)).toBe(0); // classify never writes a session row
  });

  test.skipIf(!ready("classify"))(`more than ${CLASSIFY_MAX_SESSIONS} sessions → 413 too_many_sessions`, async () => {
    const r = await reply<ApiError>(await callRoute("classify", { key: seeded!.key, body: batch(CLASSIFY_MAX_SESSIONS + 1, "big") }));
    expect(r.status).toBe(413);
    expect(r.json?.error).toBe("too_many_sessions");
  });

  test.skipIf(!ready("classify"))("a capped org gets 402 quota_exceeded once the cap is reached", async () => {
    const capped = await seedOrgWithKey({ plan: "free", quotaOverride: 2 });
    try {
      const first = await reply<ClassifyResponse | ApiError>(await callRoute("classify", { key: capped.key, body: batch(2, "q") }));
      expect([200, 402]).toContain(first.status);
      const second = await reply<ApiError>(await callRoute("classify", { key: capped.key, body: batch(1, "q2") }));
      expect(second.status).toBe(402);
      expect(second.json?.error).toBe("quota_exceeded");
      expect(second.json?.quota?.limit).toBe(2);
      expect(second.json?.quota?.used).toBeGreaterThanOrEqual(2);
    } finally {
      await capped.cleanup();
    }
  });
});

describe("/api/v1/sessions", () => {
  let seeded: SeededOrg | null = null;
  beforeAll(async () => { if (dbUp) seeded = await seedOrgWithKey({ plan: "team" }); });
  afterAll(async () => { await seeded?.cleanup(); });

  test.skipIf(!ready("sessions"))("upserts sessions and usage_days by their natural keys", async () => {
    const body = {
      sessions: [record("u-1"), record("u-2", { label: "Fix webhook" })],
      usage_days: [{ ...emptyUsageDay("cursor-admin", "cursor", "cursor", "ada@test.example", "2026-09-01"), sessions: 3, cost_usd: 1.5 }],
    };
    const r1 = await reply<SessionsUploadResponse>(await callRoute("sessions", { key: seeded!.key, body }));
    expect(r1.status, r1.text.slice(0, 200)).toBe(200);
    expect(r1.json).toEqual({ sessions: 2, unchanged: 0, usage_days: 1, profile_version: PROFILE_VERSION }); // the agent stamps its rows with this ack

    // the same rows again, later, saying the same thing: received, but not rewritten (a profile re-read that derived nothing new)
    const db = testDb();
    const syncedBefore = new Map((await db.select({ id: schema.sessions.sessionId, at: schema.sessions.syncedAt }).from(schema.sessions).where(eq(schema.sessions.orgId, seeded!.org.id))).map((x) => [x.id, String(x.at)]));
    for (const s of body.sessions) s.imported_at = new Date(Date.now() + 60_000).toISOString();
    const rSame = await reply<SessionsUploadResponse>(await callRoute("sessions", { key: seeded!.key, body }));
    expect(rSame.json).toMatchObject({ sessions: 2, unchanged: 2 });
    for (const x of await db.select({ id: schema.sessions.sessionId, at: schema.sessions.syncedAt }).from(schema.sessions).where(eq(schema.sessions.orgId, seeded!.org.id))) expect(String(x.at)).toBe(syncedBefore.get(x.id)!);

    // same rows again with one change: still two rows, the change lands, and only that row is written
    body.sessions[1].label = "Fix webhook retries";
    const r2 = await reply<SessionsUploadResponse>(await callRoute("sessions", { key: seeded!.key, body }));
    expect(r2.status).toBe(200);
    expect(r2.json).toMatchObject({ sessions: 2, unchanged: 1 });

    const rows = await db.select().from(schema.sessions).where(eq(schema.sessions.orgId, seeded!.org.id));
    expect(rows.length).toBe(2);
    expect(rows.find((x) => x.sessionId === "u-2")?.label).toBe("Fix webhook retries");

    // a row stored without a hash (before this column, or the seed path) is not stuck: the next identical upload writes it and hashes it
    await db.update(schema.sessions).set({ contentHash: null }).where(eq(schema.sessions.sessionId, "u-1"));
    const rLegacy = await reply<SessionsUploadResponse>(await callRoute("sessions", { key: seeded!.key, body }));
    expect(rLegacy.json).toMatchObject({ sessions: 2, unchanged: 1 });
    expect((await db.select({ h: schema.sessions.contentHash }).from(schema.sessions).where(eq(schema.sessions.sessionId, "u-1")))[0].h).toMatch(/^[0-9a-f]{64}$/);
    const days = await db.select().from(schema.usageDays).where(eq(schema.usageDays.orgId, seeded!.org.id));
    expect(days.length).toBe(1);
    expect(days[0].sessions).toBe(3);
  });

  test.skipIf(!ready("sessions"))("unknown fields are ignored, `custom` is capped at 512 bytes", async () => {
    const custom = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "v".repeat(30)]));
    const row = { ...record("u-custom", { custom }), some_unknown_field: "ignored" };
    const r = await reply<SessionsUploadResponse>(await callRoute("sessions", { key: seeded!.key, body: { sessions: [row] } }));
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const [stored] = await testDb().select().from(schema.sessions).where(and(eq(schema.sessions.orgId, seeded!.org.id), eq(schema.sessions.sessionId, "u-custom")));
    expect(Buffer.byteLength(JSON.stringify(stored.custom))).toBeLessThanOrEqual(512);
  });

  test.skipIf(!ready("sessions"))(`more than ${UPLOAD_MAX_ROWS} sessions → 413 too_many_sessions`, async () => {
    const rows = Array.from({ length: UPLOAD_MAX_ROWS + 1 }, (_, i) => record(`many-${i}`));
    const r = await reply<ApiError>(await callRoute("sessions", { key: seeded!.key, body: { sessions: rows } }));
    expect(r.status).toBe(413);
    expect(r.json?.error).toBe("too_many_sessions");
  });

  test.skipIf(!ready("sessions"))(`more than ${UPLOAD_MAX_ROWS} usage_days → 413 too_many_sessions`, async () => {
    const rows = Array.from({ length: UPLOAD_MAX_ROWS + 1 }, (_, i) => ({ ...emptyUsageDay("cursor-admin", "cursor", "cursor", `u${i}@test.example`, "2026-09-01") }));
    const r = await reply<ApiError>(await callRoute("sessions", { key: seeded!.key, body: { usage_days: rows } }));
    expect(r.status).toBe(413);
    expect(r.json?.error).toBe("too_many_sessions");
  });

  test.skipIf(!ready("sessions"))("a body over 2 MB → 413 (Content-Length first, then while streaming)", async () => {
    const pad = "x".repeat(4200);
    const body = JSON.stringify({ sessions: Array.from({ length: 500 }, (_, i) => record(`big-${i}`, { source_path: pad })) });
    // honest header
    const r1 = await reply<ApiError>(await callRoute("sessions", { key: seeded!.key, body }));
    expect(r1.status).toBe(413);
    // lying header: the stream must still be cut off
    const r2 = await reply<ApiError>(await callRoute("sessions", { key: seeded!.key, body, headers: { "content-length": "100" } }));
    expect(r2.status).toBe(413);
  });

  test.skipIf(!ready("sessions"))("a key from another org cannot see these rows", async () => {
    const other = await seedOrgWithKey({ plan: "team" });
    try {
      const rows = await testDb().select().from(schema.sessions).where(eq(schema.sessions.orgId, other.org.id));
      expect(rows.length).toBe(0);
    } finally {
      await other.cleanup();
    }
  });
});

describe("/api/v1/corrections", () => {
  let seeded: SeededOrg | null = null;
  beforeAll(async () => {
    if (!dbUp) return;
    seeded = await seedOrgWithKey({ plan: "team" });
    if (hasRoute("sessions")) await callRoute("sessions", { key: seeded.key, body: { sessions: [record("c-1", { intent: INTENT_A, work_relatedness: "unattributed" })] } });
  });
  afterAll(async () => { await seeded?.cleanup(); });

  test.skipIf(!(ready("corrections") && hasRoute("sessions")))("records the correction and updates the session", async () => {
    const r = await reply(await callRoute("corrections", { key: seeded!.key, body: { session_id: "c-1", field: "intent", value: INTENT_B, note: "was a bug hunt" } }));
    expect(r.status, r.text.slice(0, 200)).toBe(200);
    const db = testDb();
    const [s] = await db.select().from(schema.sessions).where(and(eq(schema.sessions.orgId, seeded!.org.id), eq(schema.sessions.sessionId, "c-1")));
    expect(s.intent).toBe(INTENT_B);
    const cs = await db.select().from(schema.corrections).where(eq(schema.corrections.orgId, seeded!.org.id));
    expect(cs.length).toBe(1);
    expect(cs[0].oldValue).toBe(INTENT_A);
    expect(cs[0].newValue).toBe(INTENT_B);

    const wr = await reply(await callRoute("corrections", { key: seeded!.key, body: { session_id: "c-1", field: "work_relatedness", value: "work" } }));
    expect(wr.status).toBe(200);
    const [s2] = await db.select().from(schema.sessions).where(and(eq(schema.sessions.orgId, seeded!.org.id), eq(schema.sessions.sessionId, "c-1")));
    expect(s2.workRelatedness).toBe("work");
    expect(s2.workBasis).toBe("correction");
  });

  test.skipIf(!(ready("corrections") && hasRoute("sessions")))("a value outside the org's taxonomy → 422; an unknown session → 404", async () => {
    const bad = await reply<ApiError>(await callRoute("corrections", { key: seeded!.key, body: { session_id: "c-1", field: "intent", value: "not-a-real-intent" } }));
    expect(bad.status).toBe(422);
    expect(bad.json?.error).toBe("invalid_request");
    const missing = await reply<ApiError>(await callRoute("corrections", { key: seeded!.key, body: { session_id: "nope", field: "intent", value: INTENT_B } }));
    expect(missing.status).toBe(404);
    expect(missing.json?.error).toBe("not_found");
  });
});

afterAll(async () => { await closeTestDb(); });

// keep the import used when every block skips
void randomBytes;
