/**
 * The cap-reached email: the template (lib/email/templates/quota.ts) and the once-per-org-per-month rule
 * (lib/ops/quota-email.ts), plus the classify route firing it on the first 402.
 */
import { dropOrg, meta, post, prompts, seedOrg, type TestOrg } from "./classify-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { POST as classify } from "@/app/api/v1/classify/route";
import { getDb, schema } from "@/db/client";
import { linksFor } from "@/lib/email/links";
import { quotaExceededNotification, quotaPeriodLabels } from "@/lib/email/templates/quota";
import { drainDeferred } from "@/lib/http";
import { claimQuotaNotice, notifyQuotaExceeded, ownerEmail } from "@/lib/ops/quota-email";
import { currentMonth } from "@/lib/plans";

const links = linksFor("https://metermark.test");

function fakeResend(status = 200) {
  const calls: { to: string[]; subject: string; text: string; html?: string; reply_to?: string }[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push(body);
    return new Response(status === 200 ? JSON.stringify({ id: `msg_${calls.length}` }) : "nope", { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function addMember(orgId: string, role: "owner" | "admin" | "member", email = `${role}-${randomUUID().slice(0, 8)}@example.test`): Promise<string> {
  const db = getDb();
  const [u] = await db.insert(schema.users).values({ email, name: role }).returning({ id: schema.users.id });
  await db.insert(schema.memberships).values({ orgId, userId: u.id, role });
  return email;
}

describe("quotaExceededNotification (template)", () => {
  const quota = { used: 50, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" };

  test("names the month, the cap, the reset day, and where the cap is set", () => {
    expect(quotaPeriodLabels(quota.resets_at)).toEqual({ month: "September", resets: "October 1, 2026" });
    const m = quotaExceededNotification({ to: "owner@acme.example", orgName: "Acme", quota, links });
    expect(m.to).toBe("owner@acme.example");
    expect(m.subject).toBe("Acme: this month's classification cap is used up");
    expect(m.text).toContain("Acme has classified 50 sessions in September, the monthly cap. Classification pauses until October 1, 2026.");
    expect(m.text).toContain("keep landing in your dashboard unlabeled");
    expect(m.text).toContain("CLASSIFY_MONTHLY_LIMIT");
    expect(m.html).toContain('href="https://metermark.test/settings"');
  });

  test("escapes the org name in HTML", () => {
    const m = quotaExceededNotification({ to: "o@x.io", orgName: "<Acme & Co>", quota, links });
    expect(m.html).toContain("&lt;Acme &amp; Co&gt; has classified");
    expect(m.html).not.toContain("<Acme");
    expect(m.text).toContain("<Acme & Co> has classified");
  });
});

describe("notifyQuotaExceeded: once per org per month, to the owner", () => {
  let t: TestOrg;
  let owner: string;
  const env = { RESEND_API_KEY: "re_test", EMAIL_FROM: "Metermark <mm@example.com>" };
  const org = () => ({ id: t.org.id, name: t.org.name, quotaOverride: t.org.quotaOverride });

  beforeAll(async () => {
    t = await seedOrg({ plan: "free", quotaOverride: 3 });
    await addMember(t.org.id, "member");
    await addMember(t.org.id, "admin");
    owner = await addMember(t.org.id, "owner");
  });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("picks the owner over admins and members", async () => {
    expect(await ownerEmail(t.org.id)).toBe(owner);
  });

  test("sends once, then reports already_sent for the rest of the month, then sends again next month", async () => {
    const r = fakeResend();
    const feb = new Date("2099-02-10T10:00:00Z");
    expect(await notifyQuotaExceeded(org(), { now: feb, env, fetchImpl: r.fetchImpl })).toBe("sent");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].to).toEqual([owner]);
    expect(r.calls[0].text).toContain("in February, the monthly cap. Classification pauses until March 1, 2099.");
    expect(r.calls[0].text).toContain("3 sessions");

    expect(await notifyQuotaExceeded(org(), { now: new Date("2099-02-20T10:00:00Z"), env, fetchImpl: r.fetchImpl })).toBe("already_sent");
    expect(r.calls).toHaveLength(1);

    const [row] = await getDb().select().from(schema.quotaUsage).where(and(eq(schema.quotaUsage.orgId, t.org.id), eq(schema.quotaUsage.month, "2099-02")));
    expect(row.exceededNotifiedAt).not.toBeNull();
    expect(row.sessionsClassified).toBe(0); // the claim never touches the counter

    expect(await notifyQuotaExceeded(org(), { now: new Date("2099-03-02T10:00:00Z"), env, fetchImpl: r.fetchImpl })).toBe("sent");
    expect(r.calls).toHaveLength(2);
  });

  test("two refusals at once send exactly one email", async () => {
    const r = fakeResend();
    const now = new Date("2099-04-05T10:00:00Z");
    const outcomes = await Promise.all([1, 2, 3].map(() => notifyQuotaExceeded(org(), { now, env, fetchImpl: r.fetchImpl })));
    expect(outcomes.sort()).toEqual(["already_sent", "already_sent", "sent"]);
    expect(r.calls).toHaveLength(1);
  });

  test("without a Resend key nothing is claimed, so the month is still sendable once the key exists", async () => {
    const r = fakeResend();
    const now = new Date("2099-05-05T10:00:00Z");
    expect(await notifyQuotaExceeded(org(), { now, env: {}, fetchImpl: r.fetchImpl })).toBe("email_off");
    expect(await notifyQuotaExceeded(org(), { now, env, fetchImpl: r.fetchImpl })).toBe("sent");
  });

  test("a failed send releases the claim so the next refusal tries again", async () => {
    const bad = fakeResend(500);
    const good = fakeResend();
    const now = new Date("2099-06-05T10:00:00Z");
    expect(await notifyQuotaExceeded(org(), { now, env, fetchImpl: bad.fetchImpl })).toBe("failed");
    expect(await notifyQuotaExceeded(org(), { now, env, fetchImpl: good.fetchImpl })).toBe("sent");
    expect(good.calls).toHaveLength(1);
  });

  test("an org with no owner or admin is claimed but gets no email", async () => {
    const lonely = await seedOrg({ plan: "free", quotaOverride: 1 });
    try {
      const r = fakeResend();
      const now = new Date("2099-07-05T10:00:00Z");
      expect(await notifyQuotaExceeded({ id: lonely.org.id, name: lonely.org.name, quotaOverride: 1 }, { now, env, fetchImpl: r.fetchImpl })).toBe("no_recipient");
      expect(r.calls).toHaveLength(0);
      expect(await claimQuotaNotice(lonely.org.id, currentMonth(now), now)).toBe(false);
    } finally {
      await dropOrg(lonely.org.id);
    }
  });
});

describe("POST /api/v1/classify fires the notice on the first 402", () => {
  let t: TestOrg;
  const saved = process.env.RESEND_API_KEY;
  beforeAll(async () => {
    t = await seedOrg({ plan: "free", quotaOverride: 1 });
    // A configured key makes the route claim the month; with no member in this org nothing is sent, so no network call.
    process.env.RESEND_API_KEY = "re_test";
    process.env.EMAIL_FROM = "Metermark <mm@example.com>";
  });
  afterAll(async () => {
    delete process.env.EMAIL_FROM;
    if (saved === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved;
    await dropOrg(t.org.id);
  });

  test("the month is claimed after the refusal is answered", async () => {
    const body = { sessions: [{ record: meta("qe-1"), prompts: prompts(3) }, { record: meta("qe-2"), prompts: prompts(3) }] };
    const res = await post(classify, "/api/v1/classify", body, t.headers);
    expect(res.status).toBe(402);
    await drainDeferred();
    const [row] = await getDb().select().from(schema.quotaUsage).where(and(eq(schema.quotaUsage.orgId, t.org.id), eq(schema.quotaUsage.month, currentMonth())));
    expect(row?.exceededNotifiedAt).toBeTruthy();
    expect(row?.sessionsClassified).toBe(0);
  });
});
