/**
 * Collectors: Cursor.
 *
 *  cursor-local     — the IDE's global state (state.vscdb). composerData:<id> rows are conversations;
 *                     bubbleId:<composer>:<bubble> rows are messages (type 1 = human, 2 = assistant) and
 *                     carry per-message tokenCount on agent runs. Model names are Cursor's picker names.
 *                     Cursor bills in requests, so dollars here are list-price equivalents for the
 *                     underlying vendor model where it is known; Cursor-native models stay unpriced.
 *  cursor-cli-local — Cursor CLI agent transcripts (~/.cursor/projects/<slug>/agent-transcripts/**.jsonl):
 *                     role/message rows, tool calls, no usage → metadata + prompts, unpriced.
 */
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { emptyRecord, type ModelUsage } from "../schema.ts";
import { canonicalModel, costUSD, knownModel, vendorOf } from "../pricing.ts";
import { activeMsFromTimestamps, type Collector, type Discovery, type Identity, type Mapping, type ParsedSession } from "./types.ts";
import { applyMapping, normalizeCwd } from "./claude-local.ts";
import { OutcomeTally, TimelineBuilder } from "@metermark/core/outcomes";

export function cursorUserDir(): string {
  if (process.env.CURSOR_USER_DIR) return process.env.CURSOR_USER_DIR;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Cursor", "User");
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Cursor", "User");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "Cursor", "User");
}
const stateDb = () => join(cursorUserDir(), "globalStorage", "state.vscdb");

/** Size and mtime of the state db and its write-ahead log: unchanged files mean an unchanged store. */
function storeStampsOf(): { path: string; size: number; mtimeMs: number }[] {
  const out: { path: string; size: number; mtimeMs: number }[] = [];
  for (const suffix of ["", "-wal"]) {
    const p = stateDb() + suffix;
    if (!existsSync(p)) continue;
    const st = statSync(p);
    out.push({ path: `cursor:store${suffix}`, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

function openState(): Database | null {
  const p = stateDb();
  if (!existsSync(p)) return null;
  try { return new Database(p, { readonly: true }); } catch { return null; }
}

export function readCursorIdentity(db: Database | null): Identity {
  const id: Identity = { email: null, userId: null, orgId: null, authMode: "unknown", plan: null };
  if (!db) return id;
  const get = (k: string) => (db.query("SELECT value FROM ItemTable WHERE key = ?").get(k) as { value: string } | null)?.value ?? null;
  id.email = get("cursorAuth/cachedEmail"); id.plan = get("cursorAuth/stripeMembershipType");
  const tok = get("cursorAuth/accessToken");
  if (tok && tok.split(".").length === 3) { try { id.userId = JSON.parse(Buffer.from(tok.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).sub ?? null; } catch { /* opaque */ } }
  if (id.email) id.authMode = "oauth";
  return id;
}

/** composerId → workspace folder, from each workspace's own state db. */
function workspaceIndex(): Map<string, string> {
  const idx = new Map<string, string>();
  const root = join(cursorUserDir(), "workspaceStorage");
  if (!existsSync(root)) return idx;
  for (const h of readdirSync(root)) {
    try {
      const ws = JSON.parse(readFileSync(join(root, h, "workspace.json"), "utf8"));
      const folder = String(ws.folder ?? ws.workspace ?? "").replace(/^file:\/\//, "");
      if (!folder) continue;
      const wdb = new Database(join(root, h, "state.vscdb"), { readonly: true });
      const row = wdb.query("SELECT value FROM ItemTable WHERE key = 'composer.composerData'").get() as { value: string } | null;
      wdb.close();
      if (!row) continue;
      const data = JSON.parse(row.value);
      for (const c of data.allComposers ?? []) if (c?.composerId) idx.set(c.composerId, decodeURIComponent(folder));
    } catch { /* skip workspace */ }
  }
  return idx;
}

/** Pull absolute filesystem paths out of the many shapes Cursor uses for file references. */
function collectPaths(v: unknown, out: string[], depth = 0) {
  if (v == null || depth > 4) return;
  if (typeof v === "string") { const m = v.match(/^(?:file:\/\/)?(\/[^\s"']+)$/); if (m) out.push(decodeURIComponent(m[1])); return; }
  if (Array.isArray(v)) { for (const x of v) collectPaths(x, out, depth + 1); return; }
  if (typeof v === "object") { for (const k of ["fsPath", "path", "uri", "relativeWorkspacePath"]) if (k in (v as any)) collectPaths((v as any)[k], out, depth + 1); }
}

interface Bubble { type: number; text?: string; createdAt?: string; tokenCount?: { inputTokens?: number; outputTokens?: number }; modelInfo?: { modelName?: string }; toolFormerData?: { name?: string; rawArgs?: unknown; params?: unknown }; capabilityType?: number }

function bubblesFor(db: Database, composerId: string): Bubble[] {
  const rows = db.query("SELECT value FROM cursorDiskKV WHERE key LIKE ?").all(`bubbleId:${composerId}:%`) as { value: string }[];
  const out: Bubble[] = [];
  for (const r of rows) { try { const b = JSON.parse(r.value); if (b && typeof b === "object") out.push(b); } catch { /* skip */ } }
  return out.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
}

/** A Cursor tool call's arguments, from whichever of its two encodings is present. Read in memory; only kinds and counts are kept. */
function toolArgs(t: { rawArgs?: unknown; params?: unknown } | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const v of [t?.params, t?.rawArgs]) {
    let o: unknown = v;
    if (typeof v === "string") { try { o = JSON.parse(v); } catch { o = null; } }
    if (o && typeof o === "object") Object.assign(out, o);
  }
  return out;
}
const CURSOR_WRITES = /^(edit_file|search_replace|write|create_file|apply_patch|edit_notebook|multi_edit|str_replace|edit)(_v\d+)?$/i;

/** One Cursor tool call into the outcome tally: the file it wrote, the command it ran, or the MCP tool it was. */
export function tallyCursorTool(outcomes: OutcomeTally, name: string, t: { rawArgs?: unknown; params?: unknown } | undefined): void {
  outcomes.tool(name);
  const a = toolArgs(t);
  const path = [a.relativeWorkspacePath, a.target_file, a.targetFile, a.file_path, a.filePath, a.path].find((x) => typeof x === "string") as string | undefined;
  if (path && CURSOR_WRITES.test(name)) outcomes.file(path);
  if (typeof a.command === "string") outcomes.command(a.command);
}

export function parseComposer(db: Database, composerId: string, data: any, identity: Identity, mapping: Mapping | null, wsIndex: Map<string, string>): ParsedSession | null {
  const bubbles = bubblesFor(db, composerId);
  if (!bubbles.length) return null;
  const r = emptyRecord(composerId, "cursor-local", "cursor", "cursor");
  r.source_path = `cursor://composer/${composerId}`;
  r.user_email = identity.email; r.user_id = identity.userId; r.auth_mode = identity.authMode;
  const prompts: string[] = [];
  const composerModel = data?.modelConfig?.modelName ?? null;
  let first: string | null = null, last: string | null = null;
  const outcomes = new OutcomeTally(), timeline = new TimelineBuilder();
  for (const b of bubbles) {
    const ts = b.createdAt; if (ts) { if (!first || ts < first) first = ts; if (!last || ts > last) last = ts; }
    if (b.type === 1) { r.human_turns += 1; if (b.text?.trim()) prompts.push(b.text); timeline.prompt(ts); }
    else if (b.type === 2) {
      r.assistant_turns += 1;
      const tool = b.toolFormerData?.name; if (tool) { r.tool_calls += 1; r.tools[tool] = (r.tools[tool] ?? 0) + 1; tallyCursorTool(outcomes, tool, b.toolFormerData); timeline.tool(tool, ts); }
    }
    const tc = b.tokenCount; const inp = tc?.inputTokens ?? 0, out = tc?.outputTokens ?? 0;
    if (inp + out > 0) {
      const raw = b.modelInfo?.modelName ?? composerModel ?? "default";
      const key = canonicalModel(raw) ?? raw;
      const mu: ModelUsage = r.models[key] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
      mu.requests += 1; mu.input += inp; mu.output += out;
      mu.cost_usd += costUSD(key, { input: inp, output: out, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0 });
      r.models[key] = mu; r.api_requests += 1;
    }
  }
  // a composer can be reopened months later; the first message, not the draft's createdAt, starts the session
  const created = data?.createdAt ? new Date(data.createdAt).toISOString() : null;
  r.started_at = first ?? created ?? new Date().toISOString(); r.ended_at = last ?? (data?.lastUpdatedAt ? new Date(data.lastUpdatedAt).toISOString() : r.started_at);
  r.duration_s = Math.max(0, Math.round((Date.parse(r.ended_at) - Date.parse(r.started_at)) / 1000));
  r.active_ms = activeMsFromTimestamps(bubbles.map((b) => b.createdAt ?? "").filter(Boolean));
  for (const m of Object.values(r.models)) { r.input_tokens += m.input; r.output_tokens += m.output; r.cost_usd += m.cost_usd; }
  const keys = Object.keys(r.models); const unpriced = keys.filter((m) => !knownModel(m));
  r.cost_basis = keys.length === 0 ? "unpriced" : unpriced.length === 0 ? "partial" : "unpriced"; // Cursor tokens are per-message samples, never a full bill
  r.primary_model = Object.entries(r.models).sort((a, b) => b[1].cost_usd - a[1].cost_usd)[0]?.[0] ?? (composerModel ? canonicalModel(composerModel) : null);
  r.outcomes = outcomes.result(); r.timeline = timeline.build(r.started_at);
  r.surface = data?.unifiedMode ?? "agent"; r.lines_added = data?.totalLinesAdded ?? 0; r.lines_removed = data?.totalLinesRemoved ?? 0;
  r.label = null; // classifier writes this; Cursor's own `name` is derived from prompt text, so it is deliberately not copied
  let cwd = wsIndex.get(composerId) ?? null;
  if (!cwd) { // fall back to the files the conversation touched
    const paths: string[] = [];
    for (const k of ["allAttachedFileCodeChunksUris", "newlyCreatedFiles", "addedFiles", "removedFiles"]) collectPaths(data?.[k], paths);
    if (data?.originalFileStates && typeof data.originalFileStates === "object") collectPaths(Object.keys(data.originalFileStates), paths);
    for (const b of bubbles as any[]) { for (const k of ["attachedFileCodeChunksUris", "codeBlocks", "fileDiffTrajectories", "gitDiffs", "attachedFolders", "attachedFoldersNew"]) collectPaths(b?.[k], paths); if (paths.length > 60) break; }
    cwd = commonDir(paths.filter((p) => !p.includes("/node_modules/") && !p.includes("/.cursor/")));
  }
  r.cwd = cwd; const norm = normalizeCwd(cwd); r.repo = norm ? basename(norm) : null;
  const mapped = applyMapping(norm, mapping); r.project = mapped.project ?? r.repo; r.team = mapped.team;
  r.semantic_coverage = prompts.length ? "metadata" : "none";
  const st = statSync(stateDb());
  return { record: r, prompts, files: [{ path: `${r.source_path}#${r.ended_at}`, size: bubbles.length, mtimeMs: Date.parse(r.ended_at) || st.mtimeMs }] };
}

export function readCursorPrompts(sourcePath: string): string[] {
  const id = sourcePath.replace(/^cursor:\/\/composer\//, ""); const db = openState(); if (!db) return [];
  try { return bubblesFor(db, id).filter((b) => b.type === 1 && b.text?.trim()).map((b) => b.text!); } finally { db.close(); }
}

export const cursorCollector: Collector = {
  id: "cursor-local", label: "Cursor · IDE chats", vendor: "cursor", harness: "cursor",
  tap: "Local state database (globalStorage/state.vscdb)",
  discover(): Discovery {
    const db = openState();
    if (!db) return { present: existsSync(cursorUserDir()), locations: [stateDb()], identities: [], sessions_on_disk: 0, depth: "none", note: "Cursor state database not found or locked." };
    try {
      const n = (db.query("SELECT COUNT(*) n FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").get() as { n: number }).n;
      const id = readCursorIdentity(db);
      return { present: true, locations: [stateDb()], identities: [id], sessions_on_disk: n, depth: "content",
        note: "Prompts and per-message token samples; Cursor bills in requests, so dollars are list-price equivalents for the underlying model and are marked partial. Real cost needs the Admin API." + (id.plan ? ` Plan: ${id.plan}.` : "") };
    } finally { db.close(); }
  },
  sessions(mapping, opts) {
    // Whole-store stamp first: when Cursor has not written its state db (or its WAL) since the last run,
    // there is nothing to look at — no query, no read. Taken before the scan so a write during the scan
    // shows up next time.
    const storeStamps = storeStampsOf();
    if (opts?.unchangedAll?.(storeStamps)) return [];
    const db = openState(); if (!db) return [];
    try {
      const id = readCursorIdentity(db);
      // The workspace index opens every workspace's own state db; build it only if something needs parsing.
      let wsIndex: Map<string, string> | null = null;
      const ws = () => (wsIndex ??= workspaceIndex());
      // Per conversation, a fingerprint that never reads the (large) JSON value: the row's rowid — Cursor's
      // table is UNIQUE ON CONFLICT REPLACE, so a rewrite lands on a new rowid — plus the count of the
      // conversation's bubble rows, both answered from the key index alone.
      const heads = db.query("SELECT rowid AS rid, key FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all() as { rid: number; key: string }[];
      const bubbles = db.query("SELECT COUNT(*) n FROM cursorDiskKV WHERE key >= ? AND key < ?");
      const value = db.query("SELECT value FROM cursorDiskKV WHERE key = ?");
      const out: ParsedSession[] = [];
      for (const h of heads) {
        const cid = h.key.slice("composerData:".length);
        const n = (bubbles.get(`bubbleId:${cid}:`, `bubbleId:${cid};`) as { n: number }).n;
        const fp = { path: `cursor:composer:${cid}`, size: n, mtimeMs: h.rid };
        if (opts?.unchangedAll?.([fp])) continue;
        const row = value.get(h.key) as { value: string } | null;
        if (!row) continue;
        let data: any; try { data = JSON.parse(row.value); } catch { opts?.remember?.([fp]); continue; }
        const p = data && typeof data === "object" ? parseComposer(db, cid, data, id, mapping, ws()) : null;
        if (p) { p.files.push(fp); out.push(p); }
        else opts?.remember?.([fp]); // not a session (no human turn): don't read it again until it changes
      }
      opts?.remember?.(storeStamps);
      return out;
    } finally { db.close(); }
  },
  readPrompts: readCursorPrompts,
};

// ---------- Cursor CLI agent transcripts ----------

export function cursorHome(): string { return join(homedir(), ".cursor"); }

export function listCliTranscripts(): string[] {
  const root = join(cursorHome(), "projects"); const out: string[] = [];
  if (!existsSync(root)) return out;
  for (const slug of readdirSync(root)) {
    const t = join(root, slug, "agent-transcripts"); if (!existsSync(t)) continue;
    for (const id of readdirSync(t)) { const f = join(t, id, `${id}.jsonl`); if (existsSync(f)) out.push(f); }
  }
  return out.sort();
}

/** Longest common directory of a set of absolute paths, lifted to the enclosing git root when one exists on disk. */
function commonDir(paths: string[]): string | null {
  if (!paths.length) return null;
  const segs = paths.map((p) => (/\.[A-Za-z0-9]{1,8}$/.test(p) ? p.split("/").slice(0, -1) : p.split("/")));
  let common = segs[0];
  for (const sgs of segs.slice(1)) { let i = 0; while (i < common.length && i < sgs.length && common[i] === sgs[i]) i++; common = common.slice(0, i); }
  if (common.length <= 2) return null;
  for (let i = common.length; i > 2; i--) { const dir = common.slice(0, i).join("/"); if (existsSync(join(dir, ".git"))) return dir; }
  return common.join("/");
}

const userQuery = (t: string) => { const m = t.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/); return (m ? m[1] : t).trim(); };

export function parseCliTranscript(path: string, identity: Identity, mapping: Mapping | null): ParsedSession | null {
  const id = basename(path, ".jsonl");
  const r = emptyRecord(id, "cursor-cli-local", "cursor", "cursor-cli");
  r.source_path = path; r.user_email = identity.email; r.user_id = identity.userId; r.auth_mode = identity.authMode; r.surface = "cli";
  const prompts: string[] = []; const files = new Set<string>(); const paths: string[] = [];
  const outcomes = new OutcomeTally(); // CLI transcripts carry no per-line timestamps, so no timeline
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue; let o: any; try { o = JSON.parse(line); } catch { continue; }
    const content = o.message?.content ?? [];
    if (o.role === "user") {
      const text = content.filter((c: any) => c?.type === "text").map((c: any) => userQuery(c.text ?? "")).join("\n");
      if (text && !/^<(tool_result|system)/.test(text)) { prompts.push(text); r.human_turns += 1; }
    } else if (o.role === "assistant") {
      r.assistant_turns += 1;
      for (const c of content) if (c?.type === "tool_use") {
        r.tool_calls += 1; r.tools[c.name] = (r.tools[c.name] ?? 0) + 1;
        outcomes.tool(c.name ?? "");
        const fp = c.input?.path ?? c.input?.file_path ?? c.input?.target_directory;
        if (typeof fp === "string" && /^\//.test(fp) && !fp.includes("/.cursor/")) { paths.push(fp); if (c.name === "Write" || c.name === "StrReplace" || c.name === "Edit") { files.add(fp); outcomes.file(fp); } }
        if (c.name === "Shell" && typeof c.input?.command === "string") { outcomes.command(c.input.command); if (/\bgit\s+commit\b/.test(c.input.command)) r.commits += 1; if (/\bgh\s+pr\s+create\b/.test(c.input.command)) r.prs += 1; }
      }
    }
  }
  const cwd = commonDir(paths);
  const st = statSync(path);
  r.started_at = new Date(st.birthtimeMs || st.mtimeMs).toISOString(); r.ended_at = new Date(st.mtimeMs).toISOString();
  r.duration_s = Math.max(0, Math.round((st.mtimeMs - (st.birthtimeMs || st.mtimeMs)) / 1000));
  r.cost_basis = "unpriced"; r.files_edited = files.size; r.cwd = cwd; r.outcomes = outcomes.result();
  const norm = normalizeCwd(cwd); r.repo = norm ? basename(norm) : null; const mapped = applyMapping(norm, mapping); r.project = mapped.project ?? r.repo; r.team = mapped.team;
  r.semantic_coverage = prompts.length ? "metadata" : "none";
  return { record: r, prompts, files: [{ path, size: st.size, mtimeMs: st.mtimeMs }] };
}

export const cursorCliCollector: Collector = {
  id: "cursor-cli-local", label: "Cursor · CLI agent transcripts", vendor: "cursor", harness: "cursor-cli",
  tap: "Transcript files (~/.cursor/projects/*/agent-transcripts)",
  discover(): Discovery {
    const files = listCliTranscripts(); const db = openState(); const id = readCursorIdentity(db); db?.close();
    return { present: existsSync(join(cursorHome(), "projects")), locations: [join(cursorHome(), "projects")], identities: id.email ? [id] : [], sessions_on_disk: files.length, depth: "metadata",
      note: "Prompts and tool calls, no token usage (assistant text is redacted on disk). Sessions the IDE also stores are imported once, under Cursor · IDE chats; only orphans land here, unpriced." };
  },
  sessions(mapping) {
    const db = openState(); const id = readCursorIdentity(db);
    const known = new Set<string>();
    if (db) { for (const r of db.query("SELECT key FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all() as { key: string }[]) known.add(r.key.slice("composerData:".length)); db.close(); }
    // the IDE state db also holds CLI agent sessions as composers (with tokens and timestamps); those win
    return listCliTranscripts().filter((f) => !known.has(basename(f, ".jsonl"))).map((f) => parseCliTranscript(f, id, mapping)).filter((x): x is ParsedSession => !!x);
  },
  readPrompts(path) { return parseCliTranscript(path, { email: null, userId: null, orgId: null, authMode: "unknown" }, null)?.prompts ?? []; },
};

export { vendorOf };
