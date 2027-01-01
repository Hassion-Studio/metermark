/**
 * Where the agent keeps things and what it has been told (site/content/docs/agent-config.md).
 *
 *   precedence   managed preferences (managed.ts, a fleet tool's profile) → environment variables →
 *                ~/.metermark/config.json (written by `metermark setup`) → defaults
 *   data dir     ~/.metermark (or the directory of METERMARK_DB): metermark.db, credentials.json, config.json, state.json
 *   logs         ~/Library/Logs/Metermark/agent.log on macOS, ~/.metermark/logs/agent.log elsewhere
 *
 * A managed value cannot be overridden by the environment or the user's file; `effectiveConfig`
 * records which layer each value came from so `metermark status` can say what is managed.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { envVar, homeDir } from "./env.ts";
import type { IdentityConfig } from "./identity.ts";
import { managedPrefs } from "./managed.ts";
import type { TaxonomyState } from "@metermark/core/wire";

export type UpdateChannel = "stable" | "managed";
export type ContentMode = "samples" | "metadata";
export type LogLevel = "error" | "info" | "debug";

export interface AgentConfig {
  endpoint?: string;
  /** An org credential: an enrollment key (`mm_enroll_…`, fleet installs) or an API key. `metermark login` saves a person's key in credentials.json instead. */
  enrollment_key?: string;
  user_email?: string;
  sync_interval_minutes?: number;
  content_mode?: ContentMode;
  collectors?: string[];
  update_channel?: UpdateChannel;
  log_level?: LogLevel;
  /**
   * Written by `setup`: when the server sets a monthly limit only sessions started at or after this time are classified
   * from then on, so history older than the backfill window setup chose stays in the ledger unlabeled and
   * the month's classifications go to new work. A server without a limit ignores it and labels the backlog too
   * (src/agent.ts runBounds).
   */
  classify_since?: string;
  /** Inline identity.json content (aliases → canonical email), from a managed profile or config.json. */
  identity_map?: IdentityConfig;
}

export const DEFAULT_INTERVAL_MINUTES = 15;

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.METERMARK_DB ? dirname(env.METERMARK_DB) : homeDir();
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return envVar("CONFIG", env) ?? join(dataDir(env), "config.json");
}

/** The org's published label schema, cached for classifying with a local model (src/classify/classifier.ts loadTaxonomy). */
export function orgTaxonomyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), "org-taxonomy.json");
}

export function statePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDir(env), "state.json");
}

export function logPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const explicit = envVar("LOG_FILE", env);
  if (explicit) return explicit;
  return platform === "darwin" ? join(homedir(), "Library", "Logs", "Metermark", "agent.log") : join(dataDir(env), "logs", "agent.log");
}

/** The user-level config file, or {} when there is none or it is unreadable. */
export function readConfigFile(path = configPath()): AgentConfig {
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")) as AgentConfig; } catch { return {}; }
}

export function writeConfigFile(cfg: AgentConfig, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Merge a partial config into the file (keys set to undefined are removed). */
export function updateConfigFile(patch: Partial<AgentConfig>, path = configPath()): AgentConfig {
  const next: AgentConfig = { ...readConfigFile(path) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete (next as Record<string, unknown>)[k];
    else (next as Record<string, unknown>)[k] = v;
  }
  writeConfigFile(next, path);
  return next;
}

/** Which layer a value came from. */
export type ConfigSource = "managed" | "env" | "file" | "default";
export type ConfigKey = keyof AgentConfig;

export interface EffectiveConfig {
  endpoint: string | undefined;
  enrollment_key: string | undefined;
  user_email: string | undefined;
  sync_interval_minutes: number;
  content_mode: ContentMode;
  collectors: string[] | undefined;
  update_channel: UpdateChannel;
  log_level: LogLevel;
  /** From config.json only (written by setup); never from the environment. */
  classify_since: string | undefined;
  identity_map: IdentityConfig | undefined;
  /** Where each value came from. */
  sources: Record<ConfigKey, ConfigSource>;
  /** The managed preference files that were read (empty when nothing is managed). */
  managed_files: string[];
}

const num = (s: string | undefined) => (s === undefined || s === "" || Number.isNaN(Number(s)) ? undefined : Number(s));
const nonEmpty = (s: unknown): string | undefined => (typeof s === "string" && s ? s : undefined);
const minutesOf = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined);
const contentOf = (s: unknown): ContentMode | undefined => (s === "metadata" || s === "samples" ? s : undefined);
const channelOf = (s: unknown): UpdateChannel | undefined => (s === "managed" || s === "stable" ? s : undefined);
const levelOf = (s: unknown): LogLevel | undefined => (s === "error" || s === "info" || s === "debug" ? s : undefined);
const listOf = (l: unknown): string[] | undefined => (Array.isArray(l) && l.length ? l.filter((s): s is string => typeof s === "string" && !!s) : undefined);

/** Managed preferences over environment over file over defaults, resolved once, with the layer each value came from. */
export function effectiveConfig(
  env: NodeJS.ProcessEnv = process.env,
  file: AgentConfig = readConfigFile(configPath(env)),
  managed: { values: AgentConfig; files: string[] } = managedPrefs(),
): EffectiveConfig {
  const v = (name: string) => envVar(name, env);
  const m = managed.values;
  const sources = {} as Record<ConfigKey, ConfigSource>;
  const pick = <T>(key: ConfigKey, fromManaged: T | undefined, fromEnv: T | undefined, fromFile: T | undefined, fallback: T): T => {
    if (fromManaged !== undefined) { sources[key] = "managed"; return fromManaged; }
    if (fromEnv !== undefined) { sources[key] = "env"; return fromEnv; }
    if (fromFile !== undefined) { sources[key] = "file"; return fromFile; }
    sources[key] = "default"; return fallback;
  };
  const collectorsEnv = v("COLLECTORS");
  const collectorsFromEnv = collectorsEnv ? collectorsEnv.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  return {
    endpoint: pick("endpoint", nonEmpty(m.endpoint), v("ENDPOINT"), nonEmpty(file.endpoint), undefined),
    enrollment_key: pick("enrollment_key", nonEmpty(m.enrollment_key), v("API_KEY"), nonEmpty(file.enrollment_key), undefined),
    user_email: pick("user_email", nonEmpty(m.user_email), v("USER_EMAIL"), nonEmpty(file.user_email), undefined),
    sync_interval_minutes: pick("sync_interval_minutes", minutesOf(m.sync_interval_minutes), num(v("SYNC_INTERVAL")), minutesOf(file.sync_interval_minutes), DEFAULT_INTERVAL_MINUTES),
    content_mode: pick<ContentMode>("content_mode", contentOf(m.content_mode), contentOf(v("CONTENT")), contentOf(file.content_mode), "samples"),
    collectors: pick("collectors", listOf(m.collectors), collectorsFromEnv?.length ? collectorsFromEnv : undefined, listOf(file.collectors), undefined),
    update_channel: pick<UpdateChannel>("update_channel", channelOf(m.update_channel), channelOf(v("UPDATE_CHANNEL")), channelOf(file.update_channel), "stable"),
    log_level: pick<LogLevel>("log_level", levelOf(m.log_level), levelOf(v("LOG")), levelOf(file.log_level), "info"),
    classify_since: pick("classify_since", undefined, undefined, nonEmpty(file.classify_since), undefined),
    identity_map: pick("identity_map", m.identity_map, undefined, file.identity_map && Array.isArray(file.identity_map.people) ? file.identity_map : undefined, undefined),
    sources,
    managed_files: managed.files,
  };
}

/** The keys a fleet profile set, for `metermark status`. Secrets are reduced to a prefix. */
export function managedSummary(cfg: EffectiveConfig): { key: ConfigKey; value: string }[] {
  const show = (key: ConfigKey): string => {
    const val = cfg[key as keyof EffectiveConfig] as unknown;
    if (key === "enrollment_key" && typeof val === "string") return `${val.slice(0, 12)}…`;
    if (key === "identity_map") return `${cfg.identity_map?.people.length ?? 0} people`;
    if (Array.isArray(val)) return val.join(", ");
    return String(val);
  };
  return (Object.keys(cfg.sources) as ConfigKey[]).filter((k) => cfg.sources[k] === "managed").map((key) => ({ key, value: show(key) }));
}

// ---------- the running program ----------

/** True inside a `bun build --compile` binary: execPath is the binary itself, not bun. */
export function isCompiled(execPath = process.execPath): boolean {
  return !/[\\/]bun(?:-[A-Za-z0-9.]+)?(?:\.exe)?$/.test(execPath);
}

/** The binary path when compiled, or null when running from source. */
export function binaryPath(): string | null {
  return isCompiled() ? process.execPath : null;
}

/**
 * How the scheduler should start one cycle: `<binary> run` for a compiled install, `bun run <cli.ts> run`
 * from a checkout (developers testing the schedule).
 */
export function agentCommand(): string[] {
  if (isCompiled()) return [process.execPath, "run"];
  return [process.execPath, "run", process.argv[1] ?? "src/cli.ts", "run"];
}

/** Where the self-installer puts the binary; uninstall only deletes a binary that lives here. */
export function managedBinDir(): string {
  return join(homeDir(), "bin");
}

// ---------- run state (written by `metermark run`, read by `status`) ----------

export interface RunState {
  last_run_at: string;
  last_exit: number;
  last_error?: string | null;
  imported?: number;
  labeled?: number;
  synced?: number;
  /** True when the run found nothing new and made no network request. */
  idle?: boolean;
  /** When the agent last asked the site for the release manifest (at most once a day). */
  last_update_check_at?: string | null;
  /** The version whose bundle was last offered the release's signed build (macOS; once per version). */
  signed_bundle_version?: string | null;
  /** The month's cap as the endpoint last reported it (null = no cap) and when; decides whether runs work through the backlog (src/agent.ts runBounds). */
  quota_limit?: number | null;
  plan_checked_at?: string | null;
  /** The org's label schema as the endpoint last reported it: its version and how far back to re-label (src/pipeline.ts). */
  taxonomy?: TaxonomyState | null;
  version: string;
}

export function readState(path = statePath()): RunState | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as RunState; } catch { return null; }
}

export function writeState(s: RunState, path = statePath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}
