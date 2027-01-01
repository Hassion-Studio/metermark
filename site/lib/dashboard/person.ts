/**
 * One person's slice of an org dataset. Pure functions: the per-person pages hand the org's
 * `Dataset` here, get back a dataset scoped to that person (so every org-level component renders
 * unchanged inside a DashCtx) and a summary that places them in the org (rank, share, profile).
 */
import type { Dataset, Person, SessionRecord } from "./types";
import type { PersonProfile, Stats } from "./stats";

const ROLE_FALLBACK: Person["role"] = "eng";

/** Path segment for a person page. Emails are case-insensitive; the URL carries them lower-cased. */
export function personHref(email: string): string {
  return `/dashboard/people/${encodeURIComponent(email.toLowerCase())}`;
}

function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  return local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || email;
}

/**
 * Everyone the dataset knows about: the configured people first, then anyone who only appears
 * on session or usage rows (a laptop the org has not mapped yet). Deduplicated by email.
 * A dataset shaped for one member (`viewer.scope === "self"`, lib/dashboard/access.ts) knows only
 * that member: the pseudonymous rows of everyone else never become people.
 */
export function allPeople(ds: Dataset): Person[] {
  const seen = new Map<string, Person>();
  for (const p of ds.people) seen.set(p.email.toLowerCase(), p);
  if (ds.viewer?.scope === "self") return [...seen.values()].filter((p) => p.email.toLowerCase() === ds.viewer!.email);
  const add = (email: string | null) => {
    if (!email) return;
    const k = email.toLowerCase();
    if (!seen.has(k)) seen.set(k, { email, name: nameFromEmail(email), team: "—", role: ROLE_FALLBACK });
  };
  for (const s of ds.sessions) add(s.user_email);
  for (const u of ds.usageDays) add(u.user_email);
  return [...seen.values()];
}

/** The person for an email (case-insensitive), or null when nothing in the dataset mentions them. */
export function findPerson(ds: Dataset, email: string): Person | null {
  const k = email.trim().toLowerCase();
  if (!k) return null;
  return allPeople(ds).find((p) => p.email.toLowerCase() === k) ?? null;
}

const belongsTo = (email: string) => (s: { user_email: string | null }) => s.user_email?.toLowerCase() === email;

/**
 * The org dataset narrowed to one person. `org` becomes the person so the receipt and the org
 * card read as theirs; seats keep only the harnesses they use, one seat each, so seat leverage is
 * "their work on their seats".
 */
export function personDataset(ds: Dataset, person: Person): Dataset {
  const email = person.email.toLowerCase();
  const sessions = ds.sessions.filter(belongsTo(email));
  const usageDays = ds.usageDays.filter(belongsTo(email));
  const ids = new Set(sessions.map((s) => s.session_id));
  const tools = [...new Set([...sessions.map((s) => s.harness), ...usageDays.map((u) => u.harness)])];
  const seats = ds.seats
    ? { ...ds.seats, plans: ds.seats.plans.filter((p) => tools.includes(p.harness)).map((p) => ({ ...p, seats: 1 })) }
    : null;
  return {
    ...ds,
    org: { name: person.name, people: 1, tools },
    people: [person],
    sessions,
    usageDays,
    seats,
    corrections: ds.corrections.filter((c) => ids.has(c.session_id)),
  };
}

export interface PersonSummary {
  person: Person;
  /** 1-based rank by spend among people with sessions this period; null when they have none. */
  rank: number | null;
  of: number;
  spend: number;
  share: number;
  sessions: number;
  profile: PersonProfile | null;
  tools: string[];
  firstSeen: string | null;
  lastActive: string | null;
}

/** Where this person sits in the org for the period the org stats were computed on. */
export function personSummary(org: Stats, ds: Dataset, person: Person): PersonSummary {
  const email = person.email.toLowerCase();
  const ranked = org.concentration.ranked;
  const i = ranked.findIndex((r) => r.person.email.toLowerCase() === email);
  const mine = org.sessions.filter(belongsTo(email));
  const all: SessionRecord[] = ds.sessions.filter(belongsTo(email));
  const stamps = all.map((s) => s.started_at).sort();
  const usageDaysLast = ds.usageDays.filter(belongsTo(email)).map((u) => u.day).sort().at(-1) ?? null;
  const lastSession = stamps.at(-1) ?? null;
  const lastActive = [lastSession, usageDaysLast ? `${usageDaysLast}T12:00:00` : null].filter((x): x is string => !!x).sort().at(-1) ?? null;
  return {
    person,
    rank: i >= 0 ? i + 1 : null,
    of: ranked.length,
    spend: i >= 0 ? ranked[i].spend : 0,
    share: i >= 0 ? ranked[i].share : 0,
    sessions: mine.length,
    profile: org.profiles.find((p) => p.person.email.toLowerCase() === email) ?? null,
    tools: [...new Set([...all.map((s) => s.harness), ...ds.usageDays.filter(belongsTo(email)).map((u) => u.harness)])],
    firstSeen: stamps[0] ?? null,
    lastActive,
  };
}

export interface DirectoryRow {
  person: Person;
  spend: number;
  share: number;
  sessions: number;
  topIntent: string | null;
  topModel: string | null;
  outcomePer100: number | null;
  minutesPerPrompt: number | null;
  tools: string[];
  lastActive: string | null;
}

/** One row per person for the directory, sorted by spend in the period (people without sessions last, alphabetically). */
export function directoryRows(org: Stats, ds: Dataset): DirectoryRow[] {
  const rows = allPeople(ds).map((person) => {
    const s = personSummary(org, ds, person);
    return {
      person, spend: s.spend, share: s.share, sessions: s.sessions,
      topIntent: s.profile?.topIntent ?? null, topModel: s.profile?.topModel ?? null,
      outcomePer100: s.profile?.outcomePer100 ?? null, minutesPerPrompt: s.profile ? s.profile.minutesPerPrompt : null,
      tools: s.tools, lastActive: s.lastActive,
    };
  });
  return rows.sort((a, b) => (b.sessions > 0 ? 1 : 0) - (a.sessions > 0 ? 1 : 0) || b.spend - a.spend || a.person.name.localeCompare(b.person.name));
}
