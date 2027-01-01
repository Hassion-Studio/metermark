/**
 * The Northwind demo org for a real database: the same invented data /demo shows
 * (lib/dashboard/demo-data.ts), written as rows, plus the demo API keys. `seed-demo.ts` is the CLI.
 */
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../../db/client";
import { generateApiKey, hashApiKey, looksLikeApiKey } from "../../lib/auth/keys";
import { generateDemo } from "../../lib/dashboard/demo-data";
import type { Person, SeatPlan, SessionRecord, UsageDay } from "../../lib/dashboard/types";
import { sessionToRow, usageDayToRow } from "../../lib/data/rows";

export const ORG = { slug: "northwind", name: "Northwind", kind: "company", plan: "team" } as const;
export const ADMIN = { email: "demo@northwind.example", name: "Demo Admin" } as const;

export interface DemoSeed { people: Person[]; seat_plans: SeatPlan[]; sessions: SessionRecord[]; usage_days: UsageDay[] }

/** Deterministic for a given `now`; the newest session lands just before it. */
export function demoSeed(now: Date = new Date()): DemoSeed {
  const d = generateDemo(now);
  return {
    people: d.people,
    seat_plans: d.seats?.plans ?? [],
    // The demo's label schema is not published for the seeded org, so its labels would name nothing.
    sessions: d.sessions.map((s) => ({ ...s, labels: {}, taxonomy_version: null })),
    // Marked as synthetic, so the coverage map says so.
    usage_days: d.usageDays.map((u) => ({ ...u, custom: { ...u.custom, "mm.fixture": true } })),
  };
}

const chunks = <T,>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/**
 * Upsert the org, its admin user and membership, then replace every row the org owns in `people`,
 * `seat_plans`, `sessions` and `usage_days`. Corrections and API keys are left alone. Idempotent.
 */
export async function seedDatabase(db: Db, seed: DemoSeed): Promise<{ orgId: string; userId: string }> {
  const [org] = await db.insert(schema.orgs)
    .values({ slug: ORG.slug, name: ORG.name, kind: ORG.kind, plan: ORG.plan, seatCount: seed.people.length })
    .onConflictDoUpdate({ target: schema.orgs.slug, set: { name: ORG.name, kind: ORG.kind, plan: ORG.plan, seatCount: seed.people.length } })
    .returning();
  const [user] = await db.insert(schema.users)
    .values({ email: ADMIN.email, name: ADMIN.name })
    .onConflictDoUpdate({ target: schema.users.email, set: { name: ADMIN.name } })
    .returning();
  await db.insert(schema.memberships)
    .values({ orgId: org.id, userId: user.id, role: "owner" })
    .onConflictDoUpdate({ target: [schema.memberships.orgId, schema.memberships.userId], set: { role: "owner" } });

  await db.transaction(async (tx) => {
    await tx.delete(schema.people).where(eq(schema.people.orgId, org.id));
    await tx.delete(schema.seatPlans).where(eq(schema.seatPlans.orgId, org.id));
    await tx.delete(schema.sessions).where(eq(schema.sessions.orgId, org.id));
    await tx.delete(schema.usageDays).where(eq(schema.usageDays.orgId, org.id));
    if (seed.people.length) await tx.insert(schema.people).values(seed.people.map((p) => ({ orgId: org.id, email: p.email, name: p.name, team: p.team, role: p.role })));
    if (seed.seat_plans.length) await tx.insert(schema.seatPlans).values(seed.seat_plans.map((s) => ({ orgId: org.id, harness: s.harness, plan: s.plan, perSeatMonth: s.per_seat_month, seats: s.seats })));
    for (const c of chunks(seed.sessions, 200)) await tx.insert(schema.sessions).values(c.map((r) => sessionToRow(org.id, r)));
    for (const c of chunks(seed.usage_days, 500)) await tx.insert(schema.usageDays).values(c.map((u) => usageDayToRow(org.id, u)));
  });
  return { orgId: org.id, userId: user.id };
}

export async function findOrgBySlug(db: Db, slug: string): Promise<{ id: string; name: string } | null> {
  const row = await db.query.orgs.findFirst({ where: eq(schema.orgs.slug, slug) });
  return row ? { id: row.id, name: row.name } : null;
}

export async function hasActiveKey(db: Db, orgId: string, name: string): Promise<boolean> {
  const row = await db.query.apiKeys.findFirst({ where: and(eq(schema.apiKeys.orgId, orgId), eq(schema.apiKeys.name, name), isNull(schema.apiKeys.revokedAt)) });
  return !!row;
}

/** Mint an API key for the org. The plaintext is returned exactly once and never stored. */
export async function mintKey(db: Db, orgId: string, userId: string | null, name: string): Promise<{ key: string; prefix: string }> {
  const { key, prefix, hash } = generateApiKey();
  await db.insert(schema.apiKeys).values({ orgId, userId, name, prefix, hash, scopes: ["classify", "sessions"] });
  return { key, prefix };
}

/**
 * Make a *known* API key valid for the org (previews, CI): the caller supplies the plaintext, only
 * its hash is stored, nothing is printed. Idempotent — an existing active row for the same key is
 * left alone. Used by prebuild-migrate.ts with SEED_DEMO_API_KEY so every preview deployment answers
 * to the same test key.
 */
export async function ensureFixedKey(db: Db, orgId: string, userId: string | null, name: string, key: string): Promise<{ created: boolean; prefix: string }> {
  if (!looksLikeApiKey(key)) throw new Error("SEED_DEMO_API_KEY is not a well-formed key (mm_test_… / mm_live_…, 32 chars)");
  const hash = hashApiKey(key);
  const prefix = key.slice(0, 12);
  const existing = await db.query.apiKeys.findFirst({ where: and(eq(schema.apiKeys.hash, hash), isNull(schema.apiKeys.revokedAt)) });
  if (existing) return { created: false, prefix };
  await db.insert(schema.apiKeys).values({ orgId, userId, name, prefix, hash, scopes: ["classify", "sessions"] });
  return { created: true, prefix };
}
