/**
 * Team: the invitation, "they accepted" back to the inviter, and "your invitation expires soon"
 * to the invitee.
 */
import type { Role } from "@metermark/core/wire";
import { dayLong, displayName } from "../format";
import { renderEmail, type EmailDoc } from "../layout";
import { linksFor, type Links } from "../links";

const ROLE_COPY: Record<Role, string> = {
  owner: "as an owner",
  admin: "as an admin — you will see everyone's ledger and can invite people",
  member: "as a member — you will see the team's aggregates and your own ledger",
};

export interface InvitationEmailInput {
  to: string;
  orgName: string;
  inviterName: string | null;
  inviterEmail: string;
  role: Role;
  url: string;
  expiresDays: number;
  links?: Links;
}

export function invitationDoc(i: InvitationEmailInput): EmailDoc {
  const inviter = i.inviterName?.trim() || i.inviterEmail;
  const links = i.links ?? linksFor(new URL(i.url).origin);
  const subject = `${inviter} invited you to ${i.orgName} on Metermark`;
  return {
    kind: "team.invitation",
    category: "transactional",
    to: i.to,
    subject,
    preheader: `Accept to join ${i.orgName} ${ROLE_COPY[i.role].split(" — ")[0]}. The link expires in ${i.expiresDays} days.`,
    eyebrow: "Invitation",
    heading: `${inviter} invited you to ${i.orgName} on Metermark`,
    lead: [`You are joining ${ROLE_COPY[i.role]}. Metermark shows what your team's AI tools return, by kind of work — labels and counts only, never a prompt.`],
    blocks: [
      { type: "button", label: "Accept invitation", href: i.url },
      { type: "p", small: true, muted: true, parts: ["Join with ", { text: i.to, bold: true }, ` — the invitation is tied to that address. It expires in ${i.expiresDays} days. If you were not expecting it, you can ignore this email.`] },
      { type: "section", title: "After you accept" },
      { type: "steps", items: [
        { title: "Install the agent on your laptop", parts: ["One command, no admin rights: ", { text: links.install, mono: true }] },
        { title: "Keep working", parts: ["It syncs every 15 minutes on its own. Your sessions appear in the team ledger as labels and numbers."] },
      ] },
    ],
    footer: { reason: `${inviter} (${i.inviterEmail}) sent this invitation from ${i.orgName}.` },
    replyTo: i.inviterEmail,
  };
}

/** The message the invite route sends; the shape lib/team/email.ts has always exported. */
export function invitationEmail(i: InvitationEmailInput) {
  return renderEmail(invitationDoc(i));
}

export interface InvitationAcceptedInput { to: string; inviterName: string | null; orgName: string; joined: { email: string; name: string | null; role: Role }; links: Links }

export function invitationAcceptedEmail(i: InvitationAcceptedInput): EmailDoc {
  const who = displayName(i.joined.name, i.joined.email);
  return {
    kind: "team.accepted",
    category: "transactional",
    to: i.to,
    subject: `${who} joined ${i.orgName}`,
    preheader: `${who} accepted your invitation ${ROLE_COPY[i.joined.role].split(" — ")[0]}.`,
    eyebrow: "Team",
    heading: `${who} accepted your invitation.`,
    lead: [`${who} is now in ${i.orgName} ${ROLE_COPY[i.joined.role].split(" — ")[0]}. Their sessions show up in the ledger once the agent is on their machine; we sent them the one command.`],
    blocks: [
      { type: "kv", rows: [
        { k: "Joined", v: [dayLong(new Date())] },
        { k: "Role", v: [i.joined.role] },
      ] },
      { type: "button", label: "Open the team page", href: i.links.team, secondary: { label: "Their ledger", href: i.links.person(i.joined.email) } },
    ],
    footer: { reason: `You invited ${i.joined.email} to ${i.orgName} on Metermark.` },
  };
}

export interface InvitationExpiringInput { to: string; orgName: string; inviterName: string | null; inviterEmail: string; role: Role; url: string; expiresAt: string; links: Links }

export function invitationExpiringEmail(i: InvitationExpiringInput): EmailDoc {
  const inviter = i.inviterName?.trim() || i.inviterEmail;
  return {
    kind: "team.expiring",
    category: "transactional",
    to: i.to,
    subject: `Your invitation to ${i.orgName} expires ${dayLong(new Date(i.expiresAt))}`,
    preheader: `${inviter} invited you to ${i.orgName} on Metermark. The link stops working on ${dayLong(new Date(i.expiresAt))}.`,
    eyebrow: "Invitation",
    heading: `Your invitation to ${i.orgName} expires soon.`,
    lead: [`${inviter} invited you to join ${i.orgName} on Metermark ${ROLE_COPY[i.role].split(" — ")[0]}. The link stops working on ${dayLong(new Date(i.expiresAt))}; after that ${inviter} would need to send a new one.`],
    blocks: [
      { type: "button", label: "Accept invitation", href: i.url },
      { type: "p", small: true, muted: true, parts: ["Join with ", { text: i.to, bold: true }, " — the invitation is tied to that address. If you do not want to join, ignore this and it lapses on its own."] },
    ],
    footer: { reason: `${inviter} (${i.inviterEmail}) invited you to ${i.orgName}. This is the only reminder.` },
    replyTo: i.inviterEmail,
  };
}
