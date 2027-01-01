import { req, resetDb, seedOrg, setupDb, signIn, withBearer } from "./auth-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db/client";
import { personalSlug, slugify } from "@/lib/auth/identity";
import { generateApiKey } from "@/lib/auth/keys";
import { AuthError, authenticate } from "@/lib/auth/request";
import { devBypassEmail, getViewer } from "@/lib/auth/viewer";
import { authSecret } from "@/lib/auth/session";
import { appBaseUrl } from "@/lib/urls";
import { SignJWT } from "jose";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

async function expectAuthError(p: Promise<unknown>, status: 401 | 403) {
  let caught: unknown;
  try { await p; } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(AuthError);
  expect((caught as AuthError).status).toBe(status);
}

async function counts() {
  const db = getDb();
  const [u] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.users);
  const [o] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.orgs);
  const [m] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.memberships);
  return { users: u.n, orgs: o.n, memberships: m.n };
}

describe("API key auth", () => {
  test("a live key resolves to its org with via=api_key", async () => {
    const { org, user } = await seedOrg();
    const { key, prefix, hash } = generateApiKey();
    expect(key).toMatch(/^mm_test_[A-Za-z0-9]{32}$/);
    const [row] = await getDb().insert(schema.apiKeys).values({ orgId: org.id, userId: user.id, name: "ci", prefix, hash }).returning();

    const p = await authenticate(withBearer(key));
    expect(p.via).toBe("api_key");
    expect(p.orgId).toBe(org.id);
    expect(p.org.slug).toBe("acme");
    expect(p.apiKeyId).toBe(row.id);
    expect(p.userId).toBe(user.id);
    // a key acts with its creator's membership role and identity (lib/data/access.ts decides what that buys)
    expect(p.role).toBe("owner");
    expect(p.user?.email).toBe(user.email);
  });

  test("a key with no creator on record resolves with role null (an admin's key to the access layer)", async () => {
    const { org } = await seedOrg();
    const { key, prefix, hash } = generateApiKey();
    await getDb().insert(schema.apiKeys).values({ orgId: org.id, name: "seeded", prefix, hash });
    const p = await authenticate(withBearer(key));
    expect(p.role).toBeNull();
    expect(p.user ?? null).toBeNull();
  });

  test("a revoked key is 401", async () => {
    const { org } = await seedOrg();
    const { key, prefix, hash } = generateApiKey();
    await getDb().insert(schema.apiKeys).values({ orgId: org.id, name: "old", prefix, hash, revokedAt: new Date().toISOString() });
    await expectAuthError(authenticate(withBearer(key)), 401);
  });

  test("an unknown key is 401 and no credentials is 401", async () => {
    await expectAuthError(authenticate(withBearer(generateApiKey().key)), 401);
    await expectAuthError(authenticate(req("/api/v1/me")), 401);
  });
});

describe("session auth", () => {
  test("a session resolves the company org and role; a second person is a member", async () => {
    const p1 = await authenticate(withBearer(await signIn({ email: "alice@acme.test", name: "Alice", org: "Acme Corp" })));
    expect(p1.via).toBe("session");
    expect(p1.org).toMatchObject({ kind: "company", name: "Acme Corp", slug: "acme-corp" });
    expect(p1.role).toBe("owner");
    expect(p1.user?.email).toBe("alice@acme.test");
    const p2 = await authenticate(withBearer(await signIn({ email: "bob@acme.test", org: "Acme Corp" })));
    expect(p2.orgId).toBe(p1.orgId);
    expect(p2.role).toBe("member");
  });

  test("no company → a personal org (slug u_<12 hex>, named after the email, owner), created once", async () => {
    const t = await signIn({ email: "solo@example.test", name: "Solo Dev" });
    const p = await authenticate(withBearer(t));
    expect(p.org).toMatchObject({ kind: "personal", name: "solo@example.test", slug: personalSlug(p.userId!) });
    expect(p.org.slug).toMatch(/^u_[0-9a-f]{12}$/);
    expect(p.role).toBe("owner");
    expect((await authenticate(withBearer(t))).orgId).toBe(p.orgId);
    expect(await counts()).toEqual({ users: 1, orgs: 1, memberships: 1 });
  });

  test("changing the password, or deleting the user, ends the session", async () => {
    const t = await signIn({ email: "erin@example.test" });
    expect((await authenticate(withBearer(t))).via).toBe("session");
    await getDb().update(schema.users).set({ passwordHash: "another-hash" }).where(eq(schema.users.email, "erin@example.test"));
    await expectAuthError(authenticate(withBearer(t)), 401);
    await getDb().update(schema.users).set({ passwordHash: null }).where(eq(schema.users.email, "erin@example.test"));
    await expectAuthError(authenticate(withBearer(t)), 401);
    await getDb().delete(schema.users).where(eq(schema.users.email, "erin@example.test"));
    await expectAuthError(authenticate(withBearer(t)), 401);
  });

  test("expired, wrong issuer, another secret, unsigned, and garbage are 401", async () => {
    const { user } = await seedOrg();
    await getDb().update(schema.users).set({ passwordHash: "test-hash" }).where(eq(schema.users.id, user.id));
    const good = (await signIn({ email: user.email })).slice("session:".length);
    const pv = JSON.parse(Buffer.from(good.split(".")[1], "base64url").toString()).pv as string;
    const key = (s: string) => new TextEncoder().encode(s);
    const make = (o: { iss?: string; exp?: number; secret?: string }) =>
      new SignJWT({ pv }).setProtectedHeader({ alg: "HS256" }).setIssuer(o.iss ?? "metermark").setSubject(user.id).setIssuedAt().setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 600).sign(key(o.secret ?? process.env.AUTH_SECRET!));
    expect((await authenticate(withBearer("session:" + (await make({}))))).userId).toBe(user.id); // the recipe is right
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${good.split(".")[1]}.`;
    for (const bad of [await make({ exp: Math.floor(Date.now() / 1000) - 120 }), await make({ iss: "someone-else" }), await make({ secret: "x".repeat(40) }), none, "not.a.jwt"]) {
      await expectAuthError(authenticate(withBearer("session:" + bad)), 401);
    }
  });

  test("a session token is not a bearer token", async () => {
    const t = (await signIn({ email: "h@example.test" })).slice("session:".length);
    await expectAuthError(authenticate(withBearer(t)), 401);
  });

  test("without a usable AUTH_SECRET a deployment has no sessions", () => {
    expect(authSecret({ NODE_ENV: "production" })).toBeNull();
    expect(authSecret({ NODE_ENV: "production", AUTH_SECRET: "short" })).toBeNull();
    expect(authSecret({ NODE_ENV: "production", AUTH_SECRET: "y".repeat(32) })).toBe("y".repeat(32));
    expect(authSecret({})).not.toBeNull(); // local development only
  });
});

describe("slugs", () => {
  test("slugify is lowercase ASCII with hyphens and never empty", () => {
    expect(slugify("Acme Corp")).toBe("acme-corp");
    expect(slugify("  Émile & Co. ")).toBe("emile-co");
    expect(slugify("!!!")).toBe("org");
    expect(slugify("a".repeat(60))).toHaveLength(40);
  });
});

describe("dev bypass", () => {
  test("is null on Vercel even when set", async () => {
    process.env.AUTH_DEV_BYPASS = "demo@northwind.example";
    process.env.VERCEL = "1";
    try {
      expect(devBypassEmail()).toBeNull();
      expect(await getViewer()).toBeNull();
    } finally {
      delete process.env.AUTH_DEV_BYPASS;
      delete process.env.VERCEL;
    }
  });

  test("signs in as an existing member locally", async () => {
    const { org, user } = await seedOrg({ email: "demo@northwind.example" });
    process.env.AUTH_DEV_BYPASS = "demo@northwind.example";
    try {
      const v = await getViewer();
      expect(v?.via).toBe("dev-bypass");
      expect(v?.user.id).toBe(user.id);
      expect(v?.org.id).toBe(org.id);
      const p = await authenticate(req("/api/v1/me"));
      expect(p.via).toBe("dev-bypass");
      expect(p.user?.email).toBe("demo@northwind.example");
    } finally {
      delete process.env.AUTH_DEV_BYPASS;
    }
  });

  test("is null for an email with no user row", async () => {
    process.env.AUTH_DEV_BYPASS = "nobody@example.test";
    try {
      expect(await getViewer()).toBeNull();
    } finally {
      delete process.env.AUTH_DEV_BYPASS;
    }
  });
});

describe("urls", () => {
  test("APP_BASE_URL wins, then the request, then Vercel's, then localhost", () => {
    const r = new Request("http://10.0.0.5:3000/x");
    expect(appBaseUrl(r, { APP_BASE_URL: "https://mm.example.com/" })).toBe("https://mm.example.com");
    expect(appBaseUrl(r, {})).toBe("http://10.0.0.5:3000");
    expect(appBaseUrl(undefined, {})).toBe("http://localhost:3000");
  });
});
