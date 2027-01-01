/**
 * Postgres client. One pool per process (Fluid compute keeps instances warm), created lazily so
 * importing this module never throws at build time when DATABASE_URL is unset.
 */
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

export type Db = NodePgDatabase<typeof schema>;

let pool: Pool | null = null;
let db: Db | null = null;

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (see .env.example)");
  return url;
}

export function getDb(): Db {
  if (db) return db;
  pool = new Pool({ connectionString: databaseUrl(), max: 5, idleTimeoutMillis: 30_000 });
  db = drizzle(pool, { schema });
  return db;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = null; db = null;
}

export { schema };
