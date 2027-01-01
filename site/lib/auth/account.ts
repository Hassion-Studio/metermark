/** Read-side helpers for the account surfaces (`/api/v1/me`, the settings page). */
import { and, eq } from "drizzle-orm";
import type { Quota } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import { currentMonth, monthlyLimit, quotaOf } from "@/lib/plans";

/**
 * Postgres `timestamptz` text (`2026-09-05 21:28:58.110489+00`) → ISO 8601. Drizzle returns timestamps
 * as strings (`mode: "string"`), and the pg text form is not portable Date input (JSC rejects it).
 */
export function isoTimestamp(pg: string): string {
  const normalized = pg.includes("T") ? pg : pg.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? pg : d.toISOString();
}

/** This month's classification quota for an org: used from `quota_usage`, limit from lib/plans.ts. */
export async function orgQuota(org: { id: string; quotaOverride: number | null }, now = new Date()): Promise<Quota> {
  const db = getDb();
  const row = await db.query.quotaUsage.findFirst({
    where: and(eq(schema.quotaUsage.orgId, org.id), eq(schema.quotaUsage.month, currentMonth(now))),
  });
  return quotaOf(row?.sessionsClassified ?? 0, monthlyLimit(org.quotaOverride), now);
}
