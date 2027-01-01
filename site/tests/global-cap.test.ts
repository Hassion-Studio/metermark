/**
 * lib/quota.ts guardrails: the global monthly cap (CLASSIFY_GLOBAL_MONTHLY_CAP) and the kill switch
 * (CLASSIFY_KILL_SWITCH), as units against a far-future month and through the classify route.
 */
import { dropOrg, meta, post, prompts, seedOrg, type TestOrg } from "./classify-helpers";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { ApiError } from "@metermark/core/wire";
import { POST as classify } from "@/app/api/v1/classify/route";
import { getDb, schema } from "@/db/client";
import { currentMonth } from "@/lib/plans";
import {
  ClassifyPausedError, DEFAULT_GLOBAL_MONTHLY_CAP, globalMonthlyCap, globalUsageFor, KILL_SWITCH_RETRY_AFTER,
  killSwitchOn, quotaFor, releaseQuota, reserveQuota,
} from "@/lib/quota";

// A month no other test touches, so the global counter here is ours alone.
const NOW = new Date("2099-01-15T12:00:00.000Z");
const MONTH = currentMonth(NOW);

async function resetGlobal(): Promise<void> {
  await getDb().delete(schema.globalUsage).where(eq(schema.globalUsage.month, MONTH));
}

describe("global monthly cap", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg({ plan: "team" }); await resetGlobal(); });
  afterAll(async () => { await dropOrg(t.org.id); await resetGlobal(); });

  test("env parsing", () => {
    expect(globalMonthlyCap({})).toBe(DEFAULT_GLOBAL_MONTHLY_CAP);
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "500" })).toBe(500);
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "12.7" })).toBe(12);
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "0" })).toBe(0);
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "unlimited" })).toBeNull();
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "-1" })).toBeNull();
    expect(globalMonthlyCap({ CLASSIFY_GLOBAL_MONTHLY_CAP: "lots" })).toBe(DEFAULT_GLOBAL_MONTHLY_CAP);
    expect(killSwitchOn({})).toBe(false);
    for (const v of ["1", "true", "ON"]) expect(killSwitchOn({ CLASSIFY_KILL_SWITCH: v })).toBe(true);
    expect(killSwitchOn({ CLASSIFY_KILL_SWITCH: "0" })).toBe(false);
  });

  test("refuses past the cap, gives the org reservation back, and counts across orgs", async () => {
    const env = { CLASSIFY_GLOBAL_MONTHLY_CAP: "5" };
    const other = await seedOrg({ plan: "team" });
    try {
      await reserveQuota(t.org.id, null, 3, NOW, env);
      expect((await globalUsageFor(NOW, env)).used).toBe(3);

      let caught: unknown;
      try { await reserveQuota(other.org.id, null, 3, NOW, env); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(ClassifyPausedError);
      expect((caught as ClassifyPausedError).reason).toBe("global_cap");
      expect((caught as ClassifyPausedError).retryAfterSeconds).toBeGreaterThan(0);
      expect((caught as ClassifyPausedError).message).toContain("until next month");
      // The refused org's own reservation was released; the global counter did not move.
      expect((await quotaFor(other.org.id, null, NOW)).used).toBe(0);
      expect((await globalUsageFor(NOW, env)).used).toBe(3);

      // Exactly up to the cap still fits.
      await reserveQuota(other.org.id, null, 2, NOW, env);
      expect((await globalUsageFor(NOW, env)).used).toBe(5);

      // A release gives back both counters.
      await releaseQuota(other.org.id, 2, NOW);
      expect((await globalUsageFor(NOW, env)).used).toBe(3);
      expect((await quotaFor(other.org.id, null, NOW)).used).toBe(0);
    } finally {
      await dropOrg(other.org.id);
    }
  });

  test("a first batch larger than the cap is refused and nothing stays reserved", async () => {
    await resetGlobal();
    let caught: unknown;
    try { await reserveQuota(t.org.id, null, 10, NOW, { CLASSIFY_GLOBAL_MONTHLY_CAP: "5" }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ClassifyPausedError);
    expect((await globalUsageFor(NOW, {})).used).toBe(0);
  });

  test("unlimited (no cap) still counts, so the health report can show usage", async () => {
    await resetGlobal();
    await reserveQuota(t.org.id, null, 4, NOW, { CLASSIFY_GLOBAL_MONTHLY_CAP: "unlimited" });
    expect(await globalUsageFor(NOW, { CLASSIFY_GLOBAL_MONTHLY_CAP: "unlimited" })).toEqual({ month: MONTH, used: 4, limit: null });
  });

  test("the org cap wins over the global cap (402 before 503)", async () => {
    await resetGlobal();
    const capped = await seedOrg({ plan: "free", quotaOverride: 1 });
    try {
      await expect(reserveQuota(capped.org.id, 1, 2, NOW, { CLASSIFY_GLOBAL_MONTHLY_CAP: "0" })).rejects.toThrow("monthly classification quota exceeded");
    } finally {
      await dropOrg(capped.org.id);
    }
  });

  test("the kill switch refuses before touching either counter", async () => {
    await resetGlobal();
    const before = (await quotaFor(t.org.id, null, NOW)).used;
    let caught: unknown;
    try { await reserveQuota(t.org.id, null, 1, NOW, { CLASSIFY_KILL_SWITCH: "1" }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(ClassifyPausedError);
    expect((caught as ClassifyPausedError).reason).toBe("kill_switch");
    expect((caught as ClassifyPausedError).retryAfterSeconds).toBe(KILL_SWITCH_RETRY_AFTER);
    expect((await quotaFor(t.org.id, null, NOW)).used).toBe(before);
    expect((await globalUsageFor(NOW, {})).used).toBe(0);
  });
});

describe("POST /api/v1/classify answers 503 classify_paused", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg({ plan: "team" }); });
  afterAll(async () => { await dropOrg(t.org.id); });
  afterEach(() => { delete process.env.CLASSIFY_KILL_SWITCH; delete process.env.CLASSIFY_GLOBAL_MONTHLY_CAP; });

  const body = { sessions: [{ record: meta("gc-1"), prompts: prompts(3) }] };

  test("with CLASSIFY_KILL_SWITCH=1, immediately, with retry_after and Retry-After", async () => {
    process.env.CLASSIFY_KILL_SWITCH = "1";
    const res = await post(classify, "/api/v1/classify", body, t.headers);
    expect(res.status).toBe(503);
    const err = (await res.json()) as ApiError;
    expect(err.error).toBe("classify_paused");
    expect(err.message).toContain("paused");
    expect(err.retry_after).toBe(KILL_SWITCH_RETRY_AFTER);
    expect(res.headers.get("retry-after")).toBe(String(KILL_SWITCH_RETRY_AFTER));
    expect((await quotaFor(t.org.id, null)).used).toBe(0);
  });

  test("with CLASSIFY_GLOBAL_MONTHLY_CAP=0, and the org's reservation is given back", async () => {
    process.env.CLASSIFY_GLOBAL_MONTHLY_CAP = "0";
    const res = await post(classify, "/api/v1/classify", body, t.headers);
    expect(res.status).toBe(503);
    const err = (await res.json()) as ApiError;
    expect(err.error).toBe("classify_paused");
    expect(err.message).toContain("until next month");
    expect((await quotaFor(t.org.id, null)).used).toBe(0);
  });

  test("and works again once the switch is off", async () => {
    const res = await post(classify, "/api/v1/classify", body, t.headers);
    expect(res.status).toBe(200);
  });
});
