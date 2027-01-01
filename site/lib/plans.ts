/** The optional monthly classification cap. */
import type { Quota } from "@metermark/core/wire";

/**
 * Sessions an org may classify per month; null is no cap, the default. CLASSIFY_MONTHLY_LIMIT sets one for
 * every org (to bound the model bill); `orgs.quota_override` sets one org's own.
 */
export function monthlyLimit(quotaOverride: number | null | undefined, env: Record<string, string | undefined> = process.env): number | null {
  if (quotaOverride != null) return quotaOverride;
  const raw = env.CLASSIFY_MONTHLY_LIMIT?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

export function currentMonth(d = new Date()): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function quotaResetsAt(d = new Date()): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

export function quotaOf(used: number, limit: number | null, d = new Date()): Quota {
  return { used, limit, resets_at: quotaResetsAt(d) };
}
