/**
 * The privacy test, a job of its own in CI (job `privacy`).
 *
 * Invariants under test:
 *   (1) no request body or prompt text in any log line, DB row, or error message;
 *   (2) no writable storage on the classify path (no session rows appear from a classify call);
 *   (4) the sessions upload rejects content-shaped fields.
 *
 * Two canaries, because metadata is not content:
 *   PROMPT canary — planted in prompt strings. Must never appear anywhere: logs, response body,
 *                   database, dump.
 *   META canary   — planted in the metadata fields `repo`/`project`/`cwd`/`git_branch`. Must never
 *                   appear in logs or in any database table. It MAY appear in the response body:
 *                   the classifier (mock or real) legitimately builds the label from project/repo.
 * Error responses (422/401) must echo neither — validation issues carry paths, not values.
 *
 * Method: seed a tenant, POST a classify batch, then prove the canaries are absent from every
 * captured log line, from every text/json column in the database (Drizzle sweep), and from
 * `pg_dump --data-only` when a way to run pg_dump exists. With MODEL_BACKEND=mock nothing leaves
 * the process. Routes that are not merged yet make their tests skip (with a warning) rather than
 * fail, so this file is safe to land before WP M.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { schema } from "@/db/client";
import type { ClassifyRecordMeta } from "@metermark/core/classify";
import { emptyRecord, emptyUsageDay, type SessionRecord } from "@metermark/core/schema";
import { FORBIDDEN_UPLOAD_FIELDS, type ApiError, type ClassifyRequest, type ClassifyResponse } from "@metermark/core/wire";
import {
  BLACK_BOX, callRoute, canReachDb, captureConsole, closeTestDb, hasRoute, pgDumpDataOnly, reply,
  seedOrgWithKey, sweepDbForString, testDb, type SeededOrg,
} from "./helpers";

// The mock backend is deterministic and offline. Set before any route module is imported.
process.env.MODEL_BACKEND = "mock";
// A missing/invalid key must fail closed; the dev bypass would otherwise rescue it.
delete process.env.AUTH_DEV_BYPASS;

const dbUp = await canReachDb();
const classifyReady = dbUp && hasRoute("classify");
const sessionsReady = dbUp && hasRoute("sessions");

if (!dbUp) console.warn(`privacy: skipping — no Postgres at ${process.env.DATABASE_URL} (docker compose up -d postgres)`);
if (dbUp && !hasRoute("classify")) console.warn("privacy: skipping classify checks — site/app/api/v1/classify/route.ts not present yet (WP M)");
if (dbUp && !hasRoute("sessions")) console.warn("privacy: skipping sessions-upload checks — site/app/api/v1/sessions/route.ts not present yet (WP M)");
if (BLACK_BOX) console.warn(`privacy: black-box mode against ${process.env.API_BASE_URL}; log capture cannot see the server's stdout, that assertion is skipped`);

const PROMPT_CANARY = `MM_CANARY_PROMPT_${randomBytes(8).toString("hex")}`;
const META_CANARY = `MM_CANARY_META_${randomBytes(8).toString("hex")}`;

/**
 * Metering and shadow evals run after the response (`deferWork` in site/lib/http.ts). Drain them
 * before sweeping so a late write cannot slip past the check; fall back to a pause when that
 * module is not in the tree yet.
 */
async function settleDeferred(): Promise<void> {
  const http = await import("@/lib/http").catch(() => null) as { drainDeferred?: () => Promise<void> } | null;
  if (http?.drainDeferred) await http.drainDeferred();
  await Bun.sleep(150);
}

function meta(session_id: string, marker: string): ClassifyRecordMeta {
  return {
    session_id,
    repo: `repo-${marker}`,
    project: `Project ${marker}`,
    cwd: `/home/dev/work/${marker}/src`,
    git_branch: `feat/${marker}`,
    duration_s: 1800, human_turns: 6, assistant_turns: 9,
    tools: { Edit: 4, Bash: 3, Read: 6 }, files_edited: 3, lines_added: 40, lines_removed: 5, commits: 1,
    languages: { ts: 3, md: 1 },
  };
}

/** The canary at the start of a prompt, near the end of a short one, deep inside a long one, and alone. */
function prompts(marker: string): string[] {
  const filler = (n: number) => Array.from({ length: n }, (_, i) => `token${i}`).join(" ");
  return [
    `${marker} please refactor the checkout webhook so retries are idempotent`,
    `and add tests for the retry path, the ticket is ${marker}`,
    `${filler(250)} ${marker} ${filler(250)}`, // ~3.5k chars; past the 400-char sample truncation
    marker,
    "run the suite and show me the diff",
  ];
}

function classifyBody(): ClassifyRequest {
  return {
    sessions: ["s-priv-1", "s-priv-2", "s-priv-3"].map((id) => ({ record: meta(id, META_CANARY), prompts: prompts(PROMPT_CANARY) })),
  };
}

function record(id: string, patch: Partial<SessionRecord> = {}): SessionRecord {
  return { ...emptyRecord(id, "claude-code-local"), user_email: "someone@test.example", human_turns: 4, assistant_turns: 5, ...patch };
}

async function sessionRowsFor(orgId: string): Promise<number> {
  const [row] = await testDb().select({ n: count() }).from(schema.sessions).where(eq(schema.sessions.orgId, orgId));
  return Number(row?.n ?? 0);
}

async function expectNowhereInDb(...markers: string[]) {
  for (const m of markers) {
    const hits = await sweepDbForString(m);
    expect(hits, `${m} found in database columns: ${JSON.stringify(hits)}`).toEqual([]);
  }
}

function expectNotLogged(cap: ReturnType<typeof captureConsole>, ...markers: string[]) {
  if (BLACK_BOX) return;
  for (const m of markers) {
    expect(cap.includes(m), `${m} appeared in captured output:\n${cap.lines.filter((l) => l.includes(m)).join("\n")}`).toBe(false);
  }
}

describe("privacy invariants", () => {
  let seeded: SeededOrg | null = null;

  beforeAll(async () => {
    if (dbUp) seeded = await seedOrgWithKey({ plan: "team", slug: `privacy-${randomBytes(3).toString("hex")}` });
  });

  afterAll(async () => {
    await seeded?.cleanup();
    await closeTestDb();
  });

  // A negative result from the sweep is only meaningful if the sweep can produce a positive one.
  test.skipIf(!dbUp)("control: a planted canary is found by the sweep, the dump, and the console capture", async () => {
    const control = `MM_CONTROL_${randomBytes(6).toString("hex")}`;
    const db = testDb();

    const cap = captureConsole();
    try {
      console.log("planted", control);
      process.stdout.write(`${control}\n`);
    } finally {
      cap.restore();
    }
    expect(cap.lines.filter((l) => l.includes(control)).length).toBe(2);

    await db.update(schema.orgs).set({ name: `Privacy control ${control}`, settings: { note: control } }).where(eq(schema.orgs.id, seeded!.org.id));
    try {
      const hits = await sweepDbForString(control);
      expect(hits.map((h) => `${h.table}.${h.column}`).sort()).toEqual(["orgs.name", "orgs.settings"]);
      const dump = await pgDumpDataOnly();
      if (dump.available) expect(dump.dump.includes(control), `pg_dump (${dump.how}) missed a planted value`).toBe(true);
    } finally {
      await db.update(schema.orgs).set({ name: "Privacy test org", settings: {} }).where(eq(schema.orgs.id, seeded!.org.id));
    }
    expect(await sweepDbForString(control)).toEqual([]);
  });

  test.skipIf(!classifyReady)("classify: prompt text reaches no log line, no response body, no database row; metadata reaches no log line, no database row", async () => {
    const cap = captureConsole();
    let res: Response;
    try {
      res = await callRoute("classify", { key: seeded!.key, body: classifyBody() });
      await settleDeferred();
    } finally {
      cap.restore();
    }
    const r = await reply<ClassifyResponse>(res);

    // The request must have actually been processed, or the absence of the canary proves nothing.
    expect(r.status, `classify returned ${r.status}: ${r.text.slice(0, 200)}`).toBe(200);
    expect(r.json?.results.map((x) => x.session_id).sort()).toEqual(["s-priv-1", "s-priv-2", "s-priv-3"]);
    expect(typeof r.json?.model).toBe("string");
    expect(r.json?.quota).toBeDefined();

    // (1) response body: prompt text never; metadata may legitimately shape the label
    expect(r.text.includes(PROMPT_CANARY), "prompt canary echoed in the classify response").toBe(false);

    // (1) logs: neither
    expectNotLogged(cap, PROMPT_CANARY, META_CANARY);

    // (1) database, every text-shaped column of every table: neither
    await expectNowhereInDb(PROMPT_CANARY, META_CANARY);

    // (2) no writable storage on the classify path: nothing became a session row
    expect(await sessionRowsFor(seeded!.org.id)).toBe(0);

    // belt and braces: a full data dump, when something can produce one
    const dump = await pgDumpDataOnly();
    if (dump.available) {
      expect(dump.dump.length).toBeGreaterThan(0);
      expect(dump.dump.includes(PROMPT_CANARY), `prompt canary present in pg_dump (${dump.how})`).toBe(false);
      expect(dump.dump.includes(META_CANARY), `metadata canary present in pg_dump (${dump.how})`).toBe(false);
    } else {
      console.info("privacy: pg_dump unavailable here (no docker, no pg_dump); the column sweep above is the check");
    }
  });

  test.skipIf(!classifyReady)("classify: a malformed body is rejected without echoing any value", async () => {
    const cap = captureConsole();
    let res: Response;
    try {
      res = await callRoute("classify", {
        key: seeded!.key,
        body: { sessions: [{ record: { session_id: 42, repo: META_CANARY }, prompts: PROMPT_CANARY }] },
      });
      await settleDeferred();
    } finally {
      cap.restore();
    }
    const r = await reply<ApiError>(res);
    expect(r.status).toBe(422);
    expect(r.json?.error).toBe("invalid_request");
    expect(r.text.includes(PROMPT_CANARY), "422 body echoed a prompt value").toBe(false);
    expect(r.text.includes(META_CANARY), "422 body echoed a metadata value").toBe(false);
    expectNotLogged(cap, PROMPT_CANARY, META_CANARY);
    await expectNowhereInDb(PROMPT_CANARY, META_CANARY);
  });

  test.skipIf(!classifyReady)("classify: without a key it fails closed", async () => {
    const r = await reply<ApiError>(await callRoute("classify", { body: classifyBody() }));
    expect(r.status).toBe(401);
    expect(r.text.includes(PROMPT_CANARY)).toBe(false);
    expect(r.text.includes(META_CANARY)).toBe(false);
    await expectNowhereInDb(PROMPT_CANARY, META_CANARY);
  });

  for (const field of FORBIDDEN_UPLOAD_FIELDS) {
    test.skipIf(!sessionsReady)(`sessions upload: a row carrying \`${field}\` is rejected with 422`, async () => {
      const cap = captureConsole();
      let res: Response;
      try {
        const row = { ...record(`s-forbid-${field}`, { cwd: `/home/dev/${META_CANARY}` }), [field]: [PROMPT_CANARY] };
        res = await callRoute("sessions", { key: seeded!.key, body: { sessions: [row] } });
      } finally {
        cap.restore();
      }
      const r = await reply<ApiError>(res);
      expect(r.status, `expected 422 for field "${field}", got ${r.status}: ${r.text.slice(0, 200)}`).toBe(422);
      expect(r.json?.error).toBe("invalid_request");
      expect(r.text.includes(PROMPT_CANARY), "422 body echoed the forbidden field's value").toBe(false);
      expect(r.text.includes(META_CANARY), "422 body echoed a row value").toBe(false);
      expectNotLogged(cap, PROMPT_CANARY, META_CANARY);
      await expectNowhereInDb(PROMPT_CANARY, META_CANARY);
      expect(await sessionRowsFor(seeded!.org.id)).toBe(0);
    });
  }

  test.skipIf(!sessionsReady)("sessions upload: a usage_days row carrying `prompts` is rejected with 422", async () => {
    const row = { ...emptyUsageDay("cursor-admin", "cursor", "cursor", "someone@test.example", "2026-09-01"), prompts: [PROMPT_CANARY] };
    const r = await reply<ApiError>(await callRoute("sessions", { key: seeded!.key, body: { usage_days: [row] } }));
    expect(r.status).toBe(422);
    expect(r.text.includes(PROMPT_CANARY)).toBe(false);
    await expectNowhereInDb(PROMPT_CANARY);
  });

  test.skipIf(!sessionsReady)("sessions upload: an oversized body (> 2 MB) is rejected with 413 and nothing is stored", async () => {
    // 500 otherwise-valid rows, each padded past 4 KB → ~2.3 MB. The metadata canary rides in `cwd`.
    const pad = "x".repeat(4200);
    const rows = Array.from({ length: 500 }, (_, i) => record(`s-big-${i}`, { source_path: pad, cwd: `/home/dev/${META_CANARY}` }));
    const body = JSON.stringify({ sessions: rows });
    expect(Buffer.byteLength(body)).toBeGreaterThan(2 * 1024 * 1024);

    const cap = captureConsole();
    let res: Response;
    try {
      res = await callRoute("sessions", { key: seeded!.key, body });
    } finally {
      cap.restore();
    }
    const r = await reply<ApiError>(res);
    expect(r.status, `oversized body returned ${r.status}: ${r.text.slice(0, 200)}`).toBe(413);
    expect(r.text.includes(META_CANARY)).toBe(false);
    expectNotLogged(cap, META_CANARY);
    await expectNowhereInDb(META_CANARY);
    expect(await sessionRowsFor(seeded!.org.id)).toBe(0);
  });
});
