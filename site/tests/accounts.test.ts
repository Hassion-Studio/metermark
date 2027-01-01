/**
 * Built-in accounts: first-run setup, sign-in, invitations that create an account, changing a password,
 * sign-out, and the form routes' refusals. Shares the auth test database.
 */
import { req, resetDb, setupDb, withBearer } from "./auth-helpers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { POST as inviteRoute } from "@/app/auth/invite/route";
import { POST as signInRoute } from "@/app/auth/session/route";
import { POST as setupRoute } from "@/app/auth/setup/route";
import { DELETE as mcpDelete, GET as mcpGet } from "@/app/api/mcp/route";
import { closeDb, getDb, schema } from "@/db/client";
import { AccountError, changePassword, createFirstAccount, needsSetup, signInWithPassword } from "@/lib/auth/accounts";
import { hashPassword, passwordProblem, verifyPassword } from "@/lib/auth/password";
import { authenticate } from "@/lib/auth/request";
import { createInvitation } from "@/lib/team/invites";

beforeAll(async () => { await setupDb(); process.env.RATE_LIMIT_OFF = "1"; });
afterAll(async () => { delete process.env.RATE_LIMIT_OFF; await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => { delete process.env.SETUP_TOKEN; delete process.env.APP_BASE_URL; });

const PASSWORD = "correct horse battery";
const OWNER = { email: "Owner@Acme.test", name: "Olive", password: PASSWORD, organization: "Acme Inc" };
const form = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { method: "POST", body: new URLSearchParams(body), headers: { "content-type": "application/x-www-form-urlencoded", host: "localhost", ...headers } });
const sessionOf = (res: Response) => res.headers.getSetCookie().join("\n").match(/mm_session=([^;\n]+)/)?.[1];
const error = (res: Response) => new URL(res.headers.get("location")!, "http://x").searchParams.get("error");
const codeOf = async (p: Promise<unknown>) => { try { await p; return "ok"; } catch (e) { return e instanceof AccountError ? e.code : e; } };

describe("passwords", () => {
  test("hashes are salted, verify, and never contain the password; length is the only rule", async () => {
    const a = await hashPassword(PASSWORD), b = await hashPassword(PASSWORD);
    expect(a).not.toBe(b);
    expect(a).not.toContain(PASSWORD);
    expect(await verifyPassword(PASSWORD, a)).toBe(true);
    expect(await verifyPassword(PASSWORD + "x", a)).toBe(false);
    expect(await verifyPassword(PASSWORD, null)).toBe(false);
    expect(await verifyPassword(PASSWORD, "not-a-hash")).toBe(false);
    expect(passwordProblem("short")).not.toBeNull();
    expect(passwordProblem(undefined)).not.toBeNull();
    expect(passwordProblem("x".repeat(201))).not.toBeNull();
    expect(passwordProblem(PASSWORD)).toBeNull();
  });
});

describe("first-run setup", () => {
  test("creates the owner and a company org, signs them in, and closes", async () => {
    expect(await needsSetup()).toBe(true);
    const res = await setupRoute(form("/auth/setup", OWNER));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/dashboard");
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/mm_session=[^;]+;.*HttpOnly/i);
    expect(cookies).toMatch(/SameSite=lax/i);
    const p = await authenticate(withBearer("session:" + sessionOf(res)!));
    expect(p).toMatchObject({ role: "owner", org: { name: "Acme Inc", slug: "acme-inc", kind: "company" }, user: { email: "owner@acme.test", name: "Olive" } });

    expect(await needsSetup()).toBe(false);
    const again = await setupRoute(form("/auth/setup", { ...OWNER, email: "late@evil.test" }));
    expect(error(again)).toBe("closed");
    expect(sessionOf(again)).toBeUndefined();
  });

  test("two browsers at once make one owner", async () => {
    const r = await Promise.all(["a", "b", "c"].map((x) => codeOf(createFirstAccount({ ...OWNER, email: `${x}@acme.test`, organization: `Org ${x}` }))));
    expect(r.filter((x) => x === "ok")).toHaveLength(1);
    expect(r.filter((x) => x === "closed")).toHaveLength(2);
    expect(await getDb().$count(schema.orgs)).toBe(1);
  });

  test("SETUP_TOKEN, when set, is required", async () => {
    process.env.SETUP_TOKEN = "let-me-in-please";
    expect(error(await setupRoute(form("/auth/setup", OWNER)))).toBe("setup_token");
    expect(error(await setupRoute(form("/auth/setup", { ...OWNER, setupToken: "wrong" })))).toBe("setup_token");
    expect(await needsSetup()).toBe(true);
    expect((await setupRoute(form("/auth/setup", { ...OWNER, setupToken: "let-me-in-please" }))).headers.get("location")).toBe("/dashboard");
  });

  test("refuses bad details, and never claims an address that already has a row", async () => {
    for (const bad of [{ email: "nope" }, { password: "short" }, { organization: "" }]) expect(await codeOf(createFirstAccount({ ...OWNER, ...bad }))).toBe("invalid");
    await getDb().insert(schema.users).values({ email: "owner@acme.test" });
    expect(await codeOf(createFirstAccount(OWNER))).toBe("exists");
    expect(await getDb().$count(schema.orgs)).toBe(0);
  });
});

describe("sign-in", () => {
  beforeEach(async () => { await createFirstAccount(OWNER); });

  test("the right password signs in and returns to a same-site path", async () => {
    const res = await signInRoute(form("/auth/session", { email: " owner@ACME.test ", password: PASSWORD, returnTo: "/dashboard/people" }));
    expect(res.headers.get("location")).toBe("/dashboard/people");
    expect((await authenticate(withBearer("session:" + sessionOf(res)!))).via).toBe("session");
    const off = await signInRoute(form("/auth/session", { email: OWNER.email, password: PASSWORD, returnTo: "https://evil.example/" }));
    expect(off.headers.get("location")).toBe("/dashboard");
  });

  test("wrong password, unknown account, and an account without a password look the same", async () => {
    await getDb().insert(schema.users).values({ email: "seeded@acme.test" });
    for (const body of [{ email: OWNER.email, password: "wrong password" }, { email: "nobody@acme.test", password: PASSWORD }, { email: "seeded@acme.test", password: PASSWORD }, { email: "", password: "" }]) {
      const res = await signInRoute(form("/auth/session", body));
      expect(error(res)).toBe("credentials");
      expect(sessionOf(res)).toBeUndefined();
      expect(res.headers.get("location")).not.toContain("acme.test");
    }
  });

  test("a form posted from another site is refused; the server's own addresses pass", async () => {
    const body = { email: OWNER.email, password: PASSWORD };
    for (const origin of ["https://evil.example", "null", "http://localhost.evil.example"]) expect(error(await signInRoute(form("/auth/session", body, { origin })))).toBe("origin");
    expect(sessionOf(await signInRoute(form("/auth/session", body, { origin: "http://localhost" })))).toBeDefined();
    expect(sessionOf(await signInRoute(form("/auth/session", body, { origin: "https://mm.example.com", "x-forwarded-host": "mm.example.com" })))).toBeDefined();
    process.env.APP_BASE_URL = "https://proxy.example.com";
    expect(sessionOf(await signInRoute(form("/auth/session", body, { origin: "https://proxy.example.com" })))).toBeDefined();
  });

  test("changing the password needs the current one and ends other sessions", async () => {
    const res = await signInRoute(form("/auth/session", { email: OWNER.email, password: PASSWORD }));
    const before = "session:" + sessionOf(res)!;
    const { userId } = await authenticate(withBearer(before));
    expect(await codeOf(changePassword(userId!, "not it", "another long password"))).toBe("credentials");
    expect(await codeOf(changePassword(userId!, PASSWORD, "short"))).toBe("invalid");
    await changePassword(userId!, PASSWORD, "another long password");
    await expect(authenticate(withBearer(before))).rejects.toMatchObject({ status: 401 });
    expect(await codeOf(signInWithPassword(OWNER.email, PASSWORD))).toBe("credentials");
    expect((await signInWithPassword(OWNER.email, "another long password")).id).toBe(userId!);
  });
});

describe("joining by invitation", () => {
  async function invite(email: string) {
    const owner = await createFirstAccount(OWNER);
    const org = (await getDb().query.orgs.findFirst())!;
    return { org, ...(await createInvitation(org, { userId: owner.id, role: "owner", email: owner.email }, { email, role: "admin" }, "http://localhost")) };
  }

  test("a new person sets a password, joins with the invited role, and the link is spent", async () => {
    const { org, token } = await invite("new@acme.test");
    const res = await inviteRoute(form("/auth/invite", { token, name: "Nia", password: PASSWORD, email: "someone-else@evil.test" }));
    expect(res.headers.get("location")).toBe("/dashboard");
    const p = await authenticate(withBearer("session:" + sessionOf(res)!));
    expect(p).toMatchObject({ orgId: org.id, role: "admin", user: { email: "new@acme.test", name: "Nia" } });
    const again = await inviteRoute(form("/auth/invite", { token, name: "X", password: PASSWORD }));
    expect(sessionOf(again)).toBeUndefined();
    expect(await getDb().$count(schema.users)).toBe(2);
  });

  test("an address that already has an account is not taken over", async () => {
    const { org, token } = await invite("taken@acme.test");
    const [u] = await getDb().insert(schema.users).values({ email: "taken@acme.test", passwordHash: "theirs" }).returning();
    const res = await inviteRoute(form("/auth/invite", { token, password: PASSWORD }));
    expect(error(res)).toBe("exists");
    expect(sessionOf(res)).toBeUndefined();
    expect((await getDb().query.users.findFirst({ where: eq(schema.users.id, u.id) }))?.passwordHash).toBe("theirs");
    expect(await getDb().query.memberships.findFirst({ where: and(eq(schema.memberships.userId, u.id), eq(schema.memberships.orgId, org.id)) })).toBeUndefined();
  });

  test("a short password, or a made-up token, creates nothing", async () => {
    const { token } = await invite("p@acme.test");
    expect(error(await inviteRoute(form("/auth/invite", { token, password: "short" })))).toBe("invalid");
    expect(sessionOf(await inviteRoute(form("/auth/invite", { token: "A".repeat(43), password: PASSWORD })))).toBeUndefined();
    expect((await inviteRoute(form("/auth/invite", { token: "../../x", password: PASSWORD }))).headers.get("location")).toBe("/auth/login");
    expect(await getDb().$count(schema.users)).toBe(1);
  });
});

test("GET and DELETE /api/mcp are 405, so clients do not reconnect in a loop", async () => {
  for (const res of [mcpGet(), mcpDelete()]) {
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  }
  await expect(authenticate(req("/api/mcp"))).rejects.toMatchObject({ status: 401 });
});
