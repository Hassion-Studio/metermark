/** lib/ops/health.ts and GET /api/health. Needs the test database for the db check. */
import "./classify-helpers"; // pins DATABASE_URL and MODEL_BACKEND=mock before anything reads them
import { describe, expect, test } from "bun:test";
import { GET as health } from "@/app/api/health/route";
import { healthReport, modelKeyPresent } from "@/lib/ops/health";
import { PROFILE_VERSION } from "@metermark/core/thinking";

const manifest = { version: "0.1.3", published_at: "2026-09-10T00:00:00.000Z", assets: { "darwin-arm64": { url: "https://r.example/x", sha256: "0", size: 1 } } };
const manifestFetch = (async () => new Response(JSON.stringify(manifest), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
const deadFetch = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;

describe("healthReport", () => {
  test("locally: db, mock model and the development secret are enough; the release store is reported, not required", async () => {
    const r = await healthReport({ env: { MODEL_BACKEND: "mock" }, now: new Date("2099-03-01T00:00:00Z"), fetchImpl: deadFetch });
    expect(r).toMatchObject({ ok: true, status: "ok", env: "development", profile_version: PROFILE_VERSION });
    expect(r.checks.db).toMatchObject({ ok: true, required: true });
    expect(typeof r.checks.db.ms).toBe("number");
    expect(r.checks.model).toMatchObject({ ok: true, required: true });
    expect(r.checks.model.note).toContain("mock");
    expect(r.checks.release).toMatchObject({ ok: false, required: false });
    expect(r.classify).toEqual({ paused: false, reason: null, kill_switch: false, global: { month: "2099-03", used: 0, limit: 20_000 } });
  });

  test("production needs AUTH_SECRET and a model key", async () => {
    const env = { NODE_ENV: "production", VERCEL_GIT_COMMIT_SHA: "0123456789abcdef", MODEL_BACKEND: "openrouter", RELEASE_BASE_URL: "https://releases.example/releases" };
    const r = await healthReport({ env, fetchImpl: manifestFetch });
    expect(r).toMatchObject({ ok: false, status: "degraded", env: "production", release: "0123456" });
    expect(r.checks.model).toMatchObject({ ok: false, note: "openrouter: no API key" });
    expect(r.checks.auth).toMatchObject({ ok: false, required: true });
    expect(r.checks.release).toMatchObject({ ok: true, note: "release 0.1.3" });
    const good = await healthReport({ env: { ...env, OPENROUTER_API_KEY: "k", MODEL_NAME: "some/model", AUTH_SECRET: "s".repeat(32) }, fetchImpl: deadFetch });
    expect(good.ok).toBe(true); // an unreachable release store is named, not fatal
    expect(good.checks.model.note).toBe("openrouter · some/model");
    expect(good.checks.release.note).toContain("unreachable");
  });

  test("model keys per backend", async () => {
    expect(modelKeyPresent("anthropic", { ANTHROPIC_API_KEY: "x" })).toBe(true);
    expect(modelKeyPresent("openai", {})).toBe(false);
    expect(modelKeyPresent("mock", {})).toBe(true);
    expect((await healthReport({ env: { MODEL_BACKEND: "banana" } })).checks.model.note).toContain("not a known backend");
  });

  test("says when classification is paused, and why", async () => {
    const kill = await healthReport({ env: { MODEL_BACKEND: "mock", CLASSIFY_KILL_SWITCH: "1" } });
    expect(kill.ok).toBe(true); // paused is a state, not a failure
    expect(kill.classify).toMatchObject({ paused: true, reason: "kill_switch", kill_switch: true });
    const cap = await healthReport({ env: { MODEL_BACKEND: "mock", CLASSIFY_GLOBAL_MONTHLY_CAP: "0" }, now: new Date("2099-03-01T00:00:00Z") });
    expect(cap.classify).toEqual({ paused: true, reason: "global_cap", kill_switch: false, global: { month: "2099-03", used: 0, limit: 0 } });
  });
});

describe("GET /api/health", () => {
  test("answers JSON, never cached, 200 when ok", async () => {
    const res = await health();
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(typeof body.ok).toBe("boolean");
    expect(Object.keys(body.checks).sort()).toEqual(["auth", "db", "model", "release"]);
    expect(res.status).toBe(body.ok ? 200 : 503);
    // Locally: the test database answers and the mock backend is allowed, so this is green.
    expect(body.checks.db.ok).toBe(true);
    expect(body.checks.model.ok).toBe(true);
    expect(res.status).toBe(200);
  });
});
