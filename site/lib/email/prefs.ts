/**
 * Per-person switches for the optional emails, and the signed links that flip them from an inbox.
 *
 * Two categories can be turned off: `recap` (the weekly recaps) and `nudges` (install reminders,
 * "your agent went quiet"). Transactional mail — invitations, the cap, account changes —
 * has no switch. No row in `email_preferences` means everything is on.
 *
 * Links carry the user id and an HMAC of it under AUTH_SECRET, so
 * a forwarded email can unsubscribe only the person it was sent to, and a database read cannot mint
 * a link for someone else. One-click unsubscribe (RFC 8058) posts to the same URL.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import { authSecret } from "@/lib/auth/session";
import type { EmailCategory } from "./layout";

type Env = Record<string, string | undefined>;

/** The two switches an account holder has. */
export type OptionalCategory = "recap" | "nudges";
export const OPTIONAL_CATEGORIES: OptionalCategory[] = ["recap", "nudges"];

export interface EmailPreferences { recap: boolean; nudges: boolean }
export const DEFAULT_PREFERENCES: EmailPreferences = { recap: true, nudges: true };

export const CATEGORY_COPY: Record<OptionalCategory, { name: string; description: string }> = {
  recap: { name: "Weekly recap", description: "How you used AI this week: sessions, work by kind, your habits against the team's best, one thing to try." },
  nudges: { name: "Reminders", description: "An install reminder while nothing has synced, and a note when a machine that was syncing goes quiet." },
};

export function isOptionalCategory(c: string): c is OptionalCategory {
  return (OPTIONAL_CATEGORIES as string[]).includes(c);
}

export function emailLinkSecret(env: Env = process.env): string {
  const s = authSecret(env);
  if (!s) throw new Error("AUTH_SECRET is not set (at least 32 characters)");
  return s;
}

export function signPrefsToken(userId: string, env: Env = process.env): string {
  return createHmac("sha256", emailLinkSecret(env)).update(`email-prefs:${userId}`).digest("base64url").slice(0, 32);
}

export function verifyPrefsToken(userId: string, token: string | null | undefined, env: Env = process.env): boolean {
  if (!token || !/^[0-9a-f-]{36}$/i.test(userId)) return false;
  const want = Buffer.from(signPrefsToken(userId, env));
  const got = Buffer.from(token);
  return want.length === got.length && timingSafeEqual(want, got);
}

export function preferencesUrl(base: string, userId: string, env: Env = process.env): string {
  return `${base.replace(/\/+$/, "")}/email/preferences?u=${encodeURIComponent(userId)}&t=${signPrefsToken(userId, env)}`;
}

export function unsubscribeUrl(base: string, userId: string, category: OptionalCategory, env: Env = process.env): string {
  return `${base.replace(/\/+$/, "")}/email/unsubscribe?u=${encodeURIComponent(userId)}&c=${category}&t=${signPrefsToken(userId, env)}`;
}

export async function getPreferences(userId: string, db: Db = getDb()): Promise<EmailPreferences> {
  const row = await db.query.emailPreferences.findFirst({ where: eq(schema.emailPreferences.userId, userId) });
  return row ? { recap: row.recap, nudges: row.nudges } : { ...DEFAULT_PREFERENCES };
}

export async function setPreference(userId: string, category: OptionalCategory, enabled: boolean, db: Db = getDb()): Promise<EmailPreferences> {
  const now = new Date().toISOString();
  await db
    .insert(schema.emailPreferences)
    .values({ userId, ...DEFAULT_PREFERENCES, [category]: enabled, updatedAt: now })
    .onConflictDoUpdate({ target: schema.emailPreferences.userId, set: { [category]: enabled, updatedAt: now } });
  return getPreferences(userId, db);
}

/** True when this category may go to this person. Transactional mail is always allowed. */
export async function allowedFor(userId: string | null | undefined, category: EmailCategory, db: Db = getDb()): Promise<boolean> {
  if (!isOptionalCategory(category) || !userId) return true;
  const prefs = await getPreferences(userId, db);
  return prefs[category];
}
