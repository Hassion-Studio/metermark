/**
 * Creating accounts and signing in. Two doors, and no open registration:
 *
 *   createFirstAccount   only while no account on this install has a password; names the organization.
 *                        SETUP_TOKEN, when set, has to be typed in too, so a public deployment cannot
 *                        be claimed by whoever finds it first.
 *   createInvitedAccount the address on a pending invitation sets its password; the link is the proof.
 *
 * An address that already has a user row without a password (the demo seed, an older install) is never
 * claimed through either door: the operator sets it with `bun run set-password`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import type { User } from "@/db/schema";
import { normalizeCompanyName } from "@/lib/team/company";
import { lookupInvitation, normalizeEmail } from "@/lib/team/invites";
import { uniqueSlugFor } from "./identity";
import { hashPassword, passwordProblem, verifyPassword } from "./password";

export class AccountError extends Error {
  constructor(public readonly code: "invalid" | "closed" | "exists" | "setup_token" | "credentials", message: string) {
    super(message);
    this.name = "AccountError";
  }
}

const cleanName = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
const digest = (s: string) => createHash("sha256").update(s).digest();
/** Serializes first-run setup, so two browsers cannot both become the owner. */
const SETUP_LOCK = 7_301_202;

/** True until the first password exists. */
export async function needsSetup(db: Pick<Db, "select"> = getDb()): Promise<boolean> {
  const rows = await db.select({ id: schema.users.id }).from(schema.users).where(isNotNull(schema.users.passwordHash)).limit(1);
  return rows.length === 0;
}

export function setupTokenRequired(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.SETUP_TOKEN?.trim());
}

export type SignedUser = User & { passwordHash: string };

export async function createFirstAccount(input: { email: unknown; name?: unknown; password: unknown; organization: unknown; setupToken?: unknown }, db: Db = getDb(), env: Record<string, string | undefined> = process.env): Promise<SignedUser> {
  const want = env.SETUP_TOKEN?.trim();
  if (want && !(typeof input.setupToken === "string" && timingSafeEqual(digest(want), digest(input.setupToken.trim())))) {
    throw new AccountError("setup_token", "That setup token does not match SETUP_TOKEN on the server.");
  }
  const email = normalizeEmail(input.email);
  if (!email) throw new AccountError("invalid", "Enter a valid email address.");
  const organization = normalizeCompanyName(input.organization);
  if (!organization) throw new AccountError("invalid", "Enter an organization name (2 to 80 characters).");
  const problem = passwordProblem(input.password);
  if (problem) throw new AccountError("invalid", problem);
  if (!(await needsSetup(db))) throw new AccountError("closed", "This install already has an owner. Ask them for an invitation.");
  const passwordHash = await hashPassword(input.password as string);
  const slug = await uniqueSlugFor(organization, db);

  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SETUP_LOCK})`);
    if (!(await needsSetup(tx))) throw new AccountError("closed", "This install already has an owner. Ask them for an invitation.");
    const [user] = await tx.insert(schema.users).values({ email, name: cleanName(input.name), passwordHash }).onConflictDoNothing().returning();
    if (!user) throw new AccountError("exists", "That address is already in the database. Set its password on the server with `bun run set-password`.");
    const [org] = await tx.insert(schema.orgs).values({ slug, name: organization, kind: "company" }).returning();
    await tx.insert(schema.memberships).values({ orgId: org.id, userId: user.id, role: "owner" });
    return { ...user, passwordHash };
  });
}

/** The account for an invited address. Accepting the invitation itself stays with lib/team/invites.ts. */
export async function createInvitedAccount(token: string, input: { name?: unknown; password: unknown }, db: Db = getDb()): Promise<SignedUser> {
  const found = await lookupInvitation(token, db);
  if (!found.found || found.status !== "pending") throw new AccountError("closed", "This invitation is no longer valid. Ask for a new one.");
  const problem = passwordProblem(input.password);
  if (problem) throw new AccountError("invalid", problem);
  const passwordHash = await hashPassword(input.password as string);
  const [user] = await db.insert(schema.users).values({ email: found.invitation.email, name: cleanName(input.name), passwordHash }).onConflictDoNothing().returning();
  if (!user) throw new AccountError("exists", "That address already has an account. Sign in, then open the invitation again.");
  return { ...user, passwordHash };
}

export async function signInWithPassword(emailRaw: unknown, password: unknown, db: Db = getDb()): Promise<SignedUser> {
  const email = normalizeEmail(emailRaw);
  const user = email ? await db.query.users.findFirst({ where: eq(schema.users.email, email) }) : undefined;
  const ok = await verifyPassword(typeof password === "string" ? password : "", user?.passwordHash);
  if (!ok || !user?.passwordHash) throw new AccountError("credentials", "That email and password do not match.");
  return { ...user, passwordHash: user.passwordHash };
}

export async function changePassword(userId: string, current: unknown, next: unknown, db: Db = getDb()): Promise<SignedUser> {
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user?.passwordHash || !(await verifyPassword(typeof current === "string" ? current : "", user.passwordHash))) throw new AccountError("credentials", "Your current password is not right.");
  const problem = passwordProblem(next);
  if (problem) throw new AccountError("invalid", problem);
  const passwordHash = await hashPassword(next as string);
  const rows = await db.update(schema.users).set({ passwordHash }).where(and(eq(schema.users.id, userId), eq(schema.users.passwordHash, user.passwordHash))).returning();
  if (!rows.length) throw new AccountError("credentials", "Your password changed while you were doing this. Sign in again.");
  return { ...rows[0], passwordHash };
}
