import { req, resetDb, seedOrg, setupDb, signIn, withBearer } from "./auth-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { eq } from "drizzle-orm";
import type { ApiError, ApiKeyCreated, ApiKeySummary, MeResponse } from "@metermark/core/wire";
import { closeDb, getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import { authenticate } from "@/lib/auth/request";
import { currentMonth } from "@/lib/plans";
import { GET as me } from "@/app/api/v1/me/route";
import { DELETE as revokeKey, GET as listKeys, POST as createKey } from "@/app/api/v1/keys/route";


beforeAll(async () => {
  await setupDb();
});
afterAll(async () => {
  await closeDb();
});
beforeEach(async () => { await resetDb(); });

async function seedApiKey() {
  const { org, user } = await seedOrg();
  const { key, prefix, hash } = generateApiKey();
  await getDb().insert(schema.apiKeys).values({ orgId: org.id, userId: user.id, name: "seeded", prefix, hash });
  return { org, user, key };
}

const json = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("GET /api/v1/me", () => {
  test("a session: full MeResponse with a fresh personal org and no cap", async () => {
    const t = await signIn({ email: "me@example.test", name: "Me" });
    const res = await me(withBearer(t));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as MeResponse;
    expect(body.user).toEqual({ id: expect.any(String), email: "me@example.test", name: "Me" });
    expect(body.org).toEqual({ id: expect.any(String), slug: expect.stringMatching(/^u_[0-9a-f]{12}$/), name: "me@example.test", plan: "free", kind: "personal" });
    expect(body.role).toBe("owner");
    expect(body.quota).toEqual({ used: 0, limit: null, resets_at: expect.stringMatching(/^\d{4}-\d{2}-01T00:00:00\.000Z$/) });
    expect(body.profile_version).toBe(PROFILE_VERSION);
    expect(body.taxonomy).toEqual({ version: 1, published_at: null, backfill_from: null, dimensions: 0 });
    expect(Object.keys(body).sort()).toEqual(["org", "profile_version", "quota", "role", "taxonomy", "user"]);
  });

  test("quota reflects quota_usage for the current month and the org's override", async () => {
    const { org, key } = await seedApiKey();
    await getDb().update(schema.orgs).set({ quotaOverride: 50 }).where(eq(schema.orgs.id, org.id));
    await getDb().insert(schema.quotaUsage).values({ orgId: org.id, month: currentMonth(), sessionsClassified: 42 });
    await getDb().insert(schema.quotaUsage).values({ orgId: org.id, month: "2000-01", sessionsClassified: 999 });
    const body = (await (await me(withBearer(key))).json()) as MeResponse;
    expect(body.quota.used).toBe(42);
    expect(body.quota.limit).toBe(50);
  });

  test("API key principal: org yes, the creator's user and role; no cap by default", async () => {
    const { user, key } = await seedApiKey();
    const res = await me(withBearer(key));
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeResponse;
    expect(body.user?.email).toBe(user.email);
    expect(body.role).toBe("owner");
    expect(body.org.slug).toBe("acme");
    expect(body.quota.limit).toBeNull();
  });

  test("unauthenticated → 401 ApiError", async () => {
    const res = await me(req("/api/v1/me"));
    expect(res.status).toBe(401);
    const body = (await res.json()) as ApiError;
    expect(body).toEqual({ error: "unauthenticated", message: expect.any(String) });
  });

  test("a bad bearer never echoes back", async () => {
    const res = await me(withBearer("CANARY_TOKEN_9f8e7d"));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("CANARY_TOKEN_9f8e7d");
  });
});

describe("/api/v1/keys", () => {
  test("create → list → revoke → the key stops authenticating", async () => {
    const t = await signIn({ email: "keys@example.test" });

    const created = await createKey(withBearer(t, "/api/v1/keys", json({ name: "  ci-nightly  " })));
    expect(created.status).toBe(201);
    const k = (await created.json()) as ApiKeyCreated;
    expect(k.name).toBe("ci-nightly");
    expect(k.key).toMatch(/^mm_test_[A-Za-z0-9]{32}$/);
    expect(k.prefix).toBe(k.key.slice(0, 12));
    expect(k.last_used_at).toBeNull();
    expect(k.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Math.abs(Date.now() - new Date(k.created_at).getTime())).toBeLessThan(60_000);

    // Only the hash is stored.
    const row = await getDb().query.apiKeys.findFirst({ where: eq(schema.apiKeys.id, k.id) });
    expect(row?.hash).toHaveLength(64);
    expect(row?.hash).not.toBe(k.key);

    // The new key authenticates as the org.
    const p = await authenticate(withBearer(k.key));
    expect(p.via).toBe("api_key");
    expect(p.orgId).toBe((await (await me(withBearer(t))).json() as MeResponse).org.id);

    const listed = await listKeys(withBearer(t, "/api/v1/keys"));
    expect(listed.status).toBe(200);
    const list = (await listed.json()) as ApiKeySummary[];
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(k.id);
    expect("key" in list[0]).toBe(false);
    // last_used_at was stamped (asynchronously) by the authenticate() call above.
    await new Promise((r) => setTimeout(r, 50));
    const relisted = (await (await listKeys(withBearer(t, "/api/v1/keys"))).json()) as ApiKeySummary[];
    expect(relisted[0].last_used_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const revoked = await revokeKey(withBearer(t, `/api/v1/keys?id=${k.id}`, { method: "DELETE" }));
    expect(revoked.status).toBe(204);
    expect((await (await listKeys(withBearer(t, "/api/v1/keys"))).json()) as ApiKeySummary[]).toEqual([]);
    let status: number | null = null;
    try { await authenticate(withBearer(k.key)); } catch (e) { status = (e as { status: number }).status; }
    expect(status).toBe(401);

    // Revoking twice is idempotent.
    expect((await revokeKey(withBearer(t, `/api/v1/keys?id=${k.id}`, { method: "DELETE" }))).status).toBe(204);
  });

  test("keys are scoped to the caller's org", async () => {
    const { org, key: otherKey } = await seedApiKey();
    const other = await getDb().query.apiKeys.findFirst({ where: eq(schema.apiKeys.orgId, org.id) });
    const t = await signIn({ email: "scoped@example.test" });
    expect((await (await listKeys(withBearer(t, "/api/v1/keys"))).json()) as ApiKeySummary[]).toEqual([]);
    const res = await revokeKey(withBearer(t, `/api/v1/keys?id=${other!.id}`, { method: "DELETE" }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as ApiError).error).toBe("not_found");
    // still live
    expect((await authenticate(withBearer(otherKey))).via).toBe("api_key");
  });

  test("API-key principals get 403 on every method", async () => {
    const { key } = await seedApiKey();
    for (const res of [
      await listKeys(withBearer(key, "/api/v1/keys")),
      await createKey(withBearer(key, "/api/v1/keys", json({ name: "x" }))),
      await revokeKey(withBearer(key, "/api/v1/keys?id=00000000-0000-4000-8000-000000000000", { method: "DELETE" })),
    ]) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as ApiError).error).toBe("forbidden");
    }
  });

  test("unauthenticated → 401; invalid body → 422 without echo; bad id → 422", async () => {
    expect((await listKeys(req("/api/v1/keys"))).status).toBe(401);
    const t = await signIn({ email: "val@example.test" });

    const empty = await createKey(withBearer(t, "/api/v1/keys", json({ name: "" })));
    expect(empty.status).toBe(422);
    expect(((await empty.json()) as ApiError).error).toBe("invalid_request");

    const junk = await createKey(withBearer(t, "/api/v1/keys", { method: "POST", body: "CANARY_BODY_1234 not json" }));
    expect(junk.status).toBe(422);
    expect(await junk.text()).not.toContain("CANARY_BODY_1234");

    const long = await createKey(withBearer(t, "/api/v1/keys", json({ name: "CANARY_NAME_".padEnd(200, "x") })));
    expect(long.status).toBe(422);
    expect(await long.text()).not.toContain("CANARY_NAME_");

    const badId = await revokeKey(withBearer(t, "/api/v1/keys?id=CANARY_ID", { method: "DELETE" }));
    expect(badId.status).toBe(422);
    expect(await badId.text()).not.toContain("CANARY_ID");
    expect((await revokeKey(withBearer(t, "/api/v1/keys", { method: "DELETE" }))).status).toBe(422);
  });
});
