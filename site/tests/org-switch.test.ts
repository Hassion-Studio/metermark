/**
 * The org switcher: the pure chooser, identity for a person in several orgs (default
 * company over personal, the cookie when it names one of theirs), and the /api/orgs/switch route.
 */
import { resetDb, setupDb } from "./auth-helpers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db/client";
import { activeOrgCookieOptions, chooseActiveOrg } from "@/lib/auth/active-org";
import { identityOf, listUserOrgs } from "@/lib/auth/identity";
import { getViewer } from "@/lib/auth/viewer";
import { GET as listOrgs, POST as switchOrg } from "@/app/api/orgs/switch/route";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => { delete process.env.AUTH_DEV_BYPASS; });

async function newUser(email: string) {
  const [u] = await getDb().insert(schema.users).values({ email }).returning();
  return u;
}

describe("chooseActiveOrg", () => {
  const personal = { org: { id: "p", kind: "personal" as const }, joinedAt: "2026-09-01 10:00:00+00" };
  const acme = { org: { id: "a", kind: "company" as const }, joinedAt: "2026-09-03 10:00:00+00" };
  const globex = { org: { id: "g", kind: "company" as const }, joinedAt: "2026-09-02 10:00:00+00" };

  test("cookie wins when it names one of the memberships", () => {
    expect(chooseActiveOrg([personal, acme, globex], "a")?.org.id).toBe("a");
    expect(chooseActiveOrg([personal, acme, globex], "p")?.org.id).toBe("p");
  });
  test("otherwise the company joined first, then personal", () => {
    expect(chooseActiveOrg([personal, acme, globex], null)?.org.id).toBe("g");
    expect(chooseActiveOrg([acme, personal, globex], "nope")?.org.id).toBe("g");
    expect(chooseActiveOrg([personal], undefined)?.org.id).toBe("p");
    expect(chooseActiveOrg([], "a")).toBeNull();
  });
  test("the cookie is httpOnly, lax, a year long, and secure on deployments", () => {
    expect(activeOrgCookieOptions({})).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/", secure: false, maxAge: 31_536_000 });
    expect(activeOrgCookieOptions({ VERCEL: "1" }).secure).toBe(true);
    expect(activeOrgCookieOptions({ NODE_ENV: "production" }).secure).toBe(true);
  });
});

describe("identityOf with several orgs", () => {
  test("first sight creates the personal org; joining a company makes it the default; the cookie overrides; a foreign id is ignored", async () => {
    const ann = await newUser("ann@acme.test");
    const first = await identityOf(ann);
    expect(first.org.kind).toBe("personal");
    expect(first.role).toBe("owner");

    const [acme] = await getDb().insert(schema.orgs).values({ slug: "acme", name: "Acme", kind: "company", plan: "team" }).returning();
    await getDb().insert(schema.memberships).values({ orgId: acme.id, userId: first.user.id, role: "member" });

    const dflt = await identityOf(ann);
    expect(dflt?.org.id).toBe(acme.id);
    expect(dflt?.role).toBe("member");

    const chosen = await identityOf(ann, { activeOrgId: first.org.id });
    expect(chosen?.org.id).toBe(first.org.id);
    expect(chosen?.role).toBe("owner");

    const [other] = await getDb().insert(schema.orgs).values({ slug: "other", name: "Other", kind: "company" }).returning();
    const foreign = await identityOf(ann, { activeOrgId: other.id });
    expect(foreign?.org.id).toBe(acme.id);

    const orgs = await listUserOrgs(first.user.id);
    expect(orgs.map((o) => [o.org.kind, o.role])).toEqual([["company", "member"], ["personal", "owner"]]);
  });

  test("the dev bypass viewer defaults to the company org too", async () => {
    const [user] = await getDb().insert(schema.users).values({ email: "cy@acme.test" }).returning();
    const [personal] = await getDb().insert(schema.orgs).values({ slug: "u_cy", name: "cy@acme.test", kind: "personal" }).returning();
    const [acme] = await getDb().insert(schema.orgs).values({ slug: "acme", name: "Acme", kind: "company" }).returning();
    await getDb().insert(schema.memberships).values({ orgId: personal.id, userId: user.id, role: "owner" });
    await getDb().insert(schema.memberships).values({ orgId: acme.id, userId: user.id, role: "admin" });
    process.env.AUTH_DEV_BYPASS = "cy@acme.test";
    const v = await getViewer();
    expect(v?.org.id).toBe(acme.id);
    expect(v?.role).toBe("admin");
  });
});

describe("/api/orgs/switch", () => {
  async function person() {
    const [user] = await getDb().insert(schema.users).values({ email: "dee@acme.test" }).returning();
    const [personal] = await getDb().insert(schema.orgs).values({ slug: "u_dee", name: "dee@acme.test", kind: "personal" }).returning();
    const [acme] = await getDb().insert(schema.orgs).values({ slug: "acme", name: "Acme", kind: "company", plan: "team" }).returning();
    const [other] = await getDb().insert(schema.orgs).values({ slug: "other", name: "Other", kind: "company" }).returning();
    await getDb().insert(schema.memberships).values({ orgId: personal.id, userId: user.id, role: "owner" });
    await getDb().insert(schema.memberships).values({ orgId: acme.id, userId: user.id, role: "member" });
    return { user, personal, acme, other };
  }

  test("GET lists the person's orgs with the current one; 401 signed out", async () => {
    expect((await listOrgs()).status).toBe(401);
    const { personal, acme } = await person();
    process.env.AUTH_DEV_BYPASS = "dee@acme.test";
    const body = (await (await listOrgs()).json()) as { current: string; orgs: { id: string; kind: string; role: string }[] };
    expect(body.current).toBe(acme.id);
    expect(body.orgs.map((o) => [o.id, o.kind, o.role])).toEqual([[acme.id, "company", "member"], [personal.id, "personal", "owner"]]);
  });

  test("POST sets the cookie for an org the person is in and redirects same-site; refuses others", async () => {
    const { personal, other } = await person();
    process.env.AUTH_DEV_BYPASS = "dee@acme.test";
    const form = (orgId: string, returnTo: string) =>
      new Request("http://localhost/api/orgs/switch", { method: "POST", body: new URLSearchParams({ org_id: orgId, returnTo }), headers: { "content-type": "application/x-www-form-urlencoded" } });

    const ok = await switchOrg(form(personal.id, "/dashboard/people"));
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/dashboard/people");
    expect(ok.headers.get("set-cookie")).toContain(`mm_org=${personal.id}`);

    const evil = await switchOrg(form(personal.id, "https://evil.example/"));
    expect(evil.headers.get("location")).toBe("/dashboard");

    const foreign = await switchOrg(form(other.id, "/dashboard"));
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("set-cookie")).toBeNull();

    const bad = await switchOrg(form("not-an-id", "/dashboard"));
    expect(bad.status).toBe(400);

    const json = await switchOrg(new Request("http://localhost/api/orgs/switch", { method: "POST", body: JSON.stringify({ org_id: personal.id }), headers: { "content-type": "application/json" } }));
    expect(json.status).toBe(200);
    expect(await json.json()).toEqual({ ok: true, current: personal.id });
    expect(json.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await getDb().query.orgs.findFirst({ where: eq(schema.orgs.id, personal.id) }))?.kind).toBe("personal");
  });
});
