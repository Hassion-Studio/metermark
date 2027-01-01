/**
 * `DELETE /api/v1/me`: an individual deletes their account and everything in their personal org —
 * sessions, usage days, keys, memberships, quota months, audit rows — and the response signs the browser
 * out. Company owners and API keys are refused. Shares the auth test database (auth-helpers.ts).
 */
import { resetDb, setupDb, signIn, withBearer } from "./auth-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { count, eq } from "drizzle-orm";
import type { MeResponse } from "@metermark/core/wire";
import { DELETE as deleteMe, GET as me, type DeleteMeResponse } from "@/app/api/v1/me/route";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { closeDb, getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import { usageDayToRow } from "@/lib/data/rows";
import { currentMonth } from "@/lib/plans";
import { sessionRecord, usageDay } from "./classify-helpers";


beforeAll(async () => {
  await setupDb();
});
afterAll(async () => {
  await closeDb();
});
beforeEach(async () => {
  await resetDb();
});

const EMAIL = "delete-me@example.test";

async function account(org?: string): Promise<{ token: string; body: MeResponse }> {
  const token = await signIn({ email: EMAIL, name: "Del", org });
  const res = await me(withBearer(token));
  expect(res.status).toBe(200);
  return { token, body: (await res.json()) as MeResponse };
}

const n = async (table: any, where: any) => Number((await getDb().select({ c: count() }).from(table).where(where))[0].c);

async function fill(token: string, orgId: string, userId: string) {
  const db = getDb();
  const recs = Array.from({ length: 5 }, (_, i) => sessionRecord(`del-${i}`, { user_email: EMAIL }));
  const up = await upload(withBearer(token, "/api/v1/sessions", { method: "POST", body: JSON.stringify({ sessions: recs }), headers: { "content-type": "application/json" } }));
  expect(up.status).toBe(200);
  await db.insert(schema.usageDays).values([usageDayToRow(orgId, usageDay(EMAIL, "2026-09-01")), usageDayToRow(orgId, usageDay(EMAIL, "2026-09-02"))]);
  const k = generateApiKey();
  await db.insert(schema.apiKeys).values({ orgId, userId, name: "laptop", prefix: k.prefix, hash: k.hash });
  await db.insert(schema.quotaUsage).values({ orgId, month: currentMonth(), sessionsClassified: 5 });
  await db.insert(schema.auditLog).values({ orgId, actorUserId: userId, action: "get_person", subjectEmail: "x@example.test", via: "api" });
  await db.insert(schema.corrections).values({ orgId, sessionId: "del-0", field: "intent", newValue: "fix-bug", createdBy: userId });
}

describe("DELETE /api/v1/me", () => {
  test("removes the personal org and everything in it, the user; signs out; the session is dead", async () => {
    const { token, body } = await account();
    const orgId = body.org.id, userId = body.user!.id;
    expect(body.org.kind).toBe("personal");
    await fill(token, orgId, userId);
    expect(await n(schema.sessions, eq(schema.sessions.orgId, orgId))).toBe(5);

    const res = await deleteMe(withBearer(token, "/api/v1/me", { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const out = (await res.json()) as DeleteMeResponse;
    expect(out).toEqual({
      deleted: true,
      org: { id: orgId, slug: body.org.slug, name: EMAIL, kind: "personal" },
      counts: { members: 1, sessions: 5, usage_days: 2, api_keys: 1, quota_months: 1, audit_rows: 1, corrections: 1, classify_events: 0 },
    });
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toContain("mm_session=;");
    expect(cookies).toContain("mm_dev_user=;");
    expect(cookies).toMatch(/Max-Age=0/i);

    const db = getDb();
    expect(await db.query.orgs.findFirst({ where: eq(schema.orgs.id, orgId) })).toBeUndefined();
    expect(await db.query.users.findFirst({ where: eq(schema.users.id, userId) })).toBeUndefined();
    for (const [table, col] of [
      [schema.sessions, schema.sessions.orgId], [schema.usageDays, schema.usageDays.orgId], [schema.apiKeys, schema.apiKeys.orgId],
      [schema.memberships, schema.memberships.orgId], [schema.quotaUsage, schema.quotaUsage.orgId], [schema.auditLog, schema.auditLog.orgId],
      [schema.corrections, schema.corrections.orgId],
    ] as const) {
      expect(await n(table, eq(col, orgId))).toBe(0);
    }

    expect((await deleteMe(withBearer(token, "/api/v1/me", { method: "DELETE" }))).status).toBe(401);
  });

  test("an owner of a company org is refused (403) whichever org is active; the company org stays", async () => {
    const company = await account("Acme");
    expect(company.body.org.kind).toBe("company");
    expect(company.body.role).toBe("owner");
    const res = await deleteMe(withBearer(company.token, "/api/v1/me", { method: "DELETE" }));
    expect(res.status).toBe(403);
    const msg = ((await res.json()) as { message: string }).message;
    expect(msg).toContain("acme");
    expect(msg).toContain("bun run delete-org");

    // A plain sign-in lands wherever the active-org rule puts it; the refusal is about the account, not the org.
    const again = await account();
    const blocked = await deleteMe(withBearer(again.token, "/api/v1/me", { method: "DELETE" }));
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { message: string }).message).toContain("acme");
    expect(await n(schema.orgs, eq(schema.orgs.kind, "company"))).toBe(1);
    expect(await n(schema.users, eq(schema.users.email, EMAIL))).toBe(1);
  });

  test("a member of a company org deletes their own account and leaves the org intact", async () => {
    const boss = await signIn({ email: "boss@example.test", name: "Boss", org: "Acme" });
    const bossMe = await me(withBearer(boss));
    expect(bossMe.status).toBe(200);
    const acme = ((await bossMe.json()) as MeResponse).org;
    const { body } = await account();
    await getDb().insert(schema.memberships).values({ orgId: acme.id, userId: body.user!.id, role: "member" });

    const res = await deleteMe(withBearer(await signIn({ email: EMAIL }), "/api/v1/me", { method: "DELETE" }));
    expect(res.status).toBe(200);
    const out = (await res.json()) as DeleteMeResponse;
    expect(out.deleted).toBe(true);
    expect(out.org.kind).toBe("personal");
    expect(await getDb().query.orgs.findFirst({ where: eq(schema.orgs.id, acme.id) })).toBeDefined();
    expect(await n(schema.memberships, eq(schema.memberships.orgId, acme.id))).toBe(1);
    expect(await n(schema.users, eq(schema.users.email, EMAIL))).toBe(0);
  });

  test("an API key cannot delete the account that created it", async () => {
    const { body } = await account();
    const k = generateApiKey();
    await getDb().insert(schema.apiKeys).values({ orgId: body.org.id, userId: body.user!.id, name: "laptop", prefix: k.prefix, hash: k.hash });
    const res = await deleteMe(withBearer(k.key, "/api/v1/me", { method: "DELETE" }));
    expect(res.status).toBe(403);
    expect(await getDb().query.orgs.findFirst({ where: eq(schema.orgs.id, body.org.id) })).toBeDefined();
  });

  test("unauthenticated → 401", async () => {
    const res = await deleteMe(new Request("http://localhost/api/v1/me", { method: "DELETE" }));
    expect(res.status).toBe(401);
  });
});
