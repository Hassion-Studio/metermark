/**
 * Managed configuration: what a fleet tool deploys so the agent needs no per-user setup
 * (site/content/docs/mdm.md §3, agent-config.md).
 *
 * macOS materialises the `ai.metermark.agent` preference domain of a configuration profile as
 *
 *   /Library/Managed Preferences/<user>/ai.metermark.agent.plist   the per-user payload (wins)
 *   /Library/Managed Preferences/ai.metermark.agent.plist          the computer-level payload
 *
 * written as binary plists, which `plutil -convert json` reads reliably. Windows uses the registry
 * policy keys Intune, Group Policy and any MDM can write:
 *
 *   HKLM\SOFTWARE\Policies\Metermark   the machine policy (wins, as Windows policy convention has it)
 *   HKCU\SOFTWARE\Policies\Metermark   the user policy
 *
 * read with `reg query` (REG_SZ, REG_DWORD, REG_MULTI_SZ). Linux has no MDM convention, so the agent
 * reads plain JSON files with the same keys:
 *
 *   /etc/metermark/config.json                  the machine policy (wins; root-owned, like HKLM)
 *   $XDG_CONFIG_HOME/metermark/config.json      a per-user payload a configuration-management tool
 *                                               writes (default ~/.config/metermark/config.json)
 *
 * A managed value cannot be overridden by an environment variable or by the user's config.json —
 * config.ts layers it on top. Elsewhere nothing is read; tests inject fixture paths or a registry
 * reader. Only the documented keys are honoured, each checked against its documented type; anything
 * else in the payload is ignored, never fatal.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "./config.ts";
import type { IdentityConfig } from "./identity.ts";

export const MANAGED_DOMAIN = "ai.metermark.agent";
export const MANAGED_PREFS_DIR = "/Library/Managed Preferences";
/** Windows: the policy keys, machine first (it wins). */
export const MANAGED_REGISTRY_KEYS = ["HKLM\\SOFTWARE\\Policies\\Metermark", "HKCU\\SOFTWARE\\Policies\\Metermark"] as const;
/** Linux: the machine policy file. */
export const MANAGED_ETC_FILE = "/etc/metermark/config.json";

export interface ManagedPrefs {
  /** The keys the fleet set, typed. `{}` when nothing is managed. */
  values: AgentConfig;
  /** The plist files (macOS) or registry keys (Windows) that contributed, highest precedence first. */
  files: string[];
}

export const NOTHING_MANAGED: ManagedPrefs = { values: {}, files: [] };

/** Per-user payload first, then the computer-level one. */
export function managedPlistPaths(user = currentUser(), dir = MANAGED_PREFS_DIR): string[] {
  return [join(dir, user, `${MANAGED_DOMAIN}.plist`), join(dir, `${MANAGED_DOMAIN}.plist`)];
}

/** Linux: the machine file first (it wins), then the per-user file under the XDG config directory. */
export function managedConfigPaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : join(home, ".config");
  return [MANAGED_ETC_FILE, join(xdg, "metermark", "config.json")];
}

/** A JSON object from a file; null when missing, unreadable, malformed, or not an object. */
export function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

function currentUser(): string {
  try { return userInfo().username; } catch { return process.env.USER ?? "unknown"; }
}

/** `plutil -convert json -o - <file>`: the reader for the binary plists MDM writes (XML works too). Null when unreadable. */
export function readPlistJson(file: string): Record<string, unknown> | null {
  try {
    const r = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", "--", file], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return null;
    const v: unknown = JSON.parse(r.stdout.toString());
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

const str = (x: unknown): string | undefined => (typeof x === "string" && x.trim() ? x.trim() : undefined);
const oneOf = <T extends string>(x: unknown, allowed: readonly T[]): T | undefined => (typeof x === "string" && (allowed as readonly string[]).includes(x) ? (x as T) : undefined);
const minutes = (x: unknown): number | undefined => {
  const n = typeof x === "number" ? x : typeof x === "string" && x.trim() ? Number(x) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const strings = (x: unknown): string[] | undefined => {
  if (typeof x === "string") return x.split(",").map((s) => s.trim()).filter(Boolean);
  if (Array.isArray(x)) return x.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean);
  return undefined;
};

/** `identity_map`: inline identity.json content — `{ people: [{ person, canonical, emails, team? }] }` — as a dict or a JSON string. */
export function identityMapOf(x: unknown): IdentityConfig | undefined {
  let v = x;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return undefined; } }
  if (!v || typeof v !== "object" || !Array.isArray((v as { people?: unknown }).people)) return undefined;
  const people = ((v as { people: unknown[] }).people)
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
    .filter((p) => typeof p.canonical === "string" && p.canonical.trim())
    .map((p) => ({
      person: typeof p.person === "string" ? p.person : (p.canonical as string),
      canonical: (p.canonical as string).trim(),
      emails: strings(p.emails) ?? [],
      team: typeof p.team === "string" ? p.team : null,
    }));
  return { people };
}

/** Keep only the keys the agent knows, each with its documented type. Never throws. */
export function coerceManaged(raw: Record<string, unknown>): AgentConfig {
  const out: AgentConfig = {};
  const endpoint = str(raw.endpoint); if (endpoint) out.endpoint = endpoint.replace(/\/+$/, "");
  const key = str(raw.enrollment_key); if (key) out.enrollment_key = key;
  const email = str(raw.user_email); if (email) out.user_email = email;
  const every = minutes(raw.sync_interval_minutes); if (every !== undefined) out.sync_interval_minutes = every;
  const content = oneOf(raw.content_mode, ["samples", "metadata"] as const); if (content) out.content_mode = content;
  const channel = oneOf(raw.update_channel, ["stable", "managed"] as const); if (channel) out.update_channel = channel;
  const level = oneOf(raw.log_level, ["error", "info", "debug"] as const); if (level) out.log_level = level;
  const collectors = strings(raw.collectors); if (collectors && collectors.length) out.collectors = collectors;
  const map = identityMapOf(raw.identity_map); if (map) out.identity_map = map;
  return out;
}

/**
 * Parse `reg query <key>` output: one `    <name>    <REG_TYPE>    <data>` line per value. REG_DWORD
 * is hexadecimal (`0xf`), REG_MULTI_SZ separates entries with `\0`, REG_SZ is verbatim. Names and
 * data may contain single spaces; the columns are at least two spaces apart. Null when the output
 * carries no value (the key is absent or empty).
 */
export function parseRegQuery(out: string): Record<string, unknown> | null {
  if (!out.trim() || /^ERROR:/m.test(out)) return null;
  const values: Record<string, unknown> = {};
  let any = false;
  for (const raw of out.split(/\r?\n/)) {
    const m = /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)(?:\s{2,}(.*))?$/.exec(raw);
    if (!m) continue;
    any = true;
    const [, name, type, data = ""] = m;
    if (name === "(Default)") continue;
    switch (type) {
      case "REG_DWORD": case "REG_QWORD": values[name] = /^0x[0-9a-f]+$/i.test(data) ? Number.parseInt(data, 16) : Number(data); break;
      case "REG_MULTI_SZ": values[name] = data.split("\\0").filter(Boolean); break;
      case "REG_SZ": case "REG_EXPAND_SZ": values[name] = data; break;
      default: break; // REG_BINARY and friends carry nothing we document
    }
  }
  return any ? values : null;
}

/** `reg query <key>`: the reader for the Windows policy keys. Null when the key does not exist or reg.exe is missing. */
export function readRegistryKey(key: string): Record<string, unknown> | null {
  try {
    const r = Bun.spawnSync(["reg", "query", key], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return null;
    return parseRegQuery(r.stdout.toString());
  } catch { return null; }
}

export interface ReadManagedOptions {
  /** The plist files to consult, in precedence order (tests: fixtures). Default: the macOS locations. */
  paths?: string[];
  platform?: NodeJS.Platform;
  /** The plist reader (tests can hand in parsed objects). */
  read?: (file: string) => Record<string, unknown> | null;
  /** Windows: the registry keys to consult, in precedence order (tests: fixtures). Default: HKLM then HKCU. */
  regKeys?: string[];
  /** The registry reader (tests can hand in parsed objects). */
  readRegistry?: (key: string) => Record<string, unknown> | null;
  /** Linux: the JSON files to consult, in precedence order (tests: fixtures). Default: /etc then $XDG_CONFIG_HOME. */
  configFiles?: string[];
  /** The JSON reader (tests can hand in parsed objects). */
  readConfig?: (file: string) => Record<string, unknown> | null;
}

/**
 * Read the managed configuration. A key set in an earlier source wins over a later one: on macOS the
 * per-user plist over the computer-level one, on Windows the machine policy over the user policy, on
 * Linux `/etc/metermark/config.json` over the per-user file.
 */
export function readManagedPrefs(o: ReadManagedOptions = {}): ManagedPrefs {
  const platform = o.platform ?? process.platform;
  const values: AgentConfig = {};
  const files: string[] = [];
  const merge = (source: string, raw: Record<string, unknown> | null) => {
    if (!raw) return;
    files.push(source);
    for (const [k, v] of Object.entries(coerceManaged(raw))) {
      if (!(k in values)) (values as Record<string, unknown>)[k] = v;
    }
  };
  if (o.paths || platform === "darwin") {
    for (const file of o.paths ?? managedPlistPaths()) {
      if (!existsSync(file)) continue;
      merge(file, (o.read ?? readPlistJson)(file));
    }
  }
  if (o.regKeys || platform === "win32") {
    for (const key of o.regKeys ?? MANAGED_REGISTRY_KEYS) merge(key, (o.readRegistry ?? readRegistryKey)(key));
  }
  if (o.configFiles || platform === "linux") {
    for (const file of o.configFiles ?? managedConfigPaths()) {
      if (!existsSync(file)) continue;
      merge(file, (o.readConfig ?? readJsonObject)(file));
    }
  }
  return files.length ? { values, files } : NOTHING_MANAGED;
}

let cached: ManagedPrefs | null = null;

/** The managed configuration, read once per process (a scheduled run is one process; `status` too). */
export function managedPrefs(): ManagedPrefs {
  return (cached ??= readManagedPrefs());
}

/** Tests: pretend a fleet tool deployed `prefs` (null restores the real read). */
export function __setManagedPrefsForTests(prefs: ManagedPrefs | null): void {
  cached = prefs;
}
