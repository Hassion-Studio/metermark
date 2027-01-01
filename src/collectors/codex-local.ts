/**
 * Collector: OpenAI Codex (CLI / desktop / VS Code) local session rollouts.
 *
 * Reads ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl. Each file is one thread; rows are
 * {timestamp, type, payload}. Token usage arrives as event_msg/token_count carrying both a
 * cumulative total_token_usage and a per-request last_token_usage (cached_input_tokens is a subset
 * of input_tokens; reasoning is inside output). Only last_token_usage is trusted here:
 *
 *  - total_token_usage is inherited when a thread is resumed or forked, so a fresh file can open at
 *    billions of tokens that were spent in its parent. Reading the final total as "this session"
 *    charged the parent's whole history to every descendant.
 *  - resuming also rewrites the parent's full event history into the new file, re-stamped with the
 *    resume time, so the same requests appear in every descendant file. Events are deduplicated
 *    across files on their counter values; the earliest file (sorted path order) keeps them.
 *
 * Human prompts are event_msg/user_message. Prompt text is read in memory only.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { emptyRecord, type ModelUsage } from "../schema.ts";
import { canonicalModel, costUSD, knownModel } from "../pricing.ts";
import { activeMsFromTimestamps, type Collector, type Discovery, type Identity, type Mapping, type ParsedSession, type Turn } from "./types.ts";
import { applyMapping, normalizeCwd } from "./claude-local.ts";
import { OutcomeTally, TimelineBuilder } from "@metermark/core/outcomes";

export function codexHome(): string { return process.env.CODEX_HOME ?? join(homedir(), ".codex"); }

function* lines(path: string): Generator<any> {
  const text = readFileSync(path, "utf8");
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start); if (end === -1) end = text.length;
    const line = text.slice(start, end); start = end + 1;
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { /* partial line */ }
  }
}

export function listRollouts(root = join(codexHome(), "sessions")): string[] {
  const out: string[] = [];
  if (!existsSync(root)) return out;
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".jsonl")) out.push(p); } };
  walk(root);
  return out.sort();
}

export function readCodexIdentity(): Identity {
  const id: Identity = { email: null, userId: null, orgId: null, authMode: "unknown", plan: null };
  try {
    const auth = JSON.parse(readFileSync(join(codexHome(), "auth.json"), "utf8"));
    if (auth.OPENAI_API_KEY) id.authMode = "api-key";
    const idt = auth?.tokens?.id_token;
    if (typeof idt === "string" && idt.split(".").length === 3) {
      const claims = JSON.parse(Buffer.from(idt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
      const a = claims["https://api.openai.com/auth"] ?? {};
      id.email = claims.email ?? null; id.userId = a.chatgpt_user_id ?? a.user_id ?? null; id.plan = a.chatgpt_plan_type ?? null;
      id.orgId = (a.organizations ?? []).find((o: any) => o.is_default)?.id ?? a.organizations?.[0]?.id ?? null;
      id.authMode = "oauth";
    }
  } catch { /* not signed in */ }
  return id;
}

const isHuman = (t: string) => !!t.trim() && !/^\s*<(environment_context|permissions|user_instructions|turn_aborted|AGENTS)/.test(t);

/** Identity of one API request: the cumulative counters after it plus its own delta. Monotonic within a thread, so a
 *  repeat across files is the same request copied on resume, not a new one. */
function usageKey(total: Record<string, number>, last: Record<string, number>): string {
  return [total.total_tokens, total.input_tokens, total.cached_input_tokens, total.output_tokens, total.reasoning_output_tokens,
    last.input_tokens, last.cached_input_tokens, last.output_tokens, last.reasoning_output_tokens].map((v) => v ?? 0).join(":");
}

export function parseRollout(path: string, identity: Identity, mapping: Mapping | null, seen: Set<string> = new Set()): ParsedSession | null {
  const r = emptyRecord(basename(path, ".jsonl"), "codex-local", "openai", "codex");
  r.source_path = path;
  r.user_email = identity.email; r.user_id = identity.userId; r.org_id = identity.orgId; r.auth_mode = identity.authMode;
  const prompts: string[] = [];
  let first: string | null = null, last: string | null = null, model: string | null = null, cwd: string | null = null, originator: string | null = null, version: string | null = null;
  const usageByModel: Record<string, Record<string, number>> = {};
  let sawUserEvent = false; const filesEdited = new Set<string>(); const stamps: string[] = [];
  const outcomes = new OutcomeTally(), timeline = new TimelineBuilder();
  const cur = () => (usageByModel[model ?? "unknown"] ??= {});

  for (const o of lines(path)) {
    const ts = o.timestamp as string | undefined;
    if (ts) { if (!first || ts < first) first = ts; if (!last || ts > last) last = ts; stamps.push(ts); }
    const p = o.payload ?? {};
    switch (o.type) {
      case "session_meta":
        // a rollout file can carry several session_meta rows (resume/fork); the file's own uuid is the stable thread id
        cwd ??= p.cwd ?? null; originator = p.originator ?? originator; version = p.cli_version ?? version; break;
      case "turn_context":
        if (p.model) model = p.model;
        cwd ??= p.cwd ?? null; break;
      case "event_msg":
        if (p.type === "token_count" && p.info?.last_token_usage) {
          const last = p.info.last_token_usage as Record<string, number>;
          const key = usageKey(p.info.total_token_usage ?? {}, last);
          if (seen.has(key)) break; // copied into this file by a resume; already counted where it happened
          seen.add(key);
          const c = cur(); for (const [k, v] of Object.entries(last)) if (typeof v === "number") c[k] = (c[k] ?? 0) + v;
          r.api_requests += 1;
        } else if (p.type === "user_message" && typeof p.message === "string") {
          sawUserEvent = true; if (isHuman(p.message)) { prompts.push(p.message); r.human_turns += 1; timeline.prompt(ts); }
        } else if (p.type === "agent_message") r.assistant_turns += 1;
        break;
      case "response_item":
        if (p.type === "function_call" || p.type === "custom_tool_call") {
          r.tool_calls += 1; const name = p.name ?? "tool"; r.tools[name] = (r.tools[name] ?? 0) + 1;
          const args = typeof p.arguments === "string" ? p.arguments : typeof p.input === "string" ? p.input : "";
          outcomes.tool(name); timeline.tool(name, ts);
          if (name !== "apply_patch" && p.type !== "custom_tool_call") outcomes.command(args);
          if (/\bgit\s+commit\b/.test(args)) r.commits += 1;
          if (/\bgh\s+pr\s+create\b/.test(args)) r.prs += 1;
          if (name === "apply_patch" || p.type === "custom_tool_call") for (const m of args.matchAll(/\*\*\* (?:Update|Add) File: (.+)/g)) { filesEdited.add(m[1].trim()); outcomes.file(m[1].trim()); }
        } else if (!sawUserEvent && p.type === "message" && p.role === "user") {
          const text = (p.content ?? []).filter((c: any) => c?.type === "input_text").map((c: any) => c.text ?? "").join("\n");
          if (isHuman(text)) { prompts.push(text); r.human_turns += 1; timeline.prompt(ts); }
        }
        break;
    }
  }
  if (!first || !last) return null;
  // usage that arrived before the first turn_context named a model belongs to the thread's (single) model
  if (usageByModel.unknown && model && Object.keys(usageByModel).length === 2) {
    const u = usageByModel.unknown; const t = (usageByModel[model] ??= {});
    for (const [k, v] of Object.entries(u)) t[k] = (t[k] ?? 0) + v;
    delete usageByModel.unknown;
  }
  for (const [m, c] of Object.entries(usageByModel)) {
    const input = c.input_tokens ?? 0, cached = Math.min(c.cached_input_tokens ?? 0, input), output = c.output_tokens ?? 0;
    if (input + output === 0) continue;
    const key = canonicalModel(m) ?? m;
    const mu: ModelUsage = { requests: 0, input: input - cached, output, cache_write_5m: 0, cache_write_1h: 0, cache_read: cached, cost_usd: 0 };
    mu.cost_usd = costUSD(key, { input: mu.input, output, cache_write_5m: 0, cache_write_1h: 0, cache_read: cached });
    r.models[key] = mu;
  }
  for (const m of Object.values(r.models)) { r.input_tokens += m.input; r.output_tokens += m.output; r.cache_read_tokens += m.cache_read; r.cost_usd += m.cost_usd; }
  const unpriced = Object.keys(r.models).filter((m) => !knownModel(m));
  r.cost_basis = Object.keys(r.models).length === 0 ? "unpriced" : unpriced.length === 0 ? "list" : unpriced.length === Object.keys(r.models).length ? "unpriced" : "partial";
  r.primary_model = Object.entries(r.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd)[0]?.[0] ?? (model ? canonicalModel(model) : null);
  r.started_at = first; r.ended_at = last; r.duration_s = Math.max(0, Math.round((Date.parse(last) - Date.parse(first)) / 1000));
  r.active_ms = activeMsFromTimestamps(stamps);
  r.surface = /desktop/i.test(originator ?? "") ? "desktop" : /vscode|work/i.test(originator ?? "") ? "vscode" : "cli";
  r.app_version = version; r.cwd = cwd; r.files_edited = filesEdited.size;
  r.outcomes = outcomes.result(); r.timeline = timeline.build(first);
  const norm = normalizeCwd(cwd); r.repo = norm ? basename(norm) : null;
  const mapped = applyMapping(norm, mapping); r.project = mapped.project ?? r.repo; r.team = mapped.team;
  r.semantic_coverage = prompts.length ? "metadata" : "none";
  const st = statSync(path);
  return { record: r, prompts, files: [{ path, size: st.size, mtimeMs: st.mtimeMs }] };
}

export function readCodexPrompts(path: string): string[] {
  const out: string[] = []; let sawUserEvent = false;
  for (const o of lines(path)) {
    const p = o.payload ?? {};
    if (o.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") { sawUserEvent = true; if (isHuman(p.message)) out.push(p.message); }
    else if (!sawUserEvent && o.type === "response_item" && p.type === "message" && p.role === "user") {
      const text = (p.content ?? []).filter((c: any) => c?.type === "input_text").map((c: any) => c.text ?? "").join("\n");
      if (isHuman(text)) out.push(text);
    }
  }
  return out;
}

/** Every turn of a rollout, for the audit trace store. A resumed thread's file repeats its parent's history; that is the file's own view and is kept as such. */
export function readCodexTurns(path: string): Turn[] {
  const out: Turn[] = []; let sawUserEvent = false;
  const callNames = new Map<string, string>();
  for (const o of lines(path)) {
    const p = o.payload ?? {}; const ts = o.timestamp ?? null;
    if (o.type === "event_msg") {
      if (p.type === "user_message" && typeof p.message === "string") { sawUserEvent = true; if (isHuman(p.message)) out.push({ ts, role: "human", text: p.message }); }
      else if (p.type === "agent_message" && typeof p.message === "string" && p.message.trim()) out.push({ ts, role: "assistant", text: p.message });
    } else if (o.type === "response_item") {
      if (p.type === "function_call" || p.type === "custom_tool_call") {
        const name = p.name ?? "tool"; if (p.call_id) callNames.set(p.call_id, name);
        out.push({ ts, role: "tool_call", text: typeof p.arguments === "string" ? p.arguments : typeof p.input === "string" ? p.input : JSON.stringify(p.arguments ?? p.input ?? {}), tool_name: name });
      } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
        out.push({ ts, role: "tool_result", text: typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? ""), tool_name: callNames.get(p.call_id) ?? null });
      } else if (!sawUserEvent && p.type === "message" && p.role === "user") {
        const text = (p.content ?? []).filter((c: any) => c?.type === "input_text").map((c: any) => c.text ?? "").join("\n");
        if (isHuman(text)) out.push({ ts, role: "human", text });
      }
    }
  }
  return out;
}

/** `…/sessions/YYYY/MM/DD/rollout-*.jsonl` → `YYYY-MM-DD`, with either path separator. */
export function rolloutDate(file: string | undefined): string | null {
  const m = file && /[\\/]sessions[\\/](\d{4})[\\/](\d{2})[\\/](\d{2})[\\/]/.exec(file);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export const codexCollector: Collector = {
  id: "codex-local", label: "Codex · local sessions", vendor: "openai", harness: "codex",
  tap: "Rollout files on this machine (~/.codex/sessions)",
  discover(): Discovery {
    const files = listRollouts(); const id = readCodexIdentity();
    return { present: existsSync(codexHome()), locations: [join(codexHome(), "sessions")], identities: [id], sessions_on_disk: files.length, depth: "content",
      note: "Per-request token counters with cached-input split, deduplicated across resumed threads; prompts present. One login per CODEX_HOME." + (id.plan ? ` Plan: ${id.plan}.` : ""),
      first_seen: rolloutDate(files[0]), last_seen: rolloutDate(files.at(-1)) };
  },
  sessions(mapping) {
    const id = readCodexIdentity(); const seen = new Set<string>(); // shared across files: resumed threads repeat their parent's events
    return listRollouts().map((f) => parseRollout(f, id, mapping, seen)).filter((x): x is ParsedSession => !!x);
  },
  readPrompts: readCodexPrompts,
  readTurns: readCodexTurns,
};
