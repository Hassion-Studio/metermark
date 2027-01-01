/**
 * Shared test helpers for site/tests. Import from "./helpers".
 *
 *   testDb()            Drizzle client on TEST_DATABASE_URL (default: docker `metermark_t`)
 *   canReachDb()        skip guard for machines without Postgres
 *   seedOrgWithKey()    a fresh tenant + owner + API key, with cleanup()
 *   sweepDbForString()  every text/json column of every table, for a canary
 *   pgDumpDataOnly()    `pg_dump --data-only --inserts` via docker when available
 *   captureConsole()    wrap console.* and stdout/stderr writes
 *   callRoute()/reply() invoke an /api/v1 route module (or a server, with API_BASE_URL)
 */
export * from "./db";
export * from "./console";
export * from "./routes";
