/**
 * Enrollment keys (docs/mdm.md §2): `mm_enroll_…`, minted by owners and admins in Settings → Machines,
 * accepted only by the agent's upload and classify routes (and `me`), refused with 403 everywhere else.
 */
import { req, resetDb, setupDb, signIn, withBearer } from "./auth-helpers";
import { PROFILE_VERSION } from "@metermark/core/thinking";
process.env.MODEL_BACKEND = "mock";
import { meta, prompts, sessionRecord } from "./classify-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { ApiError, ApiKeyCreated, ApiKeySummary, ClassifyResponse, MeResponse } from "@metermark/core/wire";
import { closeDb, getDb, schema } from "@/db/client";
import { generateApiKey, looksLikeApiKey, looksLikeEnrollmentKey, scopeOfKey } from "@/lib/auth/keys";
import { AuthError, authenticate, INGEST_ROUTES, ingestRouteAllows } from "@/lib/auth/request";
import { DELETE as revokeKey, GET as listKeys, POST as createKey } from "@/app/api/v1/keys/route";
import { GET as me } from "@/app/api/v1/me/route";
import { GET as readSessions, POST as upload } from "@/app/api/v1/sessions/route";
import { POST as classify } from "@/app/api/v1/classify/route";
import { GET as overview } from "@/app/api/v1/overview/route";
import { POST as mcp } from "@/app/api/mcp/route";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const json = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

/** A company org with an owner and a member, as the JWT path creates them (first member owner, second member). */
async function company() {
  const owner = await signIn({ email: "owner@fleet.test", org: "Fleet Co" });
  const member = await signIn({ email: "member@fleet.test", org: "Fleet Co" });
  const p = await authenticate(withBearer(owner));
  await authenticate(withBearer(member));
  return { owner, member, orgId: p.orgId };
}

async function mint(token: string, name = "Jamf — engineering"): Promise<ApiKeyCreated> {
  const res = await createKey(withBearer(token, "/api/v1/keys", json({ name, scope: "ingest" })));
  expect(res.status).toBe(201);
  return (await res.json()) as ApiKeyCreated;
}

async function expectAuthError(p: Promise<unknown>, status: 401 | 403) {
  let caught: unknown;
  try { await p; } catch (e) { caught = e; }
  expect(caught).toBeInstanceOf(AuthError);
  expect((caught as AuthError).status).toBe(status);
}

describe("keys.ts", () => {
  test("an enrollment key has its own prefix and the ingest scope; both kinds look like ours", () => {
    const k = generateApiKey("ingest");
    expect(k.key).toMatch(/^mm_enroll_[A-Za-z0-9]{32}$/);
    expect(k.prefix).toBe(k.key.slice(0, 12));
    expect(k.scopes).toEqual(["ingest"]);
    expect(looksLikeApiKey(k.key)).toBe(true);
    expect(looksLikeEnrollmentKey(k.key)).toBe(true);
    const full = generateApiKey();
    expect(full.key).toMatch(/^mm_test_[A-Za-z0-9]{32}$/);
    expect(full.scopes).toEqual([]);
    expect(looksLikeEnrollmentKey(full.key)).toBe(false);
    expect(scopeOfKey({ scopes: ["ingest"] })).toBe("ingest");
    expect(scopeOfKey({ scopes: [] })).toBe("full");
    expect(scopeOfKey({ scopes: null })).toBe("full");
  });
  test("the ingest allowlist is exact: method and path", () => {
    expect(INGEST_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /api/v1/sessions", "POST /api/v1/classify", "GET /api/v1/me"]);
    expect(ingestRouteAllows(req("/api/v1/sessions", { method: "POST" }))).toBe(true);
    expect(ingestRouteAllows(req("/api/v1/sessions/", { method: "post" }))).toBe(true);
    expect(ingestRouteAllows(req("/api/v1/sessions"))).toBe(false); // GET is the read API
    expect(ingestRouteAllows(req("/api/v1/sessions/abc", { method: "POST" }))).toBe(false);
    expect(ingestRouteAllows(req("/api/v1/classify", { method: "POST" }))).toBe(true);
    expect(ingestRouteAllows(req("/api/v1/me"))).toBe(true);
    expect(ingestRouteAllows(req("/api/v1/keys"))).toBe(false);
    expect(ingestRouteAllows(req("/api/mcp", { method: "POST" }))).toBe(false);
  });
});

describe("Settings → Machines → Enrollment keys (/api/v1/keys)", () => {
  test("an owner mints one; it lists under scope=ingest with who created it, and not among API keys", async () => {
    const { owner } = await company();
    const k = await mint(owner);
    expect(k.key).toMatch(/^mm_enroll_[A-Za-z0-9]{32}$/);
    expect(k).toMatchObject({ name: "Jamf — engineering", scope: "ingest", created_by: "owner@fleet.test", last_used_at: null });
    const ingest = (await (await listKeys(withBearer(owner, "/api/v1/keys?scope=ingest"))).json()) as ApiKeySummary[];
    expect(ingest.map((x) => x.id)).toEqual([k.id]);
    expect(ingest[0]).not.toHaveProperty("key");
    const full = (await (await listKeys(withBearer(owner, "/api/v1/keys?scope=full"))).json()) as ApiKeySummary[];
    expect(full).toEqual([]);
    const all = (await (await listKeys(withBearer(owner, "/api/v1/keys"))).json()) as ApiKeySummary[];
    expect(all.map((x) => x.scope)).toEqual(["ingest"]);
    expect((await listKeys(withBearer(owner, "/api/v1/keys?scope=nope"))).status).toBe(422);
    // an ordinary key from the same form has scope full
    const plain = await createKey(withBearer(owner, "/api/v1/keys", json({ name: "ci" })));
    expect(((await plain.json()) as ApiKeyCreated).scope).toBe("full");
  });

  test("a member can neither create nor revoke enrollment keys; an owner revokes and the key dies", async () => {
    const { owner, member } = await company();
    const denied = await createKey(withBearer(member, "/api/v1/keys", json({ name: "rogue", scope: "ingest" })));
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as ApiError).error).toBe("forbidden");
    // a member may still mint an ordinary key for themselves
    expect((await createKey(withBearer(member, "/api/v1/keys", json({ name: "mine" })))).status).toBe(201);
    const k = await mint(owner);
    expect((await revokeKey(withBearer(member, `/api/v1/keys?id=${k.id}`, { method: "DELETE" }))).status).toBe(403);
    expect((await me(withBearer(k.key))).status).toBe(200);
    expect((await revokeKey(withBearer(owner, `/api/v1/keys?id=${k.id}`, { method: "DELETE" }))).status).toBe(204);
    expect((await me(withBearer(k.key))).status).toBe(401);
    await expectAuthError(authenticate(withBearer(k.key)), 401);
  });
});

describe("an enrollment key on the wire", () => {
  test("is a machine: org yes, no person, no role; accepted on the ingest routes and refused elsewhere before any route code", async () => {
    const { owner, orgId } = await company();
    const k = await mint(owner);
    const p = await authenticate(withBearer(k.key, "/api/v1/sessions", { method: "POST" }));
    expect(p).toMatchObject({ orgId, via: "api_key", scope: "ingest", userId: null, role: null, apiKeyId: k.id, apiKey: { id: k.id, name: "Jamf — engineering", scope: "ingest" } });
    expect(p.user ?? null).toBeNull();
    expect((await authenticate(withBearer(k.key, "/api/v1/classify", { method: "POST" }))).scope).toBe("ingest");
    expect((await authenticate(withBearer(k.key, "/api/v1/me"))).scope).toBe("ingest");
    for (const path of ["/api/v1/sessions", "/api/v1/overview", "/api/v1/people", "/api/v1/keys", "/api/mcp", "/api/v1/query?q=x"]) {
      await expectAuthError(authenticate(withBearer(k.key, path)), 403);
    }
    await expectAuthError(authenticate(withBearer(k.key, "/api/v1/keys", json({ name: "x" }))), 403);
  });

  test("can upload and classify, and `me` names it; the read API, MCP and key management answer 403", async () => {
    const { owner, orgId } = await company();
    const k = await mint(owner, "Kandji — laptops");
    const headers = { authorization: `Bearer ${k.key}`, "content-type": "application/json" };

    const up = await upload(new Request("http://localhost/api/v1/sessions", { method: "POST", headers, body: JSON.stringify({ sessions: [sessionRecord("enroll-1"), sessionRecord("enroll-2")] }) }));
    expect(up.status).toBe(200);
    expect(await up.json()).toEqual({ sessions: 2, unchanged: 0, usage_days: 0, profile_version: PROFILE_VERSION });
    const rows = await getDb().select().from(schema.sessions).where(eq(schema.sessions.orgId, orgId));
    expect(rows.map((r) => r.sessionId).sort()).toEqual(["enroll-1", "enroll-2"]);

    const cl = await classify(new Request("http://localhost/api/v1/classify", { method: "POST", headers, body: JSON.stringify({ sessions: [{ record: meta("enroll-1"), prompts: prompts(4) }] }) }));
    expect(cl.status).toBe(200);
    const out = (await cl.json()) as ClassifyResponse;
    expect(out.results.map((r) => r.session_id)).toEqual(["enroll-1"]);
    expect(out.quota.used).toBe(1);
    const events = await getDb().select().from(schema.classifyEvents).where(and(eq(schema.classifyEvents.orgId, orgId), eq(schema.classifyEvents.apiKeyId, k.id)));
    expect(events).toHaveLength(1);
    expect(events[0].userId).toBeNull(); // a machine, not the admin who minted the key

    const who = await me(withBearer(k.key));
    expect(who.status).toBe(200);
    const body = (await who.json()) as MeResponse;
    expect(body.user).toBeNull();
    expect(body.role).toBeNull();
    expect(body.org.id).toBe(orgId);
    expect(body.key).toEqual({ id: k.id, name: "Kandji — laptops", scope: "ingest" });
    expect(body.quota.used).toBe(1);

    const refused = [
      await readSessions(withBearer(k.key, "/api/v1/sessions?period=30d")),
      await overview(withBearer(k.key, "/api/v1/overview?period=30d")),
      await listKeys(withBearer(k.key, "/api/v1/keys")),
      await mcp(withBearer(k.key, "/api/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/list" }))),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      const e = (await r.json()) as ApiError;
      expect(e.error).toBe("forbidden");
      expect(e.message).toContain("enrollment key");
    }
    // the last_used_at column moves, so Settings can show it
    await new Promise((r) => setTimeout(r, 50));
    const row = await getDb().query.apiKeys.findFirst({ where: eq(schema.apiKeys.id, k.id) });
    expect(row?.lastUsedAt).not.toBeNull();
  });

  test("outlives the admin who created it, unlike an API key", async () => {
    const { owner, member, orgId } = await company();
    const enroll = await mint(owner);
    const api = (await (await createKey(withBearer(owner, "/api/v1/keys", json({ name: "owner's key" })))).json()) as ApiKeyCreated;
    // the owner leaves the org
    const ownerUser = await getDb().query.users.findFirst({ where: eq(schema.users.email, "owner@fleet.test") });
    await getDb().delete(schema.memberships).where(and(eq(schema.memberships.orgId, orgId), eq(schema.memberships.userId, ownerUser!.id)));
    expect((await me(withBearer(enroll.key))).status).toBe(200);
    expect((await me(withBearer(api.key))).status).toBe(403);
    // the panel still lists it (created_by kept) for the remaining admins
    void member;
  });
});
