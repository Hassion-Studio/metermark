/**
 * Error capture without a vendor. `reportError(scope, err, ctx)` writes one
 * row to `ops_errors` and emails OPS_ALERT_TO, when it is set, the first time a
 * fingerprint is seen in an hour; later occurrences in that hour are only recorded. Never throws
 * and never blocks a response: route catch blocks wrap it in `deferWork()`.
 *
 * What is stored: scope, error class, a scrubbed message (emails, API keys, bearer tokens, secret-
 * shaped strings and long hex blanked), the first frames of the stack, a flat allow-listed context,
 * the release sha and the Vercel env. What is never stored: request bodies, prompts, session
 * records, user emails. Callers pass ids and status codes in `ctx`, nothing from a request body.
 */
import { createHash } from "node:crypto";
import { getDb, schema } from "@/db/client";
import { emailConfigured, sendEmail, type EmailMessage } from "@/lib/email/resend";
import { rateLimit } from "./ratelimit";

type Env = Record<string, string | undefined>;
export type ErrorContext = Record<string, unknown>;
export type CleanContext = Record<string, string | number | boolean | null>;
export interface ReportOptions { env?: Env; fetchImpl?: typeof fetch; now?: Date; }
export interface ReportOutcome { fingerprint: string; recorded: boolean; alerted: boolean }

const MAX_MESSAGE = 500;
const MAX_STACK_FRAMES = 8;
const MAX_CTX_KEYS = 24;
const MAX_CTX_VALUE = 200;
const SENSITIVE_KEY = /email|prompt|token|secret|password|authorization|cookie|body|apikey|api_key|key$/i;
export const ALERT_WINDOW_SECONDS = 3600;

/** Blank anything that could identify a person or unlock an account. Applied to messages, frames, and context values. */
export function scrub(s: string): string {
  return s
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\bmm_(?:live|test|enroll)_[A-Za-z0-9]+/g, "[api-key]")
    .replace(/\b(Bearer)\s+\S+/gi, "$1 [token]")
    .replace(/\b(?:sk|rk|pk|re|whsec)_[A-Za-z0-9_]{8,}/g, "[secret]")
    .replace(/\b[a-f0-9]{32,}\b/gi, "[hex]")
    .replace(/\b[A-Za-z0-9+/=_-]{48,}\b/g, "[blob]");
}

export function opsAlertRecipients(env: Env = process.env): string[] {
  return (env.OPS_ALERT_TO ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

interface Described { name: string; message: string; stack: string | null; frame: string }

function describe(err: unknown): Described {
  if (err instanceof Error) {
    const frames = (err.stack ?? "").split("\n").map((l) => l.trim()).filter((l) => l.startsWith("at ")).slice(0, MAX_STACK_FRAMES);
    const frame = (frames[0] ?? "").replace(/:\d+:\d+\)?$/, "").replace(/:\d+\)?$/, "");
    return { name: err.name || "Error", message: scrub(err.message).slice(0, MAX_MESSAGE), stack: frames.length ? scrub(frames.join("\n")) : null, frame };
  }
  return { name: typeof err, message: scrub(String(err)).slice(0, MAX_MESSAGE), stack: null, frame: "" };
}

/** Stable across ids and counts (digits are normalised) and across line numbers (the frame keeps its file only). */
export function fingerprintOf(scope: string, d: Pick<Described, "name" | "message" | "frame">): string {
  const key = [scope, d.name, d.message.replace(/\d+/g, "#"), d.frame].join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export function cleanContext(ctx: ErrorContext): CleanContext {
  const out: CleanContext = {};
  let n = 0;
  for (const [k, v] of Object.entries(ctx)) {
    if (n >= MAX_CTX_KEYS) break;
    if (SENSITIVE_KEY.test(k)) continue;
    if (v == null) out[k] = null;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = scrub(v).slice(0, MAX_CTX_VALUE);
    else continue;
    n++;
  }
  return out;
}

function alertEmail(scope: string, d: Described, fingerprint: string, ctx: CleanContext, release: string | null, vercelEnv: string, at: string, env: Env): EmailMessage {
  const ctxLine = Object.entries(ctx).map(([k, v]) => `${k}=${String(v)}`).join(" ") || "(none)";
  const lines = [
    "The site reported an error. This is the first occurrence of this fingerprint in the last hour;",
    "further ones this hour are recorded in ops_errors and not emailed.",
    "",
    `scope:       ${scope}`,
    `error:       ${d.name}`,
    `message:     ${d.message || "(empty)"}`,
    `fingerprint: ${fingerprint}`,
    `release:     ${release ?? "unknown"} (${vercelEnv})`,
    `when:        ${at}`,
    `context:     ${ctxLine}`,
    "",
    "Stack (first frames):",
    ...(d.stack ? d.stack.split("\n").map((l) => `  ${l}`) : ["  (none)"]),
    "",
    "Recent rows:",
    "  select at, scope, name, message, ctx from ops_errors order by at desc limit 50;",
  ];
  return { to: opsAlertRecipients(env), subject: `[metermark ${vercelEnv}] ${scope}: ${d.name}`, text: lines.join("\n") };
}

/**
 * Record `err` under `scope` (e.g. `api.classify`) with a flat `ctx` of ids and codes. Resolves to
 * what happened; never rejects. Wrap in `deferWork()` from a route so the response is not delayed.
 */
export async function reportError(scope: string, err: unknown, ctx: ErrorContext = {}, opts: ReportOptions = {}): Promise<ReportOutcome> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const d = describe(err);
  const fingerprint = fingerprintOf(scope, d);
  const release = env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null;
  const vercelEnv = env.VERCEL_ENV ?? "local";
  const clean = cleanContext(ctx);
  console.error(`[ops] ${scope} ${d.name} fp=${fingerprint}`);

  let recorded = false;
  try {
    await getDb().insert(schema.opsErrors).values({
      at: now.toISOString(), scope, fingerprint, name: d.name, message: d.message, stack: d.stack, ctx: clean, release, env: vercelEnv,
    });
    recorded = true;
  } catch (e) {
    console.error("[ops] could not record error", { error: e instanceof Error ? e.name : typeof e });
  }

  let alerted = false;
  if (recorded && emailConfigured(env) && opsAlertRecipients(env).length) {
    try {
      // Once per fingerprint per hour, atomically, using the limiter's counter (RATE_LIMIT_OFF must not turn this off).
      const first = await rateLimit(`ops-alert:${fingerprint}`, { limit: 1, windowSeconds: ALERT_WINDOW_SECONDS }, now.getTime(), { ...env, RATE_LIMIT_OFF: undefined });
      if (first.allowed) {
        await sendEmail(alertEmail(scope, d, fingerprint, clean, release, vercelEnv, now.toISOString(), env), env, opts.fetchImpl);
        alerted = true;
      }
    } catch (e) {
      console.error("[ops] alert email failed", { error: e instanceof Error ? e.name : typeof e });
    }
  }
  return { fingerprint, recorded, alerted };
}
