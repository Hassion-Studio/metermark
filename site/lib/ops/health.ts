/**
 * The health report behind GET /api/health. The database, the model backend and AUTH_SECRET are
 * required: the report is `ok` (HTTP 200) when they pass, `degraded` (503) otherwise. The release store
 * is reported and never required. It also says whether classification is paused. Nothing here prints a
 * secret: names and presence only.
 */
import { sql } from "drizzle-orm";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { authSecret } from "@/lib/auth/session";
import { getDb } from "@/db/client";
import { loadManifest } from "@/lib/install/manifest";
import { backendNameFromEnv, type BackendName } from "@/lib/model";
import { currentMonth } from "@/lib/plans";
import { globalMonthlyCap, globalUsageFor, killSwitchOn, type GlobalUsage } from "@/lib/quota";

type Env = Record<string, string | undefined>;

export interface HealthCheck { ok: boolean; required: boolean; note: string; ms?: number }

export interface HealthReport {
  ok: boolean;
  status: "ok" | "degraded";
  at: string;
  env: string;
  release: string | null;
  /** The newest agent PROFILE_VERSION this deployment's upload validator keeps every field of. */
  profile_version: number;
  checks: Record<"db" | "model" | "auth" | "release", HealthCheck>;
  classify: { paused: boolean; reason: "kill_switch" | "global_cap" | null; kill_switch: boolean; global: GlobalUsage };
}

export interface HealthOptions { env?: Env; now?: Date; fetchImpl?: typeof fetch; timeoutMs?: number }

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Whether the backend the env names has the secret it needs. Mirrors lib/model/index.ts `keyFor` without exporting it. */
export function modelKeyPresent(kind: BackendName, env: Env): boolean {
  switch (kind) {
    case "mock": return true;
    case "anthropic": return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
    case "openrouter": return Boolean(env.OPENROUTER_API_KEY || env.MODEL_API_KEY);
    case "openai": return Boolean(env.MODEL_API_KEY);
  }
}

const errName = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message.slice(0, 120)}` : "error");

export async function healthReport(opts: HealthOptions = {}): Promise<HealthReport> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const timeoutMs = opts.timeoutMs ?? 5000;
  const production = env.NODE_ENV === "production";
  const checks = {} as HealthReport["checks"];

  // Database: one round trip, then the global counter (which is also what the runbook wants to see).
  let global: GlobalUsage = { month: currentMonth(now), used: 0, limit: globalMonthlyCap(env) };
  const t0 = Date.now();
  try {
    await withTimeout(getDb().execute(sql`select 1`), timeoutMs, "db");
    global = await withTimeout(globalUsageFor(now, env), timeoutMs, "db");
    checks.db = { ok: true, required: true, note: "round trip", ms: Date.now() - t0 };
  } catch (err) {
    checks.db = { ok: false, required: true, note: errName(err), ms: Date.now() - t0 };
  }

  // Model backend: a known name and its key. `mock` labels at random: reported, not refused, so a trial install works.
  try {
    const kind = backendNameFromEnv(env);
    const ok = modelKeyPresent(kind, env);
    const name = `${kind}${env.MODEL_NAME ? ` · ${env.MODEL_NAME}` : ""}`;
    checks.model = { ok, required: true, note: kind === "mock" ? "mock: labels are made up; set MODEL_BACKEND for real ones" : ok ? name : `${name}: no API key` };
  } catch {
    checks.model = { ok: false, required: true, note: "MODEL_BACKEND is not a known backend" };
  }

  const secret = authSecret(env) != null;
  checks.auth = { ok: secret, required: true, note: secret ? "AUTH_SECRET set" : "AUTH_SECRET missing or shorter than 32 characters" };

  // Release store: the installer and self-update depend on /download/manifest.json answering.
  const t1 = Date.now();
  try {
    const m = await withTimeout(loadManifest({ env, fetchImpl: opts.fetchImpl }), timeoutMs, "release manifest");
    checks.release = { ok: true, required: false, note: `release ${m.version}`, ms: Date.now() - t1 };
  } catch (err) {
    checks.release = { ok: false, required: false, note: errName(err), ms: Date.now() - t1 };
  }

  const kill = killSwitchOn(env);
  const capSpent = global.limit != null && global.used >= global.limit;
  const ok = Object.values(checks).every((c) => c.ok || !c.required);
  return {
    ok,
    status: ok ? "ok" : "degraded",
    at: now.toISOString(),
    env: production ? "production" : "development",
    release: env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    profile_version: PROFILE_VERSION,
    checks,
    classify: { paused: kill || capSpent, reason: kill ? "kill_switch" : capSpent ? "global_cap" : null, kill_switch: kill, global },
  };
}
