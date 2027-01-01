/**
 * The Ledger dashboard's data layer on the synthetic demo org: every library card builds or honestly
 * declines, every answer screen states facts that agree with the stats it came from, seat economics
 * add up, a member's week scores habits against a cohort, and the hash router round-trips.
 */
import { describe, expect, test } from "bun:test";
import { generateDemo } from "@/lib/dashboard/demo-data";
import { computeStats, makePeriod, type PeriodKey } from "@/lib/dashboard/stats";
import { computeFacts, computeMe, pickMe } from "@/lib/ledger/facts";
import { cardsForPrompt, LIBRARY, libraryFor, place, type Ctx } from "@/lib/ledger/cards";
import { ANSWERS, screenFor } from "@/lib/ledger/screens";
import { TEMPLATES } from "@/lib/ledger/boards";
import { parseRoute, routeHash, type Route } from "@/components/ledger/ctx";

const NOW = new Date("2026-09-10T12:00:00");
const ds = generateDemo(NOW);
const factsFor = (p: PeriodKey) => computeFacts(ds, computeStats(ds, makePeriod(p, new Date(ds.generated_at))));

describe("facts", () => {
  const f = factsFor("30d");
  test("adoption bands partition the covered roster", () => {
    expect(f.bands.reduce((a, b) => a + b.people.length, 0)).toBe(f.covered);
    expect(f.active.size).toBeLessThanOrEqual(f.covered);
  });
  test("seat use is list-equivalent seat work over pro-rated seat cost", () => {
    expect(f.seat).not.toBeNull();
    const s = f.seat!;
    expect(s.cost).toBeCloseTo(s.monthly, 6);
    expect(s.use).toBeCloseTo(s.equiv / s.cost, 6);
    expect(s.equiv).toBeCloseTo(s.plans.reduce((a, p) => a + p.equiv, 0), 6);
    expect(s.real).toBeCloseTo(s.cost + s.metered, 6);
    expect(f.defaultBasis).toBe(s.share >= 0.5 ? "plan" : "api");
  });
  test("git outcomes match the stats' commit and PR counts", () => {
    expect(f.outcomes.commits).toBe(f.st.kpis.outcome.commits);
    expect(f.outcomes.prs).toBe(f.st.kpis.outcome.prs);
  });
  test("a week pro-rates seats to seven days", () => {
    const w = factsFor("7d");
    expect(w.seat!.cost).toBeCloseTo(w.seat!.monthly * (7 / 30), 6);
  });
});

describe("one person's week", () => {
  const f = factsFor("30d");
  const email = pickMe(f, null)!;
  const me = computeMe(f, email)!;
  test("the demo picks a person with sessions", () => {
    expect(email).toBeTruthy();
    expect(me.sessions.length).toBeGreaterThan(0);
  });
  test("habits cover the five practices, scored 0..1 against a cohort median", () => {
    expect(me.habits).toHaveLength(5);
    for (const h of me.habits!) { expect(h.me).toBeGreaterThanOrEqual(0); expect(h.me).toBeLessThanOrEqual(1); expect(h.med).toBeGreaterThanOrEqual(0); }
    expect(me.habits!.filter((h) => h.flaw).map((h) => h.key)).toEqual(["iterated_blind"]);
  });
  test("intent shares of agent time add to one", () => {
    expect(me.byIntent.reduce((a, x) => a + x.share, 0)).toBeCloseTo(1, 6);
  });
  test("an unknown email has no week", () => {
    expect(computeMe(f, "nobody@nowhere.test")).toBeNull();
  });
});

describe("cards", () => {
  for (const period of ["7d", "30d", "90d"] as PeriodKey[]) {
    for (const basis of ["plan", "api"] as const) {
      test(`every library card builds or declines · ${period} · ${basis}`, () => {
        const f = factsFor(period);
        const me = computeMe(f, pickMe(f, null)!);
        const ctx: Ctx = { f, basis, me, other: false };
        const placed = place(LIBRARY.map((d) => ({ id: d.id })), ctx);
        expect(placed.length).toBeGreaterThan(LIBRARY.length * 0.8);
        for (const p of placed) { expect(p.card.shape).toBe(p.def.shape); expect(p.card.title.length).toBeGreaterThan(0); }
      });
    }
  }
  test("ids are unique and every template and screen references real cards", () => {
    const f = factsFor("30d");
    const lib = libraryFor({ f });
    const ids = new Set(lib.map((d) => d.id));
    expect(ids.size).toBe(lib.length);
    expect(lib.length).toBeGreaterThan(LIBRARY.length); // the demo's Initiative dimension adds its cards
    const refs = [...TEMPLATES.flatMap((t) => t.board.cards), ...ANSWERS.flatMap((a) => screenFor(a.key, f, "api", computeMe(f, pickMe(f, null)!)).cards)];
    for (const r of refs) expect(ids.has(r.id)).toBe(true);
  });
  test("a published dimension becomes cards that split spend by value, unassigned included", () => {
    const f = factsFor("30d");
    const [split] = place([{ id: "dim.initiative" }], { f, basis: "api", me: null, other: false });
    expect(split.card.shape).toBe("split");
    const names = (split.card as Extract<typeof split.card, { shape: "split" }>).rows.map((r) => r.name);
    expect(names).toContain("Q4 self-serve launch");
    expect(names.at(-1)).toBe("Unassigned");
  });
  test("outcomes count every kind, and say how much of the period counts non-git kinds", () => {
    const f = factsFor("30d");
    expect(f.outcomes.total).toBe(f.outcomes.git + f.outcomes.nonGit);
    expect(f.outcomes.nonGit).toBeGreaterThan(0);
    expect(f.outcomes.counted).toBeGreaterThan(0.5);
    expect(f.outcomes.counted).toBeLessThan(1); // the demo's OTel-only person and its old laptop count git alone
  });
  test("habit cards stay off someone else's week", () => {
    const f = factsFor("30d");
    const ctx: Ctx = { f, basis: "api", me: computeMe(f, pickMe(f, null)!), other: true };
    expect(place([{ id: "me.habits" }, { id: "me.change" }], ctx)).toHaveLength(0);
  });
  test("a plain-words request picks matching cards and leads with the summary", () => {
    const f = factsFor("30d");
    const refs = cardsForPrompt("what did caching save and which teams ship the most per dollar", { f, basis: "api", me: null, other: false });
    expect(refs[0].id).toBe("org.sentence");
    expect(refs.map((r) => r.id)).toContain("cost.cache");
    expect(refs.map((r) => r.id)).toContain("cost.teams");
  });
});

describe("screens", () => {
  test("the cost verdict speaks plan use on the plan basis and dollars on the API basis", () => {
    const f = factsFor("30d");
    expect(screenFor("cost", f, "plan", null).facts[0].k).toBe("Plan use");
    expect(screenFor("cost", f, "api", null).facts[0].k).toBe("Spend");
  });
  test("adoption facts restate the facts layer", () => {
    const f = factsFor("30d");
    const s = screenFor("adoption", f, "api", null);
    expect(s.facts[0].v).toBe(String(f.active.size));
    expect(s.facts[2].v).toBe(String(f.st.adoption.quiet.length));
  });
  test("a screen for nobody says so instead of inventing numbers", () => {
    const s = screenFor("you", factsFor("30d"), "api", null);
    expect(s.status).toBe("No sessions");
    expect(s.chart).toBeNull();
  });
});

describe("routes", () => {
  const routes: Route[] = [{ v: "overview" }, { v: "sessions" }, { v: "session", id: "cc-1/2" }, { v: "answer", key: "cost" }, { v: "people" }, { v: "person", email: "a@b.test" }, { v: "build", key: null }, { v: "build", key: "answer:mix" }, { v: "cards" }, { v: "start" }, { v: "labels" }];
  test("every route round-trips through the hash", () => {
    for (const r of routes) expect(parseRoute(routeHash(r))).toEqual(r);
  });
  test("anchors from the previous dashboard land on the matching answer", () => {
    expect(parseRoute("#spend")).toEqual({ v: "answer", key: "cost" });
    expect(parseRoute("#coverage")).toEqual({ v: "answer", key: "trust" });
    expect(parseRoute("")).toEqual({ v: "overview" });
  });
});
