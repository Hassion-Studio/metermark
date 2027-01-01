/**
 * The monthly classification cap, when the operator set one (CLASSIFY_MONTHLY_LIMIT): "close to it" at
 * 80% and "used up" at 100%, each once per org per month, to the owner.
 */
import type { Quota } from "@metermark/core/wire";
import { count, dayLong, monthLong, pct } from "../format";
import { renderEmail, type EmailDoc } from "../layout";
import type { Links } from "../links";

/** The month the cap was hit and the day it resets, in words (UTC), from `resets_at` (the first of next month). */
export function quotaPeriodLabels(resetsAt: string): { month: string; resets: string } {
  const r = new Date(resetsAt);
  return { month: monthLong(new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() - 1, 1))), resets: dayLong(r) };
}

export interface QuotaEmailInput { to: string; orgName: string; orgKind?: "personal" | "company"; quota: Quota; links: Links }

/** A personal workspace is named after its owner's email; the email calls it "Your workspace" instead. */
const who = (i: QuotaEmailInput) => (i.orgKind === "personal" ? "Your workspace" : i.orgName);
const reason = (i: QuotaEmailInput) => (i.orgKind === "personal" ? `You have a Metermark account with ${i.to}.` : `You own ${i.orgName} on Metermark.`);
const RAISE = ["The cap is ", { text: "CLASSIFY_MONTHLY_LIMIT", mono: true }, " on the server; whoever runs it can raise it or remove it."];

export function quotaApproachingEmail(i: QuotaEmailInput): EmailDoc {
  const limit = i.quota.limit ?? i.quota.used;
  const share = limit ? i.quota.used / limit : 0;
  const { month, resets } = quotaPeriodLabels(i.quota.resets_at);
  const left = Math.max(0, limit - i.quota.used);
  return {
    kind: "quota.approaching",
    category: "transactional",
    to: i.to,
    subject: `${who(i)} has used ${pct(share)} of this month's classification cap`,
    preheader: `${count(left)} labeled sessions left in ${month}. Sessions keep syncing either way.`,
    eyebrow: `Classification · ${month}`,
    heading: `${count(left)} labeled sessions left this month`,
    lead: [`${who(i)} has classified ${count(i.quota.used)} of ${count(limit)} sessions for ${month}. When the cap is reached, new sessions keep syncing but arrive unlabeled until it resets on ${resets}.`],
    blocks: [
      { type: "meter", label: "Classification this month", value: `${count(i.quota.used)} of ${count(limit)}`, share, tone: "amber", sub: `Resets ${resets}.` },
      { type: "p", parts: RAISE },
      { type: "button", label: "See this month's usage", href: i.links.settings },
    ],
    footer: { reason: reason(i) },
  };
}

export function quotaExceededEmail(i: QuotaEmailInput): EmailDoc {
  const { month, resets } = quotaPeriodLabels(i.quota.resets_at);
  const cap = i.quota.limit ?? i.quota.used;
  return {
    kind: "quota.exceeded",
    category: "transactional",
    to: i.to,
    subject: `${who(i)}: this month's classification cap is used up`,
    preheader: `Classification pauses until ${resets}. Syncing continues.`,
    eyebrow: `Classification · ${month}`,
    heading: "This month's classification cap is used up",
    lead: [`${who(i)} has classified ${count(cap)} sessions in ${month}, the monthly cap. Classification pauses until ${resets}.`],
    blocks: [
      { type: "meter", label: "Classification this month", value: `${count(cap)} of ${count(cap)}`, share: 1, tone: "red", sub: `Resets ${resets}.` },
      { type: "p", parts: ["Nothing stops syncing: sessions keep landing in your dashboard unlabeled, and the newest ones are labeled first when the cap resets."] },
      { type: "p", parts: RAISE },
      { type: "button", label: "See this month's usage", href: i.links.settings },
    ],
    footer: { reason: reason(i) },
  };
}

/** The message lib/ops/quota-email.ts sends. */
export function quotaExceededNotification(input: QuotaEmailInput) {
  return renderEmail(quotaExceededEmail(input));
}
