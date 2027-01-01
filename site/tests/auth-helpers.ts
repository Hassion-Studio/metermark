/**
 * Shared setup for the auth test files (auth-*.test.ts). Import this module FIRST in a test file:
 * its top level pins the environment before any auth module reads it.
 *
 * The tests own their database and truncate it freely, so they never use the developer's
 * DATABASE_URL (bun auto-loads site/.env.local). Override with TEST_DATABASE_URL.
 */
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://metermark:metermark@localhost:5499/metermark_a";
process.env.AUTH_SECRET = "test-secret-test-secret-test-secret";
delete process.env.AUTH_DEV_BYPASS;
delete process.env.APP_BASE_URL;
delete process.env.SETUP_TOKEN;
delete process.env.VERCEL;

import { Client } from "pg";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { slugify } from "@/lib/auth/identity";
import { SESSION_COOKIE, signSession } from "@/lib/auth/session";

/** Create the test database when it does not exist yet, so `bun test` works on a fresh docker Postgres. */
async function ensureDatabase(url: string) {
  const target = new URL(url);
  const name = target.pathname.replace(/^\//, "");
  if (!/^[a-z0-9_]+$/i.test(name)) throw new Error("test database name must be a plain identifier");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (!rowCount) await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
}

export async function setupDb() {
  await ensureDatabase(process.env.DATABASE_URL!);
  const db = getDb();
  await migrate(db, { migrationsFolder: new URL("../db/migrations", import.meta.url).pathname });
  return db;
}

/** Wipe tenancy tables (cascades to memberships, api_keys, quota_usage, …). */
export async function resetDb() {
  await getDb().execute(sql`TRUNCATE TABLE orgs, users RESTART IDENTITY CASCADE`);
}

export async function seedOrg(opts: { slug?: string; email?: string; plan?: "free" | "team" | "enterprise"; quotaOverride?: number | null } = {}) {
  const db = getDb();
  const [org] = await db.insert(schema.orgs).values({ slug: opts.slug ?? "acme", name: "Acme", kind: "company", plan: opts.plan ?? "free", quotaOverride: opts.quotaOverride ?? null }).returning();
  const [user] = await db.insert(schema.users).values({ email: opts.email ?? "seed@acme.test", name: "Seed User" }).returning();
  await db.insert(schema.memberships).values({ orgId: org.id, userId: user.id, role: "owner" });
  return { org, user };
}

const SESSION = "session:";

/**
 * A signed-in person, created on first use, as a credential for `withBearer`. `org` names a company to
 * join: the first person in is its owner, everyone after a member. Without one they have only their
 * personal workspace, which the first request creates.
 */
export async function signIn(p: { email: string; name?: string; org?: string }): Promise<string> {
  const db = getDb();
  await db.insert(schema.users).values({ email: p.email, name: p.name ?? null, passwordHash: "test-hash" }).onConflictDoNothing();
  const user = (await db.query.users.findFirst({ where: eq(schema.users.email, p.email) }))!;
  if (p.org) {
    const slug = slugify(p.org);
    const [created] = await db.insert(schema.orgs).values({ slug, name: p.org, kind: "company" }).onConflictDoNothing().returning();
    const org = created ?? (await db.query.orgs.findFirst({ where: eq(schema.orgs.slug, slug) }))!;
    await db.insert(schema.memberships).values({ orgId: org.id, userId: user.id, role: created ? "owner" : "member" }).onConflictDoNothing();
  }
  return SESSION + await signSession({ id: user.id, passwordHash: "test-hash" });
}

export function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://localhost${path}`, init);
}

/** An API key as a bearer token, or a `signIn` credential as the session cookie. */
export function withBearer(token: string, path = "/api/v1/me", init: RequestInit = {}): Request {
  const auth: Record<string, string> = token.startsWith(SESSION) ? { cookie: `${SESSION_COOKIE}=${token.slice(SESSION.length)}` } : { authorization: `Bearer ${token}` };
  return req(path, { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), ...auth } });
}
