/**
 * Collector: Claude Code local session history (~/.claude/projects/**.jsonl).
 *
 * Reads transcripts at the edge, emits one SessionRecord per session, and hands
 * the human prompts to the caller *in memory only* for classification. Nothing
 * from message content is written to disk by this module.
 */
import { readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, extname } from "node:path";
import { emptyRecord, type SessionRecord, type ModelUsage } from "../schema.ts";
import { costUSD, canonicalModel, knownModel } from "../pricing.ts";
import { addInvocation, addTurn, emptyThinking, regimeKey, type ThinkingProfile } from "@metermark/core/thinking";
import type { Collector, Discovery, Identity, Mapping, ParsedSession, Turn } from "./types.ts";
import { OutcomeTally, TimelineBuilder } from "@metermark/core/outcomes";
export type { Identity, Mapping, ParsedSession } from "./types.ts";

export interface SessionFiles {
  sessionId: string;
  main: string | null;
  subagents: string[];
}

export function claudeProjectsRoot(configDir = defaultConfigDir()): string {
  return join(configDir, "projects");
}

export function defaultConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/**
 * Every Claude Code config directory on this machine: the default, $CLAUDE_CONFIG_DIR, and any
 * sibling `~/.claude-<name>` directory (the per-account pattern). Each has its own login and history.
 */
export function discoverConfigDirs(): string[] {
  const dirs = new Set<string>([defaultConfigDir(), join(homedir(), ".claude")]);
  try {
    for (const e of readdirSync(homedir())) if (/^\.claude-[\w.-]+$/.test(e) && existsSync(join(homedir(), e, "projects"))) dirs.add(join(homedir(), e));
  } catch { /* unreadable home */ }
  return [...dirs].filter((d) => existsSync(join(d, "projects")));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Walk the projects tree and group files by session id. */
export function discoverSessions(root = claudeProjectsRoot()): SessionFiles[] {
  const bySession = new Map<string, SessionFiles>();
  if (!existsSync(root)) return [];
  for (const proj of readdirSync(root)) {
    const projDir = join(root, proj);
    let entries: string[];
    try { entries = readdirSync(projDir); } catch { continue; }
    for (const entry of entries) {
      const p = join(projDir, entry);
      if (entry.endsWith(".jsonl")) {
        const id = entry.slice(0, -6);
        if (!UUID_RE.test(id)) continue; // agent-*.jsonl at top level (older layouts) are attributed via record sessionId below
        const g = bySession.get(id) ?? { sessionId: id, main: null, subagents: [] };
        g.main = p;
        bySession.set(id, g);
      } else if (UUID_RE.test(entry)) {
        const subDir = join(p, "subagents");
        if (!existsSync(subDir)) continue;
        for (const f of readdirSync(subDir)) {
          if (!f.endsWith(".jsonl")) continue;
          const g = bySession.get(entry) ?? { sessionId: entry, main: null, subagents: [] };
          g.subagents.push(join(subDir, f));
          bySession.set(entry, g);
        }
      }
    }
  }
  return [...bySession.values()].filter((g) => g.main);
}

// ---------- identity (read once per import) ----------

/**
 * Identity is resolved per config directory from its current login. Transcripts carry no account id,
 * so every session under a directory is attributed to whoever is logged into it at import time.
 * `upsertSession` freezes that first attribution, so a later re-login does not silently rewrite the
 * history a directory already has (`import --reattribute` overwrites deliberately). The OTel tap
 * carries user.email per event and does not have this limitation.
 */
export function readIdentity(configDir = defaultConfigDir()): Identity {
  let email: string | null = null, userId: string | null = null, orgId: string | null = null;
  let authMode: Identity["authMode"] = "unknown";
  try {
    // the default dir keeps its config at ~/.claude.json; alternate dirs keep it inside the dir
    const inside = join(configDir, ".claude.json");
    const cfgPath = existsSync(inside) ? inside : join(homedir(), ".claude.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    email = cfg?.oauthAccount?.emailAddress ?? null;
    orgId = cfg?.oauthAccount?.organizationUuid ?? null;
    userId = cfg?.oauthAccount?.accountUuid ?? cfg?.userID ?? null;
    if (cfg?.oauthAccount) authMode = "oauth";
  } catch { /* no config */ }
  if (process.env.CLAUDE_CODE_USE_BEDROCK) authMode = "bedrock";
  else if (process.env.CLAUDE_CODE_USE_VERTEX) authMode = "vertex";
  else if (process.env.CLAUDE_CODE_USE_FOUNDRY) authMode = "foundry";
  else if (authMode === "unknown" && process.env.ANTHROPIC_API_KEY) authMode = "api-key";
  return { email, userId, orgId, authMode };
}

// ---------- mapping rules ----------

export function normalizeCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  // worktrees: /repo/.claude/worktrees/<name>[/...] → /repo (either separator: Windows records C:\repo\.claude\worktrees\…)
  return cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+.*$/, "");
}

export function applyMapping(cwd: string | null, mapping: Mapping | null): { project: string | null; team: string | null } {
  if (!cwd || !mapping) return { project: null, team: null };
  for (const rule of mapping.projects) {
    const m = rule.match;
    const hit = m.startsWith("/") && m.endsWith("/") && m.length > 2
      ? new RegExp(m.slice(1, -1)).test(cwd)
      : m.endsWith("$") ? cwd === m.slice(0, -1) : cwd.includes(m);
    if (hit) return { project: rule.project, team: rule.team ?? null };
  }
  return { project: null, team: null };
}

// ---------- parsing ----------

const META_PREFIXES = ["<task-notification", "<local-command", "<command-name", "<command-message", "<bash-input", "<bash-stdout", "<bash-stderr", "<system-reminder", "<ide_"];

function isHumanText(text: string): boolean {
  const t = text.trimStart();
  if (!t) return false;
  for (const p of META_PREFIXES) if (t.startsWith(p)) return false;
  return true;
}

function extractHumanPrompt(o: any): string | null {
  if (o.isMeta || o.isSidechain) return null;
  const kind = o.origin?.kind;
  if (kind && kind !== "human") return null;
  const c = o.message?.content;
  if (typeof c === "string") return isHumanText(c) ? c : null;
  if (Array.isArray(c)) {
    if (c.some((b: any) => b?.type === "tool_result")) return null;
    const text = c.filter((b: any) => b?.type === "text").map((b: any) => b.text ?? "").join("\n");
    return isHumanText(text) ? text : null;
  }
  return null;
}

function bump(map: Record<string, number>, key: string, n = 1) { map[key] = (map[key] ?? 0) + n; }

function usageOf(o: any): { model: string | null; input: number; output: number; cw5: number; cw1h: number; cr: number; speed: string | null; requestId: string | null; thinking: number | null; effort: string | null; context: number } | null {
  const m = o.message;
  if (!m?.usage) return null;
  const u = m.usage;
  const cc = u.cache_creation ?? {};
  const cwTotal = u.cache_creation_input_tokens ?? 0;
  let cw5 = cc.ephemeral_5m_input_tokens ?? 0, cw1h = cc.ephemeral_1h_input_tokens ?? 0;
  if (cw5 + cw1h === 0 && cwTotal > 0) cw5 = cwTotal; // older records: no breakdown, assume 5m
  return {
    model: m.model ?? null,
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cw5, cw1h,
    cr: u.cache_read_input_tokens ?? 0,
    speed: u.speed ?? null,
    requestId: o.requestId ?? null,
    // a count, reported by Claude Code 2.1.239 and later; absent means not reported, which is not zero
    thinking: typeof u.output_tokens_details?.thinking_tokens === "number" ? u.output_tokens_details.thinking_tokens : null,
    effort: typeof o.perTurnEffort === "string" ? o.perTurnEffort : typeof o.effort === "string" ? o.effort : null,
    context: (u.input_tokens ?? 0) + cwTotal + (u.cache_read_input_tokens ?? 0), // everything this request was shown
  };
}

interface Acc {
  models: Record<string, ModelUsage>;
  requestIds: Set<string>;
  assistantTurns: number;
  thinking: ThinkingProfile;
}

/**
 * Count one request's usage. Returns the thinking the request reported (null: not reported) the first
 * time the request is seen, and undefined for a repeat row or a row with no model.
 */
function addUsage(acc: Acc, u: NonNullable<ReturnType<typeof usageOf>>): number | null | undefined {
  const key = canonicalModel(u.model);
  if (!key) return undefined;
  const cost = costUSD(u.model, { input: u.input, output: u.output, cache_write_5m: u.cw5, cache_write_1h: u.cw1h, cache_read: u.cr }, u.speed);
  const mu = acc.models[key] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
  // one API request may produce several assistant rows (text + tool_use blocks share a requestId); count usage once per request
  if (u.requestId && acc.requestIds.has(u.requestId)) return undefined;
  if (u.requestId) acc.requestIds.add(u.requestId);
  mu.requests += 1; mu.input += u.input; mu.output += u.output; mu.cache_write_5m += u.cw5; mu.cache_write_1h += u.cw1h; mu.cache_read += u.cr; mu.cost_usd += cost;
  acc.models[key] = mu;
  if (u.thinking === null) acc.thinking.unmeasured += 1;
  else addInvocation(acc.thinking, regimeKey(key, u.effort), u.thinking);
  return u.thinking;
}

function* lines(path: string): Generator<any> {
  const text = readFileSync(path, "utf8");
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { /* partial line while session is live */ }
  }
}


/** Outcome signals carried by tool results: commits, pushes, PR URLs, line-level patches. No content is retained. */
function collectOutcomes(o: any, r: SessionRecord, bashCommands: Map<string, string>, prUrls: Set<string>) {
  const tur = o.toolUseResult;
  if (!tur || typeof tur !== "object") return;
  const resultBlocks = Array.isArray(o.message?.content) ? o.message.content.filter((b: any) => b?.type === "tool_result") : [];
  const cmd = resultBlocks.map((rb: any) => bashCommands.get(rb.tool_use_id)).find((c: string | undefined) => c) ?? "";
  const stdout = typeof tur.stdout === "string" ? tur.stdout : "";
  const git = tur.gitOperation;
  if (git?.commit?.kind === "committed") r.commits += 1;
  else if (/\bgit\s+commit\b/.test(cmd)) r.commits += (stdout.match(/^\[[^\]\n]+ [0-9a-f]{7,}\]/gm) ?? []).length; // older records without gitOperation
  if (/\bgit\s+push\b/.test(cmd) && /\[new branch\]|\.\.[0-9a-f]+\s+\S+ -> /.test(stdout + (tur.stderr ?? ""))) r.pushes += 1;
  if (/\bgh\s+pr\s+create\b/.test(cmd)) for (const m of (stdout + "\n" + (tur.stderr ?? "")).matchAll(/https?:\/\/[^\s"']+\/pull\/\d+/g)) prUrls.add(m[0]);
  if (Array.isArray(tur.structuredPatch)) {
    for (const h of tur.structuredPatch) for (const l of h?.lines ?? []) {
      if (typeof l !== "string") continue;
      if (l.startsWith("+")) r.lines_added += 1; else if (l.startsWith("-")) r.lines_removed += 1;
    }
  }
}

export function parseSession(files: SessionFiles, identity: Identity, mapping: Mapping | null): ParsedSession | null {
  if (!files.main) return null;
  const r = emptyRecord(files.sessionId, "claude-code-local");
  r.source_path = files.main;
  r.user_email = identity.email; r.user_id = identity.userId; r.org_id = identity.orgId; r.auth_mode = identity.authMode;

  const prompts: string[] = [];
  const acc: Acc = { models: {}, requestIds: new Set(), assistantTurns: 0, thinking: emptyThinking() };
  let first: string | null = null, last: string | null = null;
  const filesEdited = new Set<string>();
  const bashCommands = new Map<string, string>(); // tool_use_id → Bash command (for attributing results)
  const prUrls = new Set<string>();
  const outcomes = new OutcomeTally(); // non-git outputs by kind, from paths written, commands run and MCP tools called
  const timeline = new TimelineBuilder(); // when prompts and tool calls happened, as offsets
  let cwd: string | null = null, branch: string | null = null, version: string | null = null, entrypoint: string | null = null;
  // A turn runs from one prompt (typed, queued, or injected) to the next: every main-thread request in between.
  // It enters the turn distribution only when each of its requests reported a thinking count.
  let turn: number[] = [], turnRegime: string | null = null, turnMeasured = true;
  // Incoming text per turn, in the API's own tokens and without reading any of it: each request reports the context
  // it was shown, so what arrived since the last request is this context, less that one, less what the model wrote
  // and kept (thinking is not carried forward). Unknown for the session's first turn (the system prompt and tool
  // definitions arrive with it), across a compaction (the context shrinks), and for a turn that received an image.
  let shown: number | null = null, turnIncoming: number | null = null;
  const closeTurn = () => {
    if (turnRegime && turnMeasured) addTurn(acc.thinking, turnRegime, turn, turnIncoming);
    turn = []; turnRegime = null; turnMeasured = true; turnIncoming = shown === null ? null : 0;
  };
  const hasImage = (c: unknown): boolean => Array.isArray(c) && c.some((b: any) => b?.type === "image" || (b?.type === "tool_result" && hasImage(b.content)));

  for (const o of lines(files.main)) {
    const ts = o.timestamp as string | undefined;
    if (ts) { if (!first || ts < first) first = ts; if (!last || ts > last) last = ts; }
    if (o.cwd && !cwd) cwd = o.cwd;
    if (o.gitBranch && !branch) branch = o.gitBranch;
    if (o.version) version = o.version;
    if (o.entrypoint) entrypoint = o.entrypoint;

    switch (o.type) {
      case "assistant": {
        if (o.isSidechain) break;
        r.assistant_turns += 1;
        const u = usageOf(o);
        const thought = u ? addUsage(acc, u) : undefined;
        if (u && thought !== undefined) {
          turnRegime ??= regimeKey(canonicalModel(u.model)!, u.effort);
          if (thought === null) turnMeasured = false; else turn.push(thought);
          const arrived = shown === null ? null : u.context - shown;
          turnIncoming = arrived === null || arrived < 0 || turnIncoming === null ? null : turnIncoming + arrived;
          shown = u.context + u.output - (thought ?? 0);
        }
        for (const b of o.message?.content ?? []) {
          if (b?.type !== "tool_use") continue;
          r.tool_calls += 1;
          bump(r.tools, b.name ?? "unknown");
          outcomes.tool(b.name ?? ""); timeline.tool(b.name ?? "unknown", ts);
          if (b.name === "Bash" && b.id && typeof b.input?.command === "string") { bashCommands.set(b.id, b.input.command); outcomes.command(b.input.command); }
          const fp = b.input?.file_path ?? b.input?.notebook_path;
          if ((b.name === "Edit" || b.name === "Write" || b.name === "MultiEdit" || b.name === "NotebookEdit") && typeof fp === "string") {
            filesEdited.add(fp); outcomes.file(fp);
            const ext = extname(fp).replace(".", "").toLowerCase();
            if (ext) bump(r.languages, ext);
          }
        }
        break;
      }
      case "user": {
        const c = o.message?.content;
        if (!o.isSidechain && !(Array.isArray(c) && c.some((b: any) => b?.type === "tool_result"))) closeTurn();
        if (!o.isSidechain && hasImage(c)) turnIncoming = null;
        const p = extractHumanPrompt(o);
        if (p) { prompts.push(p); r.human_turns += 1; timeline.prompt(ts); }
        collectOutcomes(o, r, bashCommands, prUrls);
        break;
      }
      case "system": {
        if (o.subtype === "turn_duration" && typeof o.durationMs === "number") r.active_ms += o.durationMs;
        break;
      }
    }
  }

  closeTurn();

  // subagents: separate files, attributed to the parent session. Their requests count as invocations; turns are the main thread's.
  for (const sp of files.subagents) {
    r.subagent_count += 1;
    const before = Object.values(acc.models).reduce((s, m) => s + m.cost_usd, 0);
    for (const o of lines(sp)) {
      const ts = o.timestamp as string | undefined;
      if (ts) { if (!first || ts < first) first = ts; if (!last || ts > last) last = ts; }
      if (o.type === "user") { collectOutcomes(o, r, bashCommands, prUrls); continue; }
      if (o.type !== "assistant") continue;
      const u = usageOf(o);
      if (u) addUsage(acc, u);
      for (const b of o.message?.content ?? []) {
        if (b?.type !== "tool_use") continue;
        r.tool_calls += 1; bump(r.tools, b.name ?? "unknown");
        outcomes.tool(b.name ?? ""); timeline.tool(b.name ?? "unknown", ts);
        if (b.name === "Bash" && b.id && typeof b.input?.command === "string") { bashCommands.set(b.id, b.input.command); outcomes.command(b.input.command); }
        const fp = b.input?.file_path;
        if ((b.name === "Edit" || b.name === "Write" || b.name === "MultiEdit") && typeof fp === "string") { filesEdited.add(fp); outcomes.file(fp); const ext = extname(fp).replace(".", "").toLowerCase(); if (ext) bump(r.languages, ext); }
      }
    }
    const after = Object.values(acc.models).reduce((s, m) => s + m.cost_usd, 0);
    r.subagent_cost_usd += after - before;
  }

  if (!first || !last) return null;
  r.started_at = first; r.ended_at = last;
  r.duration_s = Math.max(0, Math.round((Date.parse(last) - Date.parse(first)) / 1000));
  r.models = acc.models;
  for (const m of Object.values(acc.models)) {
    r.input_tokens += m.input; r.output_tokens += m.output;
    r.cache_write_tokens += m.cache_write_5m + m.cache_write_1h; r.cache_read_tokens += m.cache_read;
    r.cost_usd += m.cost_usd; r.api_requests += m.requests;
  }
  r.primary_model = Object.entries(acc.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd)[0]?.[0] ?? null;
  const unpriced = Object.keys(acc.models).filter((m) => !knownModel(m));
  r.cost_basis = unpriced.length === 0 ? "list" : unpriced.length === Object.keys(acc.models).length ? "unpriced" : "partial";
  r.thinking = acc.thinking.unmeasured > 0 || Object.keys(acc.thinking.regimes).length > 0 ? acc.thinking : null;
  r.files_edited = filesEdited.size;
  r.prs = prUrls.size;
  r.outcomes = outcomes.result();
  r.timeline = timeline.build(first);
  r.app_version = version; r.surface = entrypoint ?? "cli";
  r.cwd = cwd; r.git_branch = branch;
  const norm = normalizeCwd(cwd);
  r.repo = norm ? basename(norm) : null;
  const mapped = applyMapping(norm, mapping);
  r.project = mapped.project ?? r.repo; r.team = mapped.team;
  r.semantic_coverage = prompts.length ? "metadata" : "none"; // becomes "full" once classified

  const fileStats = [files.main, ...files.subagents].map((p) => { const s = statSync(p); return { path: p, size: s.size, mtimeMs: s.mtimeMs }; });
  return { record: r, prompts, files: fileStats };
}

/** Every turn of the main thread, for the audit trace store. Subagent transcripts are not included. */
export function readTurns(mainPath: string): Turn[] {
  const out: Turn[] = [];
  const toolNames = new Map<string, string>(); // tool_use_id → name, so results can say which tool they answer
  for (const o of lines(mainPath)) {
    if (o.isSidechain) continue;
    const ts = o.timestamp ?? null;
    if (o.type === "user") {
      const p = extractHumanPrompt(o);
      if (p) { out.push({ ts, role: "human", text: p }); continue; }
      const c = o.message?.content;
      if (Array.isArray(c)) for (const b of c) if (b?.type === "tool_result") {
        const text = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.filter((x: any) => x?.type === "text").map((x: any) => x.text ?? "").join("\n") : "";
        out.push({ ts, role: "tool_result", text, tool_name: toolNames.get(b.tool_use_id) ?? null });
      }
    } else if (o.type === "assistant") {
      for (const b of o.message?.content ?? []) {
        if (b?.type === "text" && b.text?.trim()) out.push({ ts, role: "assistant", text: b.text });
        else if (b?.type === "tool_use") { toolNames.set(b.id, b.name); out.push({ ts, role: "tool_call", text: JSON.stringify(b.input ?? {}), tool_name: b.name }); }
      }
    }
  }
  return out;
}

/** Re-read only the human prompts of an already-imported session (for classification / reclassification). */
export function readPrompts(mainPath: string): string[] {
  const out: string[] = [];
  for (const o of lines(mainPath)) if (o.type === "user") { const p = extractHumanPrompt(o); if (p) out.push(p); }
  return out;
}

// ---------- collector registration ----------

export const claudeCodeCollector: Collector = {
  id: "claude-code-local",
  label: "Claude Code · local history",
  vendor: "anthropic",
  harness: "claude-code",
  tap: "Transcript files on this machine (~/.claude*/projects)",
  discover(): Discovery {
    const dirs = discoverConfigDirs();
    let n = 0; const ids: Identity[] = [];
    for (const d of dirs) { n += discoverSessions(claudeProjectsRoot(d)).length; ids.push(readIdentity(d)); }
    return {
      present: dirs.length > 0, locations: dirs.map((d) => join(d, "projects")), identities: ids, sessions_on_disk: n,
      depth: "content",
      note: "Retention is Claude Code's own cleanup window; import regularly. Transcripts carry no account id: sessions are attributed to the login of the config dir they live in, frozen at first import (`import --reattribute` to re-stamp).",
    };
  },
  sessions(mapping, opts) {
    const out: ParsedSession[] = [];
    for (const d of discoverConfigDirs()) {
      const identity = readIdentity(d);
      for (const g of discoverSessions(claudeProjectsRoot(d))) {
        // A transcript that has not grown since the last import is skipped before it is read.
        const stamps = opts?.unchangedAll ? [g.main, ...g.subagents].filter((x): x is string => !!x).map((f) => { const s = statSync(f); return { path: f, size: s.size, mtimeMs: s.mtimeMs }; }) : [];
        if (stamps.length > 0 && opts!.unchangedAll!(stamps)) continue;
        const p = parseSession(g, identity, mapping);
        if (p) out.push(p);
        else if (stamps.length > 0) opts?.remember?.(stamps); // no human turn: skip it until the file grows
      }
    }
    return out;
  },
  readPrompts,
  readTurns,
};
