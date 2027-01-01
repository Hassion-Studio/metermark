/**
 * Model backends.
 *
 *  - "managed": Metermark's endpoint (`POST /api/v1/classify`, see managed.ts). The one backend the
 *    shipped agent classifies with: the quota lives there, the eval population
 *    is one, and nothing depends on `claude` existing on the laptop.
 *  - "cli": shells out to the local `claude` CLI on the developer's own login.
 *  - "api": @anthropic-ai/sdk on the developer's own key.
 *
 * `cli` and `api` stay in source for our eval work behind `METERMARK_INTERNAL=1`. Prose and NL-query calls
 * (`callText`, `callJson` — the playbook, distill, and `serve`'s query box) have no hosted route, so
 * they always resolve to a local backend; `managed` only ever means classification.
 */
import Anthropic from "@anthropic-ai/sdk";
import { tmpdir } from "node:os";
import { envVar } from "../env.ts";

export type LocalBackend = "cli" | "api";
export type Backend = "managed" | LocalBackend;

export interface JsonCall {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  model: string;
  maxTokens?: number;
}

/** BYO-key classification is unlocked only for Metermark's own eval work. */
export const isInternal = () => envVar("INTERNAL") === "1";

/** The pre-platform rules: a forced `METERMARK_BACKEND`, else `api` when a key is present, else `cli`. */
export function pickLocalBackend(): LocalBackend {
  const forced = envVar("BACKEND");
  if (forced === "cli" || forced === "api") return forced;
  return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "api" : "cli";
}

/** What `classify` uses: the endpoint, unless METERMARK_INTERNAL=1 re-enables the local rules. */
export function pickBackend(): Backend {
  return isInternal() ? pickLocalBackend() : "managed";
}

export const DEFAULT_CLASSIFIER_MODEL = envVar("CLASSIFIER_MODEL") ?? "claude-haiku-4-5";
export const DEFAULT_NLQ_MODEL = envVar("NLQ_MODEL") ?? "claude-opus-5";

function stripFences(s: string): string {
  const t = s.trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m ? m[1] : t;
}

function parseJsonLoose(s: string): unknown {
  const t = stripFences(s);
  try { return JSON.parse(t); } catch { /* fallthrough */ }
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error("model did not return JSON: " + t.slice(0, 200));
}

// ---------- CLI backend ----------

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k === "CLAUDECODE" || k === "CLAUDE_CODE_ENTRYPOINT") continue; // allow nesting from inside a Claude Code session
    if (k.startsWith("OTEL_") || k === "CLAUDE_CODE_ENABLE_TELEMETRY") continue; // classifier calls must not be metered as user sessions
    env[k] = v;
  }
  return env;
}

async function callCli(c: JsonCall): Promise<unknown> {
  const args = [
    "claude", "-p", c.user,
    "--model", c.model,
    "--output-format", "json",
    "--json-schema", JSON.stringify(c.schema),
    "--system-prompt", c.system,
    "--tools", "",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
  const proc = Bun.spawn(args, { cwd: tmpdir(), env: cleanEnv(), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`claude CLI exited ${code}: ${err.slice(0, 400) || out.slice(0, 400)}`);
  let envelope: any;
  try { envelope = JSON.parse(out); } catch { throw new Error("claude CLI returned non-JSON: " + out.slice(0, 200)); }
  if (envelope.is_error) throw new Error("claude CLI error: " + String(envelope.result ?? "").slice(0, 300));
  if (envelope.structured_output && typeof envelope.structured_output === "object") return envelope.structured_output;
  return parseJsonLoose(String(envelope.result ?? ""));
}

// ---------- API backend ----------

let client: Anthropic | null = null;

async function callApi(c: JsonCall): Promise<unknown> {
  client ??= new Anthropic();
  const response = await client.messages.create({
    model: c.model,
    max_tokens: c.maxTokens ?? 1024,
    system: c.system,
    messages: [{ role: "user", content: c.user }],
    output_config: { format: { type: "json_schema", schema: c.schema } },
  } as never);
  if (response.stop_reason === "refusal") throw new Error("model refused the request");
  const text = response.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
  return parseJsonLoose(text);
}

/** A local model backend for a generic JSON call. `managed` has no generic route, so it resolves to the local rules. */
const localOf = (b: Backend): LocalBackend => (b === "managed" ? pickLocalBackend() : b);

export async function callJson(c: JsonCall, backend: Backend = pickBackend()): Promise<unknown> {
  return localOf(backend) === "api" ? callApi(c) : callCli(c);
}

export interface TextCall { system: string; user: string; model: string; maxTokens?: number }

/** Free-text variant for prose outputs (the playbook). Same backends, same posture: the request is the only thing that leaves. */
export async function callText(c: TextCall, backend: Backend = pickBackend()): Promise<string> {
  if (localOf(backend) === "api") {
    client ??= new Anthropic();
    const response = await client.messages.create({ model: c.model, max_tokens: c.maxTokens ?? 4096, system: c.system, messages: [{ role: "user", content: c.user }] });
    if (response.stop_reason === "refusal") throw new Error("model refused the request");
    return response.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
  }
  const args = ["claude", "-p", c.user, "--model", c.model, "--output-format", "text", "--system-prompt", c.system, "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence"];
  const proc = Bun.spawn(args, { cwd: tmpdir(), env: cleanEnv(), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  if (code !== 0) throw new Error(`claude CLI exited ${code}: ${err.slice(0, 400) || out.slice(0, 400)}`);
  return out.trim();
}

/** Tiny concurrency limiter. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
