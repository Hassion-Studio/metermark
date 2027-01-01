/**
 * Role gating and the empty-state hint, on an in-memory dataset (no database): a member of a
 * company org gets the org's aggregates but nobody else's rows — through `applyAccess`, the stats
 * engine, `allPeople`, and every read-service function the API and MCP tools call. Owners, admins,
 * and personal-org owners see everything, and the demo dataset is untouched.
 */
import { describe, expect, test } from "bun:test";
import { emptyRecord, emptyUsageDay, type SessionRecord } from "@metermark/core/schema";
import { applyAccess, emptyHint, hiddenFrom, isEmptyDataset, viewerFor } from "@/lib/dashboard/access";
import { allPeople, directoryRows, findPerson } from "@/lib/dashboard/person";
import { computeStats, makePeriod } from "@/lib/dashboard/stats";
import type { Dataset } from "@/lib/dashboard/types";
import { HttpError } from "@/lib/http";
import { askOf, benchmarksFor, contextFor, overviewOf, peopleOf, personOf, sessionOf, sessionsOf } from "@/lib/query/service";
import { resolvePeriod } from "@/lib/query/period";

const ADA = "ada@acme.test", BO = "bo@acme.test", CY = "cy@acme.test";
const NOW = new Date("2026-09-10T12:00:00Z");

function session(id: string, email: string, i: number): SessionRecord {
  const started = new Date(NOW.getTime() - (i + 1) * 3_600_000);
  return {
    ...emptyRecord(id, "claude-code-local"),
    user_email: email, user_id: `vendor-${email}`, team: email === CY ? "platform" : "product",
    started_at: started.toISOString(), ended_at: new Date(started.getTime() + 600_000).toISOString(),
    duration_s: 600, active_ms: 300_000, human_turns: 5, assistant_turns: 6, tool_calls: 8, api_requests: 6,
    input_tokens: 5_000, output_tokens: 800, cost_usd: 1 + i * 0.25, commits: 1 + (i % 2), prs: i % 3 === 0 ? 1 : 0,
    models: { "claude-opus-5": { requests: 3, input: 4_000, output: 600, cache_write_5m: 0, cache_write_1h: 0, cache_read: 2_000, cost_usd: 1 + i * 0.25 } },
    primary_model: "claude-opus-5", project: i % 2 ? "Metermark" : "Storefront",
    intent: i % 2 ? "fix-bug" : "build-feature", intents: [{ label: i % 2 ? "fix-bug" : "build-feature", share: 1 }],
    topics: ["typescript"], work_relatedness: "work", work_confidence: 0.9, work_basis: "model", label: `session ${id}`,
    practice: { specified_upfront: 0.5, scoped_small: 0.5, used_tests: 0.5, verified_result: 0.5, iterated_blind: 0.2 },
    classifier_model: "mock", classifier_confidence: 0.8, classified_at: started.toISOString(),
  };
}

function orgDataset(): Dataset {
  const sessions: SessionRecord[] = [];
  // 60 sessions: 20 per person, 10 per person per intent — over MIN_N, so benchmarks name people
  for (let i = 0; i < 60; i++) sessions.push(session(`s-${i}`, [ADA, BO, CY][i % 3], i));
  const usageDays = [ADA, BO, CY].map((e) => ({ ...emptyUsageDay("cursor-admin", "cursor", "cursor", e, "2026-09-09"), requests: 40, sessions: 3, cost_usd: 0.5, tool_accepts: 10, tool_rejects: 2 }));
  return {
    org: { name: "Acme", people: 3, tools: ["claude-code", "cursor"] },
    people: [
      { email: ADA, name: "Ada", team: "product", role: "eng" },
      { email: BO, name: "Bo", team: "product", role: "pm" },
      { email: CY, name: "Cy", team: "platform", role: "eng" },
    ],
    sessions, usageDays, seats: null, corrections: [], coverage: [], cannotSee: [],
    classifier: { model: "mock", last_classified_at: sessions[0].classified_at },
    last_import: sessions[0].imported_at, generated_at: NOW.toISOString(), demo: false,
  };
}

const member = { role: "member" as const, email: BO, orgKind: "company" as const };
const admin = { role: "admin" as const, email: ADA, orgKind: "company" as const };
const period = () => makePeriod("30d", NOW);
const status = (fn: () => unknown): number | null => { try { fn(); return null; } catch (e) { return e instanceof HttpError ? e.status : -1; } };

describe("viewerFor", () => {
  test("owners, admins and personal-org owners see the org; members of a company org see themselves", () => {
    expect(viewerFor({ role: "owner", email: ADA, orgKind: "company" })).toEqual({ scope: "org", email: null });
    expect(viewerFor(admin)).toEqual({ scope: "org", email: null });
    expect(viewerFor({ role: "member", email: BO, orgKind: "personal" })).toEqual({ scope: "org", email: null });
    expect(viewerFor(member)).toEqual({ scope: "self", email: BO });
    expect(viewerFor({ role: "member", email: "Bo@ACME.test", orgKind: "company" })).toEqual({ scope: "self", email: BO });
  });
});

describe("applyAccess", () => {
  test("org scope leaves every row and identity as it was", () => {
    const ds = applyAccess(orgDataset(), admin);
    expect(ds.viewer).toEqual({ scope: "org", email: null });
    expect(ds.people.map((p) => p.email)).toEqual([ADA, BO, CY]);
    expect(new Set(ds.sessions.map((s) => s.user_email))).toEqual(new Set([ADA, BO, CY]));
  });

  test("self scope keeps the member's rows and pseudonymises everyone else consistently, numbers intact", () => {
    const org = orgDataset();
    const ds = applyAccess(org, member);
    expect(ds.viewer).toEqual({ scope: "self", email: BO });
    expect(ds.people.map((p) => p.email)).toEqual([BO]);
    expect(ds.sessions.length).toBe(org.sessions.length);
    expect(ds.sessions.reduce((a, s) => a + s.cost_usd, 0)).toBeCloseTo(org.sessions.reduce((a, s) => a + s.cost_usd, 0), 6);
    const emails = new Set(ds.sessions.map((s) => s.user_email));
    expect(emails.has(BO)).toBe(true);
    expect(emails.has(ADA)).toBe(false);
    expect(emails.has(CY)).toBe(false);
    expect(emails.size).toBe(3); // three distinct people still, two of them pseudonyms
    for (const s of ds.sessions) {
      if (s.user_email === BO) { expect(s.user_id).toBe(`vendor-${BO}`); continue; }
      expect(s.user_email).toMatch(/^teammate-\d+@redacted\.metermark$/);
      expect(s.user_id).toBeNull();
      expect(JSON.stringify(s)).not.toContain("acme.test");
    }
    // the same person maps to the same pseudonym on usage days
    const adaSession = ds.sessions.find((_, i) => org.sessions[i].user_email === ADA)!.user_email!;
    const adaUsage = ds.usageDays.find((_, i) => org.usageDays[i].user_email === ADA)!.user_email;
    expect(adaUsage).toBe(adaSession);
    expect(JSON.stringify(ds.usageDays)).not.toContain(ADA);
  });

  test("a member with no rows yet still becomes the only person, from the principal", () => {
    const org = orgDataset();
    const ds = applyAccess(org, { role: "member", email: "new@acme.test", orgKind: "company" }, { email: "new@acme.test", name: "New Person" });
    expect(ds.people).toEqual([{ email: "new@acme.test", name: "New Person", team: "—", role: "eng" }]);
    expect(allPeople(ds).map((p) => p.email)).toEqual(["new@acme.test"]);
  });
});

describe("people helpers on a self-scoped dataset", () => {
  const ds = applyAccess(orgDataset(), member);
  test("allPeople and the directory know only the member; findPerson refuses everyone else", () => {
    expect(allPeople(ds).map((p) => p.email)).toEqual([BO]);
    expect(findPerson(ds, ADA)).toBeNull();
    expect(findPerson(ds, "teammate-1@redacted.metermark")).toBeNull();
    expect(findPerson(ds, BO)?.name).toBe("Bo");
    const st = computeStats(ds, period());
    expect(directoryRows(st, ds).map((r) => r.person.email)).toEqual([BO]);
  });
  test("hiddenFrom", () => {
    expect(hiddenFrom(ds, ADA)).toBe(true);
    expect(hiddenFrom(ds, "BO@acme.test")).toBe(false);
    expect(hiddenFrom(ds, null)).toBe(true);
    expect(hiddenFrom(applyAccess(orgDataset(), admin), ADA)).toBe(false);
  });
});

describe("computeStats on a self-scoped dataset", () => {
  const org = orgDataset();
  const orgStats = computeStats(applyAccess(org, admin), period());
  const mine = computeStats(applyAccess(org, member), period());

  test("aggregates are the org's: totals, spend by intent, daily, cache, people count", () => {
    expect(mine.receipt.total).toBeCloseTo(orgStats.receipt.total, 6);
    expect(mine.receipt.sessions).toBe(orgStats.receipt.sessions);
    expect(mine.receipt.people).toBe(3);
    expect(mine.receipt.items.map((i) => [i.key, i.cost])).toEqual(orgStats.receipt.items.map((i) => [i.key, i.cost]));
    expect(mine.daily.map((d) => d.cost)).toEqual(orgStats.daily.map((d) => d.cost));
    expect(mine.dollar.project.map((p) => [p.key, p.cost])).toEqual(orgStats.dollar.project.map((p) => [p.key, p.cost]));
    expect(mine.concentration.topDecileShare).toBeCloseTo(orgStats.concentration.topDecileShare, 6);
    expect(mine.concentration.top3Share).toBeCloseTo(orgStats.concentration.top3Share, 6);
    expect(mine.adoption.activeNow).toBe(orgStats.adoption.activeNow);
  });

  test("every person-keyed list holds only the member; the period's sessions are theirs", () => {
    expect(orgStats.profiles.length).toBe(3);
    expect(mine.profiles.map((p) => p.person.email)).toEqual([BO]);
    expect(mine.concentration.ranked.map((r) => r.person.email)).toEqual([BO]);
    expect(mine.concentration.second).toBeNull();
    expect(mine.fingerprints.map((f) => f.person.email)).toEqual([BO]);
    expect(mine.roster.map((r) => r.person.email)).toEqual([BO]);
    expect(mine.reconciliation.rows.every((r) => r.email === BO)).toBe(true);
    expect(mine.sessions.length).toBe(20);
    expect(mine.sessions.every((s) => s.user_email === BO)).toBe(true);
    expect(orgStats.sessions.length).toBe(60);
  });
});

describe("read service on a self-scoped dataset", () => {
  const org = orgDataset();
  const p = resolvePeriod({ period: "30d" }, NOW); // anchored like period(): the fixture's sessions are dated from NOW, not from the real clock
  const asMember = contextFor(applyAccess(org, member), p);
  const asAdmin = contextFor(applyAccess(org, admin), p);

  test("overview says which scope answered and names nobody else", () => {
    const o = overviewOf(asMember);
    expect(o.access).toEqual({ scope: "self", email: BO });
    expect(o.hint).toBeUndefined();
    expect(o.concentration.ranked.map((r) => r.person.email)).toEqual([BO]);
    expect(o.adoption.new_people.every((x) => x.email === BO)).toBe(true);
    expect(JSON.stringify(o)).not.toContain(ADA);
    expect(overviewOf(asAdmin).access).toEqual({ scope: "org", email: null });
  });

  test("people: only the member; person: 403 for anyone else, including a pseudonym", () => {
    expect(peopleOf(asMember).map((r) => r.person.email)).toEqual([BO]);
    expect(peopleOf(asAdmin).length).toBe(3);
    expect(personOf(asMember, BO)?.person.email).toBe(BO);
    expect(status(() => personOf(asMember, ADA))).toBe(403);
    expect(status(() => personOf(asMember, "teammate-1@redacted.metermark"))).toBe(403);
    expect(status(() => personOf(asMember, "nobody@acme.test"))).toBe(403);
    expect(personOf(asAdmin, ADA)?.person.email).toBe(ADA);
  });

  test("sessions: the member's own, and asking for someone else's is 403", () => {
    const mine = sessionsOf(asMember);
    expect(mine.total).toBe(20);
    expect(mine.sessions.every((s) => s.user_email === BO)).toBe(true);
    expect(sessionsOf(asMember, { email: BO }).total).toBe(20);
    expect(status(() => sessionsOf(asMember, { email: ADA }))).toBe(403);
    expect(sessionsOf(asAdmin).total).toBe(60);
    const theirs = org.sessions.find((s) => s.user_email === ADA)!.session_id;
    const own = org.sessions.find((s) => s.user_email === BO)!.session_id;
    expect(sessionOf({ ds: asMember.ds }, own)?.session_id).toBe(own);
    expect(status(() => sessionOf({ ds: asMember.ds }, theirs))).toBe(403);
    expect(sessionOf({ ds: asAdmin.ds }, theirs)?.user_email).toBe(ADA);
  });

  test("benchmarks: cohorts are the org's, named rows are the member's, centring on another is 403", () => {
    const b = benchmarksFor(asMember, {});
    const all = benchmarksFor(asAdmin, {});
    expect(b.sessions).toBe(all.sessions);
    expect(b.cohorts.map((c) => [c.intent, c.n])).toEqual(all.cohorts.map((c) => [c.intent, c.n]));
    expect(b.people.every((x) => x.email === BO)).toBe(true);
    expect(all.people.some((x) => x.email === ADA)).toBe(true);
    expect(benchmarksFor(asMember, { email: BO }).person?.email).toBe(BO);
    expect(status(() => benchmarksFor(asMember, { email: ADA }))).toBe(403);
    expect(JSON.stringify(b)).not.toContain(ADA);
  });

  test("ask: a member's questions are answered over their own sessions and say so", () => {
    const a = askOf(asMember, "Which project cost the most this period?");
    const o = askOf(asAdmin, "Which project cost the most this period?");
    expect(a.scope).toBe("self");
    expect(o.scope).toBe("org");
    expect(a.matched && o.matched).toBe(true);
    const total = (rows: (string | number)[][]) => rows.reduce((s, r) => s + (r[1] as number), 0);
    expect(total(a.rows)).toBeLessThan(total(o.rows));
    expect(JSON.stringify(askOf(asMember, "Daily spend for the last 14 days"))).not.toContain(ADA);
  });
});

describe("empty-state hint", () => {
  test("an org with nothing ingested gets the commands; one with rows does not", () => {
    const empty: Dataset = { ...orgDataset(), sessions: [], usageDays: [], last_import: null };
    expect(isEmptyDataset(empty)).toBe(true);
    const hint = emptyHint(empty)!;
    expect(hint).toContain("curl -fsSL http://localhost:3000/install | sh");
    expect(hint).not.toContain("bun run");
    expect(hint).toContain("cannot read a laptop");
    expect(overviewOf(contextFor(applyAccess(empty, admin), resolvePeriod({ period: "30d" }))).hint).toBe(hint);
    expect(isEmptyDataset(orgDataset())).toBe(false);
    expect(emptyHint(orgDataset())).toBeUndefined();
  });
});
