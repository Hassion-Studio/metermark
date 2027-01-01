import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dropOrg, post, seedOrg, sessionRecord, usageDay, type TestOrg } from "./classify-helpers";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { and, eq } from "drizzle-orm";
import { CUSTOM_MAX_BYTES } from "@metermark/core/schema";
import { FORBIDDEN_UPLOAD_FIELDS, UPLOAD_MAX_ROWS, type ApiError, type SessionsUploadResponse } from "@metermark/core/wire";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { POST as correct } from "@/app/api/v1/corrections/route";
import { getDb, schema } from "@/db/client";
import { capCustom } from "@/lib/sessions/service";

type Issues = ApiError & { issues?: { path: string; code: string }[] };

describe("POST /api/v1/sessions", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg(); });
  afterAll(async () => { await dropOrg(t.org.id); });

  const rows = () => getDb().select().from(schema.sessions).where(eq(schema.sessions.orgId, t.org.id));
  const days = () => getDb().select().from(schema.usageDays).where(eq(schema.usageDays.orgId, t.org.id));

  test("upserts sessions and usage days idempotently; vendor org id lands in vendor_org_id", async () => {
    const body = {
      sessions: [sessionRecord("u-1"), sessionRecord("u-2", { user_email: "b@example.test" })],
      usage_days: [usageDay("a@example.test", "2026-09-01"), usageDay("a@example.test", "2026-09-02")],
    };
    const r1 = await post(upload, "/api/v1/sessions", body, t.headers);
    expect(r1.status).toBe(200);
    expect((await r1.json()) as SessionsUploadResponse).toEqual({ sessions: 2, unchanged: 0, usage_days: 2, profile_version: PROFILE_VERSION });
    expect(await rows()).toHaveLength(2);
    expect(await days()).toHaveLength(2);

    const first = (await rows()).find((r) => r.sessionId === "u-1")!;
    expect(first.vendorOrgId).toBe("vendor-org-1");
    expect(first.orgId).toBe(t.org.id);
    expect(first.label).toBe("Build classify endpoint");
    expect(first.intents).toEqual([{ label: "build-feature", share: 1 }]);

    // Same payload again, with one changed field → still 2 rows, the change applied.
    body.sessions[0] = sessionRecord("u-1", { label: "Build classify endpoint v2", lines_added: 999 });
    const r2 = await post(upload, "/api/v1/sessions", body, t.headers);
    expect(r2.status).toBe(200);
    expect(await rows()).toHaveLength(2);
    expect(await days()).toHaveLength(2);
    const again = (await rows()).find((r) => r.sessionId === "u-1")!;
    expect(again.label).toBe("Build classify endpoint v2");
    expect(again.linesAdded).toBe(999);
    expect(again.syncedAt >= first.syncedAt).toBe(true);
  });

  test("a repeated key inside one request: last row wins, no error", async () => {
    const r = await post(upload, "/api/v1/sessions", { sessions: [sessionRecord("dup", { label: "first" }), sessionRecord("dup", { label: "second" })] }, t.headers);
    expect(r.status).toBe(200);
    expect((await r.json()) as SessionsUploadResponse).toEqual({ sessions: 1, unchanged: 0, usage_days: 0, profile_version: PROFILE_VERSION });
    expect((await rows()).find((x) => x.sessionId === "dup")?.label).toBe("second");
  });

  test.each([...FORBIDDEN_UPLOAD_FIELDS])("rejects a row carrying `%s`", async (field) => {
    const bad = { ...sessionRecord("forbidden"), [field]: ["what the user typed"] };
    const r = await post(upload, "/api/v1/sessions", { sessions: [bad] }, t.headers);
    expect(r.status).toBe(422);
    const body = (await r.json()) as Issues;
    expect(body.error).toBe("invalid_request");
    expect(body.issues).toEqual([{ path: `sessions.0.${field}`, code: "forbidden_field" }]);
    expect(JSON.stringify(body)).not.toContain("what the user typed");
    expect((await rows()).some((x) => x.sessionId === "forbidden")).toBe(false);
  });

  test("rejects content-shaped keys hidden in `custom`, case-insensitively", async () => {
    const r = await post(upload, "/api/v1/sessions", { sessions: [sessionRecord("custom-bad", { custom: { Transcript: "hello" } })] }, t.headers);
    expect(r.status).toBe(422);
    expect(((await r.json()) as Issues).issues).toEqual([{ path: "sessions.0.custom.Transcript", code: "forbidden_field" }]);
  });

  test("ignores unknown fields and caps `custom` at CUSTOM_MAX_BYTES", async () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 40; i++) big[`k${i}`] = "x".repeat(30);
    const r = await post(upload, "/api/v1/sessions", { sessions: [{ ...sessionRecord("custom-cap", { custom: big }), totally_unknown: 1 }] }, t.headers);
    expect(r.status).toBe(200);
    const row = (await rows()).find((x) => x.sessionId === "custom-cap")!;
    const bytes = new TextEncoder().encode(JSON.stringify(row.custom)).byteLength;
    expect(bytes).toBeLessThanOrEqual(CUSTOM_MAX_BYTES);
    expect(Object.keys(row.custom).length).toBeGreaterThan(0);
    expect(capCustom({ a: "x".repeat(600) })).toEqual({});
  });

  test(`413 over ${UPLOAD_MAX_ROWS} rows; 422 on bad shapes without echoing values`, async () => {
    const many = Array.from({ length: UPLOAD_MAX_ROWS + 1 }, (_, i) => sessionRecord(`m-${i}`));
    const r1 = await post(upload, "/api/v1/sessions", { sessions: many }, t.headers);
    expect(r1.status).toBe(413);

    const r2 = await post(upload, "/api/v1/sessions", { sessions: [{ ...sessionRecord("bad-date"), started_at: "SHOULD_NOT_ECHO" }] }, t.headers);
    expect(r2.status).toBe(422);
    const text = await r2.text();
    expect(text).not.toContain("SHOULD_NOT_ECHO");
    expect((JSON.parse(text) as Issues).issues?.map((i) => i.path)).toEqual(["sessions.0.started_at"]);

    const r3 = await post(upload, "/api/v1/sessions", { sessions: "nope" }, t.headers);
    expect(r3.status).toBe(422);
    const r4 = await post(upload, "/api/v1/sessions", {}, t.headers);
    expect(r4.status).toBe(200);
    expect((await r4.json()) as SessionsUploadResponse).toEqual({ sessions: 0, usage_days: 0, profile_version: PROFILE_VERSION });
  });

  test("401 without a key", async () => {
    const r = await post(upload, "/api/v1/sessions", { sessions: [] }, { "content-type": "application/json" });
    expect(r.status).toBe(401);
  });
});

describe("POST /api/v1/corrections", () => {
  let t: TestOrg;
  beforeAll(async () => {
    t = await seedOrg();
    await post(upload, "/api/v1/sessions", { sessions: [sessionRecord("fix-me", { intent: "build-feature", work_relatedness: "unattributed", work_basis: "model" })] }, t.headers);
  });
  afterAll(async () => { await dropOrg(t.org.id); });

  const session = async () => (await getDb().select().from(schema.sessions).where(and(eq(schema.sessions.orgId, t.org.id), eq(schema.sessions.sessionId, "fix-me"))))[0];

  test("intent correction updates the row and records old → new", async () => {
    const r = await post(correct, "/api/v1/corrections", { session_id: "fix-me", field: "intent", value: "fix-bug", note: "was a regression" }, t.headers);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ session_id: "fix-me", field: "intent", old_value: "build-feature", new_value: "fix-bug" });
    expect((await session()).intent).toBe("fix-bug");
    const c = await getDb().select().from(schema.corrections).where(eq(schema.corrections.orgId, t.org.id));
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ sessionId: "fix-me", field: "intent", oldValue: "build-feature", newValue: "fix-bug", note: "was a regression", createdBy: null });
  });

  test("work_relatedness correction sets work_basis = 'correction'", async () => {
    const r = await post(correct, "/api/v1/corrections", { session_id: "fix-me", field: "work_relatedness", value: "personal" }, t.headers);
    expect(r.status).toBe(200);
    const s = await session();
    expect(s.workRelatedness).toBe("personal");
    expect(s.workBasis).toBe("correction");
    expect(s.workConfidence).toBe(1);
  });

  test("422 for a value outside the taxonomy, 404 for an unknown session", async () => {
    const r1 = await post(correct, "/api/v1/corrections", { session_id: "fix-me", field: "intent", value: "not-a-label" }, t.headers);
    expect(r1.status).toBe(422);
    expect(await r1.text()).not.toContain("not-a-label");
    const r2 = await post(correct, "/api/v1/corrections", { session_id: "fix-me", field: "work_relatedness", value: "maybe" }, t.headers);
    expect(r2.status).toBe(422);
    const r3 = await post(correct, "/api/v1/corrections", { session_id: "nope", field: "intent", value: "fix-bug" }, t.headers);
    expect(r3.status).toBe(404);
    expect(((await r3.json()) as ApiError).error).toBe("not_found");
  });

  test("a key from another org cannot correct this org's session", async () => {
    const other = await seedOrg();
    try {
      const r = await post(correct, "/api/v1/corrections", { session_id: "fix-me", field: "intent", value: "fix-bug" }, other.headers);
      expect(r.status).toBe(404);
    } finally {
      await dropOrg(other.org.id);
    }
  });
});
