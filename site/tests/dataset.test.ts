/**
 * Postgres → Dataset. Seeds the Northwind demo org into the test database (idempotent) and
 * checks the loader returns the same rows, structurally sound: ISO timestamps, jsonb as objects,
 * numbers as numbers. Skips when no database is reachable.
 *
 * DATABASE_URL defaults to the WP D local database; CI sets its own.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { pgToIso } from "../lib/data/rows";

process.env.DATABASE_URL ??= "postgres://metermark:metermark@localhost:5499/metermark_d";

async function reachable(url: string): Promise<boolean> {
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 2000 });
  try { await pool.query("select 1"); return true; } catch { return false; } finally { await pool.end().catch(() => {}); }
}
const available = await reachable(process.env.DATABASE_URL);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("pgToIso", () => {
  test("normalises Postgres timestamptz text to RFC 3339 UTC", () => {
    expect(pgToIso("2026-08-06 12:49:25.446+00")).toBe("2026-08-06T12:49:25.446Z");
    expect(pgToIso("2026-08-06 05:49:25.446-07")).toBe("2026-08-06T12:49:25.446Z");
    expect(pgToIso("2026-08-06 18:19:25.446+05:30")).toBe("2026-08-06T12:49:25.446Z");
    expect(pgToIso("2026-08-06 12:49:25+00")).toBe("2026-08-06T12:49:25.000Z");
    expect(pgToIso("2026-08-06T12:49:25.446Z")).toBe("2026-08-06T12:49:25.446Z");
    expect(pgToIso(null)).toBeNull();
  });
});

describe.skipIf(!available)("loadDataset (Postgres)", () => {
  let orgId = "";
  let seed: import("../scripts/lib/seed").DemoSeed;
  let closeDb: () => Promise<void> = async () => {};

  beforeAll(async () => {
    const [{ demoSeed, seedDatabase }, client] = await Promise.all([import("../scripts/lib/seed"), import("../db/client")]);
    closeDb = client.closeDb;
    seed = demoSeed(new Date("2026-09-04T21:28:35.617Z"));
    ({ orgId } = await seedDatabase(client.getDb(), seed));
  });
  afterAll(async () => { await closeDb(); });

  test("returns the seeded org as a Dataset whose records match the seed", async () => {
    const { loadDataset } = await import("../lib/data/dataset");
    const ds = await loadDataset(orgId);
    expect(ds.demo).toBe(false);
    expect(ds.org.name).toBe("Northwind");
    expect(ds.org.people).toBe(seed.people.length);
    expect(ds.people).toHaveLength(seed.people.length);
    expect(ds.sessions).toHaveLength(seed.sessions.length);
    expect(ds.usageDays).toHaveLength(seed.usage_days.length);
    expect(ds.seats?.source).toBe("seat_plans");
    expect(ds.seats?.plans).toHaveLength(seed.seat_plans.length);
    expect(ds.org.tools.sort()).toEqual([...new Set(seed.sessions.map((s) => s.harness))].sort());
    expect(ds.last_import).toMatch(ISO);
    expect(ds.classifier.last_classified_at).toMatch(ISO);
    expect(ds.classifier.model).toBe("claude-haiku-4-5");

    const byId = new Map(seed.sessions.map((s) => [s.session_id, s]));
    for (const s of ds.sessions) {
      const src = byId.get(s.session_id);
      expect(src).toBeDefined();
      expect(s.started_at).toMatch(ISO);
      expect(s.ended_at).toMatch(ISO);
      expect(s.imported_at).toMatch(ISO);
      if (s.classified_at) expect(s.classified_at).toMatch(ISO);
      expect(typeof s.models).toBe("object");
      expect(Array.isArray(s.intents)).toBe(true);
      expect(Array.isArray(s.topics)).toBe(true);
      expect(typeof s.tools).toBe("object");
      expect(typeof s.cost_usd).toBe("number");
      expect(typeof s.duration_s).toBe("number");
      expect(typeof s.automated).toBe("boolean");
      expect(s.started_at).toBe(src!.started_at);
      expect(s.cost_usd).toBeCloseTo(src!.cost_usd, 6);
      expect(s.models).toEqual(src!.models);
      expect(s.practice).toEqual(src!.practice);
      expect(s.intents).toEqual(src!.intents);
      expect(s.org_id).toBe(src!.org_id); // vendor_org_id → org_id
      expect(s.user_email).toBe(src!.user_email);
    }
    // newest first, like the store
    for (let i = 1; i < ds.sessions.length; i++) expect(ds.sessions[i - 1].started_at >= ds.sessions[i].started_at).toBe(true);

    for (const u of ds.usageDays) { expect(u.imported_at).toMatch(ISO); expect(typeof u.models).toBe("object"); expect(typeof u.cost_usd).toBe("number"); }
    const analytics = ds.coverage.find((c) => c.id === "claude-code-analytics")!;
    expect(analytics.present).toBe(true);
    expect(analytics.fixture).toBe(true);
    expect(ds.coverage.find((c) => c.id === "claude-code-local")!.present).toBe(true);
    expect(ds.coverage.find((c) => c.id === "windsurf")!.present).toBe(false);
  });

  test("is idempotent: seeding again leaves the same counts", async () => {
    const [{ seedDatabase }, client] = await Promise.all([import("../scripts/lib/seed"), import("../db/client")]);
    const again = await seedDatabase(client.getDb(), seed);
    expect(again.orgId).toBe(orgId);
    const { loadDataset } = await import("../lib/data/dataset");
    const ds = await loadDataset(orgId);
    expect(ds.sessions).toHaveLength(seed.sessions.length);
  });
});
