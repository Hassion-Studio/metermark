/**
 * Fixed-window rate limiter on Postgres: no Redis, no new infra.
 *
 * One table (`rate_limits`), one statement per check:
 *
 *   INSERT INTO rate_limits (key, window_start, count) VALUES ($key, $window, 1)
 *   ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
 *   RETURNING count
 *
 * `window_start` is the unix time floored to the window, so every request in the same window
 * lands on the same row and the returned count is exact under concurrency (the conflicting row is
 * locked for the update). Over-limit requests still increment, which is fine for a fixed window:
 * the count only matters relative to the limit and the row dies with the window.
 *
 * Fail-open: if the database cannot be reached the request goes through and the failure is
 * logged. Rate limiting is a guardrail, not an auth check, and a database outage already breaks
 * the things worth protecting. RATE_LIMIT_OFF=1 disables every limit (local dev, load tests).
 *
 * Keys are `<scope>:<subject>`: an org id or an IP. The IP is the first `x-forwarded-for` entry, which
 * is only as good as the proxy in front: one that appends instead of replacing lets a client choose it.
 * That is why sign-in is also limited per account.
 */
import { lt, sql } from "drizzle-orm";
import { getDb, schema } from "@/db/client";

type Env = Record<string, string | undefined>;

export interface RateLimitRule { limit: number; windowSeconds: number }

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets; 0 when allowed. */
  retryAfter: number;
  /** Unix seconds when the window resets. */
  resetAt: number;
  count: number;
}

export class RateLimitedError extends Error {
  constructor(public readonly retryAfter: number, public readonly scope: string) {
    super(`too many requests; retry in ${retryAfter}s`);
    this.name = "RateLimitedError";
  }
}

function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export type LimitName = "signInIp" | "signInEmail" | "keysOrg" | "classifyOrg" | "classifyIp" | "taxonomyDraftOrg";

/** The limits, read per call (a Vercel env change still needs a redeploy to reach the functions). */
export function limits(env: Env = process.env): Record<LimitName, RateLimitRule> {
  return {
    signInIp: { limit: num(env.RATE_LIMIT_SIGN_IN_IP, 30), windowSeconds: 900 },
    signInEmail: { limit: num(env.RATE_LIMIT_SIGN_IN_EMAIL, 20), windowSeconds: 900 },
    keysOrg: { limit: num(env.RATE_LIMIT_KEYS_ORG, 10), windowSeconds: 3600 },
    classifyOrg: { limit: num(env.RATE_LIMIT_CLASSIFY_ORG, 120), windowSeconds: 60 },
    classifyIp: { limit: num(env.RATE_LIMIT_CLASSIFY_IP, 600), windowSeconds: 60 },
    // Drafting a dimension from a description is one model call; an org gets a few dozen an hour.
    taxonomyDraftOrg: { limit: num(env.RATE_LIMIT_TAXONOMY_DRAFT_ORG, 30), windowSeconds: 3600 },
  };
}

export function rateLimitsOff(env: Env = process.env): boolean {
  const v = env.RATE_LIMIT_OFF?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** The client IP as the proxy reports it (first `x-forwarded-for` entry), else `x-real-ip`; null when neither is present (tests, direct calls). */
export function clientIp(req: Request): string | null {
  const first = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (first) return first.slice(0, 64);
  const real = req.headers.get("x-real-ip")?.trim();
  return real ? real.slice(0, 64) : null;
}

const SWEEP_AFTER_SECONDS = 86_400;
const SWEEP_PROBABILITY = 0.01;

/** Count one hit against `key` in the current window and say whether it is within `rule`. Never throws (fail-open). */
export async function rateLimit(key: string, rule: RateLimitRule, nowMs = Date.now(), env: Env = process.env): Promise<RateLimitResult> {
  const nowSec = Math.floor(nowMs / 1000);
  const windowStart = Math.floor(nowSec / rule.windowSeconds) * rule.windowSeconds;
  const resetAt = windowStart + rule.windowSeconds;
  const open: RateLimitResult = { allowed: true, limit: rule.limit, remaining: rule.limit, retryAfter: 0, resetAt, count: 0 };
  if (rateLimitsOff(env)) return open;
  try {
    const db = getDb();
    const [row] = await db
      .insert(schema.rateLimits)
      .values({ key, windowStart, count: 1 })
      .onConflictDoUpdate({ target: [schema.rateLimits.key, schema.rateLimits.windowStart], set: { count: sql`${schema.rateLimits.count} + 1` } })
      .returning({ count: schema.rateLimits.count });
    if (Math.random() < SWEEP_PROBABILITY) {
      db.delete(schema.rateLimits).where(lt(schema.rateLimits.windowStart, nowSec - SWEEP_AFTER_SECONDS)).catch(() => {});
    }
    const allowed = row.count <= rule.limit;
    return { allowed, limit: rule.limit, remaining: Math.max(0, rule.limit - row.count), retryAfter: allowed ? 0 : Math.max(1, resetAt - nowSec), resetAt, count: row.count };
  } catch (err) {
    console.warn("[ratelimit] check failed, allowing request", { error: err instanceof Error ? err.name : typeof err });
    return open;
  }
}

/** `rateLimit` that throws RateLimitedError (→ 429 via lib/http errorResponse) instead of returning. */
export async function enforce(key: string, rule: RateLimitRule, scope: string, nowMs = Date.now(), env: Env = process.env): Promise<RateLimitResult> {
  const r = await rateLimit(key, rule, nowMs, env);
  if (!r.allowed) throw new RateLimitedError(r.retryAfter, scope);
  return r;
}

/** Classify: per org, then per IP when one is known. */
export async function enforceClassifyLimits(orgId: string, ip: string | null, env: Env = process.env): Promise<void> {
  const l = limits(env);
  await enforce(`classify:org:${orgId}`, l.classifyOrg, "classify_org", Date.now(), env);
  if (ip) await enforce(`classify:ip:${ip}`, l.classifyIp, "classify_ip", Date.now(), env);
}

/** A 429 for routes that build their own responses. `extra` is merged into the body (e.g. `{ ok: false }` for a form). */
export function rateLimitResponse(r: RateLimitResult, extra: Record<string, unknown> = {}): Response {
  const message = `Too many requests. Try again in ${r.retryAfter} second${r.retryAfter === 1 ? "" : "s"}.`;
  return Response.json(
    { error: "rate_limited", message, retry_after: r.retryAfter, ...extra },
    { status: 429, headers: { "cache-control": "no-store", "retry-after": String(r.retryAfter) } },
  );
}
