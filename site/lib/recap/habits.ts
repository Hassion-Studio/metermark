/**
 * The practice rubric in words. One entry per habit the classifier scores (packages/core Practice),
 * with the name an email shows, what it means, and the one concrete thing to try when it is the
 * habit with the widest gap. `iterated_blind` is the inverse habit: lower is better.
 */
import type { Practice } from "@metermark/core/schema";

export interface HabitCopy {
  key: keyof Practice;
  name: string;
  description: string;
  /** Second-person advice, one or two sentences, that fits under "One thing to try this week". */
  tip: string;
  inverse?: boolean;
}

export const HABITS: HabitCopy[] = [
  {
    key: "specified_upfront",
    name: "Specified up front",
    description: "Stated the goal, the constraints, and what done looks like before asking for work.",
    tip: "Before the first prompt of a task, write three lines: what you want, what must not change, and how you will know it worked. Sessions that start this way finish in fewer turns.",
  },
  {
    key: "scoped_small",
    name: "Scoped small",
    description: "Asked for bounded steps instead of one giant request.",
    tip: "Split the next big ask into the first step only, check it, then ask for the next. Small scopes cost less per commit and are easier to verify.",
  },
  {
    key: "used_tests",
    name: "Used tests",
    description: "Asked for or ran tests and checks as part of the work.",
    tip: "End the next request with \"and run the tests\" or \"write a failing test first\". Sessions with a check in the loop ship more per dollar.",
  },
  {
    key: "verified_result",
    name: "Verified the result",
    description: "Checked the outcome — ran it, read the diff, asked for proof — instead of accepting it.",
    tip: "Ask for the diff or the command output before saying \"looks good\". Reading the result once beats a second session to fix it.",
  },
  {
    key: "iterated_blind",
    name: "Iterated blind",
    description: "Kept re-prompting the same ask without new information — a sign of flailing.",
    tip: "When a second try is coming, add one new fact: the error text, the file, the constraint you forgot. A retry with nothing new rarely lands.",
    inverse: true,
  },
];

export const HABIT_BY_KEY: Record<keyof Practice, HabitCopy> = Object.fromEntries(HABITS.map((h) => [h.key, h])) as Record<keyof Practice, HabitCopy>;

export const habitName = (key: string): string => HABIT_BY_KEY[key as keyof Practice]?.name ?? key;
