/**
 * Account: the deletion confirmation, and the security notice when a key is minted.
 *
 */
import type { KeyScope } from "@metermark/core/wire";
import { count, dayLong, displayName } from "../format";
import type { EmailDoc } from "../layout";
import type { Links } from "../links";

export interface AccountDeletedInput {
  to: string;
  name: string | null;
  orgName: string;
  counts: { sessions: number; usage_days: number; api_keys: number };
  links: Links;
}

export function accountDeletedEmail(i: AccountDeletedInput): EmailDoc {
  return {
    kind: "account.deleted",
    category: "transactional",
    to: i.to,
    subject: "Your Metermark account has been deleted",
    preheader: "Everything in your workspace is gone. This is the last email you will get.",
    eyebrow: "Account",
    heading: "Your account is deleted.",
    lead: [`As requested, ${i.orgName} and everything in it were removed on ${dayLong(new Date())}. This is the last email Metermark will send you.`],
    blocks: [
      { type: "kv", rows: [
        { k: "Sessions removed", v: [count(i.counts.sessions)] },
        { k: "Usage days removed", v: [count(i.counts.usage_days)] },
        { k: "API keys revoked", v: [count(i.counts.api_keys)] },
      ] },
      { type: "section", title: "On your machine" },
      { type: "p", parts: ["The agent, if you installed it, does not know the account is gone. Remove it with ", { text: "metermark uninstall", mono: true }, " — it deletes the schedule, the binary, and its local store."] },
    ],
    footer: { reason: `Sent to ${i.to} because this account was deleted.` },
  };
}

export interface KeyCreatedInput {
  to: string;
  name: string | null;
  orgName: string;
  key: { name: string; prefix: string; scope: KeyScope; createdAt: string; createdBy: string | null };
  links: Links;
}

export function keyCreatedEmail(i: KeyCreatedInput): EmailDoc {
  const enrollment = i.key.scope === "ingest";
  const what = enrollment ? "enrollment key" : "API key";
  const by = i.key.createdBy ? displayName(null, i.key.createdBy) : "an API request";
  return {
    kind: "account.key_created",
    category: "transactional",
    to: i.to,
    subject: `A new ${what} was created for ${i.orgName}`,
    preheader: `${i.key.name} (${i.key.prefix}…) by ${by}. If this was not expected, revoke it in Settings.`,
    eyebrow: "Security",
    heading: `New ${what}: ${i.key.name}`,
    lead: [enrollment
      ? `An enrollment key can enrol any machine into ${i.orgName} and upload sessions in the organization's name. This one was created by ${by}.`
      : `An API key can read the organization's ledger and upload sessions with its creator's role. This one was created by ${by}.`],
    blocks: [
      { type: "kv", rows: [
        { k: "Name", v: [i.key.name] },
        { k: "Prefix", v: [{ text: `${i.key.prefix}…`, mono: true }] },
        { k: "Scope", v: [enrollment ? "ingest — upload and classify only" : "full — read and write with the creator's role"] },
        { k: "Created", v: [dayLong(new Date(i.key.createdAt))] },
        { k: "By", v: [by] },
      ] },
      { type: "callout", tone: "amber", title: "Not expected?", parts: ["Revoke it now from Settings → keys. Revocation is immediate; anything still using the key gets 401 on its next request."] },
      { type: "button", label: "Review keys", href: i.links.settings },
    ],
    footer: { reason: `You are an owner or admin of ${i.orgName} on Metermark; every new key is announced to owners and admins.` },
  };
}
