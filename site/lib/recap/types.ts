/** What a weekly recap says, computed once per org (lib/recap/compute.ts) and rendered per person (lib/email/templates/recap.ts). */
import type { Practice } from "@metermark/core/schema";
import type { Plan, Quota } from "@metermark/core/wire";

export interface RecapWeek {
  /** Inclusive UTC day bounds. */
  from: Date;
  to: Date;
  /** `2026-W37`, the dedupe key's week part. */
  key: string;
  /** `Sep 8–14`. */
  label: string;
}

export interface WorkSlice { label: string; name: string; sessions: number; cost: number; share: number; prevSessions: number }
export interface ToolSlice { harness: string; name: string; sessions: number; cost: number }
export interface HabitRow { key: keyof Practice; you: number | null; top: number | null }

export interface RecapTotals {
  sessions: number; prevSessions: number;
  people: number; prevPeople: number;
  cost: number; prevCost: number;
  outcomes: number; prevOutcomes: number;
  costPerOutcome: number | null; prevCostPerOutcome: number | null;
  activeMs: number; prevActiveMs: number;
  turns: number;
  daysActive: number;
}

export interface SessionNote { label: string | null; intent: string | null; cost: number; outcomes: number; turns: number; startedAt: string; harness: string }

export interface PersonalRecap {
  week: RecapWeek;
  person: { email: string; name: string | null };
  org: { name: string; kind: "personal" | "company" };
  totals: RecapTotals;
  work: WorkSlice[];
  tools: ToolSlice[];
  /** Habits against the top quartile of the person's biggest cohort; `top` is null when the cohort is too small to compare. */
  habits: { rows: HabitRow[]; scored: number; cohortIntent: string | null; cohortName: string | null; compared: boolean } | null;
  /** The habit to work on: the widest gap to the top quartile, else the lowest own score. */
  focus: { key: keyof Practice; you: number; top: number | null } | null;
  /** The most efficient session (most outcomes per dollar), if any produced an outcome. */
  best: SessionNote | null;
  /** The costliest session with no outcome, when it cost enough to mention. */
  slip: SessionNote | null;
  cache: { hitRatio: number | null; savedUsd: number };
}

export interface LearnFrom { email: string; name: string; outcomesPer100: number; sessions: number; standout: keyof Practice | null; standoutScore: number | null }

export interface OrgRecap {
  week: RecapWeek;
  org: { name: string; plan: Plan; kind: "personal" | "company" };
  totals: RecapTotals;
  work: WorkSlice[];
  tools: ToolSlice[];
  /** The largest cohort (by intent) with enough sessions to compare the top quartile against the rest. */
  cohort: { intent: string; name: string; n: number; costRatio: number | null; turnsRatio: number | null; biggestGap: keyof Practice | null; gap: number | null; top: Record<string, number> | null; rest: Record<string, number> | null } | null;
  /** People the rest of the org could learn from this week, by outcomes per $100; empty unless the cohort is big enough. */
  learnFrom: LearnFrom[];
  quiet: { email: string; name: string }[];
  newPeople: { email: string; name: string }[];
  coverage: { syncing: number; known: number };
  unlabeled: number;
  quota: Quota | null;
}
