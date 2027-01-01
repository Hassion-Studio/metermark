/** Number and date words for emails. Every figure a template shows goes through one of these, so "$1.2k" means the same thing everywhere. */
import type { Tone } from "./layout";

export const money = (n: number): string => {
  const v = Math.abs(n);
  const s = v >= 100_000 ? `$${(v / 1000).toFixed(0)}k` : v >= 10_000 ? `$${(v / 1000).toFixed(1)}k` : v >= 100 ? `$${Math.round(v).toLocaleString("en-US")}` : v >= 1 ? `$${v.toFixed(2)}` : v > 0 ? `$${v.toFixed(2)}` : "$0";
  return n < 0 ? `−${s}` : s;
};

export const count = (n: number): string => Math.round(n).toLocaleString("en-US");

export const pct = (share: number, digits = 0): string => `${(share * 100).toFixed(digits)}%`;

/** "1.8×" style multipliers. */
export const times = (x: number): string => `${x >= 10 ? x.toFixed(0) : x.toFixed(1)}×`;

export const hours = (ms: number): string => {
  const h = ms / 3_600_000;
  if (h >= 10) return `${h.toFixed(0)} h`;
  if (h >= 1) return `${h.toFixed(1)} h`;
  return `${Math.max(1, Math.round(ms / 60_000))} min`;
};

export const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;

/** A change against the previous period, as text plus a tone. Null when there is no baseline. */
export function delta(now: number, prev: number, opts: { invert?: boolean; suffix?: string } = {}): { text: string; tone: Tone } | undefined {
  if (!(prev > 0)) return now > 0 ? { text: "new", tone: "flat" } : undefined;
  const change = (now - prev) / prev;
  if (Math.abs(change) < 0.005) return { text: "no change", tone: "flat" };
  const good = opts.invert ? change < 0 : change > 0;
  const sign = change > 0 ? "+" : "−";
  return { text: `${sign}${Math.abs(change * 100).toFixed(Math.abs(change) < 0.1 ? 1 : 0)}%${opts.suffix ?? " vs last week"}`, tone: good ? "up" : "down" };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const dayShort = (d: Date): string => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
export const dayLong = (d: Date): string => `${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
export const monthLong = (d: Date): string => MONTHS_LONG[d.getUTCMonth()];

/** "Sep 8–14" or "Sep 29 – Oct 5" (UTC days, inclusive). */
export function dateRange(from: Date, to: Date): string {
  if (from.getUTCMonth() === to.getUTCMonth()) return `${MONTHS[from.getUTCMonth()]} ${from.getUTCDate()}–${to.getUTCDate()}`;
  return `${dayShort(from)} – ${dayShort(to)}`;
}

/** `2026-W37` for a week ending on `end` (UTC ISO week). */
export function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - y0.getTime()) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** A person's short display name: first name from a full name, else the local part of the email. */
export function firstName(name: string | null | undefined, email: string): string {
  const n = name?.trim();
  if (n) return n.split(/\s+/)[0];
  const local = email.split("@")[0] ?? email;
  return local.split(/[._-]/)[0]?.replace(/^\w/, (c) => c.toUpperCase()) || email;
}

export function displayName(name: string | null | undefined, email: string): string {
  return name?.trim() || email;
}
