import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Practice, SessionRecord, UsageDay } from "./schema.ts";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { envVar, homeDir } from "./env.ts";

export function defaultDbPath(): string {
  return envVar("DB") ?? join(homeDir(), "metermark.db");
}

export function openDb(path = defaultDbPath(), readonly = false): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, readonly ? { readonly: true } : { create: true });
  if (!readonly) {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    migrate(db);
  }
  return db;
}

function migrate(db: Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    vendor TEXT NOT NULL DEFAULT 'anthropic',
    source_path TEXT,
    user_email TEXT, user_id TEXT, org_id TEXT, team TEXT,
    started_at TEXT NOT NULL, ended_at TEXT NOT NULL,
    duration_s INTEGER NOT NULL DEFAULT 0,
    active_ms INTEGER NOT NULL DEFAULT 0,
    human_turns INTEGER NOT NULL DEFAULT 0,
    assistant_turns INTEGER NOT NULL DEFAULT 0,
    harness TEXT NOT NULL, surface TEXT NOT NULL, auth_mode TEXT NOT NULL, app_version TEXT,
    agent_version TEXT, profile_version INTEGER,
    models_json TEXT NOT NULL DEFAULT '{}',
    primary_model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    cost_basis TEXT NOT NULL DEFAULT 'list',
    api_requests INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    tools_json TEXT NOT NULL DEFAULT '{}',
    subagent_count INTEGER NOT NULL DEFAULT 0,
    subagent_cost_usd REAL NOT NULL DEFAULT 0,
    thinking_json TEXT,
    timeline_json TEXT,
    automated INTEGER NOT NULL DEFAULT 0,
    automation_basis TEXT,
    project TEXT, repo TEXT, cwd TEXT, git_branch TEXT, git_remote TEXT,
    languages_json TEXT NOT NULL DEFAULT '{}',
    intent TEXT,
    intents_json TEXT NOT NULL DEFAULT '[]',
    topics_json TEXT NOT NULL DEFAULT '[]',
    work_relatedness TEXT,
    work_confidence REAL,
    work_basis TEXT,
    label TEXT,
    practice_json TEXT,
    classifier_model TEXT,
    classifier_confidence REAL,
    classifier_raw TEXT,
    classified_at TEXT,
    semantic_coverage TEXT NOT NULL DEFAULT 'none',
    commits INTEGER NOT NULL DEFAULT 0,
    pushes INTEGER NOT NULL DEFAULT 0,
    prs INTEGER NOT NULL DEFAULT 0,
    files_edited INTEGER NOT NULL DEFAULT 0,
    lines_added INTEGER NOT NULL DEFAULT 0,
    lines_removed INTEGER NOT NULL DEFAULT 0,
    outcomes_json TEXT NOT NULL DEFAULT '{}',
    labels_json TEXT NOT NULL DEFAULT '{}',
    taxonomy_version INTEGER,
    custom_json TEXT NOT NULL DEFAULT '{}',
    record_bytes INTEGER NOT NULL DEFAULT 0,
    imported_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_started ON sessions(started_at);
  CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project);
  CREATE INDEX IF NOT EXISTS sessions_intent ON sessions(intent);

  -- source files already ingested (size+mtime), so re-runs are incremental
  CREATE TABLE IF NOT EXISTS import_files (
    path TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ms INTEGER NOT NULL,
    imported_at TEXT NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0
  );

  -- human corrections to derived labels; fed back to the classifier as examples
  CREATE TABLE IF NOT EXISTS corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL
  );

  -- live OTel events, metadata only (no prompt/response text is ever written here)
  CREATE TABLE IF NOT EXISTS otel_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    model TEXT,
    input_tokens INTEGER DEFAULT 0,
    output_tokens INTEGER DEFAULT 0,
    cache_write_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cost_usd REAL DEFAULT 0,
    tool_name TEXT,
    success INTEGER,
    duration_ms INTEGER,
    prompt_length INTEGER,
    query_source TEXT,
    user_email TEXT,
    org_id TEXT,
    app_version TEXT,
    cwd TEXT,
    attrs_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS otel_session ON otel_events(session_id);

  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- tool logins folded into the person the sessions belong to (src/identity.ts); one row per (login, tool)
  CREATE TABLE IF NOT EXISTS identity_aliases (
    alias TEXT NOT NULL, source TEXT NOT NULL, canonical TEXT NOT NULL, resolved_by TEXT NOT NULL, seen_at TEXT NOT NULL,
    PRIMARY KEY (alias, source)
  );

  -- org-tier rollups from vendor admin APIs: one row per user per day per source.
  -- Overlaps sessions for people whose machines also feed local taps — compare, never sum.
  CREATE TABLE IF NOT EXISTS usage_days (
    source TEXT NOT NULL,
    vendor TEXT NOT NULL,
    harness TEXT NOT NULL,
    user_email TEXT NOT NULL,
    team TEXT,
    day TEXT NOT NULL,
    sessions INTEGER NOT NULL DEFAULT 0,
    requests INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    cost_basis TEXT NOT NULL DEFAULT 'unpriced',
    models_json TEXT NOT NULL DEFAULT '{}',
    lines_added INTEGER NOT NULL DEFAULT 0,
    lines_removed INTEGER NOT NULL DEFAULT 0,
    commits INTEGER NOT NULL DEFAULT 0,
    prs INTEGER NOT NULL DEFAULT 0,
    tool_accepts INTEGER NOT NULL DEFAULT 0,
    tool_rejects INTEGER NOT NULL DEFAULT 0,
    tabs_shown INTEGER NOT NULL DEFAULT 0,
    tabs_accepted INTEGER NOT NULL DEFAULT 0,
    custom_json TEXT NOT NULL DEFAULT '{}',
    imported_at TEXT NOT NULL,
    PRIMARY KEY (source, user_email, day)
  );
  CREATE INDEX IF NOT EXISTS usage_days_day ON usage_days(day);
  CREATE INDEX IF NOT EXISTS usage_days_user ON usage_days(user_email);
  `);
  // additive migrations for stores created before a column existed
  const cols = new Set((db.query("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("vendor")) db.exec("ALTER TABLE sessions ADD COLUMN vendor TEXT NOT NULL DEFAULT 'anthropic'");
  if (!cols.has("automated")) db.exec("ALTER TABLE sessions ADD COLUMN automated INTEGER NOT NULL DEFAULT 0; ALTER TABLE sessions ADD COLUMN automation_basis TEXT");
  db.exec("CREATE INDEX IF NOT EXISTS sessions_automated ON sessions(automated)");
  for (const [c, ddl] of [["git_remote", "TEXT"], ["work_basis", "TEXT"], ["classifier_confidence", "REAL"], ["classifier_raw", "TEXT"], ["practice_json", "TEXT"], ["synced_stamp", "TEXT"], ["agent_version", "TEXT"], ["profile_version", "INTEGER"]] as const)
    if (!cols.has(c)) db.exec(`ALTER TABLE sessions ADD COLUMN ${c} ${ddl}`);
  if (!cols.has("thinking_json")) db.exec("ALTER TABLE sessions ADD COLUMN thinking_json TEXT");
  if (!cols.has("outcomes_json")) db.exec("ALTER TABLE sessions ADD COLUMN outcomes_json TEXT NOT NULL DEFAULT '{}'");
  if (!cols.has("timeline_json")) db.exec("ALTER TABLE sessions ADD COLUMN timeline_json TEXT");
  if (!cols.has("labels_json")) db.exec("ALTER TABLE sessions ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}'");
  if (!cols.has("taxonomy_version")) db.exec("ALTER TABLE sessions ADD COLUMN taxonomy_version INTEGER");
  const fcols = new Set((db.query("PRAGMA table_info(import_files)").all() as { name: string }[]).map((c) => c.name));
  if (!fcols.has("stale")) db.exec("ALTER TABLE import_files ADD COLUMN stale INTEGER NOT NULL DEFAULT 0");
  reprofileIfStale(db);
  // synced_stamp: the (imported_at, classified_at) the server last received for this row — see src/sync.ts.
  // Not part of the record, never written by upsert, so a re-import or relabel leaves it stale and the row goes up again.
  const ucols = new Set((db.query("PRAGMA table_info(usage_days)").all() as { name: string }[]).map((c) => c.name));
  if (!ucols.has("synced_stamp")) db.exec("ALTER TABLE usage_days ADD COLUMN synced_stamp TEXT");
  // work_relatedness lost `mixed` and `unclear`: both meant "could not place it", which is now `unattributed`
  db.exec("UPDATE sessions SET work_relatedness = 'unattributed' WHERE work_relatedness IN ('mixed', 'unclear')");
  db.exec("UPDATE sessions SET work_basis = 'model' WHERE work_basis IS NULL AND work_relatedness IS NOT NULL AND classified_at IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS sessions_vendor ON sessions(vendor)");
}

/**
 * PROFILE_VERSION (@metermark/core/thinking) is what the collectors derive from a transcript, versioned. A
 * store below it marks the file stamps of every session a transcript collector produced as stale; imports
 * then read those transcripts again, REPROFILE_PER_RUN sessions a run (src/pipeline.ts), so a month of
 * history spreads over the schedule's next hours instead of one long run and one burst at the endpoint.
 * Labels and identity survive the re-parse (upsertSession preserves them), the new imported_at sends the
 * rows up, and a transcript that is gone keeps its old row. The store's version is written only once no
 * stale stamp remains, so an interrupted re-read resumes and a second bump in between marks again.
 */
export { PROFILE_VERSION };
/** The version the store is fully at: written only once no stale stamp remains. */
export const PROFILE_VERSION_KEY = "profile_version";
/** The version whose bump has already marked the stamps stale, so a re-read in progress is not re-marked on every open. */
export const REPROFILE_MARKED_KEY = "reprofile_marked_for";
/** Sources whose collectors re-read what is on disk; rows from other sources (OTel, pollers) have nothing to re-derive. */
export const TRANSCRIPT_SOURCES = ["claude-code-local", "codex-local", "cursor-local", "cursor-cli-local"];

function reprofileIfStale(db: Database): void {
  const have = Number(getMeta(db, PROFILE_VERSION_KEY) ?? 0);
  if (have >= PROFILE_VERSION) return;
  // Mark once per bump. The store opens on every run of the spread re-read; marking again would undo the last run's progress.
  if (Number(getMeta(db, REPROFILE_MARKED_KEY) ?? 0) < PROFILE_VERSION) {
    // A store from before versioning holds sessions but no version: it is stale. A fresh store holds neither: nothing to redo.
    const empty = (db.query("SELECT COUNT(*) n FROM sessions").get() as { n: number }).n === 0;
    if (!empty) {
      db.query(`UPDATE import_files SET stale = 1 WHERE session_id IN (SELECT session_id FROM sessions WHERE source IN (${TRANSCRIPT_SOURCES.map(() => "?").join(",")}))`).run(...TRANSCRIPT_SOURCES);
      // Cursor also stamps its whole state db; a stale store stamp is what lets the collector look inside again (src/pipeline.ts).
      db.exec("UPDATE import_files SET stale = 1 WHERE path LIKE 'cursor:store%'");
    }
    setMeta(db, REPROFILE_MARKED_KEY, String(PROFILE_VERSION));
  }
  settleProfileVersion(db);
}

/** File stamps still waiting to be re-read for the current PROFILE_VERSION. */
export function staleFiles(db: Database): number {
  return (db.query("SELECT COUNT(*) n FROM import_files WHERE stale = 1").get() as { n: number }).n;
}

/** Whether any stamp under a path prefix still waits to be re-read. */
export function staleWithin(db: Database, prefix: string): boolean {
  return !!db.query("SELECT 1 FROM import_files WHERE stale = 1 AND path >= ? AND path < ? LIMIT 1").get(prefix, prefix + "\uffff");
}

/** Once the last stale stamp is gone, the store is at the current version. Called after every import. */
export function settleProfileVersion(db: Database): void {
  if (staleFiles(db) === 0) setMeta(db, PROFILE_VERSION_KEY, String(PROFILE_VERSION));
}

// ---------- row <-> record ----------

const COLS = [
  "session_id","source","vendor","source_path","user_email","user_id","org_id","team",
  "started_at","ended_at","duration_s","active_ms","human_turns","assistant_turns",
  "harness","surface","auth_mode","app_version","agent_version","profile_version","models_json","primary_model",
  "input_tokens","output_tokens","cache_write_tokens","cache_read_tokens","cost_usd","cost_basis",
  "api_requests","tool_calls","tools_json","subagent_count","subagent_cost_usd","thinking_json","timeline_json",
  "automated","automation_basis",
  "project","repo","cwd","git_branch","git_remote","languages_json",
  "intent","intents_json","topics_json","work_relatedness","work_confidence","work_basis","label","practice_json",
  "classifier_model","classifier_confidence","classifier_raw","classified_at","semantic_coverage","labels_json","taxonomy_version",
  "commits","pushes","prs","files_edited","lines_added","lines_removed","outcomes_json",
  "custom_json","record_bytes","imported_at",
] as const;

export function recordToRow(r: SessionRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    ...r,
    models_json: JSON.stringify(r.models),
    tools_json: JSON.stringify(r.tools),
    languages_json: JSON.stringify(r.languages),
    intents_json: JSON.stringify(r.intents),
    topics_json: JSON.stringify(r.topics),
    custom_json: JSON.stringify(r.custom),
    practice_json: r.practice ? JSON.stringify(r.practice) : null,
    thinking_json: r.thinking ? JSON.stringify(r.thinking) : null,
    timeline_json: r.timeline ? JSON.stringify(r.timeline) : null,
    outcomes_json: JSON.stringify(r.outcomes ?? {}),
    labels_json: JSON.stringify(r.labels ?? {}),
    automated: r.automated ? 1 : 0,
  };
  for (const k of ["models","tools","languages","intents","topics","custom","practice","thinking","timeline","outcomes","labels"]) delete row[k];
  row.record_bytes = Buffer.byteLength(JSON.stringify(r));
  return row;
}

export function rowToRecord(row: Record<string, unknown>): SessionRecord {
  const r = { ...row } as Record<string, unknown>;
  r.models = JSON.parse((row.models_json as string) || "{}");
  r.tools = JSON.parse((row.tools_json as string) || "{}");
  r.languages = JSON.parse((row.languages_json as string) || "{}");
  r.intents = JSON.parse((row.intents_json as string) || "[]");
  r.topics = JSON.parse((row.topics_json as string) || "[]");
  r.custom = JSON.parse((row.custom_json as string) || "{}");
  r.practice = row.practice_json ? JSON.parse(row.practice_json as string) : null;
  r.thinking = row.thinking_json ? JSON.parse(row.thinking_json as string) : null;
  r.timeline = row.timeline_json ? JSON.parse(row.timeline_json as string) : null;
  r.outcomes = JSON.parse((row.outcomes_json as string) || "{}");
  r.labels = JSON.parse((row.labels_json as string) || "{}");
  r.taxonomy_version = (row.taxonomy_version as number | null) ?? null;
  r.automated = !!row.automated;
  for (const k of ["models_json","tools_json","languages_json","intents_json","topics_json","custom_json","practice_json","thinking_json","timeline_json","outcomes_json","labels_json","record_bytes","synced_stamp"]) delete r[k];
  return r as unknown as SessionRecord;
}

export function upsertSession(db: Database, r: SessionRecord, opts: { preserveLabels?: boolean; preserveIdentity?: boolean } = {}) {
  const row = recordToRow(r);
  const cols = COLS.filter((c) => c in row);
  // With preserveLabels, derived columns are written on insert but never overwritten on conflict once a
  // classification exists — so an import running alongside `classify` cannot clobber fresh labels.
  const derived = new Set(["intent","intents_json","topics_json","work_relatedness","work_confidence","work_basis","label","practice_json","classifier_model","classifier_confidence","classifier_raw","classified_at","semantic_coverage","labels_json","taxonomy_version"]);
  // With preserveIdentity, login-derived columns are first-import-wins. Claude Code transcripts carry no
  // account id, so a collector can only stamp the login cached in the config dir *at import time*; without
  // this, swapping accounts and re-running `import --force` silently re-attributes all prior history to the
  // new login. A NULL is still fillable, so a later import can complete a record it could not identify
  // before. `import --reattribute` opts out when the overwrite is what you actually want.
  const identity = new Set(["user_email","user_id","org_id","auth_mode"]);
  const setList = cols.filter((c) => c !== "session_id").map((c) =>
    opts.preserveLabels && derived.has(c) ? `${c} = CASE WHEN sessions.classified_at IS NULL THEN excluded.${c} ELSE sessions.${c} END`
    : opts.preserveIdentity && identity.has(c) ? `${c} = CASE WHEN sessions.${c} IS NULL THEN excluded.${c} ELSE sessions.${c} END`
    : `${c} = excluded.${c}`);
  const sql = `INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map((c) => "$" + c).join(",")})
    ON CONFLICT(session_id) DO UPDATE SET ${setList.join(",")}`;
  const params: Record<string, unknown> = {};
  for (const c of cols) params["$" + c] = row[c] ?? null;
  db.query(sql).run(params as never);
}

export function getSession(db: Database, id: string): SessionRecord | null {
  const row = db.query("SELECT * FROM sessions WHERE session_id = ?").get(id) as Record<string, unknown> | null;
  return row ? rowToRecord(row) : null;
}

export function listSessions(db: Database, where = "1=1", params: unknown[] = []): SessionRecord[] {
  const rows = db.query(`SELECT * FROM sessions WHERE ${where} ORDER BY started_at DESC`).all(...(params as never[])) as Record<string, unknown>[];
  return rows.map(rowToRecord);
}

import type { Classification } from "@metermark/core/classify";
export type { Classification };

/**
 * Write labels. The model's work verdict only lands when nothing deterministic already placed the
 * session (work_basis NULL or 'model'); a rule, org, root, domain, or correction keeps its verdict.
 */
export function saveClassification(db: Database, id: string, c: Classification) {
  db.query(`UPDATE sessions SET intent=$intent, intents_json=$intents, topics_json=$topics,
    work_relatedness = CASE WHEN work_basis IS NULL OR work_basis = 'model' THEN $wr ELSE work_relatedness END,
    work_confidence  = CASE WHEN work_basis IS NULL OR work_basis = 'model' THEN $wc ELSE work_confidence END,
    work_basis       = CASE WHEN work_basis IS NULL OR work_basis = 'model' THEN 'model' ELSE work_basis END,
    label=$label, practice_json=$practice, classifier_model=$model, classifier_confidence=$conf, classifier_raw=$raw, classified_at=$at, semantic_coverage='full',
    labels_json = COALESCE($labels, labels_json), taxonomy_version = COALESCE($taxv, taxonomy_version),
    record_bytes = length(models_json)+length(tools_json)+length(languages_json)+length($intents)+length($topics)+length($raw)+600
    WHERE session_id=$id`).run({
    $intent: c.intent, $intents: JSON.stringify(c.intents), $topics: JSON.stringify(c.topics), $wr: c.work_relatedness,
    $wc: c.work_confidence, $label: c.label, $practice: c.practice ? JSON.stringify(c.practice) : null, $model: c.classifier_model, $conf: c.confidence, $raw: c.raw, $at: new Date().toISOString(), $id: id,
    $labels: c.labels ? JSON.stringify(c.labels) : null, $taxv: c.taxonomy_version ?? null,
  } as never);
}

/** "seen" means imported at this size and mtime — and not marked stale by a profile-version bump. */
export function fileSeen(db: Database, path: string, size: number, mtimeMs: number): boolean {
  const row = db.query("SELECT size, mtime_ms, stale FROM import_files WHERE path = ?").get(path) as { size: number; mtime_ms: number; stale: number } | null;
  return !!row && !row.stale && row.size === size && Math.abs(row.mtime_ms - mtimeMs) < 1;
}

/** The stamp's two facts apart: is the file the size and age it was when last read, and is that reading stale. */
export function fileStamp(db: Database, path: string, size: number, mtimeMs: number): { unchanged: boolean; stale: boolean } {
  const row = db.query("SELECT size, mtime_ms, stale FROM import_files WHERE path = ?").get(path) as { size: number; mtime_ms: number; stale: number } | null;
  return { unchanged: !!row && row.size === size && Math.abs(row.mtime_ms - mtimeMs) < 1, stale: !!row?.stale };
}

/** Recording a stamp clears its stale mark: the file has now been read by this version. */
export function markFile(db: Database, path: string, sessionId: string, size: number, mtimeMs: number) {
  db.query("INSERT INTO import_files (path, session_id, size, mtime_ms, imported_at, stale) VALUES (?,?,?,?,?,0) ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms, imported_at=excluded.imported_at, stale=0")
    .run(path, sessionId, size, Math.round(mtimeMs), new Date().toISOString());
}

export function upsertUsageDay(db: Database, d: UsageDay) {
  db.query(`INSERT INTO usage_days (source, vendor, harness, user_email, team, day, sessions, requests,
      input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost_usd, cost_basis, models_json,
      lines_added, lines_removed, commits, prs, tool_accepts, tool_rejects, tabs_shown, tabs_accepted, custom_json, imported_at)
    VALUES ($source,$vendor,$harness,$user_email,$team,$day,$sessions,$requests,
      $input_tokens,$output_tokens,$cache_write_tokens,$cache_read_tokens,$cost_usd,$cost_basis,$models_json,
      $lines_added,$lines_removed,$commits,$prs,$tool_accepts,$tool_rejects,$tabs_shown,$tabs_accepted,$custom_json,$imported_at)
    ON CONFLICT(source, user_email, day) DO UPDATE SET
      vendor=excluded.vendor, harness=excluded.harness, team=excluded.team, sessions=excluded.sessions,
      requests=excluded.requests, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
      cache_write_tokens=excluded.cache_write_tokens, cache_read_tokens=excluded.cache_read_tokens,
      cost_usd=excluded.cost_usd, cost_basis=excluded.cost_basis, models_json=excluded.models_json,
      lines_added=excluded.lines_added, lines_removed=excluded.lines_removed, commits=excluded.commits,
      prs=excluded.prs, tool_accepts=excluded.tool_accepts, tool_rejects=excluded.tool_rejects,
      tabs_shown=excluded.tabs_shown, tabs_accepted=excluded.tabs_accepted, custom_json=excluded.custom_json,
      imported_at=excluded.imported_at`).run({
    $source: d.source, $vendor: d.vendor, $harness: d.harness, $user_email: d.user_email, $team: d.team, $day: d.day,
    $sessions: d.sessions, $requests: d.requests, $input_tokens: d.input_tokens, $output_tokens: d.output_tokens,
    $cache_write_tokens: d.cache_write_tokens, $cache_read_tokens: d.cache_read_tokens, $cost_usd: d.cost_usd,
    $cost_basis: d.cost_basis, $models_json: JSON.stringify(d.models), $lines_added: d.lines_added,
    $lines_removed: d.lines_removed, $commits: d.commits, $prs: d.prs, $tool_accepts: d.tool_accepts,
    $tool_rejects: d.tool_rejects, $tabs_shown: d.tabs_shown, $tabs_accepted: d.tabs_accepted,
    $custom_json: JSON.stringify(d.custom), $imported_at: d.imported_at,
  } as never);
}

/** usage_days row → UsageDay (the inverse of upsertUsageDay); what `sync` uploads. */
export function rowToUsageDay(row: Record<string, unknown>): UsageDay {
  const d = { ...row } as Record<string, unknown>;
  d.models = JSON.parse((row.models_json as string) || "{}");
  d.custom = JSON.parse((row.custom_json as string) || "{}");
  delete d.models_json; delete d.custom_json; delete d.synced_stamp;
  return d as unknown as UsageDay;
}

export function setMeta(db: Database, key: string, value: string) {
  db.query("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, value);
}
export function getMeta(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

// ---------- identity aliases (src/identity.ts) ----------

export interface IdentityAlias {
  /** A tool's own login. */
  alias: string;
  /** The collector that read it. */
  source: string;
  /** The email its sessions belong to. */
  canonical: string;
  /** Which rule decided: managed · env · identity_map · account. */
  resolved_by: string;
  seen_at: string;
}

/** Remember that `alias` (as read by `source`) belongs to `canonical`; a later resolution replaces the earlier. */
export function recordAlias(db: Database, a: Omit<IdentityAlias, "seen_at">, seenAt = new Date().toISOString()): void {
  db.query(`INSERT INTO identity_aliases (alias, source, canonical, resolved_by, seen_at) VALUES (?,?,?,?,?)
    ON CONFLICT(alias, source) DO UPDATE SET canonical=excluded.canonical, resolved_by=excluded.resolved_by, seen_at=excluded.seen_at`)
    .run(a.alias, a.source, a.canonical, a.resolved_by, seenAt);
}

export function listAliases(db: Database): IdentityAlias[] {
  return db.query("SELECT alias, source, canonical, resolved_by, seen_at FROM identity_aliases ORDER BY alias, source").all() as IdentityAlias[];
}

/**
 * Move every session still attributed to an alias onto its canonical email — one UPDATE per alias, no
 * re-parse. `imported_at` is bumped on the rows that moved so the next sync sends them (src/sync.ts
 * stamps rows by imported_at + classified_at).
 */
export function healAttribution(db: Database, now = new Date().toISOString()): { alias: string; canonical: string; sessions: number }[] {
  const moves: { alias: string; canonical: string; sessions: number }[] = [];
  const seen = new Set<string>();
  for (const a of listAliases(db)) {
    const key = `${a.alias.toLowerCase()}→${a.canonical.toLowerCase()}`;
    if (seen.has(key) || a.alias.toLowerCase() === a.canonical.toLowerCase()) continue;
    seen.add(key);
    const r = db.query("UPDATE sessions SET user_email = ?, imported_at = ? WHERE lower(user_email) = lower(?) AND lower(user_email) != lower(?)").run(a.canonical, now, a.alias, a.canonical);
    if (r.changes > 0) moves.push({ alias: a.alias, canonical: a.canonical, sessions: r.changes });
  }
  return moves;
}

export function addCorrection(db: Database, sessionId: string, field: string, oldValue: string | null, newValue: string, note: string | null) {
  db.query("INSERT INTO corrections (session_id, field, old_value, new_value, note, created_at) VALUES (?,?,?,?,?,?)")
    .run(sessionId, field, oldValue, newValue, note, new Date().toISOString());
}

export function listCorrections(db: Database): { session_id: string; field: string; old_value: string | null; new_value: string; note: string | null; label: string | null; project: string | null }[] {
  return db.query(`SELECT c.session_id, c.field, c.old_value, c.new_value, c.note, s.label, s.project
    FROM corrections c LEFT JOIN sessions s ON s.session_id = c.session_id ORDER BY c.id DESC LIMIT 40`).all() as never;
}
