/**
 * The Monday job: one recap per person per org for the week that just ended.
 *
 * For every org with human sessions in the week: load its dataset, compute the org edition once,
 * then per member —
 *   owner or admin of a company org → the org edition, with their own week folded in when they had sessions
 *   member, or a personal workspace → the personal edition, only when they had sessions
 * — so nobody receives two recaps for one org. The dedupe key carries the week, so re-running the
 * job (Vercel retries, a manual trigger) sends nothing twice; preferences are honoured by deliver().
 */
import { and, eq, gte, lte, sql } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import { orgQuota } from "@/lib/auth/account";
import { appBaseUrl } from "@/lib/urls";
import { loadDataset } from "@/lib/data/dataset";
import { linksFor } from "@/lib/email/links";
import { preferencesUrl, unsubscribeUrl } from "@/lib/email/prefs";
import { deliver, orgRecipients, type DeliverOptions, type DeliverOutcome } from "@/lib/email/send";
import { orgRecapEmail, personalRecapEmail } from "@/lib/email/templates/recap";
import { computeOrgRecap, computePersonalRecap, lastCompleteWeek } from "./compute";

export interface RecapRunOptions extends DeliverOptions { baseUrl?: string; db?: Db; /** Limit to these orgs (tests, a manual re-run). */ orgIds?: string[] }

export interface RecapRunSummary {
  week: string;
  label: string;
  orgs: number;
  recipients: number;
  outcomes: Record<DeliverOutcome, number>;
  perOrg: { orgId: string; sent: number; skipped: number }[];
}

/** Orgs with at least one human session in the window. */
export async function orgsActiveIn(from: Date, to: Date, db: Db, only?: string[]): Promise<string[]> {
  const rows = await db
    .selectDistinct({ orgId: schema.sessions.orgId })
    .from(schema.sessions)
    .where(and(gte(schema.sessions.startedAt, from.toISOString()), lte(schema.sessions.startedAt, to.toISOString()), eq(schema.sessions.automated, false), ...(only?.length ? [sql`${schema.sessions.orgId} in ${only}`] : [])));
  return rows.map((r) => r.orgId);
}

export async function runWeeklyRecap(opts: RecapRunOptions = {}): Promise<RecapRunSummary> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const baseUrl = opts.baseUrl ?? appBaseUrl();
  const links = linksFor(baseUrl);
  const week = lastCompleteWeek(now);
  const outcomes: Record<DeliverOutcome, number> = { sent: 0, duplicate: 0, skipped_prefs: 0, email_off: 0, failed: 0 };
  const perOrg: RecapRunSummary["perOrg"] = [];
  let recipients = 0;

  const orgIds = await orgsActiveIn(week.from, week.to, db, opts.orgIds);
  for (const orgId of orgIds) {
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, orgId) });
    if (!org) continue;
    let sent = 0, skipped = 0;
    try {
      const ds = await loadDataset(orgId);
      const quota = await orgQuota(org, now);
      const orgRecap = computeOrgRecap(ds, week, { plan: org.plan, quota, kind: org.kind });
      const people = await orgRecipients(orgId, db);
      for (const p of people) {
        const own = computePersonalRecap(ds, { email: p.email, name: p.name }, week, { name: org.name, kind: org.kind });
        const footer = { preferencesUrl: preferencesUrl(baseUrl, p.userId, env), unsubscribeUrl: unsubscribeUrl(baseUrl, p.userId, "recap", env) };
        const admin = org.kind === "company" && (p.role === "owner" || p.role === "admin");
        if (!admin && own.totals.sessions === 0) { skipped++; continue; }
        const doc = admin
          ? orgRecapEmail({ recap: orgRecap, to: { email: p.email, name: p.name, role: p.role as "owner" | "admin" }, own: own.totals.sessions > 0 ? own : null, links, footer })
          : personalRecapEmail({ recap: own, links, footer, quota });
        recipients++;
        const r = await deliver({ doc, dedupeKey: `${doc.kind}:${orgId}:${p.userId}:${week.key}`, orgId, userId: p.userId }, { env, fetchImpl: opts.fetchImpl, now, db });
        outcomes[r.outcome]++;
        if (r.outcome === "sent") sent++;
      }
    } catch (err) {
      console.error("[recap] org failed", { org: orgId, error: err instanceof Error ? err.name : typeof err });
      outcomes.failed++;
    }
    perOrg.push({ orgId, sent, skipped });
  }
  console.log("[recap] weekly run", { week: week.key, orgs: orgIds.length, recipients, ...outcomes });
  return { week: week.key, label: week.label, orgs: orgIds.length, recipients, outcomes, perOrg };
}
