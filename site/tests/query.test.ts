/**
 * The read layer (site/lib/query/*) over the synthetic demo org: pure functions, no database.
 * Checks the shapes are JSON-safe (no Date objects, no CSS), agree with the dashboard's own
 * stats, drop laptop paths from sessions, and that periods, filters, and the benchmark guards
 * behave.
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_TAXONOMY } from "@metermark/core/classify";
import { PRACTICE_KEYS } from "@metermark/core/schema";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { generateDemo } from "@/lib/dashboard/demo-data";
import { allPeople } from "@/lib/dashboard/person";
import { makePeriod } from "@/lib/dashboard/stats";
import { HttpError } from "@/lib/http";
import { MIN_N } from "@/lib/query/benchmarks";
import { MAX_RANGE_DAYS, resolvePeriod } from "@/lib/query/period";
import {
  askOf, benchmarksFor, contextFor, overviewOf, peopleOf, personOf, SESSIONS_MAX_LIMIT, sessionFilterFromSearch, sessionOf, sessionsOf, taxonomyOf,
} from "@/lib/query/service";
import { CATALOGUE } from "@/lib/dashboard/nlq";

const now = new Date(2026, 8, 8, 12, 0, 0);
const ds = generateDemo(now);
const ctx = contextFor(ds, makePeriod("30d", now));

const roundTrip = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const keysDeep = (x: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(x)) x.forEach((v) => keysDeep(v, out));
  else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) { out.add(k); keysDeep(v, out); }
  return out;
};
const status = (fn: () => unknown): number | null => { try { fn(); return null; } catch (e) { return e instanceof HttpError ? e.status : -1; } };

describe("resolvePeriod", () => {
  test("presets: default 30d, 7d and 90d accepted, anything else is a 422", () => {
    expect(resolvePeriod({}, now).key).toBe("30d");
    expect(resolvePeriod({ period: "7d" }, now).days).toBe(7);
    expect(resolvePeriod({ period: "90d" }, now).days).toBe(90);
    expect(status(() => resolvePeriod({ period: "1y" }, now))).toBe(422);
  });

  test("explicit ranges are inclusive days, clamped to now, and validated", () => {
    const p = resolvePeriod({ from: "2026-08-01", to: "2026-08-31" }, now);
    expect(p.days).toBe(31);
    expect(p.from.getDate()).toBe(1);
    expect(p.to.getMonth()).toBe(7);
    expect(p.bucket).toBe("week");
    expect(p.label).toBe("2026-08-01 to 2026-08-31");
    // `to` defaults to today; a future `to` is clamped
    expect(resolvePeriod({ from: "2026-09-01" }, now).to.getTime()).toBe(now.getTime());
    expect(resolvePeriod({ from: "2026-09-01", to: "2027-01-01" }, now).to.getTime()).toBe(now.getTime());
    expect(status(() => resolvePeriod({ to: "2026-08-31" }, now))).toBe(422);
    expect(status(() => resolvePeriod({ from: "2026-13-01" }, now))).toBe(422);
    expect(status(() => resolvePeriod({ from: "2026-02-30" }, now))).toBe(422);
    expect(status(() => resolvePeriod({ from: "2026-09-05", to: "2026-09-01" }, now))).toBe(422);
    expect(status(() => resolvePeriod({ from: "2020-01-01", to: "2026-09-01" }, now))).toBe(422);
    expect(resolvePeriod({ from: "2025-09-08", to: "2026-09-08" }, now).days).toBe(MAX_RANGE_DAYS);
  });
});

describe("overviewOf", () => {
  const o = overviewOf(ctx);
  test("agrees with the dashboard's stats and is JSON-safe", () => {
    expect(o.totals.spend).toBeCloseTo(ctx.stats.receipt.total, 2);
    expect(o.totals.sessions).toBe(ctx.stats.receipt.sessions);
    expect(o.period.from).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(roundTrip(o)).toEqual(o);
    expect(o.daily.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day))).toBe(true);
    expect(o.spend_by.intent.reduce((a, s) => a + s.share, 0)).toBeLessThanOrEqual(1.001);
    expect(keysDeep(o).has("color")).toBe(false);
  });
});

describe("peopleOf / personOf", () => {
  test("one row per person, spenders first; a person page places them in the org", () => {
    const rows = peopleOf(ctx);
    expect(rows.length).toBe(allPeople(ds).length);
    const spenders = rows.filter((r) => r.sessions > 0);
    for (let i = 1; i < spenders.length; i++) expect(spenders[i - 1].spend).toBeGreaterThanOrEqual(spenders[i].spend);
    const top = spenders[0];
    const p = personOf(ctx, top.person.email.toUpperCase())!;
    expect(p).not.toBeNull();
    expect(p.rank).toBe(1);
    expect(p.spend).toBeCloseTo(top.spend, 2);
    expect(p.spend_by.intent.length).toBeGreaterThan(0);
    expect(p.timeline.length).toBeGreaterThan(0);
    expect(roundTrip(p)).toEqual(p);
    expect(personOf(ctx, "nobody@nowhere.example")).toBeNull();
  });
});

describe("sessionsOf / sessionOf", () => {
  test("pages the period's ledger and drops laptop paths", () => {
    const all = sessionsOf(ctx);
    expect(all.total).toBe(ctx.stats.sessions.length);
    expect(all.sessions.length).toBe(Math.min(100, all.total));
    const page = sessionsOf(ctx, { limit: 5, offset: 5 });
    expect(page.sessions.map((s) => s.session_id)).toEqual(all.sessions.slice(5, 10).map((s) => s.session_id));
    const keys = keysDeep(all.sessions);
    for (const k of ["source_path", "cwd", "classifier_raw"]) expect(keys.has(k)).toBe(false);
    expect(keys.has("label")).toBe(true);
    const one = sessionOf({ ds }, all.sessions[0].session_id)!;
    expect(one.session_id).toBe(all.sessions[0].session_id);
    expect(sessionOf({ ds }, "no-such-session")).toBeNull();
  });

  test("filters narrow by person, intent, and work kind", () => {
    const email = ctx.stats.sessions.find((s) => s.user_email)!.user_email!;
    const mine = sessionsOf(ctx, { email: email.toUpperCase() });
    expect(mine.total).toBeGreaterThan(0);
    expect(mine.sessions.every((s) => s.user_email?.toLowerCase() === email.toLowerCase())).toBe(true);
    const fix = sessionsOf(ctx, { intent: "fix-bug" });
    expect(fix.sessions.every((s) => s.intent === "fix-bug")).toBe(true);
    const work = sessionsOf(ctx, { work: "work" });
    expect(work.sessions.every((s) => s.work_relatedness === "work")).toBe(true);
  });

  test("query-string parsing validates limit, offset, work, automated", () => {
    expect(sessionFilterFromSearch(new URLSearchParams("limit=10&offset=3")).limit).toBe(10);
    expect(status(() => sessionFilterFromSearch(new URLSearchParams("limit=0")))).toBe(422);
    expect(status(() => sessionFilterFromSearch(new URLSearchParams(`limit=${SESSIONS_MAX_LIMIT + 1}`)))).toBe(422);
    expect(status(() => sessionFilterFromSearch(new URLSearchParams("offset=-1")))).toBe(422);
    expect(status(() => sessionFilterFromSearch(new URLSearchParams("work=maybe")))).toBe(422);
    expect(status(() => sessionFilterFromSearch(new URLSearchParams("automated=yes")))).toBe(422);
    expect(sessionFilterFromSearch(new URLSearchParams("automated=false")).automated).toBe(false);
  });
});

describe("benchmarksFor", () => {
  const b = benchmarksFor(contextFor(ds, makePeriod("90d", now)), {});
  test("cohorts per intent; only cohorts at min_n get a top quartile and name people", () => {
    expect(b.min_n).toBe(MIN_N);
    expect(b.cohorts.length).toBeGreaterThan(0);
    for (const c of b.cohorts) {
      expect(c.enough).toBe(c.n >= MIN_N);
      if (c.enough) {
        expect(c.top).not.toBeNull();
        expect(c.top_ids.length).toBe(Math.max(1, Math.floor(c.n / 4)));
        if (c.differential?.practice) expect((PRACTICE_KEYS as readonly string[]).includes(c.differential.biggest_gap ?? "")).toBe(true);
      } else {
        expect(c.top).toBeNull();
        expect(c.top_ids).toEqual([]);
      }
    }
    expect(b.people.every((p) => p.enough)).toBe(true);
    expect(roundTrip(b)).toEqual(b);
  });

  test("centring on a person returns their cohorts and the sessions where each habit slipped", () => {
    const email = b.people[0]?.email ?? ds.sessions[0].user_email!;
    const mine = benchmarksFor(contextFor(ds, makePeriod("90d", now)), { email });
    expect(mine.person?.email).toBe(email.toLowerCase());
    expect(Object.keys(mine.person!.slips).sort()).toEqual([...PRACTICE_KEYS].sort());
    expect(mine.person!.cohorts.every((c) => c.email === email.toLowerCase())).toBe(true);
  });

  test("an intent filter keeps one cohort; an unknown team keeps none", () => {
    const one = benchmarksFor(contextFor(ds, makePeriod("90d", now)), { intent: b.cohorts[0].intent });
    expect(one.cohorts.map((c) => c.intent)).toEqual([b.cohorts[0].intent]);
    expect(benchmarksFor(ctx, { team: "no-such-team" }).sessions).toBe(0);
  });
});

describe("askOf / taxonomyOf", () => {
  test("a catalogued question answers with the query and rows; an unmatched one returns the catalogue", () => {
    const a = askOf(ctx, CATALOGUE[0].q);
    expect(a.matched).toBe(true);
    expect(a.sql.length).toBeGreaterThan(10);
    expect(Array.isArray(a.rows)).toBe(true);
    expect(a.catalogue).toBeUndefined();
    const b = askOf(ctx, "zxq qzx");
    expect(b.matched).toBe(false);
    expect(b.catalogue!.length).toBe(CATALOGUE.length);
  });

  test("the taxonomy names every intent and the practice rubric", () => {
    const t = taxonomyOf(DEFAULT_TAXONOMY);
    expect(t.intents.length).toBe(DEFAULT_TAXONOMY.intents.length);
    expect(t.intents.find((i) => i.label === "fix-bug")?.name).toBe("Fix bugs");
    expect(t.practice.map((p) => p.key)).toEqual([...PRACTICE_KEYS]);
    expect(t.work_kinds.length).toBe(3);
  });
});

describe("agent versions", () => {
  test("local rows roll up by agent and profile version; the demo's lagging laptop shows as behind", () => {
    const st = ctx.stats;
    expect(st.profileCurrent).toBe(PROFILE_VERSION);
    const behind = st.agents.filter((a) => a.profile == null);
    expect(behind).toHaveLength(1);
    expect(behind[0]).toMatchObject({ agentVersion: "0.1.8", people: 1 });
    expect(st.agents.every((a) => a.sessions > 0 && a.people > 0)).toBe(true);
    const o = overviewOf(ctx) as { agents: { profile: number | null }[]; profile_current: number | null };
    expect(o.profile_current).toBe(PROFILE_VERSION);
    expect(o.agents.map((a) => a.profile)).toEqual(st.agents.map((a) => a.profile));
  });
});
