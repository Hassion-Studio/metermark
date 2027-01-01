/**
 * The dashboard's data source when signed in: one org's rows from Postgres, shaped as the same
 * `Dataset` the synthetic demo produces, so every component renders either without knowing.
 * Server-only (imports the DB client).
 */
import { cache } from "react";
import { desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { CANNOT_SEE, coverageFor } from "@/lib/dashboard/coverage";
import type { Correction, Dataset, Person, Role, SeatConfig } from "@/lib/dashboard/types";
import { publishedDimensions } from "@/lib/taxonomy/service";
import { pgToIso, rowToSession, rowToUsageDay } from "./rows";

const ROLES: ReadonlySet<string> = new Set<Role>(["eng", "pm", "design", "data", "growth"]);
const asRole = (r: string | null): Role => (r && ROLES.has(r) ? (r as Role) : "eng");
const maxIso = (xs: (string | null)[]): string | null => xs.reduce<string | null>((m, x) => (x && (!m || x > m) ? x : m), null);

export async function loadDataset(orgId: string): Promise<Dataset> {
  const db = getDb();
  const [orgRows, peopleRows, sessionRows, usageRows, seatRows, correctionRows, taxonomy] = await Promise.all([
    db.select().from(schema.orgs).where(eq(schema.orgs.id, orgId)),
    db.select().from(schema.people).where(eq(schema.people.orgId, orgId)),
    db.select().from(schema.sessions).where(eq(schema.sessions.orgId, orgId)).orderBy(desc(schema.sessions.startedAt)),
    db.select().from(schema.usageDays).where(eq(schema.usageDays.orgId, orgId)),
    db.select().from(schema.seatPlans).where(eq(schema.seatPlans.orgId, orgId)),
    db.select().from(schema.corrections).where(eq(schema.corrections.orgId, orgId)).orderBy(desc(schema.corrections.createdAt)).limit(500),
    publishedDimensions(orgId),
  ]);
  const org = orgRows[0];
  if (!org) throw new Error(`org ${orgId} not found`);

  const people: Person[] = peopleRows.map((p) => ({ email: p.email, name: p.name, team: p.team ?? "—", role: asRole(p.role) }));
  const sessions = sessionRows.map(rowToSession);
  const usageDays = usageRows.map(rowToUsageDay);
  const seats: SeatConfig | null = seatRows.length
    ? { source: "seat_plans", plans: seatRows.map((s) => ({ harness: s.harness, plan: s.plan, per_seat_month: s.perSeatMonth, seats: s.seats })) }
    : null;
  const corrections: Correction[] = correctionRows.map((c) => ({
    id: c.id, session_id: c.sessionId, field: c.field as Correction["field"], old_value: c.oldValue, new_value: c.newValue, note: c.note, created_at: pgToIso(c.createdAt)!,
  }));

  // coverage: which taps wrote rows; org-tier rows the seed derived rather than polled carry a fixture flag
  const sources = [...sessions.map((s) => s.source), ...usageDays.map((u) => u.source)];
  const fixture = usageDays.filter((u) => u.custom["mm.fixture"] === true).map((u) => u.source);
  const coverage = coverageFor({ sources, fixture });

  const latest = sessions.filter((s) => s.classified_at).sort((a, b) => (a.classified_at! < b.classified_at! ? 1 : -1))[0];
  const tools = [...new Set([...sessions.map((s) => s.harness), ...usageDays.map((u) => u.harness)])];
  // Everyone the org knows about: the directory plus anyone a session or usage day names, the same
  // union the People page shows (lib/dashboard/person.ts allPeople). Self-serve orgs have no
  // directory rows, so counting only those said "0 people" beside a ledger with sessions in it.
  const known = new Set<string>();
  for (const p of people) known.add(p.email.toLowerCase());
  for (const s of sessions) if (s.user_email) known.add(s.user_email.toLowerCase());
  for (const u of usageDays) if (u.user_email) known.add(u.user_email.toLowerCase());

  return {
    org: { name: org.name, people: known.size, tools },
    people, sessions, usageDays, seats, corrections, coverage,
    cannotSee: CANNOT_SEE,
    classifier: { model: latest?.classifier_model ?? "—", last_classified_at: latest?.classified_at ?? null },
    taxonomy,
    last_import: maxIso([...sessions.map((s) => s.imported_at), ...usageDays.map((u) => u.imported_at)]),
    generated_at: new Date().toISOString(),
    demo: false,
  };
}

/** Per-request memoised: the layout and the page can both call it for the same org without a second round of queries. */
export const loadDatasetCached = cache(loadDataset);
