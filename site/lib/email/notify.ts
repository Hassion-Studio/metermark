/**
 * The event-driven emails, one function per product moment. Each gathers what the template needs,
 * picks the recipient, and hands a doc to `deliver()` with a dedupe key. None of them throw; the
 * callers wrap them in `deferWork()` so the response never waits.
 */
import { eq } from "drizzle-orm";
import type { Quota } from "@metermark/core/wire";
import { getDb, schema, type Db } from "@/db/client";
import { appBaseUrl } from "@/lib/urls";
import { harnessName } from "@/lib/dashboard/taxonomy";
import { currentMonth, monthlyLimit } from "@/lib/plans";
import { linksFor } from "./links";
import { emailConfigured } from "./resend";
import { deliver, orgAdmins, orgOwner, userRecipient, type DeliverOptions, type DeliverResult } from "./send";
import { accountDeletedEmail, keyCreatedEmail } from "./templates/account";
import { firstSyncEmail, welcomeEmail } from "./templates/onboarding";
import { quotaApproachingEmail } from "./templates/quota";
import { invitationAcceptedEmail } from "./templates/team";

export interface NotifyOptions extends DeliverOptions { baseUrl?: string; db?: Db }

const base = (o: NotifyOptions) => o.baseUrl ?? appBaseUrl();
const dbOf = (o: NotifyOptions) => o.db ?? getDb();
const none = (kind: string): DeliverResult => ({ outcome: "failed", kind, id: null, resendId: null });

async function guarded(kind: string, opts: NotifyOptions, fn: () => Promise<DeliverResult | DeliverResult[] | null>): Promise<DeliverResult | DeliverResult[]> {
  // Without a key nothing is looked up or claimed, so the event is still sendable once the key exists.
  if (!emailConfigured(opts.env ?? process.env)) return { outcome: "email_off", kind, id: null, resendId: null };
  try {
    return (await fn()) ?? { outcome: "duplicate", kind, id: null, resendId: null };
  } catch (err) {
    console.error(`[email] ${kind} notify failed`, { error: err instanceof Error ? err.name : typeof err });
    return none(kind);
  }
}

// ---------- welcome ----------

export function notifyWelcome(user: { id: string; email: string; name: string | null }, org: { name: string }, opts: NotifyOptions = {}) {
  return guarded("onboarding.welcome", opts, () =>
    deliver({ doc: welcomeEmail({ to: user.email, name: user.name, org, links: linksFor(base(opts)) }), dedupeKey: `onboarding.welcome:${user.id}`, userId: user.id }, opts));
}

// ---------- first sync ----------

export interface FirstSyncSummary { sessions: number; usageDays: number; harnesses: string[]; span: { from: string; to: string } | null; people: number; labeled: number }

export function notifyFirstSync(orgId: string, actorUserId: string | null, summary: FirstSyncSummary, opts: NotifyOptions = {}) {
  return guarded("onboarding.first_sync", opts, async () => {
    const db = dbOf(opts);
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, orgId) });
    if (!org) return null;
    const to = (actorUserId ? await userRecipient(actorUserId, db) : null) ?? (await orgOwner(orgId, db));
    if (!to) return null;
    const doc = firstSyncEmail({
      to: to.email, name: to.name, org: { name: org.name, kind: org.kind },
      sessions: summary.sessions, usageDays: summary.usageDays, tools: summary.harnesses.map(harnessName), span: summary.span,
      people: summary.people, labeled: summary.labeled, quotaLimit: monthlyLimit(org.quotaOverride), links: linksFor(base(opts)),
    });
    return deliver({ doc, dedupeKey: `onboarding.first_sync:${orgId}`, orgId, userId: to.userId }, opts);
  });
}

// ---------- quota approaching ----------

export const QUOTA_WARN_SHARE = 0.8;

export function notifyQuotaApproaching(org: { id: string; name: string; kind?: "personal" | "company" }, quota: Quota, opts: NotifyOptions = {}) {
  return guarded("quota.approaching", opts, async () => {
    if (quota.limit == null || quota.limit <= 0) return null;
    const share = quota.used / quota.limit;
    if (share < QUOTA_WARN_SHARE || share >= 1) return null;
    const to = await orgOwner(org.id, dbOf(opts));
    if (!to) return null;
    const doc = quotaApproachingEmail({ to: to.email, orgName: org.name, orgKind: org.kind, quota, links: linksFor(base(opts)) });
    return deliver({ doc, dedupeKey: `quota.approaching:${org.id}:${currentMonth(opts.now ?? new Date())}`, orgId: org.id, userId: to.userId }, opts);
  });
}

// ---------- team ----------

export function notifyInvitationAccepted(invitation: { id: string; orgId: string; invitedBy: string | null; role: "owner" | "admin" | "member" }, joined: { email: string; name: string | null }, opts: NotifyOptions = {}) {
  return guarded("team.accepted", opts, async () => {
    if (!invitation.invitedBy) return null;
    const db = dbOf(opts);
    const [inviter, org] = await Promise.all([userRecipient(invitation.invitedBy, db), db.query.orgs.findFirst({ where: eq(schema.orgs.id, invitation.orgId) })]);
    if (!inviter || !org) return null;
    const doc = invitationAcceptedEmail({ to: inviter.email, inviterName: inviter.name, orgName: org.name, joined: { email: joined.email, name: joined.name, role: invitation.role }, links: linksFor(base(opts)) });
    return deliver({ doc, dedupeKey: `team.accepted:${invitation.id}`, orgId: org.id, userId: inviter.userId }, opts);
  });
}

// ---------- account ----------

export function notifyAccountDeleted(user: { id: string; email: string; name: string | null }, orgName: string, result: { counts: { sessions: number; usage_days: number; api_keys: number } }, opts: NotifyOptions = {}) {
  return guarded("account.deleted", opts, () => {
    const doc = accountDeletedEmail({ to: user.email, name: user.name, orgName, counts: result.counts, links: linksFor(base(opts)) });
    // The user row is gone by now, so the log keeps only the address hash.
    return deliver({ doc, dedupeKey: `account.deleted:${user.id}`, userId: null }, opts);
  });
}

export function notifyKeyCreated(org: { id: string; name: string }, key: { id: string; name: string; prefix: string; scope: "full" | "ingest"; createdAt: string; createdBy: string | null }, opts: NotifyOptions = {}) {
  return guarded("account.key_created", opts, async () => {
    const admins = await orgAdmins(org.id, dbOf(opts));
    const links = linksFor(base(opts));
    const results: DeliverResult[] = [];
    for (const a of admins) {
      const doc = keyCreatedEmail({ to: a.email, name: a.name, orgName: org.name, key, links });
      results.push(await deliver({ doc, dedupeKey: `account.key_created:${key.id}:${a.userId}`, orgId: org.id, userId: a.userId }, opts));
    }
    return results;
  });
}
