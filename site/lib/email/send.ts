/**
 * The one door every product email leaves through.
 *
 *   deliver({ doc, dedupeKey, orgId, userId })
 *
 * renders the doc, checks the person's preferences for optional categories, claims the dedupe key
 * in `email_sends` (unique, so two workers racing on the same recap send one), posts to Resend with
 * the key as its idempotency key, and records the outcome. A failed send leaves a `failed` row that
 * the next attempt with the same key may re-claim; a duplicate is reported, not sent. Never throws.
 *
 * Without RESEND_API_KEY nothing is claimed either, so an email that could not go out today goes
 * out the first time the key exists — the same rule the cap-reached email has always had.
 */
import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import type { Role } from "@metermark/core/wire";
import { renderEmail, type EmailDoc } from "./layout";
import { allowedFor } from "./prefs";
import { emailConfigured, sendEmail } from "./resend";

type Env = Record<string, string | undefined>;

export type DeliverOutcome = "sent" | "duplicate" | "skipped_prefs" | "email_off" | "failed";

export interface DeliverInput {
  doc: EmailDoc;
  /** Stable per intended send: `welcome:<user>`, `recap.org:<org>:<user>:2026-W37`, `billing.activated:<org>:<sub>`. */
  dedupeKey: string;
  orgId?: string | null;
  userId?: string | null;
}

export interface DeliverOptions { env?: Env; fetchImpl?: typeof fetch; now?: Date; db?: Db }
export interface DeliverResult { outcome: DeliverOutcome; kind: string; id: number | null; resendId: string | null }

export const hashAddress = (email: string): string => createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 24);

/** Claim the key: a new row, or a `failed` row flipped back to `queued`. Null when someone else holds it. */
export async function claimSend(db: Db, input: { kind: string; dedupeKey: string; orgId: string | null; userId: string | null; toHash: string; subject: string }, now: Date): Promise<number | null> {
  const rows = await db
    .insert(schema.emailSends)
    .values({ ...input, status: "queued", createdAt: now.toISOString() })
    .onConflictDoUpdate({
      target: schema.emailSends.dedupeKey,
      set: { status: "queued", createdAt: now.toISOString(), error: null, subject: input.subject },
      setWhere: sql`${schema.emailSends.status} = 'failed'`,
    })
    .returning({ id: schema.emailSends.id });
  return rows[0]?.id ?? null;
}

export async function deliver(input: DeliverInput, opts: DeliverOptions = {}): Promise<DeliverResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const db = opts.db ?? getDb();
  const { doc } = input;
  const base = { kind: doc.kind, id: null, resendId: null };
  try {
    if (!emailConfigured(env)) return { ...base, outcome: "email_off" };
    const msg = renderEmail(doc);
    const claim = { kind: doc.kind, dedupeKey: input.dedupeKey, orgId: input.orgId ?? null, userId: input.userId ?? null, toHash: hashAddress(doc.to), subject: doc.subject };

    if (!(await allowedFor(input.userId, doc.category, db))) {
      // Claimed as skipped so a later opt-in does not release a stale recap.
      await db.insert(schema.emailSends).values({ ...claim, status: "skipped", createdAt: now.toISOString() }).onConflictDoNothing();
      return { ...base, outcome: "skipped_prefs" };
    }

    const id = await claimSend(db, claim, now);
    if (id == null) return { ...base, outcome: "duplicate" };

    try {
      const resendId = await sendEmail({ ...msg, idempotencyKey: `mm:${hashAddress(input.dedupeKey)}:${input.dedupeKey}` }, env, opts.fetchImpl);
      await db.update(schema.emailSends).set({ status: "sent", resendId: resendId || null, sentAt: new Date().toISOString() }).where(eq(schema.emailSends.id, id));
      console.log(`[email] sent ${doc.kind}`, { org: input.orgId ?? null, id });
      return { ...base, outcome: "sent", id, resendId: resendId || null };
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]").slice(0, 300);
      await db.update(schema.emailSends).set({ status: "failed", error }).where(eq(schema.emailSends.id, id)).catch(() => {});
      console.error(`[email] failed ${doc.kind}`, { org: input.orgId ?? null, error: err instanceof Error ? err.name : typeof err });
      return { ...base, outcome: "failed", id };
    }
  } catch (err) {
    console.error(`[email] deliver failed ${doc.kind}`, { error: err instanceof Error ? err.name : typeof err });
    return { ...base, outcome: "failed" };
  }
}

// ---------- recipients ----------

export interface Recipient { userId: string; email: string; name: string | null; role: Role; joinedAt: string }

/** Everyone in an org, owners first, then admins, then members, each group by when they joined. */
export async function orgRecipients(orgId: string, db: Db = getDb()): Promise<Recipient[]> {
  const rows = await db
    .select({ userId: schema.users.id, email: schema.users.email, name: schema.users.name, role: schema.memberships.role, joinedAt: schema.memberships.createdAt })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(eq(schema.memberships.orgId, orgId));
  const rank: Record<Role, number> = { owner: 0, admin: 1, member: 2 };
  return rows.sort((a, b) => rank[a.role] - rank[b.role] || String(a.joinedAt).localeCompare(String(b.joinedAt)));
}

/** Owners and admins — the people who get org-level mail. */
export async function orgAdmins(orgId: string, db: Db = getDb()): Promise<Recipient[]> {
  return (await orgRecipients(orgId, db)).filter((r) => r.role !== "member");
}

/** The owner, else the longest-standing admin, else null. Billing and the cap go here. */
export async function orgOwner(orgId: string, db: Db = getDb()): Promise<Recipient | null> {
  const all = await orgRecipients(orgId, db);
  return all.find((r) => r.role === "owner") ?? all.find((r) => r.role === "admin") ?? null;
}

export async function userRecipient(userId: string, db: Db = getDb()): Promise<{ userId: string; email: string; name: string | null } | null> {
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  return u ? { userId: u.id, email: u.email, name: u.name } : null;
}

/** Has this key already produced a sent or skipped row? (For jobs that want to look before they compute.) */
export async function alreadySent(dedupeKey: string, db: Db = getDb()): Promise<boolean> {
  const row = await db.query.emailSends.findFirst({ where: and(eq(schema.emailSends.dedupeKey, dedupeKey), sql`${schema.emailSends.status} in ('sent', 'skipped')`), columns: { id: true } });
  return Boolean(row);
}
