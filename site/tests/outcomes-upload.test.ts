/**
 * Outcome kinds and the session timeline on the wire (profile v3): the upload keeps the closed key sets
 * and numbers, drops anything else, refuses oversized series, and an older agent's row (neither field)
 * still lands with the defaults. Reads come back through the same row mapping the dashboard uses.
 */
import { resetDb, setupDb, signIn, withBearer } from "./auth-helpers";
import { sessionRecord } from "./classify-helpers";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { closeDb, getDb, schema } from "@/db/client";
import { authenticate } from "@/lib/auth/request";
import { rowToSession } from "@/lib/data/rows";
import { POST as upload } from "@/app/api/v1/sessions/route";

beforeAll(async () => { await setupDb(); });
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

async function org() {
  const token = await signIn({ email: "up@acme.test", org: "Up" });
  const p = await authenticate(withBearer(token));
  return { token, orgId: p.orgId };
}
const post = (token: string, sessions: unknown[]) => upload(withBearer(token, "/api/v1/sessions", { method: "POST", body: JSON.stringify({ sessions }), headers: { "content-type": "application/json" } }));
async function stored(orgId: string, id: string) {
  const [row] = await getDb().select().from(schema.sessions).where(and(eq(schema.sessions.orgId, orgId), eq(schema.sessions.sessionId, id)));
  return rowToSession(row);
}

test("kinds and offsets land; unknown kinds, junk values and extra keys are dropped", async () => {
  const { token, orgId } = await org();
  const rec = { ...sessionRecord("s-v3"), profile_version: 3,
    outcomes: { docs: 2, reviews: 1.4, tickets: -1, secrets: 9, decisions: "3" },
    timeline: { prompts: [0, 40.4, 300], tools: { Edit: [5, 12], Bash: [60] } } };
  expect((await post(token, [rec])).status).toBe(200);
  const r = await stored(orgId, "s-v3");
  expect(r.outcomes).toEqual({ docs: 2, reviews: 1 });
  expect(r.timeline).toEqual({ prompts: [0, 40, 300], tools: { Edit: [5, 12], Bash: [60] } });
});

test("an older agent's row keeps the defaults", async () => {
  const { token, orgId } = await org();
  const { outcomes: _o, timeline: _t, ...old } = sessionRecord("s-v2");
  expect((await post(token, [{ ...old, profile_version: 2 }])).status).toBe(200);
  const r = await stored(orgId, "s-v2");
  expect([r.outcomes, r.timeline]).toEqual([{}, null]);
});

test("oversized or malformed timelines are refused", async () => {
  const { token } = await org();
  for (const timeline of [
    { prompts: Array.from({ length: 201 }, (_, i) => i), tools: {} },
    { prompts: [0], tools: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`t${i}`, [1]])) },
    { prompts: [-5], tools: {} },
    { prompts: ["x"], tools: {} },
  ]) expect((await post(token, [{ ...sessionRecord("bad"), timeline }])).status).toBe(422);
});
