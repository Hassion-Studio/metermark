/**
 * Runs before `next build` on Vercel (and anywhere else `bun run build` runs).
 *
 *   1. When DATABASE_URL is set, apply
 *      pending migrations so the deployment matches its database. No DATABASE_URL (a docs-only
 *      build, a fork): do nothing and let the build proceed.
 *   2. On **preview** deployments, seed the Northwind demo org so every
 *      preview is demo-able the moment it is up, and — when SEED_DEMO_API_KEY is set — make that
 *      key valid for the demo org so the smoke workflow, the agent, and MCP clients can use one
 *      known test key against any preview. Production is never seeded here (seeding it is a deliberate command), unless SEED_DEMO_ON_BUILD=1 is
 *      set explicitly; SEED_DEMO_ON_BUILD=0 turns preview seeding off.
 *
 * Nothing here prints a key. A failed seed fails the build: a preview without its data is a broken
 * preview.
 */
type Env = Record<string, string | undefined>;

/** Seed on this build? Previews yes (unless told not to); anything else only when told to. */
export function shouldSeedOnBuild(env: Env = process.env): boolean {
  const flag = env.SEED_DEMO_ON_BUILD?.trim();
  if (flag === "0" || flag?.toLowerCase() === "false") return false;
  if (flag === "1" || flag?.toLowerCase() === "true") return true;
  return env.VERCEL_ENV === "preview";
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.log("prebuild-migrate: DATABASE_URL unset, skipping migrations");
    return;
  }
  await import("../db/migrate");

  if (!shouldSeedOnBuild()) {
    console.log(`prebuild-migrate: not seeding (VERCEL_ENV=${process.env.VERCEL_ENV ?? "unset"}, SEED_DEMO_ON_BUILD=${process.env.SEED_DEMO_ON_BUILD ?? "unset"})`);
    return;
  }

  const { closeDb, getDb } = await import("../db/client");
  const { ORG, demoSeed, ensureFixedKey, seedDatabase } = await import("./lib/seed");
  const seed = demoSeed();
  const db = getDb();
  const { orgId, userId } = await seedDatabase(db, seed);
  console.log(`prebuild-migrate: seeded ${ORG.slug} — ${seed.sessions.length} sessions, ${seed.usage_days.length} usage_days, ${seed.people.length} people`);
  const fixed = process.env.SEED_DEMO_API_KEY?.trim();
  if (fixed) {
    const r = await ensureFixedKey(db, orgId, userId, "preview smoke", fixed);
    console.log(`prebuild-migrate: demo key ${r.prefix}… ${r.created ? "installed" : "already valid"} for ${ORG.slug}`);
  }
  await closeDb();
}

if (import.meta.main) {
  await main();
}
