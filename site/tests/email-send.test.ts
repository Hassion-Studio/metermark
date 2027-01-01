/**
 * The send layer (lib/email/send.ts): the dedupe claim, preferences, the failure re-claim; the
 * signed preference links and their two pages; and the cron gate.
 */
import { dropOrg, seedOrg, type TestOrg } from "./classify-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { GET as cronDaily } from "@/app/api/cron/daily/route";
import { GET as prefsGet, POST as prefsPost } from "@/app/email/preferences/route";
import { GET as unsubGet, POST as unsubPost } from "@/app/email/unsubscribe/route";
import { CATALOG_BY_KIND } from "@/lib/email/catalog";
import { getPreferences, preferencesUrl, setPreference, signPrefsToken, unsubscribeUrl, verifyPrefsToken } from "@/lib/email/prefs";
import { alreadySent, deliver, hashAddress, orgAdmins, orgOwner, orgRecipients } from "@/lib/email/send";
import { welcomeEmail } from "@/lib/email/templates/onboarding";
import { linksFor } from "@/lib/email/links";
import { authorizeCron } from "@/lib/jobs/cron";
import { deleteUsers, fakeResend } from "./email-helpers";

const env = { RESEND_API_KEY: "re_test", EMAIL_FROM: "Metermark <mm@example.com>", AUTH_SECRET: "test-secret-test-secret-test-secret" };
const links = linksFor("https://metermark.test");

async function addMember(orgId: string, role: "owner" | "admin" | "member", email = `${role}-${randomUUID().slice(0, 8)}@example.test`) {
  const db = getDb();
  const [u] = await db.insert(schema.users).values({ email, name: `${role} person` }).returning();
  await db.insert(schema.memberships).values({ orgId, userId: u.id, role });
  return u;
}

describe("deliver", () => {
  let t: TestOrg;
  let user: typeof schema.users.$inferSelect;
  const doc = (to: string) => welcomeEmail({ to, name: "Test", org: { name: "Test org" }, links });

  beforeAll(async () => {
    t = await seedOrg();
    user = await addMember(t.org.id, "owner");
  });
  afterAll(async () => {
    await dropOrg(t.org.id);
    await deleteUsers([user.email]);
  });

  test("without a key nothing is claimed; with one it sends once, logs a hash (not the address), and dedupes", async () => {
    const r = fakeResend();
    const key = `test:${randomUUID()}`;
    expect((await deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env: {}, fetchImpl: r.fetchImpl })).outcome).toBe("email_off");
    expect(await alreadySent(key)).toBe(false);

    const first = await deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl });
    expect(first.outcome).toBe("sent");
    expect(first.resendId).toBe("msg_1");
    const second = await deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl });
    expect(second.outcome).toBe("duplicate");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].to).toEqual([user.email]);
    expect(r.calls[0].idempotencyKey).toContain("mm:");
    expect(r.calls[0].tags).toEqual([{ name: "kind", value: "onboarding_welcome" }]);

    const [row] = await getDb().select().from(schema.emailSends).where(eq(schema.emailSends.dedupeKey, key));
    expect(row.status).toBe("sent");
    expect(row.resendId).toBe("msg_1");
    expect(row.toHash).toBe(hashAddress(user.email));
    expect(JSON.stringify(row)).not.toContain(user.email);
    expect(await alreadySent(key)).toBe(true);
  });

  test("a failed send leaves a failed row that the next attempt re-claims", async () => {
    const bad = fakeResend(500);
    const good = fakeResend();
    const key = `test:${randomUUID()}`;
    expect((await deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env, fetchImpl: bad.fetchImpl })).outcome).toBe("failed");
    const [failed] = await getDb().select().from(schema.emailSends).where(eq(schema.emailSends.dedupeKey, key));
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("resend 500");
    expect((await deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env, fetchImpl: good.fetchImpl })).outcome).toBe("sent");
    expect(good.calls).toHaveLength(1);
  });

  test("two workers racing on one key send one email", async () => {
    const r = fakeResend();
    const key = `test:${randomUUID()}`;
    const outcomes = await Promise.all([1, 2, 3].map(() => deliver({ doc: doc(user.email), dedupeKey: key, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl })));
    expect(outcomes.map((o) => o.outcome).sort()).toEqual(["duplicate", "duplicate", "sent"]);
    expect(r.calls).toHaveLength(1);
  });

  test("preferences skip optional categories (and claim the key) but never transactional mail", async () => {
    const r = fakeResend();
    await setPreference(user.id, "recap", false);
    expect(await getPreferences(user.id)).toEqual({ recap: false, nudges: true });
    const recap = CATALOG_BY_KIND["recap.personal"].sample();
    const skipped = await deliver({ doc: { ...recap, to: user.email }, dedupeKey: `test:${randomUUID()}`, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl });
    expect(skipped.outcome).toBe("skipped_prefs");
    const nudge = CATALOG_BY_KIND["onboarding.nudge_1d"].sample();
    expect((await deliver({ doc: { ...nudge, to: user.email }, dedupeKey: `test:${randomUUID()}`, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl })).outcome).toBe("sent");
    expect((await deliver({ doc: doc(user.email), dedupeKey: `test:${randomUUID()}`, orgId: t.org.id, userId: user.id }, { env, fetchImpl: r.fetchImpl })).outcome).toBe("sent");
    expect(r.calls).toHaveLength(2);
    await setPreference(user.id, "recap", true);
  });

  test("recipients: owners first, admins next, members last", async () => {
    const admin = await addMember(t.org.id, "admin");
    const member = await addMember(t.org.id, "member");
    try {
      expect((await orgRecipients(t.org.id)).map((r) => r.role)).toEqual(["owner", "admin", "member"]);
      expect((await orgAdmins(t.org.id)).map((r) => r.email)).toEqual([user.email, admin.email]);
      expect((await orgOwner(t.org.id))?.email).toBe(user.email);
    } finally {
      await deleteUsers([admin.email, member.email]);
    }
  });
});

describe("preference links and pages", () => {
  let t: TestOrg;
  let user: typeof schema.users.$inferSelect;
  const saved = { AUTH_SECRET: process.env.AUTH_SECRET, APP_BASE_URL: process.env.APP_BASE_URL };

  beforeAll(async () => {
    process.env.AUTH_SECRET = env.AUTH_SECRET;
    process.env.APP_BASE_URL = "https://metermark.test";
    t = await seedOrg();
    user = await addMember(t.org.id, "owner");
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await dropOrg(t.org.id);
    await deleteUsers([user.email]);
  });

  test("tokens are bound to the user id and the secret", () => {
    const tok = signPrefsToken(user.id, env);
    expect(verifyPrefsToken(user.id, tok, env)).toBe(true);
    expect(verifyPrefsToken(randomUUID(), tok, env)).toBe(false);
    expect(verifyPrefsToken(user.id, tok, { AUTH_SECRET: "z".repeat(40) })).toBe(false);
    expect(verifyPrefsToken(user.id, null, env)).toBe(false);
    expect(verifyPrefsToken("not-a-uuid", tok, env)).toBe(false);
    expect(unsubscribeUrl("https://metermark.test/", user.id, "recap", env)).toBe(`https://metermark.test/email/unsubscribe?u=${user.id}&c=recap&t=${tok}`);
    expect(preferencesUrl("https://metermark.test", user.id, env)).toBe(`https://metermark.test/email/preferences?u=${user.id}&t=${tok}`);
  });

  test("unsubscribe: GET confirms, POST flips the switch, one-click POST answers 200 with no body; a bad token is refused", async () => {
    const url = unsubscribeUrl("https://metermark.test", user.id, "recap", env);
    const page = await unsubGet(new Request(url));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Stop the weekly recap?");
    expect(await getPreferences(user.id)).toEqual({ recap: true, nudges: true });

    const done = await unsubPost(new Request(url, { method: "POST" }));
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Done.");
    expect(await getPreferences(user.id)).toEqual({ recap: false, nudges: true });

    const oneClick = await unsubPost(new Request(unsubscribeUrl("https://metermark.test", user.id, "nudges", env), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" }));
    expect(oneClick.status).toBe(200);
    expect(await oneClick.text()).toBe("");
    expect(await getPreferences(user.id)).toEqual({ recap: false, nudges: false });

    const bad = await unsubPost(new Request(`https://metermark.test/email/unsubscribe?u=${user.id}&c=recap&t=nope`, { method: "POST" }));
    expect(bad.status).toBe(400);
    const badCategory = await unsubGet(new Request(`https://metermark.test/email/unsubscribe?u=${user.id}&c=transactional&t=${signPrefsToken(user.id, env)}`));
    expect(badCategory.status).toBe(400);
  });

  test("preferences: GET shows the switches, POST saves the form", async () => {
    const url = preferencesUrl("https://metermark.test", user.id, env);
    const page = await prefsGet(new Request(url));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(user.email);
    expect(html).toContain('name="recap"');
    const form = new FormData();
    form.set("recap", "on");
    const saved = await prefsPost(new Request(url, { method: "POST", body: form }));
    expect(saved.status).toBe(200);
    expect(await saved.text()).toContain("Saved.");
    expect(await getPreferences(user.id)).toEqual({ recap: true, nudges: false });
    expect((await prefsGet(new Request(`https://metermark.test/email/preferences?u=${user.id}&t=x`))).status).toBe(400);
  });
});

describe("cron gate", () => {
  test("503 without a secret, 401 with the wrong one, runs with the right one", async () => {
    expect(authorizeCron(new Request("https://x/api/cron/daily"), {})).toEqual({ ok: false, status: 503, error: "not_configured" });
    expect(authorizeCron(new Request("https://x/api/cron/daily", { headers: { authorization: "Bearer nope" } }), { CRON_SECRET: "s3cret" })).toEqual({ ok: false, status: 401, error: "unauthorized" });
    expect(authorizeCron(new Request("https://x/api/cron/daily", { headers: { authorization: "Bearer s3cret" } }), { CRON_SECRET: "s3cret" })).toEqual({ ok: true });

    const saved = process.env.CRON_SECRET;
    delete process.env.CRON_SECRET;
    try {
      expect((await cronDaily(new Request("https://x/api/cron/daily"))).status).toBe(503);
      process.env.CRON_SECRET = "s3cret";
      expect((await cronDaily(new Request("https://x/api/cron/daily"))).status).toBe(401);
      const ok = await cronDaily(new Request("https://x/api/cron/daily", { headers: { authorization: "Bearer s3cret" } }));
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { nudges: { outcomes: Record<string, number> }; quiet: unknown; expiring: unknown };
      expect(body.nudges.outcomes).toBeDefined();
      expect(body.quiet).toBeDefined();
      expect(body.expiring).toBeDefined();
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved;
    }
  });
});
