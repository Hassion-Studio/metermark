/**
 * Build-time seeding rules (site/scripts/prebuild-migrate.ts) and the fixed demo key
 * (site/scripts/lib/seed.ts → ensureFixedKey). The seed gate is pure; the key helper needs Postgres
 * and skips without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db/client";
import { generateApiKey } from "@/lib/auth/keys";
import { authenticate } from "@/lib/auth/request";
import { shouldSeedOnBuild } from "../scripts/prebuild-migrate";
import { ensureFixedKey } from "../scripts/lib/seed";
import { dropOrg, seedOrg, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

describe("shouldSeedOnBuild", () => {
  test("previews seed by default; production and CI never do unless told; 0 wins", () => {
    expect(shouldSeedOnBuild({ VERCEL_ENV: "preview" })).toBe(true);
    expect(shouldSeedOnBuild({ VERCEL_ENV: "production" })).toBe(false);
    expect(shouldSeedOnBuild({})).toBe(false);
    expect(shouldSeedOnBuild({ VERCEL_ENV: "preview", SEED_DEMO_ON_BUILD: "0" })).toBe(false);
    expect(shouldSeedOnBuild({ VERCEL_ENV: "production", SEED_DEMO_ON_BUILD: "1" })).toBe(true);
    expect(shouldSeedOnBuild({ SEED_DEMO_ON_BUILD: "true" })).toBe(true);
  });
});

describe.skipIf(!dbUp)("ensureFixedKey", () => {
  let t: TestOrg;
  beforeAll(async () => { t = await seedOrg(); });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("installs a known key once, stores only its hash, and the key then authenticates", async () => {
    const { key } = generateApiKey();
    const first = await ensureFixedKey(getDb(), t.org.id, null, "preview smoke", key);
    expect(first.created).toBe(true);
    expect(first.prefix).toBe(key.slice(0, 12));
    const again = await ensureFixedKey(getDb(), t.org.id, null, "preview smoke", key);
    expect(again.created).toBe(false);
    const rows = await getDb().select().from(schema.apiKeys).where(eq(schema.apiKeys.orgId, t.org.id));
    expect(rows.filter((r) => r.name === "preview smoke")).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(key);
    const p = await authenticate(new Request("http://localhost/api/v1/me", { headers: { authorization: `Bearer ${key}` } }));
    expect(p.orgId).toBe(t.org.id);
    expect(p.via).toBe("api_key");
  });

  test("refuses a malformed key", async () => {
    await expect(ensureFixedKey(getDb(), t.org.id, null, "x", "not-a-key")).rejects.toThrow();
  });
});
