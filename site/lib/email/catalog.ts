/**
 * Every email the product sends, in one list: the kind, who gets it, what fires it, and a sample
 * rendering. The preview gallery (/dev/emails), the template tests, and `bun run emails` all read
 * this, so an email that is not here does not exist. `bun run emails list --md`
 * prints it as a table.
 */
import type { EmailCategory, EmailDoc } from "./layout";
import * as F from "./fixtures";
import { accountDeletedEmail, keyCreatedEmail } from "./templates/account";
import { agentQuietEmail, firstSyncEmail, installNudgeEmail, welcomeEmail } from "./templates/onboarding";
import { quotaApproachingEmail, quotaExceededEmail } from "./templates/quota";
import { orgRecapEmail, personalRecapEmail } from "./templates/recap";
import { invitationAcceptedEmail, invitationDoc, invitationExpiringEmail } from "./templates/team";

export interface CatalogEntry {
  kind: string;
  name: string;
  category: EmailCategory;
  /** Who receives it. */
  to: string;
  /** What fires it, in one line. */
  trigger: string;
  /** The dedupe rule, in one line. */
  once: string;
  sample: () => EmailDoc;
}

const SETUP = { links: F.links, footer: F.footer };

export const CATALOG: CatalogEntry[] = [
  // ---- onboarding
  { kind: "onboarding.welcome", name: "Welcome", category: "transactional", to: "the new person", trigger: "first sign-in creates the user row", once: "per user",
    sample: () => welcomeEmail({ to: "alex@example.com", name: "Alex Rivera", org: { name: "alex@example.com" }, links: F.links }) },
  { kind: "onboarding.welcome.invited", name: "Welcome (invited)", category: "transactional", to: "the new person, in a company org", trigger: "first sign-in through an invitation", once: "per user",
    sample: () => welcomeEmail({ to: "dana.wu@northwind.example", name: "Dana Wu", org: { name: "Northwind" }, links: F.links }) },
  { kind: "onboarding.first_sync", name: "First sync landed", category: "transactional", to: "the person who synced, else the owner", trigger: "the first upload into an org with no rows", once: "per org",
    sample: () => firstSyncEmail({ to: "alex@example.com", name: "Alex Rivera", org: { name: "alex@example.com", kind: "personal" }, sessions: 320, usageDays: 0, tools: ["Claude Code", "Codex", "Cursor"], span: { from: "2026-06-02T14:00:00.000Z", to: "2026-09-14T09:12:00.000Z" }, people: 1, labeled: 20, quotaLimit: 50, links: F.links }) },
  { kind: "onboarding.nudge_1d", name: "Install nudge, day 1", category: "nudges", to: "each owner/admin of an org with no rows", trigger: "daily job: account a day old, nothing synced", once: "per org and person",
    sample: () => installNudgeEmail({ to: "alex@example.com", name: "Alex Rivera", org: { name: "alex@example.com", kind: "personal" }, day: 1, ...SETUP }) },
  { kind: "onboarding.nudge_3d", name: "Install nudge, day 3", category: "nudges", to: "each owner/admin of an org with no rows", trigger: "daily job: account three days old, nothing synced", once: "per org and person",
    sample: () => installNudgeEmail({ to: "alex@example.com", name: "Alex Rivera", org: { name: "Northwind", kind: "company" }, day: 3, ...SETUP }) },
  { kind: "engagement.agent_quiet", name: "Agent went quiet", category: "nudges", to: "the person whose machine stopped syncing", trigger: "daily job: last session 7–13 days ago after activity", once: "per person and last-session day",
    sample: () => agentQuietEmail({ to: "maya.chen@northwind.example", name: "Maya Chen", org: { name: "Northwind" }, lastSessionAt: "2026-09-06T18:40:00.000Z", daysQuiet: 8, tools: ["Claude Code", "Cursor"], sessionsBefore: 41, ...SETUP }) },

  // ---- recap
  { kind: "recap.personal", name: "Weekly recap, personal", category: "recap", to: "every member with sessions that week", trigger: "Monday job over the previous Mon–Sun week", once: "per person and week",
    sample: () => personalRecapEmail({ recap: F.personalRecap, ...SETUP }) },
  { kind: "recap.org", name: "Weekly recap, organization", category: "recap", to: "owners and admins (their own week folded in, so one email)", trigger: "Monday job over the previous Mon–Sun week", once: "per person and week",
    sample: () => orgRecapEmail({ recap: F.orgRecap, to: { email: "maya.chen@northwind.example", name: "Maya Chen", role: "owner" }, own: F.personalRecap, ...SETUP }) },
  { kind: "recap.personal.free", name: "Weekly recap, personal workspace", category: "recap", to: "the owner of a one-person workspace", trigger: "same job; a personal workspace gets the personal edition, with the Free plan's classification meter", once: "per person and week",
    sample: () => personalRecapEmail({ recap: F.personalRecapSolo, quota: { used: 44, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }, ...SETUP }) },

  // ---- quota
  { kind: "quota.approaching", name: "Cap approaching (80%)", category: "transactional", to: "the org owner", trigger: "a classify batch takes the month past 80% of the cap", once: "per org and month",
    sample: () => quotaApproachingEmail({ to: "alex@example.com", orgName: "alex@example.com", orgKind: "personal", quota: { used: 41, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }, links: F.links }) },
  { kind: "quota.exceeded", name: "Cap used up", category: "transactional", to: "the org owner", trigger: "the first 402 quota_exceeded of the month", once: "per org and month",
    sample: () => quotaExceededEmail({ to: "alex@example.com", orgName: "alex@example.com", orgKind: "personal", quota: { used: 50, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }, links: F.links }) },

  // ---- team
  { kind: "team.invitation", name: "Invitation", category: "transactional", to: "the invited address", trigger: "an owner or admin invites someone", once: "per invitation",
    sample: () => invitationDoc({ to: "dana.wu@northwind.example", orgName: "Northwind", inviterName: "Maya Chen", inviterEmail: "maya.chen@northwind.example", role: "member", url: `${F.links.base}/invite/mmi_previewtoken`, expiresDays: 7, links: F.links }) },
  { kind: "team.accepted", name: "Invitation accepted", category: "transactional", to: "the inviter", trigger: "the invitee accepts", once: "per invitation",
    sample: () => invitationAcceptedEmail({ to: "maya.chen@northwind.example", inviterName: "Maya Chen", orgName: "Northwind", joined: { email: "dana.wu@northwind.example", name: "Dana Wu", role: "member" }, links: F.links }) },
  { kind: "team.expiring", name: "Invitation expiring", category: "transactional", to: "the invited address", trigger: "daily job: a pending invitation with 1–2 days left", once: "per invitation",
    sample: () => invitationExpiringEmail({ to: "dana.wu@northwind.example", orgName: "Northwind", inviterName: "Maya Chen", inviterEmail: "maya.chen@northwind.example", role: "member", url: `${F.links.base}/invite/mmi_previewtoken`, expiresAt: "2026-09-16T12:00:00.000Z", links: F.links }) },

  // ---- account
  { kind: "account.key_created", name: "Key created", category: "transactional", to: "owners and admins", trigger: "POST /api/v1/keys", once: "per key and recipient",
    sample: () => keyCreatedEmail({ to: "maya.chen@northwind.example", name: "Maya Chen", orgName: "Northwind", key: { name: "Fleet enrollment (MDM)", prefix: "mm_enroll_7f3a", scope: "ingest", createdAt: "2026-09-14T15:02:00.000Z", createdBy: "tomas.ek@northwind.example" }, links: F.links }) },
  { kind: "account.deleted", name: "Account deleted", category: "transactional", to: "the deleted account's address", trigger: "DELETE /api/v1/me", once: "per account",
    sample: () => accountDeletedEmail({ to: "alex@example.com", name: "Alex Rivera", orgName: "alex@example.com", counts: { sessions: 320, usage_days: 0, api_keys: 2 }, links: F.links }) },

];

export const CATALOG_BY_KIND: Record<string, CatalogEntry> = Object.fromEntries(CATALOG.map((e) => [e.kind, e]));
