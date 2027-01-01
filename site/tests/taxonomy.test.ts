/**
 * The org label schema end to end: who may draft and publish, what validation refuses, a publish that
 * re-labels stored history by rule, the classifier answering described values (mock backend), uploads
 * that re-apply rules and never overwrite a person's correction, and what the agent is told on /me.
 */
import { resetDb, setupDb, signIn, withBearer } from "./auth-helpers";
import { sessionRecord } from "./classify-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { ClassifyResponse, MeResponse } from "@metermark/core/wire";
import type { Dimension } from "@metermark/core/dimensions";
import { closeDb, getDb, schema } from "@/db/client";
import { authenticate } from "@/lib/auth/request";
import { rowToSession } from "@/lib/data/rows";
import { draftFromWords, type SchemaView } from "@/lib/taxonomy/service";
import { DELETE as discard, GET as readSchema, PUT as saveDraft } from "@/app/api/v1/taxonomy/schema/route";
import { POST as publish } from "@/app/api/v1/taxonomy/publish/route";
import { POST as suggest } from "@/app/api/v1/taxonomy/suggest/route";
import { GET as readTaxonomy } from "@/app/api/v1/taxonomy/route";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { POST as classify } from "@/app/api/v1/classify/route";
import { POST as correct } from "@/app/api/v1/corrections/route";
import { GET as me } from "@/app/api/v1/me/route";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
const call = async <T,>(h: (r: Request) => Promise<Response>, token: string, path: string, method: string, body?: unknown) => { const r = await h(withBearer(token, path, json(method, body))); return { status: r.status, body: (await r.json().catch(() => null)) as T }; };

const CUSTOMER: Dimension = {
  key: "customer", name: "Customer", description: "Which customer the work was for.",
  values: [
    { key: "acme", name: "Acme", description: "Work for Acme.", rules: [{ field: "repo", op: "prefix", value: "acme-" }] },
    { key: "globex", name: "Globex", description: "Work for Globex.", rules: [{ field: "branch", op: "prefix", value: "globex/" }] },
    { key: "internal", name: "Internal", description: "Our own platform work, not for a customer." },
  ],
};

async function org() {
  const owner = await signIn({ email: "own@t.test", org: "TX" });
  const member = await signIn({ email: "mem@t.test", org: "TX" });
  const p = await authenticate(withBearer(owner));
  await authenticate(withBearer(member));
  return { owner, member, orgId: p.orgId };
}
async function sessionRow(orgId: string, id: string) {
  const [row] = await getDb().select().from(schema.sessions).where(and(eq(schema.sessions.orgId, orgId), eq(schema.sessions.sessionId, id)));
  return rowToSession(row);
}

describe("drafting and publishing", () => {
  test("only owners and admins edit; a draft touches nothing until it is published", async () => {
    const o = await org();
    expect((await call(saveDraft, o.member, "/api/v1/taxonomy/schema", "PUT", { dimensions: [CUSTOMER] })).status).toBe(403);
    const saved = await call<SchemaView>(saveDraft, o.owner, "/api/v1/taxonomy/schema", "PUT", { dimensions: [CUSTOMER] });
    expect(saved.status).toBe(200);
    expect(saved.body.draft?.[0].key).toBe("customer");
    expect(saved.body.dimensions).toEqual([]);
    const asMember = await call<SchemaView>(readSchema, o.member, "/api/v1/taxonomy/schema", "GET");
    expect([asMember.body.draft, asMember.body.can_edit]).toEqual([null, false]);
    expect((await call<SchemaView>(discard, o.owner, "/api/v1/taxonomy/schema", "DELETE")).body.draft).toBeNull();
    expect((await call(publish, o.owner, "/api/v1/taxonomy/publish", "POST", {})).status).toBe(422); // nothing to publish
  });

  test("validation names the path of the first problem", async () => {
    const o = await org();
    for (const dims of [
      [{ ...CUSTOMER, key: "intent" }],
      [{ ...CUSTOMER, values: [] }],
      [{ ...CUSTOMER, values: [{ key: "x", name: "X", description: "" }] }],
      [{ ...CUSTOMER, values: [{ key: "x", name: "X", description: "d", rules: [{ field: "prompt", op: "equals", value: "x" }] }] }],
      [CUSTOMER, CUSTOMER],
    ]) {
      const r = await call<{ issues?: { path: string }[] }>(saveDraft, o.owner, "/api/v1/taxonomy/schema", "PUT", { dimensions: dims });
      expect(r.status).toBe(422);
      expect(r.body.issues?.[0].path).toMatch(/^dimensions\.\d/);
    }
  });

  test("publishing re-labels stored history by rule and keeps a correction", async () => {
    const o = await org();
    const rows = [
      sessionRecord("h-acme", { repo: "acme-portal" }),
      sessionRecord("h-globex", { repo: "core", git_branch: "globex/sso" }),
      sessionRecord("h-none", { repo: "core", git_branch: "main" }),
    ];
    expect((await call(upload, o.owner, "/api/v1/sessions", "POST", { sessions: rows })).status).toBe(200);
    expect((await sessionRow(o.orgId, "h-acme")).labels).toEqual({}); // no schema yet
    await call(saveDraft, o.owner, "/api/v1/taxonomy/schema", "PUT", { dimensions: [CUSTOMER] });
    const pub = await call<{ version: number; backfill_from: string | null; sessions_updated: number; rule_assigned: number }>(publish, o.owner, "/api/v1/taxonomy/publish", "POST", { backfill_days: 90 });
    expect(pub.status).toBe(200);
    expect(pub.body.version).toBe(2);
    expect(pub.body.backfill_from).not.toBeNull();
    expect([pub.body.sessions_updated, pub.body.rule_assigned]).toEqual([3, 2]);
    expect((await sessionRow(o.orgId, "h-acme")).labels.customer).toEqual({ v: "acme", m: "rule", c: 1 });
    expect((await sessionRow(o.orgId, "h-globex")).labels.customer.v).toBe("globex");
    expect((await sessionRow(o.orgId, "h-none")).labels.customer).toEqual({ v: null, m: "fallback", c: null });

    // a person says the unmatched one was internal work; a re-upload of the same row must not undo it
    expect((await call(correct, o.member, "/api/v1/corrections", "POST", { session_id: "h-none", field: "label:customer", value: "internal" })).status).toBe(200);
    expect((await call(correct, o.member, "/api/v1/corrections", "POST", { session_id: "h-none", field: "label:customer", value: "nope" })).status).toBe(422);
    expect((await call(correct, o.member, "/api/v1/corrections", "POST", { session_id: "h-none", field: "label:region", value: "x" })).status).toBe(422);
    await call(upload, o.owner, "/api/v1/sessions", "POST", { sessions: [{ ...rows[2], label: "re-sent" }] });
    expect((await sessionRow(o.orgId, "h-none")).labels.customer).toEqual({ v: "internal", m: "correction", c: 1 });

    // a new upload gets its rules applied on the way in
    await call(upload, o.owner, "/api/v1/sessions", "POST", { sessions: [sessionRecord("new-acme", { repo: "acme-api" })] });
    expect((await sessionRow(o.orgId, "new-acme")).labels.customer.v).toBe("acme");

    const view = await call<SchemaView>(readSchema, o.owner, "/api/v1/taxonomy/schema", "GET");
    expect(view.body.coverage.by_dimension.customer).toMatchObject({ rule: 3, correction: 1 });
  });
});

describe("the classifier and the agent", () => {
  test("classify answers described values, applies rules, and reports the schema state", async () => {
    const o = await org();
    await call(saveDraft, o.owner, "/api/v1/taxonomy/schema", "PUT", { dimensions: [CUSTOMER] });
    await call(publish, o.owner, "/api/v1/taxonomy/publish", "POST", { backfill_days: 30 });
    const meta = (id: string, repo: string) => ({ session_id: id, repo, project: null, cwd: null, git_branch: null, duration_s: 600, human_turns: 4, assistant_turns: 5, tools: {}, files_edited: 1, lines_added: 3, lines_removed: 0, commits: 0, languages: {} });
    const r = await call<ClassifyResponse>(classify, o.owner, "/api/v1/classify", "POST", { sessions: [{ record: meta("c-1", "acme-web"), prompts: ["a", "b", "c", "d"] }, { record: meta("c-2", "core"), prompts: ["a", "b", "c", "d"] }] });
    expect(r.status).toBe(200);
    expect(r.body.taxonomy).toMatchObject({ version: 2, dimensions: 1 });
    const [a, b] = r.body.results.map((x) => x.classification);
    expect(a.labels?.customer).toEqual({ v: "acme", m: "rule", c: 1 }); // the rule wins over whatever the model said
    expect(["described", "fallback"]).toContain(String(b.labels?.customer.m));
    const bl = b.labels?.customer;
    if (bl?.m === "described") expect(String(bl.v)).toBe("internal"); // the only described value
    expect(a.taxonomy_version).toBe(2);
  });

  test("/me and the read API tell the agent the version, the backfill window, and the dimensions", async () => {
    const o = await org();
    expect(((await call<MeResponse>(me, o.member, "/api/v1/me", "GET")).body.taxonomy)).toMatchObject({ dimensions: 0, backfill_from: null });
    await call(saveDraft, o.owner, "/api/v1/taxonomy/schema", "PUT", { dimensions: [CUSTOMER] });
    await call(publish, o.owner, "/api/v1/taxonomy/publish", "POST", { backfill_days: 0 });
    const m = (await call<MeResponse>(me, o.member, "/api/v1/me", "GET")).body;
    expect(m.taxonomy).toMatchObject({ version: 2, dimensions: 1, backfill_from: null });
    const t = (await call<{ version: number; dimensions: Dimension[] }>(readTaxonomy, o.member, "/api/v1/taxonomy", "GET")).body;
    expect(t.dimensions.map((d) => d.key)).toEqual(["customer"]);
  });
});

describe("suggesting a dimension", () => {
  test("members cannot; the offline draft reads a list out of plain words; the preview counts rule matches", async () => {
    const o = await org();
    expect((await call(suggest, o.member, "/api/v1/taxonomy/suggest", "POST", { description: "Tag customers: Acme, Globex or Initech" })).status).toBe(403);
    const r = await call<{ dimension: Dimension; source: string; preview: { sessions: number } }>(suggest, o.owner, "/api/v1/taxonomy/suggest", "POST", { description: "Tag each session with the customer it was for — Acme, Globex or Initech" });
    expect(r.status).toBe(200);
    expect(r.body.source).toBe("fallback"); // the mock backend answers a classification, not a dimension
    expect(r.body.dimension.values.map((v) => v.name)).toEqual(["Acme", "Globex", "Initech"]);
    expect(r.body.preview.sessions).toBe(0);
  });
  test("the offline draft never returns fewer than two values", () => {
    expect(draftFromWords("Label sessions by initiative").values.length).toBeGreaterThanOrEqual(2);
  });
});
