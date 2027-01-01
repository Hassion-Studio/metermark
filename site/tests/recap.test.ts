/**
 * The weekly recap: the numbers (lib/recap/compute.ts) over a seeded org, and the Monday job
 * (lib/recap/run.ts) — one email per person per org, the org edition for owners and admins with
 * their own week folded in, the personal edition for members, nothing twice.
 */
import { dropOrg, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getDb, schema } from "@/db/client";
import { loadDataset } from "@/lib/data/dataset";
import { setPreference } from "@/lib/email/prefs";
import { computeOrgRecap, computePersonalRecap, lastCompleteWeek } from "@/lib/recap/compute";
import { runWeeklyRecap } from "@/lib/recap/run";
import { toSessionRow } from "@/lib/sessions/service";
import { deleteUsers, fakeResend, sendsFor } from "./email-helpers";

// The job runs "on Monday 2026-09-14" about the week of Sep 7–13.
const NOW = new Date("2026-09-14T13:00:00Z");
const env = { RESEND_API_KEY: "re_test", EMAIL_FROM: "Metermark <mm@example.com>", AUTH_SECRET: "test-secret-test-secret-test-secret" };
const at = (day: string, hour = 10) => `2026-09-${day}T${String(hour).padStart(2, "0")}:00:00.000Z`;

async function addMember(orgId: string, role: "owner" | "admin" | "member", name: string) {
  const db = getDb();
  const [u] = await db.insert(schema.users).values({ email: `${name.toLowerCase()}-${randomUUID().slice(0, 6)}@example.test`, name }).returning();
  await db.insert(schema.memberships).values({ orgId, userId: u.id, role });
  return u;
}

describe("weekly recap", () => {
  let t: TestOrg;
  let owner: typeof schema.users.$inferSelect;
  let admin: typeof schema.users.$inferSelect;
  let member: typeof schema.users.$inferSelect;

  beforeAll(async () => {
    t = await seedOrg({ plan: "team" });
    owner = await addMember(t.org.id, "owner", "Owner");
    admin = await addMember(t.org.id, "admin", "Admin");
    member = await addMember(t.org.id, "member", "Member");
    const rows = [
      // the member: three sessions this week, two commits, one bug fix; one session last week
      sessionRecord("m1", { user_email: member.email, started_at: at("08"), ended_at: at("08", 11), cost_usd: 4, commits: 2, human_turns: 8, active_ms: 1_800_000, practice: { specified_upfront: 0.9, scoped_small: 0.8, used_tests: 0.4, verified_result: 0.7, iterated_blind: 0.1 } }),
      sessionRecord("m2", { user_email: member.email, started_at: at("09"), ended_at: at("09", 11), cost_usd: 6, commits: 0, intent: "fix-bug", intents: [{ label: "fix-bug", share: 1 }], human_turns: 12, active_ms: 2_400_000 }),
      sessionRecord("m3", { user_email: member.email, started_at: at("11"), ended_at: at("11", 11), cost_usd: 2, commits: 1, human_turns: 4, active_ms: 600_000 }),
      sessionRecord("m0", { user_email: member.email, started_at: at("02"), ended_at: at("02", 11), cost_usd: 3, commits: 1 }),
      // the owner: one session this week
      sessionRecord("o1", { user_email: owner.email, started_at: at("10"), ended_at: at("10", 11), cost_usd: 5, prs: 1, human_turns: 6 }),
      // a cron, never counted
      sessionRecord("bot", { user_email: member.email, started_at: at("10"), ended_at: at("10", 11), cost_usd: 50, automated: true }),
      // outside the week entirely
      sessionRecord("future", { user_email: member.email, started_at: at("14"), ended_at: at("14", 11), cost_usd: 9 }),
    ];
    await getDb().insert(schema.sessions).values(rows.map((r) => toSessionRow(t.org.id, r as never)));
  });
  afterAll(async () => {
    await dropOrg(t.org.id);
    await deleteUsers([owner.email, admin.email, member.email]);
  });

  test("the org edition counts human sessions in the week, with deltas against the week before", async () => {
    const ds = await loadDataset(t.org.id);
    const r = computeOrgRecap(ds, lastCompleteWeek(NOW), { plan: "team", quota: null });
    expect(r.week.label).toBe("Sep 7–13");
    expect(r.totals.sessions).toBe(4);
    expect(r.totals.prevSessions).toBe(1);
    expect(r.totals.people).toBe(2);
    expect(r.totals.cost).toBe(17);
    expect(r.totals.outcomes).toBe(4);
    expect(r.totals.costPerOutcome).toBe(4.25);
    expect(r.work.map((w) => [w.name, w.sessions])).toEqual([["Build features", 3], ["Fix bugs", 1]]);
    expect(r.tools.map((x) => x.name)).toEqual(["Claude Code"]);
    expect(r.cohort).toBeNull(); // 3 build-feature sessions is under MIN_N
    expect(r.learnFrom).toEqual([]);
    expect(r.newPeople.map((p) => p.email).sort()).toEqual([owner.email].sort());
    expect(r.coverage.syncing).toBe(2);
    expect(r.unlabeled).toBe(0);
  });

  test("the personal edition is one person's week: habits, a focus, the best session, the one that did not land", async () => {
    const ds = await loadDataset(t.org.id);
    const r = computePersonalRecap(ds, { email: member.email, name: "Member" }, lastCompleteWeek(NOW), { name: t.org.name, kind: "company" });
    expect(r.totals.sessions).toBe(3);
    expect(r.totals.prevSessions).toBe(1);
    expect(r.totals.outcomes).toBe(3);
    expect(r.totals.daysActive).toBe(3);
    expect(r.habits?.scored).toBe(1);
    expect(r.habits?.compared).toBe(false);
    expect(r.focus?.key).toBe("used_tests");
    expect(r.best?.outcomes).toBe(1); // m3: 1 commit for $2 beats m1's 2 for $4
    expect(r.best?.cost).toBe(2);
    expect(r.slip?.cost).toBe(6); // m2: $6, 12 turns, nothing shipped
    const none = computePersonalRecap(ds, { email: admin.email, name: "Admin" }, lastCompleteWeek(NOW), { name: t.org.name, kind: "company" });
    expect(none.totals.sessions).toBe(0);
    expect(none.habits).toBeNull();
  });

  test("the Monday job: owner and admin get the org edition (the owner's own week folded in), the member gets the personal one, and a re-run sends nothing", async () => {
    const r = fakeResend();
    const first = await runWeeklyRecap({ now: NOW, env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", orgIds: [t.org.id] });
    expect(first.week).toBe("2026-W37");
    expect(first.orgs).toBe(1);
    expect(first.recipients).toBe(3);
    expect(first.outcomes.sent).toBe(3);
    const byTo = new Map(r.calls.map((c) => [c.to[0], c]));
    expect(byTo.get(owner.email)?.subject).toBe(`${t.org.name} this week: 4 commits and PRs for $17.00`);
    expect(byTo.get(owner.email)?.text).toContain("YOUR OWN WEEK, OWNER");
    expect(byTo.get(admin.email)?.subject).toBe(`${t.org.name} this week: 4 commits and PRs for $17.00`);
    expect(byTo.get(admin.email)?.text).not.toContain("YOUR OWN WEEK");
    expect(byTo.get(member.email)?.subject).toBe("Your week with AI: 3 sessions, 3 commits and PRs");
    expect(byTo.get(member.email)?.text).toContain("One thing to try this week: Used tests.");
    expect(byTo.get(member.email)?.headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(byTo.get(member.email)?.html).toContain(`/email/unsubscribe?u=${member.id}&amp;c=recap&amp;t=`);

    const again = await runWeeklyRecap({ now: NOW, env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", orgIds: [t.org.id] });
    expect(again.outcomes).toMatchObject({ sent: 0, duplicate: 3 });
    expect(r.calls).toHaveLength(3);
    expect((await sendsFor(t.org.id)).filter((s) => s.kind.startsWith("recap.")).map((s) => s.status)).toEqual(["sent", "sent", "sent"]);
  });

  test("a member who turned recaps off is skipped, and a member with no sessions gets nothing", async () => {
    const r = fakeResend();
    await setPreference(member.id, "recap", false);
    const quiet = await addMember(t.org.id, "member", "Quiet");
    try {
      const later = new Date("2026-09-21T13:00:00Z"); // the next Monday: the week of Sep 14–20, where only "future" exists
      const run = await runWeeklyRecap({ now: later, env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", orgIds: [t.org.id] });
      expect(run.recipients).toBe(3); // owner, admin, member; "Quiet" has no sessions
      expect(run.outcomes).toMatchObject({ sent: 2, skipped_prefs: 1 });
      expect(r.calls.map((c) => c.to[0]).sort()).toEqual([admin.email, owner.email].sort());
    } finally {
      await setPreference(member.id, "recap", true);
      await deleteUsers([quiet.email]);
    }
  });
});
