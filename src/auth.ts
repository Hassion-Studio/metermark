/**
 * The credential the agent presents to your Metermark server.
 *
 *   managed `enrollment_key`       a fleet profile's `mm_enroll_…` (managed.ts); nobody signs in on the machine
 *   METERMARK_API_KEY              used as-is (CI, relays, demo, or an enrollment key by hand); nothing is stored
 *   config.json `enrollment_key`   written by `metermark setup --api-key …`
 *   ~/.metermark/credentials.json  a person's API key from `metermark login`, mode 0600
 *
 * In that order. A key saved by `login` belongs to the server it was created on and is never sent to
 * another: point the agent somewhere else and it is signed out until you log in there. Keys never
 * appear in a log line, and nothing here touches session content.
 */
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ReadStream } from "node:tty";
import type { MeResponse } from "@metermark/core/wire";
import { effectiveConfig, updateConfigFile, type EffectiveConfig } from "./config.ts";
import { envVar, homeDir } from "./env.ts";

/** A server started with the defaults in docs/self-hosting.md on this machine. */
export const DEFAULT_ENDPOINT = "http://localhost:3000";

const trimSlash = (u: string) => u.replace(/\/+$/, "");

/** Your server: managed configuration → `METERMARK_ENDPOINT` → config.json (written by setup) → localhost. */
export function endpointUrl(cfg: EffectiveConfig = effectiveConfig()): string {
  return trimSlash(cfg.endpoint || DEFAULT_ENDPOINT);
}

/** `metermark.example.com/` → `https://metermark.example.com`. Throws on anything that is not a web address. */
export function normalizeEndpoint(input: string): string {
  const raw = input.trim();
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `${/^(localhost|127\.|\[::1\])/.test(raw) ? "http" : "https"}://${raw}`); }
  catch { throw new LoginError(`"${raw}" is not a server address; use something like https://metermark.example.com`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new LoginError("the server address must start with https:// or http://");
  return u.origin;
}

/**
 * Remember the server, so the background schedule (which has none of this shell's environment) reaches
 * the same one. `explicit` is `--endpoint`; without it, one given as METERMARK_ENDPOINT is kept.
 */
export function rememberEndpoint(explicit?: string): string {
  const cfg = effectiveConfig();
  if (cfg.sources.endpoint === "managed") return endpointUrl(cfg);
  const chosen = explicit ?? (cfg.sources.endpoint === "env" ? cfg.endpoint : undefined);
  if (!chosen) return endpointUrl(cfg);
  const endpoint = normalizeEndpoint(chosen);
  updateConfigFile({ endpoint });
  if (explicit) process.env.METERMARK_ENDPOINT = endpoint; // for the rest of this process
  return endpoint;
}

// ---------- credentials file ----------

export interface Credentials {
  api_key: string;
  /** The server the key was created on. */
  endpoint: string;
  /** Whose key it is, for offline display only. */
  email?: string | null;
}

export function credentialsPath(): string {
  return envVar("CREDENTIALS") ?? join(homeDir(), "credentials.json");
}

export function readCredentials(path = credentialsPath()): Credentials | null {
  if (!existsSync(path)) return null;
  try {
    const c = JSON.parse(readFileSync(path, "utf8")) as Partial<Credentials>;
    return c && typeof c.api_key === "string" && typeof c.endpoint === "string" ? (c as Credentials) : null;
  } catch { return null; }
}

export function writeCredentials(c: Credentials, path = credentialsPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600); // the mode above applies only when the file is created
}

/** Delete the stored credentials. Returns whether there was anything to delete. */
export function logout(path = credentialsPath()): boolean {
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

/** Enrollment keys (site: Settings → Machines) start with this; they can upload and classify, nothing else. */
export const ENROLLMENT_PREFIX = "mm_enroll_";
export const isEnrollmentKey = (key: string): boolean => key.startsWith(ENROLLMENT_PREFIX);

export type AuthSource =
  | { kind: "api_key" | "enrollment_key"; prefix: string; /** True when a fleet profile supplies it (managed.ts). */ managed: boolean }
  | { kind: "login"; credentials: Credentials }
  | null;

/** The configured key: managed `enrollment_key` → METERMARK_API_KEY → config.json `enrollment_key` (`metermark setup --api-key`). */
export function configuredApiKey(cfg: EffectiveConfig = effectiveConfig()): string | null {
  return cfg.enrollment_key ?? null;
}

/** The saved login, if it is for this server. */
export function credentialsFor(endpoint: string, path = credentialsPath()): Credentials | null {
  const c = readCredentials(path);
  return c && trimSlash(c.endpoint) === trimSlash(endpoint) ? c : null;
}

/** Where the bearer would come from right now. */
export function authSource(cfg: EffectiveConfig = effectiveConfig()): AuthSource {
  const key = configuredApiKey(cfg);
  if (key) return { kind: isEnrollmentKey(key) ? "enrollment_key" : "api_key", prefix: key.slice(0, 12), managed: cfg.sources.enrollment_key === "managed" };
  const credentials = credentialsFor(endpointUrl(cfg));
  return credentials ? { kind: "login", credentials } : null;
}

/** `via …` for whoami/status: which credential is presented. */
export function describeAuthSource(src: NonNullable<AuthSource>): string {
  if (src.kind === "login") return "login";
  const what = src.kind === "enrollment_key" ? "enrollment key" : "API key";
  return `${what} ${src.prefix}…${src.managed ? " (managed)" : ""}`;
}

// ---------- login ----------

export class LoginError extends Error {}

/** What we need from `fetch`: a plain callable, so tests can wrap it. */
export type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Best-effort: hand the URL to the desktop. Never throws, never blocks. METERMARK_NO_BROWSER=1 (headless boxes, captures) only prints it. */
export function openBrowser(url: string): boolean {
  if (process.env.METERMARK_NO_BROWSER === "1") return false;
  const cmd = process.platform === "darwin" ? ["open", url]
    : process.platform === "win32" ? ["cmd", "/c", "start", "", url]
    : ["xdg-open", url];
  try {
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    proc.unref?.();
    proc.exited.catch(() => {});
    return true;
  } catch { return false; /* no desktop, no browser: the URL is on screen */ }
}

/**
 * Read one line from the person at the terminal without echoing it. Under `curl … | sh` stdin is the
 * script, so the terminal itself is opened. Rejects when there is no terminal or on Ctrl-C.
 */
export async function readSecret(): Promise<string> {
  let input: ReadStream;
  let opened = false;
  if (process.stdin.isTTY) input = process.stdin as ReadStream;
  else {
    try { input = new ReadStream(openSync("/dev/tty", "r")); opened = true; }
    catch { throw new LoginError("there is no terminal here to paste a key into"); }
  }
  return new Promise<string>((resolve, reject) => {
    let buf = "";
    const finish = (end: () => void) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      if (opened) input.destroy();
      end();
    };
    const onData = (d: Buffer | string) => {
      // A bracketed paste arrives wrapped in ESC[200~ … ESC[201~.
      for (const ch of d.toString().replace(/\x1b\[20[01]~/g, "")) {
        if (ch === "\r" || ch === "\n") return finish(() => resolve(buf.trim()));
        if (ch === "\x03" || ch === "\x04") return finish(() => reject(new LoginError("cancelled")));
        if (ch === "\x7f" || ch === "\b") buf = buf.slice(0, -1);
        else if (ch >= " ") buf += ch;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

export interface LoginOptions {
  endpoint?: string;
  fetch?: FetchLike;
  credentialsPath?: string;
  openBrowser?: boolean;
  /** Where the key comes from (default: pasted at the terminal). */
  readKey?: () => Promise<string>;
  /** Draw "create a key here, paste it" before the read. */
  onPrompt?: (info: { url: string; opened: boolean }) => void;
  /** The key was read and is being checked. */
  onChecking?: () => void;
}

/** Ask for an API key created on the server's Settings page, check it there, and save it. */
export async function login(opts: LoginOptions = {}): Promise<{ credentials: Credentials; me: MeResponse }> {
  const endpoint = trimSlash(opts.endpoint ?? endpointUrl());
  const url = `${endpoint}/settings`;
  const opened = opts.openBrowser !== false && openBrowser(url);
  opts.onPrompt?.({ url, opened });
  const key = (await (opts.readKey ?? readSecret)()).trim();
  if (!key) throw new LoginError("no key entered");
  if (!/^mm_[A-Za-z0-9_]+$/.test(key)) throw new LoginError("that is not a Metermark API key; they start with mm_");
  if (isEnrollmentKey(key)) throw new LoginError("that is an enrollment key, which names a machine and not a person. Use `metermark setup --api-key …` with it, or create an API key");
  opts.onChecking?.();
  const res = await (opts.fetch ?? fetch)(`${endpoint}/api/v1/me`, { headers: { authorization: `Bearer ${key}`, accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 401 || res.status === 403) throw new LoginError(`${endpoint} did not accept that key`);
  if (!res.ok) throw new Error(`${endpoint} responded ${res.status}`);
  let me: MeResponse;
  try { me = (await res.json()) as MeResponse; } catch { throw new Error(`${endpoint} did not answer like a Metermark server`); }
  if (!me?.org || !me.quota) throw new Error(`${endpoint} did not answer like a Metermark server`);
  const credentials: Credentials = { api_key: key, endpoint, email: me.user?.email ?? null };
  writeCredentials(credentials, opts.credentialsPath);
  return { credentials, me };
}

/** `Authorization` for a request to `endpoint`: a configured key → the login saved for that server → null when signed out. */
export function getAuthHeader(endpoint: string = endpointUrl(), path = credentialsPath()): string | null {
  const key = configuredApiKey() ?? credentialsFor(endpoint, path)?.api_key;
  return key ? `Bearer ${key}` : null;
}
