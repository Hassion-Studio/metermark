/**
 * Period resolution for the read API and the MCP tools. Callers pass either a preset
 * (`period=7d|30d|90d`, the dashboard's own) or an explicit `from`/`to` day range. Both become
 * the `Period` the dashboard's stats already understand, so an API answer and the dashboard
 * card it mirrors are computed by the same code over the same window.
 */
import { makePeriod, type Period, type PeriodKey } from "@/lib/dashboard/stats";
import { HttpError } from "@/lib/http";

export const PERIOD_KEYS: readonly PeriodKey[] = ["7d", "30d", "90d"];
export const DEFAULT_PERIOD: PeriodKey = "30d";
/** Longest explicit range the API computes in one call. */
export const MAX_RANGE_DAYS = 366;

export interface PeriodInput { period?: string | null; from?: string | null; to?: string | null }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const startOfDay = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function parseDay(s: string, endOfDay: boolean): Date | null {
  if (!DAY.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const dt = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d);
  if (Number.isNaN(dt.getTime()) || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

/**
 * Explicit ranges are inclusive of both days and clamped to `now`; `to` defaults to today.
 * Errors are 422s with fixed messages (no input echoed), matching the rest of /api/v1.
 */
export function resolvePeriod(input: PeriodInput, now: Date = new Date()): Period {
  const from = input.from?.trim() || null;
  const to = input.to?.trim() || null;
  const preset = input.period?.trim() || null;

  if (from || to) {
    if (!from) throw new HttpError(422, "invalid_request", "`from` is required when `to` is given");
    const f = parseDay(from, false);
    if (!f) throw new HttpError(422, "invalid_request", "`from` must be a YYYY-MM-DD day");
    let t: Date;
    if (to) {
      const parsed = parseDay(to, true);
      if (!parsed) throw new HttpError(422, "invalid_request", "`to` must be a YYYY-MM-DD day");
      t = parsed;
    } else {
      t = now;
    }
    if (t.getTime() > now.getTime()) t = now;
    if (t.getTime() < f.getTime()) throw new HttpError(422, "invalid_request", "`to` is before `from`");
    const days = Math.floor((startOfDay(t).getTime() - startOfDay(f).getTime()) / 86_400_000) + 1;
    if (days > MAX_RANGE_DAYS) throw new HttpError(422, "invalid_request", `ranges are limited to ${MAX_RANGE_DAYS} days`);
    const prevFrom = new Date(f);
    prevFrom.setDate(prevFrom.getDate() - days);
    // `key` only names the nearest preset for labels; every computation uses from/to/days.
    const key: PeriodKey = days <= 7 ? "7d" : days <= 30 ? "30d" : "90d";
    return { key, days, from: f, to: t, prevFrom, label: `${dayKey(f)} to ${dayKey(t)}`, bucket: days <= 14 ? "day" : "week" };
  }

  const key = (preset ?? DEFAULT_PERIOD) as PeriodKey;
  if (!PERIOD_KEYS.includes(key)) throw new HttpError(422, "invalid_request", "`period` must be 7d, 30d, or 90d");
  return makePeriod(key, now);
}

export interface PeriodJson { key: PeriodKey; days: number; from: string; to: string; label: string; bucket: "day" | "week" }

export function periodJson(p: Period): PeriodJson {
  return { key: p.key, days: p.days, from: p.from.toISOString(), to: p.to.toISOString(), label: p.label, bucket: p.bucket };
}
