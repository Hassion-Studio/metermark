/**
 * Privacy canary: a classify batch whose prompts
 * carry MM_CANARY_<random> in several positions must leave no trace of it in any text/jsonb column
 * of any table, in anything written to console/stdout/stderr, or in the response body. Runs with a
 * shadow backend configured so the eval_runs path is exercised too.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dropOrg, meta, post, seedOrg, type TestOrg } from "./classify-helpers";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { ClassifyResponse } from "@metermark/core/wire";
import { POST as classify } from "@/app/api/v1/classify/route";
import { getDb, schema } from "@/db/client";
import { drainDeferred } from "@/lib/http";
import { resetBackendCache } from "@/lib/model";

const CANARY = `MM_CANARY_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

type Sink = { captured: string[]; restore: () => void };

function captureOutput(): Sink {
  const captured: string[] = [];
  const stringify = (a: unknown) => { try { return typeof a === "string" ? a : JSON.stringify(a) ?? String(a); } catch { return String(a); } };
  const methods = ["log", "error", "warn", "info", "debug", "trace"] as const;
  const origConsole = Object.fromEntries(methods.map((m) => [m, console[m]])) as Record<(typeof methods)[number], (...a: unknown[]) => void>;
  for (const m of methods) console[m] = (...a: unknown[]) => { captured.push(a.map(stringify).join(" ")); };
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const tap = (orig: typeof origOut) => ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    captured.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stdout.write = tap(origOut);
  process.stderr.write = tap(origErr);
  return {
    captured,
    restore() {
      for (const m of methods) console[m] = origConsole[m];
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    },
  };
}

/** Every text-ish column in the public schema, cast to text and searched. Trusted identifiers (from information_schema), quoted anyway. */
async function columnsContaining(needle: string): Promise<string[]> {
  const db = getDb();
  const cols = await db.execute<{ table_name: string; column_name: string }>(sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type IN ('text', 'character varying', 'character', 'jsonb', 'json', 'ARRAY', 'USER-DEFINED')
    ORDER BY table_name, column_name`);
  const hits: string[] = [];
  for (const c of cols.rows) {
    const r = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${sql.identifier(c.table_name)} WHERE ${sql.identifier(c.column_name)}::text ILIKE ${"%" + needle + "%"}`);
    if (r.rows[0].n > 0) hits.push(`${c.table_name}.${c.column_name}`);
  }
  return hits;
}

describe("privacy canary", () => {
  let t: TestOrg;
  beforeAll(async () => {
    t = await seedOrg();
    process.env.MODEL_SHADOW_BACKEND = "mock";
    process.env.MODEL_SHADOW_NAME = "mock-shadow";
    resetBackendCache();
  });
  afterAll(async () => {
    delete process.env.MODEL_SHADOW_BACKEND;
    delete process.env.MODEL_SHADOW_NAME;
    resetBackendCache();
    await dropOrg(t.org.id);
  });

  test("prompt text never reaches logs, rows, or the response", async () => {
    expect(await columnsContaining("MM_CANARY_")).toEqual([]);

    const body = {
      sessions: [
        { record: meta("c-1"), prompts: [`${CANARY} first`, "middle plain", `end ${CANARY}`] },
        { record: meta("c-2"), prompts: [`fix the ${CANARY} handler`, `and again ${CANARY}\nwith a newline`, "third", `${CANARY} ${CANARY}`] },
        { record: meta("c-3", { languages: {} }), prompts: Array.from({ length: 60 }, (_, i) => `${CANARY}-${i} step`) },
      ],
    };

    const sink = captureOutput();
    let res: Response;
    let text: string;
    try {
      res = await post(classify, "/api/v1/classify", body, t.headers);
      text = await res.text();
      await drainDeferred(); // shadow → eval_runs
    } finally {
      sink.restore();
    }

    expect(res.status).toBe(200);
    expect(text).not.toContain("MM_CANARY_");
    const out = JSON.parse(text) as ClassifyResponse;
    expect(out.results).toHaveLength(3);

    expect(sink.captured.join("\n")).not.toContain("MM_CANARY_");

    // The shadow path did run and did write rows — labels only.
    const evals = await getDb().select().from(schema.evalRuns);
    expect(evals.filter((e) => e.orgId === t.org.id)).toHaveLength(3);
    expect(evals.find((e) => e.orgId === t.org.id)?.shadowModel).toBe("mock-shadow");

    expect(await columnsContaining("MM_CANARY_")).toEqual([]);
  });
});
