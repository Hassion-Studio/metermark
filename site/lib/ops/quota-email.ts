/**
 * The "you hit your monthly cap" email.
 *
 * Sent once per org per month, to the org's owner (an admin when there is no owner), the first
 * time a classify batch is refused with 402 quota_exceeded. The once-per-month rule is a column on
 * the org's `quota_usage` row for the month, `exceeded_notified_at`, claimed with one conditional
 * upsert so two concurrent refusals cannot both send. A failed send releases the claim so the next
 * refusal tries again. Orgs with no person (API-key-only seeds) get nothing.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { emailConfigured, sendEmail } from "@/lib/email/resend";
import { quotaExceededNotification } from "@/lib/email/templates/quota";
import { linksFor } from "@/lib/email/links";
import { appBaseUrl } from "@/lib/urls";
import { currentMonth } from "@/lib/plans";
import { quotaFor } from "@/lib/quota";

type Env = Record<string, string | undefined>;

export type QuotaNoticeOutcome = "sent" | "already_sent" | "no_recipient" | "email_off" | "failed";
export interface QuotaNoticeOrg { id: string; name: string; quotaOverride: number | null | undefined; kind?: "personal" | "company" }
export interface QuotaNoticeOptions { now?: Date; env?: Env; fetchImpl?: typeof fetch }

const { quotaUsage, memberships, users } = schema;

/** The owner's email, else the longest-standing admin's, else null. */
export async function ownerEmail(orgId: string): Promise<string | null> {
  const rows = await getDb()
    .select({ email: users.email, role: memberships.role, createdAt: memberships.createdAt })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.orgId, orgId));
  rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const pick = rows.find((r) => r.role === "owner") ?? rows.find((r) => r.role === "admin");
  return pick?.email ?? null;
}

/** True when this call won the month: the row's `exceeded_notified_at` was null and is now set. */
export async function claimQuotaNotice(orgId: string, month: string, now: Date): Promise<boolean> {
  const rows = await getDb()
    .insert(quotaUsage)
    .values({ orgId, month, sessionsClassified: 0, exceededNotifiedAt: now.toISOString() })
    .onConflictDoUpdate({
      target: [quotaUsage.orgId, quotaUsage.month],
      set: { exceededNotifiedAt: now.toISOString() },
      setWhere: sql`${quotaUsage.exceededNotifiedAt} IS NULL`,
    })
    .returning({ orgId: quotaUsage.orgId });
  return rows.length > 0;
}

async function releaseQuotaNotice(orgId: string, month: string): Promise<void> {
  await getDb().update(quotaUsage).set({ exceededNotifiedAt: null }).where(and(eq(quotaUsage.orgId, orgId), eq(quotaUsage.month, month)));
}

/** Call from the classify route when a batch was refused with QuotaExceededError. Never throws. */
export async function notifyQuotaExceeded(org: QuotaNoticeOrg, opts: QuotaNoticeOptions = {}): Promise<QuotaNoticeOutcome> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const month = currentMonth(now);
  try {
    if (!emailConfigured(env)) return "email_off";
    if (!(await claimQuotaNotice(org.id, month, now))) return "already_sent";
    const to = await ownerEmail(org.id);
    if (!to) {
      console.log("[quota] cap reached; no owner or admin to email", { org: org.id, month });
      return "no_recipient";
    }
    const quota = await quotaFor(org.id, org.quotaOverride, now);
    try {
      await sendEmail(quotaExceededNotification({ to, orgName: org.name, orgKind: org.kind, quota, links: linksFor(appBaseUrl()) }), env, opts.fetchImpl);
      console.log("[quota] cap-reached email sent", { org: org.id, month });
      return "sent";
    } catch (err) {
      await releaseQuotaNotice(org.id, month).catch(() => {});
      console.error("[quota] cap-reached email failed", { org: org.id, error: err instanceof Error ? err.name : typeof err });
      return "failed";
    }
  } catch (err) {
    console.error("[quota] cap-reached notice failed", { org: org.id, error: err instanceof Error ? err.name : typeof err });
    return "failed";
  }
}
