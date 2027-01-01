/**
 * The event-driven emails fire from the product's own paths (lib/email/notify.ts): a new account,
 * the first upload, the 80% quota mark, keys, invitations — each once.
 * Plus the daily sweeps (lib/jobs/nudges.ts) on seeded state.
 */
import { dropOrg, meta, post, prompts, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { POST as classify } from "@/app/api/v1/classify/route";
import { POST as uploadSessions } from "@/app/api/v1/sessions/route";
import { getDb, schema } from "@/db/client";
import { drainDeferred } from "@/lib/defer";
import { notifyInvitationAccepted, notifyKeyCreated, notifyWelcome } from "@/lib/email/notify";
import { runAgentQuiet, runInstallNudges, runInvitationExpiring } from "@/lib/jobs/nudges";
import { generateInviteToken, hashInviteToken, lookupInvitation } from "@/lib/team/invites";
import { toSessionRow } from "@/lib/sessions/service";
import { deleteUsers, fakeResend, sendsFor, sendsLike } from "./email-helpers";

const env = { RESEND_API_KEY: "re_test", EMAIL_FROM: "Metermark <mm@example.com>", AUTH_SECRET: "test-secret-test-secret-test-secret" };
const DAY = 86_400_000;

async function addMember(orgId: string, role: "owner" | "admin" | "member", name: string = role, joinedAt?: string) {
  const db = getDb();
  const [u] = await db.insert(schema.users).values({ email: `${name}-${randomUUID().slice(0, 6)}@example.test`, name }).returning();
  await db.insert(schema.memberships).values({ orgId, userId: u.id, role, ...(joinedAt ? { createdAt: joinedAt } : {}) });
  return u;
}

describe("route-fired emails", () => {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  let r = fakeResend();

  beforeAll(() => { Object.assign(process.env, env); });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  beforeEach(() => { r = fakeResend(); r.install(); });
  afterEach(() => r.restore());

  test("welcome: one email per account, with this server's install command", async () => {
    const t = await seedOrg();
    const u = await addMember(t.org.id, "member", "new");
    const opts = { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test" };
    try {
      await notifyWelcome(u, { name: t.org.name }, opts);
      await notifyWelcome(u, { name: t.org.name }, opts);
      expect(r.subjects()).toEqual([`Welcome to ${t.org.name} on Metermark`]);
      expect(r.calls[0].text).toContain("curl -fsSL https://metermark.test/install | sh");
    } finally {
      await dropOrg(t.org.id);
      await deleteUsers([u.email]);
    }
  });

  test("first sync: the org's first upload emails the owner once; the next upload does not", async () => {
    const t = await seedOrg();
    const owner = await addMember(t.org.id, "owner");
    try {
      const body = { sessions: [sessionRecord("fs-1", { harness: "claude-code", started_at: "2026-09-01T10:00:00.000Z", ended_at: "2026-09-01T10:30:00.000Z" }), sessionRecord("fs-2", { harness: "codex", started_at: "2026-09-10T10:00:00.000Z", ended_at: "2026-09-10T10:30:00.000Z", intent: null })] };
      const res = await post(uploadSessions, "/api/v1/sessions", body, t.headers);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sessions: 2, unchanged: 0, usage_days: 0, profile_version: PROFILE_VERSION });
      await drainDeferred();
      expect(r.subjects()).toEqual(["Your first sync landed: 2 sessions from Claude Code, Codex"]);
      expect(r.calls[0].to).toEqual([owner.email]);
      expect(r.calls[0].text).toContain("1 session already carry a label");

      const again = await post(uploadSessions, "/api/v1/sessions", { sessions: [sessionRecord("fs-3")] }, t.headers);
      expect(again.status).toBe(200);
      await drainDeferred();
      expect(r.calls).toHaveLength(1);
      expect((await sendsFor(t.org.id)).map((s) => s.kind)).toEqual(["onboarding.first_sync"]);
    } finally {
      await dropOrg(t.org.id);
      await deleteUsers([owner.email]);
    }
  });

  test("quota approaching: crossing 80% of the cap emails the owner once a month; the cap itself is another email", async () => {
    const t = await seedOrg({ plan: "free", quotaOverride: 5 });
    const owner = await addMember(t.org.id, "owner");
    try {
      const batch = (ids: string[]) => ({ sessions: ids.map((id) => ({ record: meta(id), prompts: prompts(3) })) });
      expect((await post(classify, "/api/v1/classify", batch(["qa-1", "qa-2", "qa-3"]), t.headers)).status).toBe(200);
      await drainDeferred();
      expect(r.calls).toHaveLength(0); // 3 of 5 = 60%
      expect((await post(classify, "/api/v1/classify", batch(["qa-4"]), t.headers)).status).toBe(200);
      await drainDeferred();
      expect(r.subjects()).toEqual([`${t.org.name} has used 80% of this month's classification cap`]);
      expect(r.calls[0].to).toEqual([owner.email]);
      expect(r.calls[0].text).toContain("1 labeled sessions left");
      expect((await post(classify, "/api/v1/classify", batch(["qa-5"]), t.headers)).status).toBe(200);
      await drainDeferred();
      expect(r.calls).toHaveLength(1); // 100%: the warning does not repeat
      expect((await post(classify, "/api/v1/classify", batch(["qa-6"]), t.headers)).status).toBe(402);
      await drainDeferred();
      expect(r.subjects()[1]).toBe(`${t.org.name}: this month's classification cap is used up`);
    } finally {
      await dropOrg(t.org.id);
      await deleteUsers([owner.email]);
    }
  });
});

describe("keys, invitations", () => {
  let t: TestOrg;
  let owner: typeof schema.users.$inferSelect;
  let admin: typeof schema.users.$inferSelect;
  let member: typeof schema.users.$inferSelect;

  beforeAll(async () => {
    t = await seedOrg({ plan: "team" });
    owner = await addMember(t.org.id, "owner");
    admin = await addMember(t.org.id, "admin");
    member = await addMember(t.org.id, "member");
  });
  afterAll(async () => {
    await dropOrg(t.org.id);
    await deleteUsers([owner.email, admin.email, member.email]);
  });

  test("a new key is announced to every owner and admin, never the member, once per key", async () => {
    const r = fakeResend();
    const key = { id: randomUUID(), name: "Fleet (MDM)", prefix: "mm_enroll_ab12", scope: "ingest" as const, createdAt: new Date().toISOString(), createdBy: admin.email };
    await notifyKeyCreated({ id: t.org.id, name: t.org.name }, key, { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test" });
    await notifyKeyCreated({ id: t.org.id, name: t.org.name }, key, { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test" });
    expect(r.calls.map((c) => c.to[0]).sort()).toEqual([admin.email, owner.email].sort());
    expect(r.calls[0].subject).toBe(`A new enrollment key was created for ${t.org.name}`);
    expect(r.calls[0].text).toContain("mm_enroll_ab12…");
    expect(r.calls[0].text).not.toContain("mm_enroll_ab12cd"); // never the key itself
  });

  test("the inviter hears when an invitation is accepted, once", async () => {
    const r = fakeResend();
    const { hash } = generateInviteToken();
    const [inv] = await getDb().insert(schema.invitations).values({ orgId: t.org.id, email: "new@example.test", role: "member", tokenHash: hash, invitedBy: admin.id, expiresAt: new Date(Date.now() + 7 * DAY).toISOString() }).returning();
    const opts = { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test" };
    await notifyInvitationAccepted({ id: inv.id, orgId: t.org.id, invitedBy: admin.id, role: "member" }, { email: "new@example.test", name: "New Person" }, opts);
    await notifyInvitationAccepted({ id: inv.id, orgId: t.org.id, invitedBy: admin.id, role: "member" }, { email: "new@example.test", name: "New Person" }, opts);
    expect(r.subjects()).toEqual([`New Person joined ${t.org.name}`]);
    expect(r.calls[0].to).toEqual([admin.email]);
  });

  test("expiring invitations get one reminder with a fresh link; the old link stops working", async () => {
    const r = fakeResend();
    const { token, hash } = generateInviteToken();
    const now = new Date();
    const [inv] = await getDb().insert(schema.invitations).values({ orgId: t.org.id, email: "late@example.test", role: "admin", tokenHash: hash, invitedBy: owner.id, expiresAt: new Date(now.getTime() + 1.5 * DAY).toISOString() }).returning();
    const opts = { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", now };
    await runInvitationExpiring(opts);
    const mine = r.calls.filter((c) => c.to[0] === "late@example.test");
    expect(mine).toHaveLength(1);
    expect(mine[0].subject).toContain(`Your invitation to ${t.org.name} expires`);
    const link = mine[0].text.match(/https:\/\/metermark\.test\/invite\/(\S+)/)![1];
    expect((await lookupInvitation(link)).found).toBe(true);
    expect((await lookupInvitation(token)).found).toBe(false);
    expect((await getDb().query.invitations.findFirst({ where: eq(schema.invitations.id, inv.id) }))?.tokenHash).toBe(hashInviteToken(link));
    await runInvitationExpiring(opts);
    expect(r.calls.filter((c) => c.to[0] === "late@example.test")).toHaveLength(1);
  });
});

describe("daily sweeps", () => {
  test("install nudges: day 1 then day 3 for an empty org's owner; a personal workspace of a company member is left alone", async () => {
    const r = fakeResend();
    const now = new Date();
    const org = await seedOrg();
    await getDb().update(schema.orgs).set({ createdAt: new Date(now.getTime() - 1.2 * DAY).toISOString() }).where(eq(schema.orgs.id, org.org.id));
    const owner = await addMember(org.org.id, "owner", "fresh", new Date(now.getTime() - 1.2 * DAY).toISOString());
    const opts = { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", now };
    try {
      // The sweep is global (other files' fresh orgs age into it when the clock moves), so count only this owner's mail.
      const mine = () => r.calls.filter((c) => c.to[0] === owner.email);
      await runInstallNudges(opts);
      expect(mine()).toHaveLength(1);
      expect(mine()[0].subject).toBe("Nothing has synced yet. Here is the one command.");
      await runInstallNudges(opts);
      expect(mine()).toHaveLength(1);
      await runInstallNudges({ ...opts, now: new Date(now.getTime() + 2 * DAY) });
      expect(mine()).toHaveLength(2);
      expect(mine()[1].subject).toContain("Still nothing synced");

      // A personal workspace whose owner belongs to a company org that has data: no nudge.
      const company = await seedOrg({ plan: "team" });
      await getDb().insert(schema.memberships).values({ orgId: company.org.id, userId: owner.id, role: "member" });
      await getDb().update(schema.orgs).set({ kind: "personal" }).where(eq(schema.orgs.id, org.org.id));
      try {
        const later = fakeResend();
        await sendsLike(`onboarding.nudge_3d:${org.org.id}`).then(async (rows) => { for (const row of rows) await getDb().delete(schema.emailSends).where(eq(schema.emailSends.id, row.id)); });
        await runInstallNudges({ ...opts, now: new Date(now.getTime() + 2 * DAY), fetchImpl: later.fetchImpl });
        expect(later.calls.filter((c) => c.to[0] === owner.email)).toHaveLength(0);
      } finally {
        await dropOrg(company.org.id);
      }
    } finally {
      await dropOrg(org.org.id);
      await deleteUsers([owner.email]);
    }
  });

  test("agent went quiet: a person whose last session is 7–13 days old after real activity, once per last-session day", async () => {
    const r = fakeResend();
    const now = new Date("2026-09-14T12:00:00Z");
    const org = await seedOrg({ plan: "team" });
    const person = await addMember(org.org.id, "member", "quiet");
    const rows = Array.from({ length: 6 }, (_, i) => sessionRecord(`q-${i}`, { user_email: person.email, started_at: new Date(now.getTime() - (8 + i) * DAY).toISOString(), ended_at: new Date(now.getTime() - (8 + i) * DAY + 3_600_000).toISOString() }));
    await getDb().insert(schema.sessions).values(rows.map((x) => toSessionRow(org.org.id, x as never)));
    const opts = { env, fetchImpl: r.fetchImpl, baseUrl: "https://metermark.test", now };
    try {
      const mine = () => r.calls.filter((c) => c.to[0] === person.email);
      await runAgentQuiet(opts);
      expect(mine()).toHaveLength(1);
      expect(mine()[0].subject).toBe("Your Metermark agent stopped syncing 8 days ago");
      expect(mine()[0].text).toContain("Sessions in the 30 days before: 6");
      await runAgentQuiet(opts);
      expect(mine()).toHaveLength(1);
      // Too quiet for too long is not "went quiet" any more.
      const later = fakeResend();
      await runAgentQuiet({ ...opts, now: new Date(now.getTime() + 10 * DAY), fetchImpl: later.fetchImpl });
      expect(later.calls.filter((c) => c.to[0] === person.email)).toHaveLength(0);
    } finally {
      await dropOrg(org.org.id);
      await deleteUsers([person.email]);
    }
  });
});
