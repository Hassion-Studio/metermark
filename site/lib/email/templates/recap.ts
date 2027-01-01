/**
 * The weekly recap, two editions from the same numbers (lib/recap/compute.ts):
 *
 *   personalRecapEmail   "How you used AI this week" — every member with sessions that week
 *   orgRecapEmail        "How <org> used AI this week" — owners and admins; carries the
 *                        recipient's own week as a section so nobody gets two emails
 *
 * Voice: results per dollar and habits. Nobody is ranked by spend, and people are named only
 * where the cohort is big enough (lib/query/benchmarks.ts MIN_N).
 */
import { PRACTICE_KEYS } from "@metermark/core/schema";
import type { Quota } from "@metermark/core/wire";
import { intentName } from "@/lib/dashboard/taxonomy";
import { HABIT_BY_KEY, habitName } from "@/lib/recap/habits";
import type { OrgRecap, PersonalRecap } from "@/lib/recap/types";
import { count, dayShort, delta, firstName, hours, money, pct, plural, times } from "../format";
import type { Block, EmailDoc, Part } from "../layout";
import type { Links } from "../links";
import type { OptionalFooter } from "./onboarding";

const HABIT_ROWS = (you: Record<string, number | null> | null, top: Record<string, number | null> | null) =>
  PRACTICE_KEYS.map((k) => ({ name: HABIT_BY_KEY[k].name, description: HABIT_BY_KEY[k].description, you: you?.[k] ?? null, top: top?.[k] ?? null, inverse: HABIT_BY_KEY[k].inverse }));

function workBars(r: PersonalRecap | OrgRecap, valueOf: (s: PersonalRecap["work"][number]) => string): Block {
  const total = r.work.reduce((a, w) => a + w.sessions, 0) || 1;
  return { type: "bars", rows: r.work.map((w) => ({ label: w.name, value: valueOf(w), share: w.sessions / total })) };
}

function shippedWord(n: number): string {
  return n === 1 ? "1 commit or PR" : `${count(n)} commits and PRs`;
}

/** The person's week in one sentence, for a lead or the org edition's "your own week" section. */
function personalSummary(r: PersonalRecap): string {
  const t = r.totals;
  const parts = [`${plural(t.sessions, "session")} over ${plural(t.daysActive, "day")}`, `${hours(t.activeMs)} of agent time`];
  if (t.outcomes) parts.push(`${shippedWord(t.outcomes)} shipped`);
  const change = delta(t.sessions, t.prevSessions);
  return `${parts.join(", ")}.${change && change.text !== "new" ? ` ${change.text.replace("vs", "in sessions vs")}.` : ""}`;
}

function personalBlocks(r: PersonalRecap, links: Links, opts: { heading?: string } = {}): Block[] {
  const t = r.totals;
  const blocks: Block[] = [];
  if (opts.heading) blocks.push({ type: "section", title: opts.heading, aside: r.week.label });
  const stats: Extract<Block, { type: "stats" }>["items"] = [
    { value: count(t.sessions), label: "sessions", delta: delta(t.sessions, t.prevSessions) },
    t.outcomes > 0 || t.prevOutcomes > 0
      ? { value: count(t.outcomes), label: "commits and PRs", delta: delta(t.outcomes, t.prevOutcomes) }
      : { value: hours(t.activeMs), label: "agent time", delta: delta(t.activeMs, t.prevActiveMs) },
    t.costPerOutcome != null
      ? { value: money(t.costPerOutcome), label: "per commit or PR", delta: delta(t.costPerOutcome, t.prevCostPerOutcome ?? 0, { invert: true }) }
      : { value: money(t.cost), label: "list-price cost", delta: delta(t.cost, t.prevCost, { invert: true }) },
  ];
  blocks.push({ type: "stats", items: stats });

  if (r.work.length) {
    blocks.push({ type: "section", title: "Your work by kind" });
    blocks.push(workBars(r, (w) => `${plural(w.sessions, "session")} · ${money(w.cost)}`));
  }

  if (r.habits) {
    const compared = r.habits.compared;
    blocks.push({ type: "section", title: "Your habits", aside: `${plural(r.habits.scored, "scored session")}` });
    const solo = r.org.kind === "personal";
    blocks.push({
      type: "p", small: true, muted: true,
      parts: compared
        ? [solo
          ? `Against your own best quartile of ${r.habits.cohortName} sessions this week, ranked on results per dollar: the habits you have when it goes well.`
          : `Against the top quartile of ${r.habits.cohortName} sessions across your organization this week, ranked on results per dollar.`]
        : [solo
          ? "Scored from your own sessions. With eight or more sessions of one kind in a week, this compares the week against your own best quartile."
          : "Scored from your own sessions. Once your organization has enough sessions of the same kind, this compares you with its top quartile."],
    });
    blocks.push({ type: "habits", legend: { you: "You", top: `${solo ? "Your best quartile" : "Top quartile"} · ${r.habits.cohortName ?? "your cohort"}` }, rows: HABIT_ROWS(Object.fromEntries(r.habits.rows.map((h) => [h.key, h.you])), compared ? Object.fromEntries(r.habits.rows.map((h) => [h.key, h.top])) : null) });
  }

  if (r.focus) {
    const h = HABIT_BY_KEY[r.focus.key];
    const best = r.org.kind === "personal" ? "your best sessions scored" : "the top quartile scored";
    const gap = r.focus.top != null ? ` You scored ${pct(r.focus.you)} on it this week; ${best} ${pct(r.focus.top)}.` : ` You scored ${pct(r.focus.you)} on it this week.`;
    blocks.push({ type: "callout", title: "One thing to try this week", parts: [{ text: `${h.name}.`, bold: true }, ` ${h.tip}${gap}`] });
  }

  if (r.best || r.slip) {
    blocks.push({ type: "section", title: "Worth a look" });
    const rows: Extract<Block, { type: "sessions" }>["rows"] = [];
    if (r.best) rows.push({ label: r.best.label ?? "Your most efficient session", meta: `${dayShort(new Date(r.best.startedAt))} · ${r.best.intent ? intentName(r.best.intent) : "unlabeled"} · ${plural(r.best.turns, "turn")}`, value: `${shippedWord(r.best.outcomes)} for ${money(r.best.cost)}` });
    if (r.slip) rows.push({ label: r.slip.label ?? "A session that did not land", meta: `${dayShort(new Date(r.slip.startedAt))} · ${r.slip.intent ? intentName(r.slip.intent) : "unlabeled"} · ${plural(r.slip.turns, "turn")}`, value: `${money(r.slip.cost)}, nothing shipped` });
    blocks.push({ type: "sessions", rows });
  }

  if (r.tools.length > 1) {
    blocks.push({ type: "section", title: "Tools" });
    blocks.push({ type: "kv", rows: r.tools.map((tl) => ({ k: tl.name, v: [`${plural(tl.sessions, "session")} · ${money(tl.cost)}`] })) });
  }

  return blocks;
}

// ---------- personal ----------

export interface PersonalRecapInput {
  recap: PersonalRecap;
  links: Links;
  footer: OptionalFooter;
  /** A capped workspace's classification this month; shown as a meter. */
  quota?: Quota | null;
}

function quotaBlocks(quota: Quota | null | undefined): Block[] {
  if (!quota || quota.limit == null || quota.limit <= 0) return [];
  const share = quota.used / quota.limit;
  return [{
    type: "meter", label: "Classification this month", value: `${count(quota.used)} of ${count(quota.limit)}`, share,
    tone: share >= 1 ? "red" : share >= 0.8 ? "amber" : "indigo",
    sub: share >= 1 ? "The cap is used up: new sessions sync unlabeled until it resets, so next week's habits run on less." : share >= 0.8 ? "Close to the monthly cap. Past it, new sessions sync without labels or habit scores." : "Labels are what make work by kind and habit scores possible.",
  }];
}

export function personalRecapEmail(i: PersonalRecapInput): EmailDoc {
  const r = i.recap;
  const first = firstName(r.person.name, r.person.email);
  const t = r.totals;
  const subject = t.outcomes
    ? `Your week with AI: ${plural(t.sessions, "session")}, ${shippedWord(t.outcomes)}`
    : `Your week with AI: ${plural(t.sessions, "session")} across ${plural(r.tools.length, "tool")}`;
  return {
    kind: "recap.personal",
    category: "recap",
    to: r.person.email,
    subject,
    preheader: personalSummary(r),
    eyebrow: `Weekly recap · ${r.week.label}`,
    heading: `How you used AI this week, ${first}`,
    lead: [personalSummary(r)],
    blocks: [
      ...personalBlocks(r, i.links),
      ...quotaBlocks(i.quota),
      { type: "button", label: r.org.kind === "personal" ? "Open your dashboard" : "Open your ledger", href: r.org.kind === "personal" ? i.links.dashboard : i.links.person(r.person.email), secondary: r.org.kind === "personal" ? { label: "Your sessions", href: i.links.person(r.person.email) } : { label: "The dashboard", href: i.links.dashboard } },
    ],
    footer: { reason: r.org.kind === "personal" ? "You get this every Monday because you have a Metermark account." : `You get this every Monday because you have a Metermark account in ${r.org.name}.`, preferencesUrl: i.footer.preferencesUrl, unsubscribeUrl: i.footer.unsubscribeUrl, unsubscribeLabel: "Unsubscribe from recaps" },
  };
}

// ---------- org ----------

export interface OrgRecapInput {
  recap: OrgRecap;
  to: { email: string; name: string | null; role: "owner" | "admin" };
  /** The recipient's own week, when they had sessions; rendered as a section so they get one email, not two. */
  own: PersonalRecap | null;
  links: Links;
  footer: OptionalFooter;
}

export function orgRecapEmail(i: OrgRecapInput): EmailDoc {
  const r = i.recap;
  const t = r.totals;
  const first = firstName(i.to.name, i.to.email);
  const subject = t.outcomes
    ? `${r.org.name} this week: ${shippedWord(t.outcomes)} for ${money(t.cost)}`
    : `${r.org.name} this week: ${plural(t.sessions, "session")}, ${plural(t.people, "person", "people")}`;
  const summary = [
    `${plural(t.people, "person", "people")} ran ${plural(t.sessions, "session")}`,
    t.outcomes ? `and shipped ${shippedWord(t.outcomes)}` : "",
    `for ${money(t.cost)} at list price`,
  ].filter(Boolean).join(" ");
  const cpoDelta = t.costPerOutcome != null && t.prevCostPerOutcome != null ? delta(t.costPerOutcome, t.prevCostPerOutcome, { invert: true }) : undefined;

  const blocks: Block[] = [
    { type: "stats", items: [
      { value: count(t.sessions), label: "sessions", delta: delta(t.sessions, t.prevSessions) },
      { value: count(t.people), label: "people active", delta: delta(t.people, t.prevPeople) },
      t.costPerOutcome != null
        ? { value: money(t.costPerOutcome), label: "per commit or PR", delta: cpoDelta }
        : { value: money(t.cost), label: "list-price cost", delta: delta(t.cost, t.prevCost, { invert: true }) },
    ] },
  ];

  if (r.work.length) {
    blocks.push({ type: "section", title: "Work by kind", aside: r.unlabeled ? `${count(r.unlabeled)} unlabeled` : undefined });
    blocks.push(workBars(r, (w) => `${money(w.cost)} · ${plural(w.sessions, "session")}`));
  }

  if (r.cohort) {
    const c = r.cohort;
    const parts: Part[] = [`In ${plural(c.n, `${c.name} session`)}, the top quartile `];
    if (c.costRatio != null && c.costRatio > 1) parts.push({ text: `paid ${times(c.costRatio)} less per commit or PR`, bold: true }, " than the rest");
    else parts.push({ text: "shipped more per dollar", bold: true }, " than the rest");
    if (c.turnsRatio != null && c.turnsRatio > 1) parts.push(` and needed ${times(c.turnsRatio)} fewer turns per result`);
    parts.push(".");
    if (c.biggestGap && c.top && c.rest) {
      const name = habitName(c.biggestGap);
      parts.push(` The habit that separates them most: `, { text: name.toLowerCase(), bold: true }, ` (${pct(c.top[c.biggestGap] ?? 0)} vs ${pct(c.rest[c.biggestGap] ?? 0)}).`);
    }
    blocks.push({ type: "section", title: "The best vs the rest", aside: c.name });
    blocks.push({ type: "p", parts });
    if (c.top && c.rest) blocks.push({ type: "habits", legend: { you: "Rest of the org", top: "Top quartile" }, rows: HABIT_ROWS(c.rest, c.top) });
    if (c.biggestGap) {
      const h = HABIT_BY_KEY[c.biggestGap];
      blocks.push({ type: "callout", title: "Worth teaching this week", parts: [{ text: `${h.name}.`, bold: true }, ` ${h.tip}`] });
    }
  }

  if (r.learnFrom.length) {
    blocks.push({ type: "section", title: "Learn from", aside: r.cohort?.name });
    blocks.push({ type: "people", rows: r.learnFrom.map((p) => ({
      name: p.name,
      detail: `${plural(p.sessions, "session")}${p.standout ? ` · stands out on ${habitName(p.standout).toLowerCase()}` : ""}`,
      value: p.outcomesPer100 >= 10 ? p.outcomesPer100.toFixed(0) : p.outcomesPer100.toFixed(1),
      valueLabel: "shipped per $100",
    })) });
  }

  const coverage: Extract<Block, { type: "kv" }>["rows"] = [
    { k: "People syncing", v: [`${count(r.coverage.syncing)} of ${count(r.coverage.known)}`] },
  ];
  if (r.newPeople.length) coverage.push({ k: "New this week", v: [r.newPeople.slice(0, 5).map((p) => p.name).join(", ") + (r.newPeople.length > 5 ? ` and ${r.newPeople.length - 5} more` : "")] });
  if (r.quiet.length) coverage.push({ k: "Went quiet", v: [r.quiet.slice(0, 5).map((p) => p.name).join(", ") + (r.quiet.length > 5 ? ` and ${r.quiet.length - 5} more` : "")] });
  if (r.tools.length) coverage.push({ k: "Tools", v: [r.tools.map((tl) => `${tl.name} ${count(tl.sessions)}`).join(" · ")] });
  blocks.push({ type: "section", title: "Coverage" });
  blocks.push({ type: "kv", rows: coverage });
  if (r.quota && r.quota.limit != null) {
    const share = r.quota.used / r.quota.limit;
    blocks.push({ type: "meter", label: "Classification this month", value: `${count(r.quota.used)} of ${count(r.quota.limit)}`, share, tone: share >= 1 ? "red" : share >= 0.8 ? "amber" : "indigo", sub: share >= 1 ? "The cap is used up; new sessions stay unlabeled until it resets." : share >= 0.8 ? "Close to the monthly cap." : undefined });
  }

  if (i.own && i.own.totals.sessions > 0) {
    blocks.push(...personalBlocks(i.own, i.links, { heading: `Your own week, ${first}` }));
  }

  blocks.push({ type: "button", label: "Open the dashboard", href: i.links.dashboard, secondary: { label: "People", href: i.links.people } });

  return {
    kind: "recap.org",
    category: "recap",
    to: i.to.email,
    subject,
    preheader: `${summary}.`,
    eyebrow: `Weekly recap · ${r.week.label}`,
    heading: `How ${r.org.name} used AI this week`,
    lead: [`${summary}.${r.cohort && r.cohort.costRatio != null && r.cohort.costRatio > 1 ? ` The best ${r.cohort.name.toLowerCase()} sessions cost ${times(r.cohort.costRatio)} less per result than the rest.` : ""}`],
    blocks,
    footer: { reason: `You get this every Monday because you are ${i.to.role === "owner" ? "the owner" : "an admin"} of ${r.org.name} on Metermark.`, preferencesUrl: i.footer.preferencesUrl, unsubscribeUrl: i.footer.unsubscribeUrl, unsubscribeLabel: "Unsubscribe from recaps" },
  };
}
