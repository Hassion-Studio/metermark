/**
 * lib/ops/ratelimit.ts: the Postgres fixed-window limiter, its 429 shape, and the routes that use it
 * (sign-in per IP and account, classify per org). Needs the test database (rate_limits table).
 */
import { dropOrg, meta, post, prompts, seedOrg, type TestOrg } from "./classify-helpers";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ApiError } from "@metermark/core/wire";
import { POST as signIn } from "@/app/auth/session/route";
import { POST as classify } from "@/app/api/v1/classify/route";
import { errorResponse } from "@/lib/http";
import { clientIp, enforce, limits, rateLimit, RateLimitedError, rateLimitResponse, rateLimitsOff } from "@/lib/ops/ratelimit";

const uniq = () => randomBytes(4).toString("hex");
const T0 = Date.UTC(2099, 0, 1, 0, 0, 0);

describe("rateLimit (fixed window on Postgres)", () => {
  test("counts hits in a window, refuses past the limit, and opens again in the next window", async () => {
    const key = `test:${uniq()}`;
    const rule = { limit: 3, windowSeconds: 60 };
    const a = await rateLimit(key, rule, T0);
    const b = await rateLimit(key, rule, T0 + 10_000);
    const c = await rateLimit(key, rule, T0 + 20_000);
    expect([a, b, c].map((r) => r.allowed)).toEqual([true, true, true]);
    expect(c.remaining).toBe(0);
    expect(c.retryAfter).toBe(0);

    const d = await rateLimit(key, rule, T0 + 30_000);
    expect(d.allowed).toBe(false);
    expect(d.count).toBe(4);
    expect(d.retryAfter).toBe(30); // window started at T0, resets at T0 + 60 s
    expect(d.resetAt).toBe(Math.floor(T0 / 1000) + 60);

    const e = await rateLimit(key, rule, T0 + 61_000);
    expect(e.allowed).toBe(true);
    expect(e.count).toBe(1);
  });

  test("keys are independent", async () => {
    const rule = { limit: 1, windowSeconds: 60 };
    expect((await rateLimit(`test:${uniq()}`, rule, T0)).allowed).toBe(true);
    expect((await rateLimit(`test:${uniq()}`, rule, T0)).allowed).toBe(true);
  });

  test("concurrent hits are counted exactly", async () => {
    const key = `test:${uniq()}`;
    const rule = { limit: 5, windowSeconds: 60 };
    const results = await Promise.all(Array.from({ length: 12 }, () => rateLimit(key, rule, T0)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(new Set(results.map((r) => r.count)).size).toBe(12);
  });

  test("RATE_LIMIT_OFF=1 lets everything through; limits are env-tunable", async () => {
    expect(rateLimitsOff({ RATE_LIMIT_OFF: "1" })).toBe(true);
    expect(rateLimitsOff({})).toBe(false);
    const r = await rateLimit(`test:${uniq()}`, { limit: 0, windowSeconds: 60 }, T0, { RATE_LIMIT_OFF: "1" });
    expect(r.allowed).toBe(true);
    expect(limits({})).toEqual({
      signInIp: { limit: 30, windowSeconds: 900 },
      signInEmail: { limit: 20, windowSeconds: 900 },
      keysOrg: { limit: 10, windowSeconds: 3600 },
      classifyOrg: { limit: 120, windowSeconds: 60 },
      classifyIp: { limit: 600, windowSeconds: 60 },
      taxonomyDraftOrg: { limit: 30, windowSeconds: 3600 },
    });
    expect(limits({ RATE_LIMIT_CLASSIFY_ORG: "7", RATE_LIMIT_SIGN_IN_IP: "nope" }).classifyOrg.limit).toBe(7);
    expect(limits({ RATE_LIMIT_SIGN_IN_IP: "nope" }).signInIp.limit).toBe(30);
  });

  test("clientIp reads the first x-forwarded-for entry, then x-real-ip, else null", () => {
    expect(clientIp(new Request("http://x", { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } }))).toBe("203.0.113.9");
    expect(clientIp(new Request("http://x", { headers: { "x-real-ip": "198.51.100.4" } }))).toBe("198.51.100.4");
    expect(clientIp(new Request("http://x"))).toBeNull();
  });

  test("enforce throws RateLimitedError and lib/http maps it to 429 with retry_after and Retry-After", async () => {
    const key = `test:${uniq()}`;
    const rule = { limit: 1, windowSeconds: 60 };
    await enforce(key, rule, "t", T0);
    let caught: unknown;
    try { await enforce(key, rule, "t", T0 + 15_000); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(RateLimitedError);
    const res = errorResponse(caught);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("45");
    const body = (await res.json()) as ApiError;
    expect(body.error).toBe("rate_limited");
    expect(body.retry_after).toBe(45);
  });

  test("rateLimitResponse carries the body extras and no-store", async () => {
    const res = rateLimitResponse({ allowed: false, limit: 5, remaining: 0, retryAfter: 1, resetAt: 0, count: 6 }, { ok: false });
    expect(res.status).toBe(429);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("retry-after")).toBe("1");
    expect(await res.json()).toMatchObject({ ok: false, error: "rate_limited", retry_after: 1, message: "Too many requests. Try again in 1 second." });
  });
});

describe("POST /auth/session is limited per IP and per account", () => {
  const ip = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join(".")}`;
  const call = async (from: string, email: string) => {
    const res = await signIn(new Request("http://localhost/auth/session", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": from }, body: new URLSearchParams({ email, password: "wrong password" }) }));
    return new URL(res.headers.get("location")!, "http://x").searchParams.get("error");
  };
  afterEach(() => { delete process.env.RATE_LIMIT_SIGN_IN_IP; delete process.env.RATE_LIMIT_SIGN_IN_EMAIL; });

  test("one address trying many accounts, and many addresses trying one account, both stop", async () => {
    process.env.RATE_LIMIT_SIGN_IN_IP = "3"; process.env.RATE_LIMIT_SIGN_IN_EMAIL = "3";
    const from = ip();
    const byIp: (string | null)[] = []; for (let i = 0; i < 4; i++) byIp.push(await call(from, `a-${uniq()}@x.test`));
    expect(byIp).toEqual(["credentials", "credentials", "credentials", "too_many"]);
    const email = `victim-${uniq()}@x.test`;
    const byEmail: (string | null)[] = []; for (let i = 0; i < 4; i++) byEmail.push(await call(ip(), i % 2 ? email.toUpperCase() : email));
    expect(byEmail).toEqual(["credentials", "credentials", "credentials", "too_many"]);
  });
});

describe("POST /api/v1/classify is limited per org", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg({ plan: "team" }); });
  afterAll(async () => { await dropOrg(t.org.id); });
  afterEach(() => { delete process.env.RATE_LIMIT_CLASSIFY_ORG; });

  test("past RATE_LIMIT_CLASSIFY_ORG batches in the same minute get 429 rate_limited", async () => {
    process.env.RATE_LIMIT_CLASSIFY_ORG = "2";
    const body = { sessions: [{ record: meta("rl-1"), prompts: prompts(3) }] };
    expect((await post(classify, "/api/v1/classify", body, t.headers)).status).toBe(200);
    expect((await post(classify, "/api/v1/classify", body, t.headers)).status).toBe(200);
    const third = await post(classify, "/api/v1/classify", body, t.headers);
    expect(third.status).toBe(429);
    const err = (await third.json()) as ApiError;
    expect(err.error).toBe("rate_limited");
    expect(err.retry_after).toBeGreaterThan(0);
    expect(third.headers.get("retry-after")).toBe(String(err.retry_after));
  });
});
