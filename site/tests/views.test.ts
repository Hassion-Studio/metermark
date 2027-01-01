/**
 * Saved dashboard views (/api/v1/views): who can open, edit and delete a view at each scope, the
 * team stamp from the roster, validation of the card refs, and tenancy between orgs.
 */
import { resetDb, setupDb, signIn, withBearer } from "./auth-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { closeDb, getDb, schema } from "@/db/client";
import { authenticate } from "@/lib/auth/request";
import { DELETE as del, GET as list, PATCH as patch, POST as create } from "@/app/api/v1/views/route";
import type { ViewSummary } from "@/lib/views/service";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const body = (method: string, b?: unknown): RequestInit => ({ method, ...(b === undefined ? {} : { body: JSON.stringify(b), headers: { "content-type": "application/json" } }) });
const CARDS = [{ id: "org.sentence" }, { id: "cost.teams", span: 6 }];

/** An org with an owner and two members; ada and bo are on Platform, cy on Data. */
async function org(slug = "ACME") {
  const tok = async (who: string) => signIn({ email: `${who}@${slug.toLowerCase()}.test`, org: slug });
  const owner = await tok("owner"), ada = await tok("ada"), bo = await tok("bo"), cy = await tok("cy");
  const p = await authenticate(withBearer(owner));
  for (const t of [ada, bo, cy]) await authenticate(withBearer(t));
  await getDb().insert(schema.people).values([
    { orgId: p.orgId, email: `ada@${slug.toLowerCase()}.test`, name: "Ada", team: "Platform" },
    { orgId: p.orgId, email: `BO@${slug.toLowerCase()}.test`, name: "Bo", team: "Platform" },
    { orgId: p.orgId, email: `cy@${slug.toLowerCase()}.test`, name: "Cy", team: "Data" },
  ]);
  return { owner, ada, bo, cy, orgId: p.orgId };
}
async function save(token: string, b: unknown): Promise<{ status: number; view: ViewSummary }> {
  const res = await create(withBearer(token, "/api/v1/views", body("POST", b)));
  return { status: res.status, view: (await res.json()) as ViewSummary };
}
async function titles(token: string): Promise<string[]> {
  const res = await list(withBearer(token, "/api/v1/views"));
  expect(res.status).toBe(200);
  return ((await res.json()) as ViewSummary[]).map((v) => v.title).sort();
}

describe("scopes", () => {
  test("me is private, team follows the roster, org is everyone's", async () => {
    const o = await org();
    expect((await save(o.ada, { name: "mine", cards: CARDS })).status).toBe(201);
    const t = await save(o.ada, { name: "platform", cards: CARDS, scope: "team" });
    expect(t.status).toBe(201);
    expect(t.view.team).toBe("Platform");
    await save(o.ada, { name: "everyone", cards: CARDS, scope: "org" });

    expect(await titles(o.ada)).toEqual(["everyone", "mine", "platform"]);
    expect(await titles(o.bo)).toEqual(["everyone", "platform"]); // roster email matched case-insensitively
    expect(await titles(o.cy)).toEqual(["everyone"]);
    expect(await titles(o.owner)).toEqual(["everyone"]); // an owner cannot open a private view either
  });

  test("team scope needs a team on the roster", async () => {
    const o = await org();
    const res = await create(withBearer(o.owner, "/api/v1/views", body("POST", { name: "x", cards: CARDS, scope: "team" })));
    expect(res.status).toBe(422);
  });

  test("views never cross orgs", async () => {
    const a = await org("ACME"), b = await org("GLOBEX");
    const { view } = await save(a.ada, { name: "acme wide", cards: CARDS, scope: "org" });
    expect(await titles(b.ada)).toEqual([]);
    expect((await patch(withBearer(b.ada, `/api/v1/views?id=${view.id}`, body("PATCH", { name: "stolen" })))).status).toBe(404);
    expect((await del(withBearer(b.owner, `/api/v1/views?id=${view.id}`, body("DELETE")))).status).toBe(404);
  });
});

describe("editing and deleting", () => {
  test("only the owner edits; changing scope re-stamps the team", async () => {
    const o = await org();
    const { view } = await save(o.ada, { name: "draft", cards: CARDS, scope: "org" });
    expect((await patch(withBearer(o.bo, `/api/v1/views?id=${view.id}`, body("PATCH", { name: "mine now" })))).status).toBe(403);
    const res = await patch(withBearer(o.ada, `/api/v1/views?id=${view.id}`, body("PATCH", { name: "final", scope: "team", cards: [{ id: "mix.intent", span: 12 }] })));
    expect(res.status).toBe(200);
    const v = (await res.json()) as ViewSummary;
    expect([v.title, v.scope, v.team, v.cards]).toEqual(["final", "team", "Platform", [{ id: "mix.intent", span: 12 }]]);
    expect(await titles(o.cy)).toEqual([]);
  });

  test("an admin may delete a shared view but not a private one", async () => {
    const o = await org();
    const shared = (await save(o.ada, { name: "shared", cards: CARDS, scope: "org" })).view;
    const priv = (await save(o.ada, { name: "private", cards: CARDS })).view;
    expect(shared.can_delete).toBe(true);
    expect((await del(withBearer(o.bo, `/api/v1/views?id=${shared.id}`, body("DELETE")))).status).toBe(403);
    expect((await del(withBearer(o.owner, `/api/v1/views?id=${priv.id}`, body("DELETE")))).status).toBe(404);
    expect((await del(withBearer(o.owner, `/api/v1/views?id=${shared.id}`, body("DELETE")))).status).toBe(204);
    expect(await titles(o.ada)).toEqual(["private"]);
  });
});

describe("validation", () => {
  test("refuses bad card refs, unknown fields and empty boards", async () => {
    const o = await org();
    for (const b of [
      { name: "x", cards: [] },
      { name: "x", cards: [{ id: "<script>" }] },
      { name: "x", cards: [{ id: "org.sentence", span: 3 }] },
      { name: "x", cards: CARDS, numbers: [1, 2, 3] },
      { name: "", cards: CARDS },
      { name: "x", cards: CARDS, scope: "world" },
      { name: "x", cards: Array.from({ length: 41 }, () => ({ id: "org.sentence" })) },
    ]) expect((await create(withBearer(o.ada, "/api/v1/views", body("POST", b)))).status).toBe(422);
    expect((await patch(withBearer(o.ada, "/api/v1/views?id=not-a-uuid", body("PATCH", { name: "y" })))).status).toBe(422);
  });

  test("unauthenticated calls are refused", async () => {
    expect((await list(new Request("http://localhost/api/v1/views"))).status).toBe(401);
  });
});
