/**
 * Sample inputs for every email, for the preview gallery, the tests, and `bun run emails send`.
 * Names and numbers are invented; the shapes are the real ones.
 */
import type { OrgRecap, PersonalRecap } from "@/lib/recap/types";
import { linksFor } from "./links";
import type { OptionalFooter } from "./templates/onboarding";

export const FIXTURE_BASE = "https://metermark.example.com";
export const links = linksFor(FIXTURE_BASE);
export const footer: OptionalFooter = {
  preferencesUrl: `${FIXTURE_BASE}/email/preferences?u=00000000-0000-4000-8000-000000000001&t=preview`,
  unsubscribeUrl: `${FIXTURE_BASE}/email/unsubscribe?u=00000000-0000-4000-8000-000000000001&c=recap&t=preview`,
};

export const WEEK = { from: new Date("2026-09-07T00:00:00.000Z"), to: new Date("2026-09-13T23:59:59.999Z"), key: "2026-W37", label: "Sep 7–13" };

export const personalRecap: PersonalRecap = {
  week: WEEK,
  person: { email: "maya.chen@northwind.example", name: "Maya Chen" },
  org: { name: "Northwind", kind: "company" },
  totals: {
    sessions: 23, prevSessions: 19, people: 1, prevPeople: 1,
    cost: 148.2, prevCost: 171.6, outcomes: 14, prevOutcomes: 9,
    costPerOutcome: 10.59, prevCostPerOutcome: 19.07, activeMs: 6.4 * 3_600_000, prevActiveMs: 5.1 * 3_600_000, turns: 212, daysActive: 5,
  },
  work: [
    { label: "build-feature", name: "Build features", sessions: 11, cost: 82.4, share: 0.56, prevSessions: 8 },
    { label: "fix-bug", name: "Fix bugs", sessions: 6, cost: 31.1, share: 0.21, prevSessions: 7 },
    { label: "refactor", name: "Refactor", sessions: 3, cost: 22.7, share: 0.15, prevSessions: 2 },
    { label: "writing-docs", name: "Docs & writing", sessions: 2, cost: 8.3, share: 0.06, prevSessions: 1 },
    { label: "research", name: "Research", sessions: 1, cost: 3.7, share: 0.02, prevSessions: 1 },
  ],
  tools: [
    { harness: "claude-code", name: "Claude Code", sessions: 17, cost: 121.9 },
    { harness: "cursor", name: "Cursor", sessions: 6, cost: 26.3 },
  ],
  habits: {
    rows: [
      { key: "specified_upfront", you: 0.71, top: 0.86 },
      { key: "scoped_small", you: 0.64, top: 0.79 },
      { key: "used_tests", you: 0.48, top: 0.82 },
      { key: "verified_result", you: 0.77, top: 0.84 },
      { key: "iterated_blind", you: 0.18, top: 0.09 },
    ],
    scored: 21, cohortIntent: "build-feature", cohortName: "Build features", compared: true,
  },
  focus: { key: "used_tests", you: 0.48, top: 0.82 },
  best: { label: "Invoice export with retries", intent: "build-feature", cost: 6.8, outcomes: 3, turns: 9, startedAt: "2026-09-10T15:20:00.000Z", harness: "claude-code" },
  slip: { label: "Webhook signature debugging", intent: "fix-bug", cost: 18.4, outcomes: 0, turns: 27, startedAt: "2026-09-11T20:05:00.000Z", harness: "claude-code" },
  cache: { hitRatio: 0.63, savedUsd: 0 },
};

export const orgRecap: OrgRecap = {
  week: WEEK,
  org: { name: "Northwind", plan: "team", kind: "company" },
  totals: {
    sessions: 412, prevSessions: 377, people: 26, prevPeople: 24,
    cost: 3184.5, prevCost: 3402.1, outcomes: 231, prevOutcomes: 188,
    costPerOutcome: 13.79, prevCostPerOutcome: 18.1, activeMs: 96 * 3_600_000, prevActiveMs: 88 * 3_600_000, turns: 3810, daysActive: 7,
  },
  work: [
    { label: "build-feature", name: "Build features", sessions: 171, cost: 1421.3, share: 0.45, prevSessions: 150 },
    { label: "fix-bug", name: "Fix bugs", sessions: 98, cost: 702.8, share: 0.22, prevSessions: 104 },
    { label: "research", name: "Research", sessions: 51, cost: 318.4, share: 0.1, prevSessions: 44 },
    { label: "refactor", name: "Refactor", sessions: 39, cost: 402.6, share: 0.13, prevSessions: 31 },
    { label: "writing-docs", name: "Docs & writing", sessions: 28, cost: 141.9, share: 0.04, prevSessions: 22 },
  ],
  tools: [
    { harness: "claude-code", name: "Claude Code", sessions: 288, cost: 2611.2 },
    { harness: "cursor", name: "Cursor", sessions: 91, cost: 402.5 },
    { harness: "codex", name: "Codex", sessions: 33, cost: 170.8 },
  ],
  cohort: {
    intent: "build-feature", name: "Build features", n: 171, costRatio: 2.3, turnsRatio: 1.7, biggestGap: "used_tests", gap: 0.31,
    top: { specified_upfront: 0.88, scoped_small: 0.81, used_tests: 0.84, verified_result: 0.86, iterated_blind: 0.07 },
    rest: { specified_upfront: 0.66, scoped_small: 0.58, used_tests: 0.53, verified_result: 0.69, iterated_blind: 0.21 },
  },
  learnFrom: [
    { email: "priya.nair@northwind.example", name: "Priya Nair", outcomesPer100: 14.2, sessions: 12, standout: "used_tests", standoutScore: 0.93 },
    { email: "tomas.ek@northwind.example", name: "Tomás Ek", outcomesPer100: 11.8, sessions: 9, standout: "specified_upfront", standoutScore: 0.95 },
    { email: "maya.chen@northwind.example", name: "Maya Chen", outcomesPer100: 9.4, sessions: 11, standout: "scoped_small", standoutScore: 0.88 },
  ],
  quiet: [{ email: "lee.okafor@northwind.example", name: "Lee Okafor" }, { email: "sam.reyes@northwind.example", name: "Sam Reyes" }],
  newPeople: [{ email: "dana.wu@northwind.example", name: "Dana Wu" }],
  coverage: { syncing: 26, known: 31 },
  unlabeled: 14,
  quota: null,
};

/** A one-person Free workspace: the org name is the email, and the habits compare the week with the person's own best quartile. */
export const personalRecapSolo: PersonalRecap = {
  ...personalRecap,
  person: { email: "dana@example.com", name: "Dana Park" },
  org: { name: "dana@example.com", kind: "personal" },
  habits: { ...personalRecap.habits!, cohortName: "Build features", compared: true, rows: [
    { key: "specified_upfront", you: 0.71, top: 0.9 },
    { key: "scoped_small", you: 0.64, top: 0.83 },
    { key: "used_tests", you: 0.48, top: 0.88 },
    { key: "verified_result", you: 0.77, top: 0.8 },
    { key: "iterated_blind", you: 0.18, top: 0.05 },
  ] },
  focus: { key: "used_tests", you: 0.48, top: 0.88 },
  tools: [
    { harness: "claude-code", name: "Claude Code", sessions: 14, cost: 96.4 },
    { harness: "codex", name: "Codex", sessions: 6, cost: 38.1 },
    { harness: "cursor", name: "Cursor", sessions: 3, cost: 13.7 },
  ],
};
