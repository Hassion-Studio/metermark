/**
 * The access log (lib/audit.ts) end to end: an owner's or admin's read of someone else's detail —
 * through the Read API, the MCP tools, or the dashboard's person page — writes one row naming the
 * actor, the subject and the channel; reading oneself, and a member reading anything, writes none.
 * `GET /api/v1/audit` pages it for owners and admins and refuses members. `GET /api/v1/export`
 * streams the ledger in the same role-gated shape and is itself logged.
 * Needs Postgres; skips cleanly without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as audit } from "@/app/api/v1/audit/route";
import { GET as benchmarks } from "@/app/api/v1/benchmarks/route";
import { GET as exportGet } from "@/app/api/v1/export/route";
import { GET as person } from "@/app/api/v1/people/[email]/route";
import { GET as queryGet } from "@/app/api/v1/query/route";
import { GET as session } from "@/app/api/v1/sessions/[id]/route";
import { GET as sessions, POST as upload } from "@/app/api/v1/sessions/route";
import { getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import type { Viewer } from "@/lib/auth/viewer";
import { personForViewer } from "@/lib/data/access";
import { usageDayToRow } from "@/lib/data/rows";
import { drainDeferred } from "@/lib/http";
import { peopleNamed } from "@/lib/query/service";
import { dropOrg, post, seedOrg, sessionRecord, usageDay, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

type Handler = (req: Request, ctx?: { params: Promise<any> }) => Promise<Response>;
async function get(h: Handler, path: string, headers: Record<string, string>, params: Record<string, string> = {}) {
  const res = await h(new NextRequest(`http://localhost${path}`, { headers }), { params: Promise.resolve(params) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  await drainDeferred();
  return { status: res.status, json, text, headers: res.headers };
}
async function call(name: string, args: Record<string, unknown>, headers: Record<string, string>) {
  const res = await mcp(new NextRequest("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
  const json: any = await res.json();
  await drainDeferred();
  return { isError: !!json.result?.isError, text: json.result?.content?.[0]?.text as string, structured: json.result?.structuredContent };
}

const ADA = "ada@audit.example", BO = "bo@audit.example", CY = "cy@audit.example";
const N = 24;
const DAY = new Date().toISOString().slice(0, 10);

async function keyFor(orgId: string, userId: string) {
  const k = generateApiKey();
  const [row] = await getDb().insert(schema.apiKeys).values({ orgId, userId, name: "audit key", prefix: k.prefix, hash: k.hash }).returning({ id: schema.apiKeys.id });
  return { id: row.id, headers: { authorization: `Bearer ${k.key}` } };
}

describe.skipIf(!dbUp)("access log: cross-person reads by owners and admins", () => {
  let t: TestOrg;
  let ada: { id: string; email: string; name: string | null };
  let bo: { id: string; email: string; name: string | null };
  let admin: { id: string; headers: Record<string, string> };
  let member: { id: string; headers: Record<string, string> };

  const rows = async () => getDb().query.auditLog.findMany({ where: eq(schema.auditLog.orgId, t.org.id), orderBy: [asc(schema.auditLog.id)] });
  const clear = async () => { await getDb().delete(schema.auditLog).where(eq(schema.auditLog.orgId, t.org.id)); };
  const viewerFor = (u: { id: string; email: string; name: string | null }, role: "admin" | "member"): Viewer => ({
    user: u, role, via: "session",
    org: { id: t.org.id, slug: t.org.slug, name: t.org.name, plan: t.org.plan, kind: t.org.kind, quotaOverride: t.org.quotaOverride, seatCount: t.org.seatCount },
  });

  beforeAll(async () => {
    t = await seedOrg(); // kind "company"; its seeded key has no creator on record → an admin's
    const db = getDb();
    const now = Date.now();
    const recs = Array.from({ length: N }, (_, i) => sessionRecord(`audit-${i}`, {
      user_email: [ADA, BO, CY][i % 3], user_id: `vendor-${i % 3}`,
      intent: i % 2 ? "fix-bug" : "build-feature", intents: [{ label: i % 2 ? "fix-bug" : "build-feature", share: 1 }],
      started_at: new Date(now - (i + 1) * 3_600_000).toISOString(), ended_at: new Date(now - (i + 1) * 3_600_000 + 600_000).toISOString(),
      cost_usd: 0.5 + i * 0.1, commits: 1 + (i % 2), human_turns: 4,
      practice: { specified_upfront: 0.5, scoped_small: 0.5, used_tests: 0.5, verified_result: 0.5, iterated_blind: 0.2 },
    }));
    expect((await post(upload, "/api/v1/sessions", { sessions: recs }, t.headers)).status).toBe(200);
    await db.insert(schema.usageDays).values([usageDayToRow(t.org.id, usageDay(ADA, DAY)), usageDayToRow(t.org.id, usageDay(BO, DAY))]);
    const [a] = await db.insert(schema.users).values({ email: ADA, name: "Ada" }).returning();
    const [b] = await db.insert(schema.users).values({ email: BO, name: "Bo" }).returning();
    ada = { id: a.id, email: a.email, name: a.name };
    bo = { id: b.id, email: b.email, name: b.name };
    await db.insert(schema.memberships).values([{ orgId: t.org.id, userId: a.id, role: "admin" }, { orgId: t.org.id, userId: b.id, role: "member" }]);
    admin = await keyFor(t.org.id, a.id);
    member = await keyFor(t.org.id, b.id);
  });
  afterAll(async () => {
    await dropOrg(t.org.id);
    await getDb().delete(schema.users).where(eq(schema.users.email, ADA));
    await getDb().delete(schema.users).where(eq(schema.users.email, BO));
  });

  test("get_person: opening someone else is one row — actor, subject, channel, request id; opening oneself is none", async () => {
    await clear();
    expect((await get(person, `/api/v1/people/${BO}`, { ...admin.headers, "x-request-id": "req-audit-1" }, { email: BO })).status).toBe(200);
    let r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ action: "get_person", subjectEmail: BO, subjectSessionId: null, via: "api", requestId: "req-audit-1", actorUserId: ada.id, actorApiKeyId: admin.id });
    expect((await get(person, `/api/v1/people/${ADA}`, admin.headers, { email: ADA })).status).toBe(200);
    expect((await rows()).length).toBe(1);
    // A person the org has never seen is a 404 and not a row.
    expect((await get(person, "/api/v1/people/nobody@audit.example", admin.headers, { email: "nobody@audit.example" })).status).toBe(404);
    r = await rows();
    expect(r.length).toBe(1);
  });

  test("a member is never logged: themselves is 200 and no row, anyone else is 403 and no row", async () => {
    await clear();
    expect((await get(person, `/api/v1/people/${BO}`, member.headers, { email: BO })).status).toBe(200);
    expect((await get(person, `/api/v1/people/${ADA}`, member.headers, { email: ADA })).status).toBe(403);
    expect((await get(sessions, `/api/v1/sessions?email=${BO}`, member.headers)).status).toBe(200);
    expect((await get(session, "/api/v1/sessions/audit-1", member.headers, { id: "audit-1" })).status).toBe(200); // i=1 → BO
    expect((await get(benchmarks, `/api/v1/benchmarks?email=${BO}`, member.headers)).status).toBe(200);
    expect((await get(queryGet, "/api/v1/query?q=Which%20project%20cost%20the%20most%20this%20period%3F", member.headers)).status).toBe(200);
    expect((await rows()).length).toBe(0);
  });

  test("list_sessions filtered to someone else, get_session of their session, benchmarks centred on them", async () => {
    await clear();
    expect((await get(sessions, `/api/v1/sessions?email=${BO}&period=30d`, admin.headers)).json.total).toBe(N / 3);
    expect((await get(sessions, `/api/v1/sessions?email=${ADA}&period=30d`, admin.headers)).status).toBe(200); // own: not logged
    expect((await get(sessions, "/api/v1/sessions?email=nobody@audit.example", admin.headers)).json.total).toBe(0); // nobody: not logged
    expect((await get(sessions, "/api/v1/sessions?period=30d", admin.headers)).json.total).toBe(N); // unfiltered ledger: not a person read
    expect((await get(session, "/api/v1/sessions/audit-2", admin.headers, { id: "audit-2" })).status).toBe(200); // i=2 → CY
    expect((await get(session, "/api/v1/sessions/audit-0", admin.headers, { id: "audit-0" })).status).toBe(200); // i=0 → ADA, own
    expect((await get(benchmarks, `/api/v1/benchmarks?email=${CY}&period=30d`, admin.headers)).status).toBe(200);
    expect((await get(benchmarks, "/api/v1/benchmarks?period=30d", admin.headers)).status).toBe(200); // org cohorts: not a person read
    const r = await rows();
    expect(r.map((x) => [x.action, x.subjectEmail, x.subjectSessionId])).toEqual([
      ["list_sessions", BO, null],
      ["get_session", CY, "audit-2"],
      ["benchmarks", CY, null],
    ]);
    expect(r.every((x) => x.via === "api" && x.actorUserId === ada.id)).toBe(true);
  });

  test("a key with no creator on record is logged by key id, with no user", async () => {
    await clear();
    expect((await get(person, `/api/v1/people/${BO}`, t.headers, { email: BO })).status).toBe(200);
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ actorUserId: null, actorApiKeyId: t.apiKeyId, subjectEmail: BO, via: "api" });
  });

  test("MCP tools log through the same layer, channel mcp", async () => {
    await clear();
    expect((await call("get_person", { email: BO }, admin.headers)).isError).toBe(false);
    expect((await call("get_person", { email: ADA }, admin.headers)).isError).toBe(false); // own
    expect((await call("list_sessions", { email: CY }, admin.headers)).isError).toBe(false);
    expect((await call("get_session", { session_id: "audit-1" }, admin.headers)).isError).toBe(false); // BO's
    expect((await call("get_person", { email: BO }, member.headers)).isError).toBe(false); // member, self
    expect((await call("get_person", { email: ADA }, member.headers)).isError).toBe(true); // member, refused
    const r = await rows();
    expect(r.map((x) => [x.action, x.subjectEmail, x.subjectSessionId, x.via])).toEqual([
      ["get_person", BO, null, "mcp"],
      ["list_sessions", CY, null, "mcp"],
      ["get_session", BO, "audit-1", "mcp"],
    ]);
  });

  test("the dashboard's person page logs via dashboard; one's own page and a member's page do not", async () => {
    await clear();
    expect((await personForViewer(viewerFor(ada, "admin"), BO)).person?.email).toBe(BO);
    expect((await personForViewer(viewerFor(ada, "admin"), ADA)).person?.email).toBe(ADA);
    expect((await personForViewer(viewerFor(bo, "member"), BO)).person?.email).toBe(BO);
    expect((await personForViewer(viewerFor(bo, "member"), ADA)).person).toBeNull();
    await drainDeferred();
    const r = await rows();
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ action: "get_person", subjectEmail: BO, via: "dashboard", actorUserId: ada.id, actorApiKeyId: null });
  });

  test("ask: rows that name people are a read of each of them; the question itself is never stored", async () => {
    await clear();
    const canary = `CANARY-${Math.random().toString(36).slice(2)}`;
    const q = await get(queryGet, `/api/v1/query?q=${encodeURIComponent(`${canary} which project cost the most this period?`)}`, admin.headers);
    expect(q.status).toBe(200);
    // The catalogue's answers are keyed by project, intent, model and team — none names a person — so nothing is logged today...
    expect((await rows()).length).toBe(0);
    // ...and when an answer does, each named person is a subject, the asker is not, and unknown strings are ignored.
    const ds = { people: [{ email: ADA, name: "Ada", team: "—", role: "eng" as const }], sessions: [], usageDays: [], viewer: { scope: "org" as const, email: null } } as any;
    expect(peopleNamed(ds, [["Ada", ADA.toUpperCase(), 3], ["nobody", "x@y.z", 1], [ADA, 2]])).toEqual([{ email: ADA }]);
    expect(JSON.stringify(await rows())).not.toContain(canary);
  });

  test("GET /api/v1/audit: owners and admins page it newest first; members are refused; export is logged", async () => {
    await clear();
    expect((await get(person, `/api/v1/people/${BO}`, admin.headers, { email: BO })).status).toBe(200);
    expect((await get(person, `/api/v1/people/${CY}`, { ...admin.headers, "x-request-id": "req-last" }, { email: CY })).status).toBe(200);
    const page = await get(audit, "/api/v1/audit?limit=1", admin.headers);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.json.total).toBe(2);
    expect(page.json.limit).toBe(1);
    expect(page.json.entries.length).toBe(1);
    expect(page.json.entries[0]).toMatchObject({
      action: "get_person", via: "api", request_id: "req-last",
      actor: { user: { id: ada.id, email: ADA, name: "Ada" }, api_key: { id: admin.id, name: "audit key" } },
      subject: { email: CY, session_id: null },
    });
    expect(page.json.entries[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(Object.keys(page.json.entries[0]).sort()).toEqual(["action", "actor", "at", "id", "request_id", "subject", "via"]);
    expect((await get(audit, "/api/v1/audit?limit=1&offset=1", admin.headers)).json.entries[0].subject.email).toBe(BO);
    expect((await get(audit, "/api/v1/audit", t.headers)).status).toBe(200); // the seeded (admin's) key
    const denied = await get(audit, "/api/v1/audit", member.headers);
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe("forbidden");
    expect((await get(audit, "/api/v1/audit?limit=0", admin.headers)).status).toBe(422);
    // Reading the log is not itself logged.
    expect((await rows()).length).toBe(2);
  });

  test("GET /api/v1/export: the org for an admin, own rows for a member, no laptop paths, logged once for the admin", async () => {
    await clear();
    const a = await get(exportGet, "/api/v1/export", admin.headers);
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toContain("application/json");
    expect(a.headers.get("content-disposition")).toMatch(/^attachment; filename="metermark-.*\.json"$/);
    expect(Object.keys(a.json)).toEqual(["org", "access", "exported_at", "counts", "sessions", "usage_days"]);
    expect(a.json.org).toEqual({ id: t.org.id, slug: t.org.slug, name: t.org.name, kind: "company" });
    expect(a.json.access).toEqual({ scope: "org", email: null });
    expect(a.json.counts).toEqual({ sessions: N, usage_days: 2 });
    expect(a.json.sessions.length).toBe(N);
    expect(a.json.usage_days.length).toBe(2);
    expect(new Set(a.json.sessions.map((s: any) => s.user_email))).toEqual(new Set([ADA, BO, CY]));
    for (const s of a.json.sessions) {
      expect(s.session_id).toMatch(/^audit-\d+$/);
      expect("source_path" in s || "cwd" in s || "classifier_raw" in s).toBe(false);
    }
    expect(a.json.usage_days[0]).toMatchObject({ user_email: expect.any(String), day: DAY, cost_usd: 0.5 });

    const m = await get(exportGet, "/api/v1/export", member.headers);
    expect(m.status).toBe(200);
    expect(m.json.access).toEqual({ scope: "self", email: BO });
    expect(m.json.counts).toEqual({ sessions: N / 3, usage_days: 1 });
    expect(m.json.sessions.every((s: any) => s.user_email === BO)).toBe(true);
    expect(m.json.usage_days.every((u: any) => u.user_email === BO)).toBe(true);
    expect(m.text).not.toContain(ADA);
    expect(m.text).not.toContain(CY);

    const r = await rows();
    expect(r.map((x) => [x.action, x.subjectEmail, x.actorUserId])).toEqual([["export", null, ada.id]]);
  });
});
