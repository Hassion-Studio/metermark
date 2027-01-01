/**
 * Role gating end to end: an API key minted by a *member* of a company org hits the Read API and the
 * MCP tools and gets the org's aggregates but nobody else's rows, while the org's seeded key (no
 * creator on record — an admin's) sees everyone. Also: a key whose creator left the org is refused.
 * Needs Postgres; skips cleanly without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as benchmarks } from "@/app/api/v1/benchmarks/route";
import { GET as overview } from "@/app/api/v1/overview/route";
import { GET as person } from "@/app/api/v1/people/[email]/route";
import { GET as people } from "@/app/api/v1/people/route";
import { GET as queryGet } from "@/app/api/v1/query/route";
import { GET as session } from "@/app/api/v1/sessions/[id]/route";
import { GET as sessions, POST as upload } from "@/app/api/v1/sessions/route";
import { getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import { dropOrg, post, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

type Handler = (req: Request, ctx?: { params: Promise<any> }) => Promise<Response>;
async function get(h: Handler, path: string, headers: Record<string, string>, params: Record<string, string> = {}) {
  const res = await h(new NextRequest(`http://localhost${path}`, { headers }), { params: Promise.resolve(params) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json };
}
async function call(name: string, args: Record<string, unknown>, headers: Record<string, string>) {
  const res = await mcp(new NextRequest("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
  const json: any = await res.json();
  return { isError: !!json.result?.isError, text: json.result?.content?.[0]?.text as string, structured: json.result?.structuredContent };
}

const ADA = "ada@roles.example", BO = "bo@roles.example", CY = "cy@roles.example";
const N = 24;

async function keyFor(orgId: string, userId: string): Promise<Record<string, string>> {
  const k = generateApiKey();
  await getDb().insert(schema.apiKeys).values({ orgId, userId, name: "member key", prefix: k.prefix, hash: k.hash });
  return { authorization: `Bearer ${k.key}` };
}

describe.skipIf(!dbUp)("roles: a member's key against the read API and MCP", () => {
  let t: TestOrg;
  let memberHeaders: Record<string, string>;
  let adminHeaders: Record<string, string>;
  let leaverHeaders: Record<string, string>;
  let leaverId: string;
  beforeAll(async () => {
    t = await seedOrg(); // orgs default to kind "company"; its seeded key has no creator → admin's
    const db = getDb();
    const now = Date.now();
    const rows = Array.from({ length: N }, (_, i) => sessionRecord(`roles-${i}`, {
      user_email: [ADA, BO, CY][i % 3], user_id: `vendor-${i % 3}`,
      intent: i % 2 ? "fix-bug" : "build-feature", intents: [{ label: i % 2 ? "fix-bug" : "build-feature", share: 1 }],
      started_at: new Date(now - (i + 1) * 3_600_000).toISOString(), ended_at: new Date(now - (i + 1) * 3_600_000 + 600_000).toISOString(),
      cost_usd: 0.5 + i * 0.1, commits: 1 + (i % 2), human_turns: 4,
      practice: { specified_upfront: 0.5, scoped_small: 0.5, used_tests: 0.5, verified_result: 0.5, iterated_blind: 0.2 },
    }));
    expect((await post(upload, "/api/v1/sessions", { sessions: rows }, t.headers)).status).toBe(200);
    const [bo] = await db.insert(schema.users).values({ email: BO, name: "Bo" }).returning();
    const [ada] = await db.insert(schema.users).values({ email: ADA, name: "Ada" }).returning();
    const [leaver] = await db.insert(schema.users).values({ email: "left@roles.example", name: "Left" }).returning();
    leaverId = leaver.id;
    await db.insert(schema.memberships).values([
      { orgId: t.org.id, userId: bo.id, role: "member" },
      { orgId: t.org.id, userId: ada.id, role: "admin" },
      { orgId: t.org.id, userId: leaver.id, role: "member" },
    ]);
    memberHeaders = await keyFor(t.org.id, bo.id);
    adminHeaders = await keyFor(t.org.id, ada.id);
    leaverHeaders = await keyFor(t.org.id, leaver.id);
    await db.delete(schema.memberships).where(eq(schema.memberships.userId, leaver.id));
  });
  afterAll(async () => {
    await dropOrg(t.org.id);
    await getDb().delete(schema.users).where(eq(schema.users.email, BO));
    await getDb().delete(schema.users).where(eq(schema.users.email, ADA));
    await getDb().delete(schema.users).where(eq(schema.users.id, leaverId));
  });

  test("overview: same totals for member and admin; access differs; nobody else named to the member", async () => {
    const m = await get(overview, "/api/v1/overview?period=30d", memberHeaders);
    const a = await get(overview, "/api/v1/overview?period=30d", adminHeaders);
    const seeded = await get(overview, "/api/v1/overview?period=30d", t.headers);
    expect(m.status).toBe(200);
    expect(m.json.access).toEqual({ scope: "self", email: BO });
    expect(a.json.access).toEqual({ scope: "org", email: null });
    expect(seeded.json.access).toEqual({ scope: "org", email: null });
    expect(m.json.totals.spend).toBe(a.json.totals.spend);
    expect(m.json.totals.sessions).toBe(N);
    expect(m.json.totals.people).toBe(3);
    expect(m.json.concentration.ranked.map((r: any) => r.person.email)).toEqual([BO]);
    expect(a.json.concentration.ranked.length).toBe(3);
    expect(JSON.stringify(m.json)).not.toContain(ADA);
    expect(JSON.stringify(m.json)).not.toContain(CY);
    expect(m.json.hint).toBeUndefined();
  });

  test("people and person: the member is alone; anyone else is 403 with the fixed message", async () => {
    const m = await get(people, "/api/v1/people", memberHeaders);
    expect(m.json.map((r: any) => r.person.email)).toEqual([BO]);
    expect((await get(people, "/api/v1/people", adminHeaders)).json.length).toBe(3);
    expect((await get(person, `/api/v1/people/${BO}`, memberHeaders, { email: BO })).status).toBe(200);
    const denied = await get(person, `/api/v1/people/${ADA}`, memberHeaders, { email: ADA });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe("forbidden");
    expect(denied.json.message).not.toContain(ADA);
    expect((await get(person, `/api/v1/people/${ADA}`, adminHeaders, { email: ADA })).status).toBe(200);
  });

  test("sessions: the member's ledger is theirs; someone else's id or email is 403", async () => {
    const m = await get(sessions, "/api/v1/sessions?period=30d&limit=500", memberHeaders);
    expect(m.json.total).toBe(N / 3);
    expect(m.json.sessions.every((s: any) => s.user_email === BO)).toBe(true);
    expect((await get(sessions, "/api/v1/sessions?period=30d&limit=500", adminHeaders)).json.total).toBe(N);
    expect((await get(sessions, `/api/v1/sessions?email=${ADA}`, memberHeaders)).status).toBe(403);
    expect((await get(session, "/api/v1/sessions/roles-1", memberHeaders, { id: "roles-1" })).status).toBe(200); // i=1 → BO
    const theirs = await get(session, "/api/v1/sessions/roles-0", memberHeaders, { id: "roles-0" }); // i=0 → ADA
    expect(theirs.status).toBe(403);
    expect((await get(session, "/api/v1/sessions/roles-0", adminHeaders, { id: "roles-0" })).status).toBe(200);
  });

  test("benchmarks and query: org cohorts, own rows, own answers", async () => {
    const m = await get(benchmarks, "/api/v1/benchmarks?period=30d", memberHeaders);
    const a = await get(benchmarks, "/api/v1/benchmarks?period=30d", adminHeaders);
    expect(m.json.sessions).toBe(a.json.sessions);
    expect(m.json.people.every((p: any) => p.email === BO)).toBe(true);
    expect((await get(benchmarks, `/api/v1/benchmarks?email=${ADA}`, memberHeaders)).status).toBe(403);
    const q = await get(queryGet, "/api/v1/query?q=Which%20project%20cost%20the%20most%20this%20period%3F", memberHeaders);
    expect(q.status).toBe(200);
    expect(q.json.scope).toBe("self");
    expect((await get(queryGet, "/api/v1/query?q=Which%20project%20cost%20the%20most%20this%20period%3F", adminHeaders)).json.scope).toBe("org");
  });

  test("MCP: the same gating through the tools, as tool errors", async () => {
    const lp = await call("list_people", {}, memberHeaders);
    expect(lp.isError).toBe(false);
    expect(lp.structured.access.scope).toBe("self");
    expect(lp.structured.people.map((r: any) => r.person.email)).toEqual([BO]);
    const gp = await call("get_person", { email: ADA }, memberHeaders);
    expect(gp.isError).toBe(true);
    expect(gp.text).toContain("members see their own");
    expect(gp.text).not.toContain(ADA);
    const gs = await call("get_session", { session_id: "roles-0" }, memberHeaders);
    expect(gs.isError).toBe(true);
    const ls = await call("list_sessions", { limit: 500 }, memberHeaders);
    expect(ls.structured.total).toBe(N / 3);
    expect((await call("list_people", {}, adminHeaders)).structured.people.length).toBe(3);
  });

  test("a key whose creator left the org is refused", async () => {
    const r = await get(overview, "/api/v1/overview", leaverHeaders);
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("forbidden");
  });
});

describe.skipIf(!dbUp)("empty org: the hint rides on every answer", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg(); });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("overview and the MCP tools say what to run", async () => {
    const o = await get(overview, "/api/v1/overview", t.headers);
    expect(o.status).toBe(200);
    expect(o.json.hint).toContain("curl -fsSL http://localhost:3000/install | sh");
    for (const [name, args] of [["get_overview", {}], ["list_people", {}], ["list_sessions", {}], ["query_benchmarks", {}], ["ask", { question: "Daily spend for the last 14 days" }], ["get_taxonomy", {}]] as const) {
      const r = await call(name, args, t.headers);
      expect(r.isError).toBe(false);
      expect(r.structured.hint).toContain("cannot read a laptop");
    }
  });
});
