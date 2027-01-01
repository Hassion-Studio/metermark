import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dropOrg, meta, post, prompts, seedOrg, type TestOrg } from "./classify-helpers";
import { and, eq } from "drizzle-orm";
import { DEFAULT_TAXONOMY } from "@metermark/core/classify";
import { CLASSIFY_MAX_SESSIONS, type ApiError, type ClassifyResponse } from "@metermark/core/wire";
import { POST as classify } from "@/app/api/v1/classify/route";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { POST as correct } from "@/app/api/v1/corrections/route";
import { getDb, schema } from "@/db/client";
import { loadTaxonomyContext } from "@/lib/classify/service";
import { QuotaExceededError, quotaFor, releaseQuota, reserveQuota } from "@/lib/quota";
import { sessionRecord } from "./classify-helpers";

const LABELS = new Set(DEFAULT_TAXONOMY.intents.map((i) => i.label));

describe("POST /api/v1/classify", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg(); });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("happy path: clamped labels for every session id, metered once", async () => {
    const body = {
      sessions: [
        { record: meta("s-1"), prompts: prompts(5) },
        { record: meta("s-2", { repo: null, project: null, languages: { py: 3 } }), prompts: prompts(4, "hey") },
        { record: meta("s-3"), prompts: prompts(2) }, // too few prompts for a practice score
      ],
    };
    const res = await post(classify, "/api/v1/classify", body, t.headers);
    expect(res.status).toBe(200);
    const out = (await res.json()) as ClassifyResponse;

    expect(out.model).toBe("mock");
    expect(out.results.map((r) => r.session_id)).toEqual(["s-1", "s-2", "s-3"]);
    for (const r of out.results) {
      const c = r.classification;
      expect(LABELS.has(c.intent)).toBe(true);
      expect(c.intents.length).toBeGreaterThan(0);
      expect(["work", "personal", "unattributed"]).toContain(c.work_relatedness);
      expect(c.label.split(/\s+/).length).toBeLessThanOrEqual(8);
      expect(c.label.length).toBeLessThanOrEqual(72);
      expect(c.classifier_model).toBe("mock");
      expect(c.confidence).toBeGreaterThanOrEqual(0);
      expect(c.confidence).toBeLessThanOrEqual(1);
      expect(() => JSON.parse(c.raw)).not.toThrow();
    }
    expect(out.results[0].classification.practice).not.toBeNull();
    expect(out.results[0].classification.work_relatedness).toBe("work");
    expect(out.results[1].classification.work_relatedness).toBe("unattributed");
    expect(out.results[2].classification.practice).toBeNull();

    expect(out.quota).toEqual({ used: 3, limit: null, resets_at: expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/) });

    const events = await getDb().select().from(schema.classifyEvents).where(eq(schema.classifyEvents.orgId, t.org.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sessions: 3, backend: "mock", model: "mock", apiKeyId: t.apiKeyId, shadowModel: null });
    expect(events[0].inputTokens).toBeGreaterThan(0);
  });

  test("deterministic: the same session gets the same labels", async () => {
    const body = { sessions: [{ record: meta("s-det"), prompts: prompts(6) }] };
    const a = (await (await post(classify, "/api/v1/classify", body, t.headers)).json()) as ClassifyResponse;
    const b = (await (await post(classify, "/api/v1/classify", body, t.headers)).json()) as ClassifyResponse;
    expect(a.results[0].classification.raw).toBe(b.results[0].classification.raw);
  });

  test("401 without a key, 401 with an unknown key", async () => {
    const r1 = await post(classify, "/api/v1/classify", { sessions: [] }, { "content-type": "application/json" });
    expect(r1.status).toBe(401);
    expect(((await r1.json()) as ApiError).error).toBe("unauthenticated");
    const r2 = await post(classify, "/api/v1/classify", { sessions: [] }, { authorization: "Bearer mm_test_" + "a".repeat(32), "content-type": "application/json" });
    expect(r2.status).toBe(401);
  });

  test(`413 over ${CLASSIFY_MAX_SESSIONS} sessions`, async () => {
    const sessions = Array.from({ length: CLASSIFY_MAX_SESSIONS + 1 }, (_, i) => ({ record: meta(`big-${i}`), prompts: prompts(3) }));
    const res = await post(classify, "/api/v1/classify", { sessions }, t.headers);
    expect(res.status).toBe(413);
    expect(((await res.json()) as ApiError).error).toBe("too_many_sessions");
  });

  test("422 malformed: paths and codes only, values never echoed", async () => {
    const res = await post(classify, "/api/v1/classify", {
      sessions: [{ record: { session_id: "ok", duration_s: "VALUE_SHOULD_NOT_ECHO" }, prompts: "not-an-array" }],
    }, t.headers);
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain("VALUE_SHOULD_NOT_ECHO");
    expect(text).not.toContain("not-an-array");
    const body = JSON.parse(text) as ApiError & { issues: { path: string; code: string }[] };
    expect(body.error).toBe("invalid_request");
    expect(body.issues.map((i) => i.path)).toEqual(expect.arrayContaining(["sessions.0.record.duration_s", "sessions.0.prompts"]));
    for (const i of body.issues) expect(Object.keys(i).sort()).toEqual(["code", "path"]);

    const r2 = await post(classify, "/api/v1/classify", "{not json", t.headers);
    expect(r2.status).toBe(422);
    const r3 = await post(classify, "/api/v1/classify", { sessions: [] }, t.headers);
    expect(r3.status).toBe(422);
  });

  test("corrections become few-shot examples (labels only)", async () => {
    const up = await post(upload, "/api/v1/sessions", { sessions: [sessionRecord("s-corr", { label: "Fix webhook retries", intent: "build-feature", repo: "checkout" })] }, t.headers);
    expect(up.status).toBe(200);
    const c = await post(correct, "/api/v1/corrections", { session_id: "s-corr", field: "intent", value: "fix-bug", note: "it was a regression" }, t.headers);
    expect(c.status).toBe(200);

    const ctx = await loadTaxonomyContext(t.org.id);
    expect(ctx.taxonomy).toBe(DEFAULT_TAXONOMY);
    expect(ctx.examples).toEqual([{ context: "Fix webhook retries", intent: "fix-bug", work_relatedness: "work", note: "it was a regression" }]);
  });
});

describe("quota", () => {
  let capped: TestOrg;
  beforeAll(async () => { capped = await seedOrg({ quotaOverride: 3 }); });
  afterAll(async () => { await dropOrg(capped.org.id); });

  test("402 when a batch would pass the cap; the refused batch costs nothing", async () => {
    const four = { sessions: Array.from({ length: 4 }, (_, i) => ({ record: meta(`q-${i}`), prompts: prompts(3) })) };
    const r1 = await post(classify, "/api/v1/classify", four, capped.headers);
    expect(r1.status).toBe(402);
    const e1 = (await r1.json()) as ApiError;
    expect(e1.error).toBe("quota_exceeded");
    expect(e1.quota).toMatchObject({ used: 0, limit: 3 });

    const two = { sessions: [{ record: meta("q-a"), prompts: prompts(3) }, { record: meta("q-b"), prompts: prompts(3) }] };
    const r2 = await post(classify, "/api/v1/classify", two, capped.headers);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as ClassifyResponse).quota).toMatchObject({ used: 2, limit: 3 });

    const r3 = await post(classify, "/api/v1/classify", two, capped.headers);
    expect(r3.status).toBe(402);
    expect(((await r3.json()) as ApiError).quota).toMatchObject({ used: 2, limit: 3 });

    const one = { sessions: [{ record: meta("q-c"), prompts: prompts(3) }] };
    const r4 = await post(classify, "/api/v1/classify", one, capped.headers);
    expect(r4.status).toBe(200);
    expect(((await r4.json()) as ClassifyResponse).quota).toMatchObject({ used: 3, limit: 3 });

    // Only the two successful batches were metered.
    const events = await getDb().select().from(schema.classifyEvents).where(eq(schema.classifyEvents.orgId, capped.org.id));
    expect(events.map((e) => e.sessions).sort()).toEqual([1, 2]);
  });

  test("concurrent reservations never exceed the cap", async () => {
    const o = await seedOrg({ quotaOverride: 50 });
    try {
      const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => reserveQuota(o.org.id, 50, 20)));
      const ok = attempts.filter((a) => a.status === "fulfilled");
      const refused = attempts.filter((a) => a.status === "rejected");
      expect(ok).toHaveLength(2);
      expect(refused).toHaveLength(2);
      for (const r of refused) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(QuotaExceededError);
      expect((await quotaFor(o.org.id, 50)).used).toBe(40);

      await releaseQuota(o.org.id, 20);
      expect((await quotaFor(o.org.id, 50)).used).toBe(20);
      await releaseQuota(o.org.id, 999);
      expect((await quotaFor(o.org.id, 50)).used).toBe(0);
    } finally {
      await dropOrg(o.org.id);
    }
  });

  test("orgs without a cap count but are never refused", async () => {
    const o = await seedOrg({ plan: "team" });
    try {
      const q = await reserveQuota(o.org.id, null, 10_000);
      expect(q).toMatchObject({ used: 10_000, limit: null });
      const row = await getDb().select().from(schema.quotaUsage).where(and(eq(schema.quotaUsage.orgId, o.org.id)));
      expect(row[0].sessionsClassified).toBe(10_000);
    } finally {
      await dropOrg(o.org.id);
    }
  });
});
