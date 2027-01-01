/**
 * Per-person slicing of a dataset (site/lib/dashboard/person.ts): pure functions over the
 * synthetic demo org, so no database is needed.
 */
import { describe, expect, test } from "bun:test";
import { generateDemo } from "../lib/dashboard/demo-data";
import { allPeople, directoryRows, findPerson, personDataset, personHref, personSummary } from "../lib/dashboard/person";
import { computeStats, makePeriod } from "../lib/dashboard/stats";

const NOW = new Date("2026-09-08T12:00:00Z");
const ds = generateDemo(NOW);
const period = makePeriod("30d", new Date(ds.generated_at));
const org = computeStats(ds, period);

describe("personHref", () => {
  test("encodes the email and lower-cases it", () => {
    expect(personHref("Ada.Lovelace@Northwind.example")).toBe("/dashboard/people/ada.lovelace%40northwind.example");
  });
});

describe("findPerson / allPeople", () => {
  test("finds configured people case-insensitively", () => {
    const p = ds.people[0];
    expect(findPerson(ds, p.email.toUpperCase())?.email).toBe(p.email);
    expect(findPerson(ds, "nobody@nowhere.example")).toBeNull();
    expect(findPerson(ds, "   ")).toBeNull();
  });

  test("lists people who only appear on session rows, named from their email", () => {
    const extra = { ...ds, sessions: [{ ...ds.sessions[0], session_id: "x-1", user_email: "sam.ortiz@northwind.example" }, ...ds.sessions] };
    const people = allPeople(extra);
    const sam = people.find((p) => p.email === "sam.ortiz@northwind.example");
    expect(sam).toBeDefined();
    expect(sam?.name).toBe("Sam Ortiz");
    expect(sam?.team).toBe("—");
    expect(people.length).toBe(ds.people.length + 1);
    expect(findPerson(extra, "SAM.ORTIZ@northwind.example")?.name).toBe("Sam Ortiz");
  });
});

describe("personDataset", () => {
  const person = org.concentration.ranked[0].person;
  const pds = personDataset(ds, person);

  test("keeps only that person's rows and re-labels the org as the person", () => {
    expect(pds.sessions.length).toBeGreaterThan(0);
    expect(pds.sessions.every((s) => s.user_email === person.email)).toBe(true);
    expect(pds.usageDays.every((u) => u.user_email === person.email)).toBe(true);
    expect(pds.people).toEqual([person]);
    expect(pds.org.name).toBe(person.name);
    expect(pds.org.people).toBe(1);
    expect(pds.demo).toBe(ds.demo);
  });

  test("seats shrink to one seat per harness the person uses", () => {
    expect(pds.seats).not.toBeNull();
    for (const plan of pds.seats!.plans) {
      expect(plan.seats).toBe(1);
      expect(pds.org.tools).toContain(plan.harness);
    }
  });

  test("corrections are limited to the person's sessions", () => {
    const ids = new Set(pds.sessions.map((s) => s.session_id));
    expect(pds.corrections.every((c) => ids.has(c.session_id))).toBe(true);
  });

  test("stats compute on the slice and total the person's spend", () => {
    const st = computeStats(pds, period);
    const spend = pds.sessions.filter((s) => new Date(s.started_at) >= period.from && new Date(s.started_at) <= period.to).reduce((a, s) => a + s.cost_usd, 0);
    expect(st.receipt.total).toBeCloseTo(spend, 6);
    expect(st.receipt.people).toBe(1);
  });
});

describe("personSummary / directoryRows", () => {
  test("ranks by spend and matches the org's concentration table", () => {
    const top = org.concentration.ranked[0];
    const s = personSummary(org, ds, top.person);
    expect(s.rank).toBe(1);
    expect(s.of).toBe(org.concentration.ranked.length);
    expect(s.spend).toBeCloseTo(top.spend, 6);
    expect(s.share).toBeCloseTo(top.share, 6);
    expect(s.sessions).toBeGreaterThan(0);
    expect(s.profile?.person.email).toBe(top.person.email);
    expect(s.lastActive).not.toBeNull();
    expect(s.tools.length).toBeGreaterThan(0);
  });

  test("a person with no rows has no rank and no profile", () => {
    const ghost = { email: "ghost@northwind.example", name: "Ghost", team: "—", role: "eng" as const };
    const s = personSummary(org, ds, ghost);
    expect(s.rank).toBeNull();
    expect(s.sessions).toBe(0);
    expect(s.profile).toBeNull();
    expect(s.lastActive).toBeNull();
  });

  test("directory rows are people with sessions first, by spend, then the rest by name", () => {
    const rows = directoryRows(org, ds);
    expect(rows.length).toBe(allPeople(ds).length);
    const withSessions = rows.filter((r) => r.sessions > 0);
    for (let i = 1; i < withSessions.length; i++) expect(withSessions[i - 1].spend).toBeGreaterThanOrEqual(withSessions[i].spend);
    const firstWithout = rows.findIndex((r) => r.sessions === 0);
    if (firstWithout >= 0) expect(rows.slice(firstWithout).every((r) => r.sessions === 0)).toBe(true);
  });
});
