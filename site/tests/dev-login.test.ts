/**
 * The local development sign-in (site/lib/auth/dev-login.ts and the /auth/dev-login, /auth/logout
 * routes). The guard is the point: nothing here may act when NODE_ENV=production or VERCEL is set.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { DEV_LOGIN_COOKIE, DEV_SIGNED_OUT, devBypassIdentity, devLoginAllowed, safeReturnTo } from "@/lib/auth/dev-login";
import { canReachDb, closeTestDb, seedOrgWithKey, testDb, type SeededOrg } from "./helpers";

const savedVercel = process.env.VERCEL;
afterEach(() => {
  if (savedVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = savedVercel;
  delete process.env.AUTH_DEV_BYPASS;
});

describe("devLoginAllowed", () => {
  test("only outside production and off Vercel", () => {
    expect(devLoginAllowed({})).toBe(true);
    expect(devLoginAllowed({ NODE_ENV: "development" })).toBe(true);
    expect(devLoginAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(devLoginAllowed({ VERCEL: "1" })).toBe(false);
    expect(devLoginAllowed({ VERCEL: "1", NODE_ENV: "development" })).toBe(false);
  });
});

describe("safeReturnTo", () => {
  test("accepts same-site paths and falls back on anything else", () => {
    expect(safeReturnTo("/dashboard/people")).toBe("/dashboard/people");
    expect(safeReturnTo("/settings?password=changed")).toBe("/settings?password=changed");
    expect(safeReturnTo(undefined)).toBe("/dashboard");
    expect(safeReturnTo("")).toBe("/dashboard");
    expect(safeReturnTo("https://evil.example/")).toBe("/dashboard");
    expect(safeReturnTo("//evil.example/")).toBe("/dashboard");
    expect(safeReturnTo("/\\evil.example")).toBe("/dashboard");
    expect(safeReturnTo("dashboard")).toBe("/dashboard");
    expect(safeReturnTo("/x\r\nSet-Cookie: a=b", "/settings")).toBe("/settings");
  });
});

describe("devBypassIdentity (outside a request scope: the cookie half is null)", () => {
  test("uses AUTH_DEV_BYPASS locally, lower-cased", async () => {
    expect(await devBypassIdentity({ AUTH_DEV_BYPASS: " Demo@Northwind.example " })).toBe("demo@northwind.example");
    expect(await devBypassIdentity({})).toBeNull();
  });
  test("is null on Vercel and in production even when set", async () => {
    expect(await devBypassIdentity({ AUTH_DEV_BYPASS: "demo@northwind.example", VERCEL: "1" })).toBeNull();
    expect(await devBypassIdentity({ AUTH_DEV_BYPASS: "demo@northwind.example", NODE_ENV: "production" })).toBeNull();
  });
});

const dbUp = await canReachDb();

describe("/auth/dev-login and /auth/logout", () => {
  let seeded: SeededOrg | null = null;
  beforeAll(async () => { if (dbUp) { testDb(); seeded = await seedOrgWithKey({ email: `picker-${Date.now()}@test.example` }); } });
  afterAll(async () => { await seeded?.cleanup(); await closeTestDb(); });

  const get = (path: string) => new NextRequest(`http://localhost:3000${path}`);

  test("dev-login is a 404 on Vercel", async () => {
    process.env.VERCEL = "1";
    const { GET } = await import("@/app/auth/dev-login/route");
    const res = await GET(get("/auth/dev-login?as=anyone@example.test"));
    expect(res.status).toBe(404);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test("logout on a deployment clears the session and leaves the dev cookie alone", async () => {
    process.env.VERCEL = "1";
    const { GET } = await import("@/app/auth/logout/route");
    const res = await GET();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/auth/login");
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/mm_session=;.*Max-Age=0/i);
    expect(cookies).not.toContain(DEV_LOGIN_COOKIE);
  });

  test("logout locally sets the signed-out sentinel", async () => {
    delete process.env.VERCEL;
    const { GET } = await import("@/app/auth/logout/route");
    const res = await GET();
    expect(res.status).toBe(303);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${DEV_LOGIN_COOKIE}=${DEV_SIGNED_OUT}`);
    expect(cookie.toLowerCase()).toContain("httponly");
  });

  test.skipIf(!dbUp)("dev-login signs in an existing member and returns to a safe path", async () => {
    delete process.env.VERCEL;
    const { GET } = await import("@/app/auth/dev-login/route");
    const email = seeded!.user.email;
    const res = await GET(get(`/auth/dev-login?as=${encodeURIComponent(email.toUpperCase())}&returnTo=${encodeURIComponent("/dashboard/people")}`));
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!, "http://x").pathname).toBe("/dashboard/people");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain(`${DEV_LOGIN_COOKIE}=${encodeURIComponent(email)}`.replace("%40", "%40"));
    expect(cookie.toLowerCase()).toContain("httponly");
    expect(cookie.toLowerCase()).toContain("samesite=lax");
  });

  test.skipIf(!dbUp)("dev-login refuses an unknown email and an off-site return target", async () => {
    delete process.env.VERCEL;
    const { GET } = await import("@/app/auth/dev-login/route");
    const res = await GET(get(`/auth/dev-login?as=nobody-${Date.now()}@test.example&returnTo=${encodeURIComponent("https://evil.example/")}`));
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!, "http://x");
    expect(loc.pathname).toBe("/auth/login");
    expect(loc.searchParams.get("error")).toBe("unknown_user");
    expect(loc.searchParams.get("returnTo")).toBe("/dashboard");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  test.skipIf(!dbUp)("POST accepts a form body", async () => {
    delete process.env.VERCEL;
    const { POST } = await import("@/app/auth/dev-login/route");
    const form = new URLSearchParams({ email: seeded!.user.email, returnTo: "/settings" });
    const res = await POST(new NextRequest("http://localhost:3000/auth/dev-login", { method: "POST", body: form.toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }));
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!, "http://x").pathname).toBe("/settings");
    expect(res.headers.get("set-cookie") ?? "").toContain(`${DEV_LOGIN_COOKIE}=`);
  });
});
