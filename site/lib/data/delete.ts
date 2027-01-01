/**
 * Deleting an organization, and the people who existed only through it. One code path for both doors:
 * `DELETE /api/v1/me` (an account deleting itself) and `scripts/delete-org.ts` (the operator deleting a
 * company org). The org row goes and Postgres cascades the rest — sessions, usage days, people, seat
 * plans, API keys, memberships, quota months, classify events, eval runs, corrections, the taxonomy,
 * the audit log. Users who have no membership left afterwards are deleted too.
 */
import { and, count, eq, inArray, ne } from "drizzle-orm";
import { schema, type Db } from "@/db/client";
import type { Org, User } from "@/db/schema";

export interface OrgCounts {
  members: number;
  sessions: number;
  usage_days: number;
  api_keys: number;
  quota_months: number;
  audit_rows: number;
  corrections: number;
  classify_events: number;
}

export interface DeleteOrgResult {
  org: { id: string; slug: string; name: string; kind: Org["kind"] };
  counts: OrgCounts;
  /** Users removed because this was their last organization. */
  users_removed: number;
}

async function n(db: Db, table: Parameters<Db["select"]>[0] extends never ? never : any, where: any): Promise<number> {
  const [{ c }] = await db.select({ c: count() }).from(table).where(where);
  return Number(c);
}

/** What deleting the org would remove. Printed by the runbook before it asks for confirmation. */
export async function countOrg(db: Db, orgId: string): Promise<OrgCounts> {
  return {
    members: await n(db, schema.memberships, eq(schema.memberships.orgId, orgId)),
    sessions: await n(db, schema.sessions, eq(schema.sessions.orgId, orgId)),
    usage_days: await n(db, schema.usageDays, eq(schema.usageDays.orgId, orgId)),
    api_keys: await n(db, schema.apiKeys, eq(schema.apiKeys.orgId, orgId)),
    quota_months: await n(db, schema.quotaUsage, eq(schema.quotaUsage.orgId, orgId)),
    audit_rows: await n(db, schema.auditLog, eq(schema.auditLog.orgId, orgId)),
    corrections: await n(db, schema.corrections, eq(schema.corrections.orgId, orgId)),
    classify_events: await n(db, schema.classifyEvents, eq(schema.classifyEvents.orgId, orgId)),
  };
}

/** Company orgs this user owns — the ones an account deletion must not orphan. */
export async function companyOrgsOwnedBy(db: Db, userId: string): Promise<{ id: string; slug: string; name: string }[]> {
  const rows = await db.query.memberships.findMany({
    where: and(eq(schema.memberships.userId, userId), eq(schema.memberships.role, "owner")),
    with: { org: { columns: { id: true, slug: true, name: true, kind: true } } },
  });
  return rows.filter((m) => m.org.kind === "company").map((m) => ({ id: m.org.id, slug: m.org.slug, name: m.org.name }));
}

/** Delete the org and everything under it, then any member who has no other organization. */
export async function deleteOrg(db: Db, org: Org): Promise<DeleteOrgResult> {
  const counts = await countOrg(db, org.id);

  const members = await db.query.memberships.findMany({ where: eq(schema.memberships.orgId, org.id), with: { user: true } });
  const orphans: User[] = [];
  for (const m of members) {
    const elsewhere = await n(db, schema.memberships, and(eq(schema.memberships.userId, m.userId), ne(schema.memberships.orgId, org.id)));
    if (elsewhere === 0) orphans.push(m.user);
  }

  await db.delete(schema.orgs).where(eq(schema.orgs.id, org.id));
  if (orphans.length) await db.delete(schema.users).where(inArray(schema.users.id, orphans.map((u) => u.id)));

  return { org: { id: org.id, slug: org.slug, name: org.name, kind: org.kind }, counts, users_removed: orphans.length };
}

export interface DeleteAccountResult extends DeleteOrgResult {
  user: { id: string; email: string };
}

/**
 * An individual deleting themselves: their personal org (everything in it) and their user row,
 * which cascades their memberships elsewhere. The caller has already checked that they own no
 * company org (`companyOrgsOwnedBy`).
 */
export async function deleteAccount(db: Db, user: User, personalOrg: Org): Promise<DeleteAccountResult> {
  const result = await deleteOrg(db, personalOrg);
  const still = await db.query.users.findFirst({ where: eq(schema.users.id, user.id), columns: { id: true } });
  if (still) {
    // They belonged to another org too, so deleteOrg kept them; the account is what is being deleted.
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
    result.users_removed += 1;
  }
  return { ...result, user: { id: user.id, email: user.email } };
}
