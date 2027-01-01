/**
 * Monthly classify quota plus the two service-wide
 * guardrails: a global monthly cap and a kill switch.
 *
 * Reservation is one statement:
 *
 *   INSERT INTO quota_usage (org_id, month, sessions_classified) VALUES ($org, $month, $n)
 *   ON CONFLICT (org_id, month) DO UPDATE
 *     SET sessions_classified = quota_usage.sessions_classified + $n
 *     WHERE quota_usage.sessions_classified + $n <= $limit
 *   RETURNING sessions_classified
 *
 * Why this and not SELECT … FOR UPDATE in a transaction: ON CONFLICT DO UPDATE already takes a row
 * lock on the conflicting row and re-evaluates its WHERE against the row as committed by any
 * concurrent writer, so two batches racing for the last slots serialise on that lock and at most
 * one passes. No row means the WHERE failed → the batch is refused with nothing written. This is
 * strictly tighter than the doc's "not by more than one batch": the cap is never exceeded.
 *
 * The first batch of a month takes the INSERT path, which has no WHERE, so `n > limit` is
 * rejected before touching the database. Orgs without a cap (limit null) skip the guard.
 *
 * The global cap (`global_usage`, one row per month, CLASSIFY_GLOBAL_MONTHLY_CAP) uses the same
 * statement after the org's reservation succeeded; if it refuses, the org's reservation is given
 * back and the batch fails with ClassifyPausedError (503 classify_paused). CLASSIFY_KILL_SWITCH=1
 * short-circuits everything before any write. Both are read from the environment per call (tests
 * and local runs see a change at once); on Vercel an env change applies to the next deployment,
 * so flipping either in production is "set the variable, then Redeploy".
 */
import { and, eq, sql } from "drizzle-orm";
import type { Quota } from "@metermark/core/wire";
import { getDb, schema } from "@/db/client";
import { currentMonth, monthlyLimit, quotaOf, quotaResetsAt } from "@/lib/plans";

type Env = Record<string, string | undefined>;

export class QuotaExceededError extends Error {
  constructor(public readonly quota: Quota) {
    super("monthly classification quota exceeded");
    this.name = "QuotaExceededError";
  }
}

/** Classification is paused service-wide: the kill switch is on or the global monthly cap is spent. Maps to 503 classify_paused. */
export class ClassifyPausedError extends Error {
  constructor(public readonly reason: "kill_switch" | "global_cap", public readonly retryAfterSeconds: number) {
    super(reason === "kill_switch"
      ? "classification is paused for maintenance; sessions still sync and are labeled when it resumes. Retry later."
      : "classification is paused until next month: the service-wide monthly cap was reached. Sessions still sync unlabeled; retry later.");
    this.name = "ClassifyPausedError";
  }
}

const { quotaUsage, globalUsage } = schema;

export const DEFAULT_GLOBAL_MONTHLY_CAP = 20_000;
/** How long a client should wait when the kill switch is on (seconds). */
export const KILL_SWITCH_RETRY_AFTER = 600;

/** CLASSIFY_KILL_SWITCH=1|true|on pauses classification immediately. */
export function killSwitchOn(env: Env = process.env): boolean {
  const v = env.CLASSIFY_KILL_SWITCH?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

/**
 * Sessions/month across all orgs. Unset → 20 000. `0` pauses classification like the kill switch.
 * `unlimited`, `none`, `off`, or a negative number → no global cap. Anything unparseable → the default.
 */
export function globalMonthlyCap(env: Env = process.env): number | null {
  const raw = env.CLASSIFY_GLOBAL_MONTHLY_CAP?.trim().toLowerCase();
  if (!raw) return DEFAULT_GLOBAL_MONTHLY_CAP;
  if (raw === "unlimited" || raw === "none" || raw === "off") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_GLOBAL_MONTHLY_CAP;
  if (n < 0) return null;
  return Math.floor(n);
}

function secondsUntil(iso: string, now: Date): number {
  return Math.max(60, Math.ceil((Date.parse(iso) - now.getTime()) / 1000));
}

/** Current usage for the month, without changing it. */
export async function quotaFor(orgId: string, quotaOverride: number | null | undefined, now = new Date()): Promise<Quota> {
  const db = getDb();
  const month = currentMonth(now);
  const [row] = await db
    .select({ used: quotaUsage.sessionsClassified })
    .from(quotaUsage)
    .where(and(eq(quotaUsage.orgId, orgId), eq(quotaUsage.month, month)));
  return quotaOf(row?.used ?? 0, monthlyLimit(quotaOverride), now);
}

export interface GlobalUsage { month: string; used: number; limit: number | null }

/** Service-wide usage for the month, without changing it. */
export async function globalUsageFor(now = new Date(), env: Env = process.env): Promise<GlobalUsage> {
  const month = currentMonth(now);
  const [row] = await getDb().select({ used: globalUsage.sessionsClassified }).from(globalUsage).where(eq(globalUsage.month, month));
  return { month, used: row?.used ?? 0, limit: globalMonthlyCap(env) };
}

/** Reserve `n` against the global cap, or throw ClassifyPausedError. Mirrors the org reservation exactly. */
export async function reserveGlobal(n: number, now = new Date(), env: Env = process.env): Promise<GlobalUsage> {
  const limit = globalMonthlyCap(env);
  const month = currentMonth(now);
  const db = getDb();
  if (limit == null) {
    const [row] = await db
      .insert(globalUsage)
      .values({ month, sessionsClassified: n })
      .onConflictDoUpdate({ target: globalUsage.month, set: { sessionsClassified: sql`${globalUsage.sessionsClassified} + ${n}` } })
      .returning({ used: globalUsage.sessionsClassified });
    return { month, used: row.used, limit: null };
  }
  const paused = () => new ClassifyPausedError("global_cap", secondsUntil(quotaResetsAt(now), now));
  if (n > limit) throw paused();
  const rows = await db
    .insert(globalUsage)
    .values({ month, sessionsClassified: n })
    .onConflictDoUpdate({
      target: globalUsage.month,
      set: { sessionsClassified: sql`${globalUsage.sessionsClassified} + ${n}` },
      setWhere: sql`${globalUsage.sessionsClassified} + ${n} <= ${limit}`,
    })
    .returning({ used: globalUsage.sessionsClassified });
  if (rows.length === 0) throw paused();
  return { month, used: rows[0].used, limit };
}

export async function releaseGlobal(n: number, now = new Date()): Promise<void> {
  if (!Number.isInteger(n) || n <= 0) return;
  await getDb()
    .update(globalUsage)
    .set({ sessionsClassified: sql`GREATEST(0, ${globalUsage.sessionsClassified} - ${n})` })
    .where(eq(globalUsage.month, currentMonth(now)));
}

async function reserveOrg(orgId: string, quotaOverride: number | null | undefined, n: number, now: Date): Promise<Quota> {
  const db = getDb();
  const month = currentMonth(now);
  const limit = monthlyLimit(quotaOverride);

  if (limit == null) {
    const [row] = await db
      .insert(quotaUsage)
      .values({ orgId, month, sessionsClassified: n })
      .onConflictDoUpdate({
        target: [quotaUsage.orgId, quotaUsage.month],
        set: { sessionsClassified: sql`${quotaUsage.sessionsClassified} + ${n}` },
      })
      .returning({ used: quotaUsage.sessionsClassified });
    return quotaOf(row.used, null, now);
  }

  if (n > limit) throw new QuotaExceededError(await quotaFor(orgId, quotaOverride, now));

  const rows = await db
    .insert(quotaUsage)
    .values({ orgId, month, sessionsClassified: n })
    .onConflictDoUpdate({
      target: [quotaUsage.orgId, quotaUsage.month],
      set: { sessionsClassified: sql`${quotaUsage.sessionsClassified} + ${n}` },
      setWhere: sql`${quotaUsage.sessionsClassified} + ${n} <= ${limit}`,
    })
    .returning({ used: quotaUsage.sessionsClassified });

  if (rows.length === 0) throw new QuotaExceededError(await quotaFor(orgId, quotaOverride, now));
  return quotaOf(rows[0].used, limit, now);
}

async function releaseOrg(orgId: string, n: number, now: Date): Promise<void> {
  await getDb()
    .update(quotaUsage)
    .set({ sessionsClassified: sql`GREATEST(0, ${quotaUsage.sessionsClassified} - ${n})` })
    .where(and(eq(quotaUsage.orgId, orgId), eq(quotaUsage.month, currentMonth(now))));
}

/**
 * Atomically add `n` sessions to this month's usage, or throw `QuotaExceededError` (with the
 * current quota) when `used + n` would pass the org's cap, or `ClassifyPausedError` when the kill
 * switch is on or the global cap is spent. Returns the org's quota after the reservation.
 * Order: kill switch (no writes) → org cap (402 wins over 503, so a capped org hears about its own
 * cap even during a pause) → global cap (gives the org reservation back on refusal).
 */
export async function reserveQuota(orgId: string, quotaOverride: number | null | undefined, n: number, now = new Date(), env: Env = process.env): Promise<Quota> {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("n must be a non-negative integer");
  if (killSwitchOn(env)) throw new ClassifyPausedError("kill_switch", KILL_SWITCH_RETRY_AFTER);
  const quota = await reserveOrg(orgId, quotaOverride, n, now);
  try {
    await reserveGlobal(n, now, env);
  } catch (err) {
    if (n > 0) await releaseOrg(orgId, n, now).catch(() => {});
    throw err;
  }
  return quota;
}

/** Give back a reservation whose model call failed (org and global). Never below zero; a missing row is a no-op. */
export async function releaseQuota(orgId: string, n: number, now = new Date()): Promise<void> {
  if (!Number.isInteger(n) || n <= 0) return;
  await releaseOrg(orgId, n, now);
  await releaseGlobal(n, now);
}
