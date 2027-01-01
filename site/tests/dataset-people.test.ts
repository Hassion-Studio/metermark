/**
 * The org summary's people count is everyone the org knows about — directory rows plus anyone a
 * session or usage day names — the same union the People page shows. A self-serve org has no
 * directory rows, and its sidebar used to say "0 people" beside a ledger full of sessions.
 */
import { resetDb, setupDb } from "./auth-helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { closeDb, getDb, schema } from "@/db/client";
import { loadDataset } from "@/lib/data/dataset";
import { sessionToRow, usageDayToRow } from "@/lib/data/rows";
import { sessionRecord, usageDay } from "./classify-helpers";

beforeAll(setupDb);
beforeEach(resetDb);
afterAll(closeDb);

describe("Dataset.org.people", () => {
  test("counts session and usage-day people when the directory is empty, without double counting", async () => {
    const db = getDb();
    const [org] = await db.insert(schema.orgs).values({ slug: "u_people", name: "People Test", kind: "personal", plan: "free" }).returning();
    await db.insert(schema.sessions).values([
      sessionToRow(org.id, sessionRecord("p-1", { user_email: "dana@example.test" })),
      sessionToRow(org.id, sessionRecord("p-2", { user_email: "Dana@Example.test" })),
    ]);
    await db.insert(schema.usageDays).values([usageDayToRow(org.id, usageDay("maya@example.test", "2026-09-01"))]);

    const ds = await loadDataset(org.id);
    expect(ds.people).toHaveLength(0);
    expect(ds.org.people).toBe(2);
  });

  test("directory rows and session people are one set", async () => {
    const db = getDb();
    const [org] = await db.insert(schema.orgs).values({ slug: "u_people2", name: "People Test 2", kind: "personal", plan: "free" }).returning();
    await db.insert(schema.people).values({ orgId: org.id, email: "dana@example.test", name: "Dana" });
    await db.insert(schema.sessions).values([sessionToRow(org.id, sessionRecord("p-3", { user_email: "dana@example.test" }))]);

    const ds = await loadDataset(org.id);
    expect(ds.people).toHaveLength(1);
    expect(ds.org.people).toBe(1);
  });
});
