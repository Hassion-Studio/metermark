/**
 * Database helpers for the site's tests. Dependency-free beyond Drizzle/pg (already in site).
 *
 * Every test talks to TEST_DATABASE_URL (falls back to DATABASE_URL, then the docker default
 * `metermark_t`). Nothing here touches the tables another package owns except to seed a tenant
 * and to sweep for a canary string.
 */
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, schema, type Db } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import type { OrgKind, Plan, Role } from "@metermark/core/wire";

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? "postgres://metermark:metermark@localhost:5499/metermark_t";

/** The Drizzle client, pointed at the test database. Idempotent. */
export function testDb(): Db {
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
  return getDb();
}

/** True when the test database answers. Use with `test.skipIf(!(await canReachDb()))`. */
export async function canReachDb(): Promise<boolean> {
  try {
    await testDb().execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

export async function closeTestDb(): Promise<void> {
  await closeDb();
}

export interface SeededOrg {
  org: typeof schema.orgs.$inferSelect;
  user: typeof schema.users.$inferSelect;
  /** Plaintext API key (`mm_test_…`). The row stores only its hash. */
  key: string;
  keyRow: typeof schema.apiKeys.$inferSelect;
  role: Role;
  /** Cascade-deletes the org and everything hanging off it. */
  cleanup(): Promise<void>;
}

export interface SeedOrgOptions {
  slug?: string;
  name?: string;
  plan?: Plan;
  kind?: OrgKind;
  email?: string;
  role?: Role;
  quotaOverride?: number | null;
  keyName?: string;
}

/** A fresh tenant with one owner and one API key. Slugs are randomized so tests never collide. */
export async function seedOrgWithKey(opts: SeedOrgOptions = {}): Promise<SeededOrg> {
  const db = testDb();
  const nonce = randomBytes(4).toString("hex");
  const slug = opts.slug ?? `test-${nonce}`;
  const email = opts.email ?? `owner-${nonce}@test.example`;

  const [org] = await db.insert(schema.orgs).values({
    slug,
    name: opts.name ?? `Test org ${nonce}`,
    plan: opts.plan ?? "team",
    kind: opts.kind ?? "company",
    quotaOverride: opts.quotaOverride ?? null,
  }).returning();

  const [user] = await db.insert(schema.users).values({ email, name: "Test Owner" }).returning();
  const role = opts.role ?? "owner";
  await db.insert(schema.memberships).values({ orgId: org.id, userId: user.id, role });

  const generated = generateApiKey();
  const [keyRow] = await db.insert(schema.apiKeys).values({
    orgId: org.id, userId: user.id, name: opts.keyName ?? "test key", prefix: generated.prefix, hash: generated.hash,
  }).returning();

  return {
    org, user, key: generated.key, keyRow, role,
    async cleanup() {
      await db.delete(schema.orgs).where(eq(schema.orgs.id, org.id));
      await db.delete(schema.users).where(eq(schema.users.id, user.id));
    },
  };
}

export interface SweepHit { table: string; column: string; rows: number }

/**
 * Look for `needle` in every text-shaped column of every table in the public schema:
 * text/varchar/char, json/jsonb (cast to text), text[] (cast to text), and — because a canary
 * could be smuggled through a numeric-looking column only as text — nothing else.
 * Returns the (table, column) pairs that contain it; an empty array means the string is
 * nowhere in the database.
 */
export async function sweepDbForString(needle: string, db: Db = testDb()): Promise<SweepHit[]> {
  const cols = await db.execute<{ table_name: string; column_name: string; data_type: string; udt_name: string }>(sql`
    select table_name, column_name, data_type, udt_name
    from information_schema.columns
    where table_schema = 'public'
      and (
        data_type in ('text', 'character varying', 'character', 'json', 'jsonb', 'USER-DEFINED')
        or (data_type = 'ARRAY' and udt_name in ('_text', '_varchar', '_bpchar'))
      )
    order by table_name, column_name
  `);
  const hits: SweepHit[] = [];
  const pattern = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  for (const c of cols.rows) {
    const table = sql.identifier(c.table_name);
    const column = sql.identifier(c.column_name);
    const res = await db.execute<{ n: string | number }>(
      sql`select count(*)::int as n from ${table} where ${column}::text ilike ${pattern} escape '\\'`,
    );
    const n = Number(res.rows[0]?.n ?? 0);
    if (n > 0) hits.push({ table: c.table_name, column: c.column_name, rows: n });
  }
  return hits;
}

export interface PgDumpResult {
  /** false when no way to run pg_dump was found (no docker, no local binary). */
  available: boolean;
  how: string;
  dump: string;
}

function parseUrl(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: u.port || "5432", user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.replace(/^\//, "") };
}

async function tryRun(cmd: string[], env: Record<string, string> = {}): Promise<string | null> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return code === 0 && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * `pg_dump --data-only --inserts` of the test database, trying in order: `docker exec` into the
 * compose container (local), `docker run postgres:17-alpine` on the host network (CI with a
 * service container), then a local `pg_dump` binary. The Drizzle sweep is the primary check;
 * this is the belt to its braces and is skipped when nothing can produce a dump.
 */
export async function pgDumpDataOnly(url: string = TEST_DATABASE_URL): Promise<PgDumpResult> {
  const c = parseUrl(url);
  const container = process.env.PG_CONTAINER ?? "metermark-postgres";
  const args = ["pg_dump", "--data-only", "--inserts", "--no-owner", "--no-privileges"];

  const viaExec = await tryRun(["docker", "exec", "-e", `PGPASSWORD=${c.password}`, container, ...args, "-U", c.user, "-d", c.database]);
  if (viaExec) return { available: true, how: `docker exec ${container}`, dump: viaExec };

  const viaRun = await tryRun([
    "docker", "run", "--rm", "--network", "host", "-e", `PGPASSWORD=${c.password}`, "postgres:17-alpine",
    ...args, "-h", c.host, "-p", c.port, "-U", c.user, "-d", c.database,
  ]);
  if (viaRun) return { available: true, how: "docker run postgres:17-alpine", dump: viaRun };

  const viaLocal = await tryRun([...args, "-h", c.host, "-p", c.port, "-U", c.user, "-d", c.database], { PGPASSWORD: c.password });
  if (viaLocal) return { available: true, how: "local pg_dump", dump: viaLocal };

  return { available: false, how: "none", dump: "" };
}
