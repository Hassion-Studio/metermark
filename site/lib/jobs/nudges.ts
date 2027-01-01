/**
 * The daily job's three sweeps. Each is a pure query over what the
 * database already knows, then `deliver()` with a key that makes a re-run a no-op.
 *
 *   runInstallNudges     orgs a day (then three days) old with nothing synced → each owner/admin
 *   runAgentQuiet        a person whose last session is 7–13 days old after a real run of activity
 *   runInvitationExpiring  pending invitations with one to two days left → the invitee, once
 */
import { and, desc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { getDb, schema, type Db } from "@/db/client";
import { isoTimestamp } from "@/lib/auth/account";
import { appBaseUrl } from "@/lib/urls";
import { harnessName } from "@/lib/dashboard/taxonomy";
import { linksFor } from "@/lib/email/links";
import { preferencesUrl, unsubscribeUrl } from "@/lib/email/prefs";
import { deliver, hashAddress, orgAdmins, type DeliverOptions, type DeliverOutcome } from "@/lib/email/send";
import { agentQuietEmail, installNudgeEmail } from "@/lib/email/templates/onboarding";
import { invitationExpiringEmail } from "@/lib/email/templates/team";
import { generateInviteToken, inviteUrl } from "@/lib/team/invites";

export interface JobOptions extends DeliverOptions { baseUrl?: string; db?: Db }
export interface JobSummary { candidates: number; outcomes: Record<DeliverOutcome, number> }

const DAY = 86_400_000;
const zero = (): Record<DeliverOutcome, number> => ({ sent: 0, duplicate: 0, skipped_prefs: 0, email_off: 0, failed: 0 });
const iso = (d: Date) => d.toISOString();

function setup(opts: JobOptions) {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const baseUrl = opts.baseUrl ?? appBaseUrl();
  return { db, now, env, baseUrl, links: linksFor(baseUrl), deliverOpts: { env, fetchImpl: opts.fetchImpl, now, db } };
}

// ---------- install nudges ----------

/** Orgs created 1–14 days ago that have no session and no usage day. */
export async function orgsWithNothingSynced(db: Db, now: Date): Promise<{ id: string; name: string; kind: "personal" | "company"; createdAt: string }[]> {
  const rows = await db
    .select({ id: schema.orgs.id, name: schema.orgs.name, kind: schema.orgs.kind, createdAt: schema.orgs.createdAt })
    .from(schema.orgs)
    .where(and(
      lte(schema.orgs.createdAt, iso(new Date(now.getTime() - DAY))),
      gte(schema.orgs.createdAt, iso(new Date(now.getTime() - 14 * DAY))),
      sql`not exists (select 1 from ${schema.sessions} s where s.org_id = ${schema.orgs.id})`,
      sql`not exists (select 1 from ${schema.usageDays} u where u.org_id = ${schema.orgs.id})`,
    ));
  return rows;
}

export async function runInstallNudges(opts: JobOptions = {}): Promise<JobSummary> {
  const { db, now, env, baseUrl, links, deliverOpts } = setup(opts);
  const outcomes = zero();
  let candidates = 0;
  for (const org of await orgsWithNothingSynced(db, now)) {
    for (const p of await orgAdmins(org.id, db)) {
      // A personal workspace whose owner already belongs to a company org is not the place they sync to.
      if (org.kind === "personal") {
        const company = await db
          .select({ id: schema.memberships.orgId })
          .from(schema.memberships)
          .innerJoin(schema.orgs, eq(schema.orgs.id, schema.memberships.orgId))
          .where(and(eq(schema.memberships.userId, p.userId), eq(schema.orgs.kind, "company")))
          .limit(1);
        if (company.length) continue;
      }
      const ageDays = (now.getTime() - new Date(isoTimestamp(p.joinedAt)).getTime()) / DAY;
      const day: 1 | 3 | null = ageDays >= 3 ? 3 : ageDays >= 1 ? 1 : null;
      if (!day) continue;
      candidates++;
      const footer = { preferencesUrl: preferencesUrl(baseUrl, p.userId, env), unsubscribeUrl: unsubscribeUrl(baseUrl, p.userId, "nudges", env) };
      const doc = installNudgeEmail({ to: p.email, name: p.name, org: { name: org.name, kind: org.kind }, day, links, footer });
      const r = await deliver({ doc, dedupeKey: `${doc.kind}:${org.id}:${p.userId}`, orgId: org.id, userId: p.userId }, deliverOpts);
      outcomes[r.outcome]++;
    }
  }
  return { candidates, outcomes };
}

// ---------- agent went quiet ----------

export const QUIET_AFTER_DAYS = 7;
export const QUIET_WINDOW_DAYS = 14;
/** Sessions in the 30 days before the last one, for "quiet" to mean something. */
export const QUIET_MIN_SESSIONS = 5;

export async function quietPeople(db: Db, now: Date): Promise<{ orgId: string; email: string; lastAt: string; before: number; harnesses: string[] }[]> {
  const rows = await db
    .select({ orgId: schema.sessions.orgId, email: schema.sessions.userEmail, lastAt: sql<string>`max(${schema.sessions.startedAt})` })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.automated, false), sql`${schema.sessions.userEmail} is not null`))
    .groupBy(schema.sessions.orgId, schema.sessions.userEmail)
    .having(and(
      lte(sql`max(${schema.sessions.startedAt})`, iso(new Date(now.getTime() - QUIET_AFTER_DAYS * DAY))),
      gte(sql`max(${schema.sessions.startedAt})`, iso(new Date(now.getTime() - QUIET_WINDOW_DAYS * DAY))),
    ));
  const out: { orgId: string; email: string; lastAt: string; before: number; harnesses: string[] }[] = [];
  for (const r of rows) {
    if (!r.email) continue;
    const last = new Date(isoTimestamp(r.lastAt));
    const prior = await db
      .select({ harness: schema.sessions.harness, n: sql<number>`count(*)::int` })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.orgId, r.orgId), eq(schema.sessions.userEmail, r.email), eq(schema.sessions.automated, false), gte(schema.sessions.startedAt, iso(new Date(last.getTime() - 30 * DAY)))))
      .groupBy(schema.sessions.harness)
      .orderBy(desc(sql`count(*)`));
    const before = prior.reduce((a, p) => a + p.n, 0);
    if (before < QUIET_MIN_SESSIONS) continue;
    out.push({ orgId: r.orgId, email: r.email, lastAt: last.toISOString(), before, harnesses: prior.map((p) => p.harness) });
  }
  return out;
}

export async function runAgentQuiet(opts: JobOptions = {}): Promise<JobSummary> {
  const { db, now, env, baseUrl, links, deliverOpts } = setup(opts);
  const outcomes = zero();
  let candidates = 0;
  for (const q of await quietPeople(db, now)) {
    // Only people with an account in that org are written to; a session email with no user is a fleet identity we have no consent to mail.
    const member = await db
      .select({ userId: schema.users.id, email: schema.users.email, name: schema.users.name })
      .from(schema.users)
      .innerJoin(schema.memberships, eq(schema.memberships.userId, schema.users.id))
      .where(and(eq(schema.memberships.orgId, q.orgId), eq(schema.users.email, q.email.toLowerCase())))
      .limit(1);
    const p = member[0];
    if (!p) continue;
    const org = await db.query.orgs.findFirst({ where: eq(schema.orgs.id, q.orgId), columns: { name: true, kind: true } });
    if (!org) continue;
    candidates++;
    const daysQuiet = Math.floor((now.getTime() - new Date(q.lastAt).getTime()) / DAY);
    const footer = { preferencesUrl: preferencesUrl(baseUrl, p.userId, env), unsubscribeUrl: unsubscribeUrl(baseUrl, p.userId, "nudges", env) };
    const doc = agentQuietEmail({ to: p.email, name: p.name, org: { name: org.name, kind: org.kind }, lastSessionAt: q.lastAt, daysQuiet, tools: q.harnesses.map(harnessName), sessionsBefore: q.before, links, footer });
    const r = await deliver({ doc, dedupeKey: `${doc.kind}:${q.orgId}:${hashAddress(q.email)}:${q.lastAt.slice(0, 10)}`, orgId: q.orgId, userId: p.userId }, deliverOpts);
    outcomes[r.outcome]++;
  }
  return { candidates, outcomes };
}

// ---------- invitation expiring ----------

/**
 * Pending invitations with one to two days left. The reminder needs a working link and only the
 * token's hash is stored, so the row gets a fresh token (same id, role, expiry); the email says
 * it replaces the earlier link.
 */
export async function runInvitationExpiring(opts: JobOptions = {}): Promise<JobSummary> {
  const { db, now, baseUrl, links, deliverOpts } = setup(opts);
  const outcomes = zero();
  const rows = await db.query.invitations.findMany({
    where: and(isNull(schema.invitations.acceptedAt), isNull(schema.invitations.revokedAt), gte(schema.invitations.expiresAt, iso(new Date(now.getTime() + DAY))), lt(schema.invitations.expiresAt, iso(new Date(now.getTime() + 2 * DAY)))),
    with: { org: true, inviter: true },
  });
  // Skip the ones already reminded (a fresh token would break the link in a reminder that went out).
  const keys = rows.map((r) => `team.expiring:${r.id}`);
  const done = keys.length ? new Set((await db.select({ k: schema.emailSends.dedupeKey }).from(schema.emailSends).where(inArray(schema.emailSends.dedupeKey, keys))).map((r) => r.k)) : new Set<string>();
  let candidates = 0;
  for (const inv of rows) {
    if (done.has(`team.expiring:${inv.id}`)) { outcomes.duplicate++; continue; }
    candidates++;
    const { token, hash } = generateInviteToken();
    await db.update(schema.invitations).set({ tokenHash: hash }).where(eq(schema.invitations.id, inv.id));
    const expiresAt = new Date(isoTimestamp(inv.expiresAt)).toISOString();
    const doc = invitationExpiringEmail({ to: inv.email, orgName: inv.org.name, inviterName: inv.inviter?.name ?? null, inviterEmail: inv.inviter?.email ?? "an admin", role: inv.role, url: inviteUrl(baseUrl, token), expiresAt, links });
    const r = await deliver({ doc, dedupeKey: `team.expiring:${inv.id}`, orgId: inv.orgId }, deliverOpts);
    outcomes[r.outcome]++;
  }
  return { candidates, outcomes };
}

export async function runDailyJobs(opts: JobOptions = {}): Promise<{ nudges: JobSummary; quiet: JobSummary; expiring: JobSummary }> {
  const nudges = await runInstallNudges(opts);
  const quiet = await runAgentQuiet(opts);
  const expiring = await runInvitationExpiring(opts);
  console.log("[jobs] daily run", { nudges: nudges.outcomes, quiet: quiet.outcomes, expiring: expiring.outcomes });
  return { nudges, quiet, expiring };
}
