/**
 * Load the Northwind demo org (invented data) into the database, to look around a full dashboard.
 *
 *   bun run seed:demo                    load it, and print an API key the first time
 *   bun run seed:demo --print-key-only   mint another "demo agent" API key
 *
 * Re-running replaces the demo org's rows and touches nothing else. Needs DATABASE_URL.
 */
import { closeDb, getDb } from "../db/client";
import { ADMIN, demoSeed, findOrgBySlug, hasActiveKey, mintKey, ORG, seedDatabase } from "./lib/seed";

const KEY_NAME = "demo agent";
const args = new Set(process.argv.slice(2));

function printKey(key: string) {
  console.log(`\n  API key for ${ORG.name} (${KEY_NAME}), shown once:\n\n      ${key}\n\n  Use it as METERMARK_API_KEY for the agent, or "Authorization: Bearer …" against /api/v1/* and /api/mcp.\n`);
}

async function main() {
  const db = getDb();
  if (args.has("--print-key-only")) {
    const org = await findOrgBySlug(db, ORG.slug);
    if (!org) throw new Error(`org "${ORG.slug}" not found; run \`bun run seed:demo\` first`);
    return printKey((await mintKey(db, org.id, null, KEY_NAME)).key);
  }
  const seed = demoSeed();
  const { orgId, userId } = await seedDatabase(db, seed);
  console.log(`seeded ${ORG.name}: ${seed.sessions.length} sessions, ${seed.usage_days.length} usage days, ${seed.people.length} people; owner ${ADMIN.email}`);
  if (await hasActiveKey(db, orgId, KEY_NAME)) console.log(`api key "${KEY_NAME}" already exists; --print-key-only mints another`);
  else printKey((await mintKey(db, orgId, userId, KEY_NAME)).key);
}

if (args.has("--help") || args.has("-h")) console.log("usage: bun run seed:demo [--print-key-only]");
else {
  try { await main(); }
  catch (e) { console.error(`seed:demo: ${(e as Error).message}`); process.exitCode = 1; }
  finally { await closeDb(); }
}
