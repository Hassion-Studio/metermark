/**
 * Audit trace store — the customer-plane copy of what a session actually said.
 *
 * This is the one place Metermark keeps content, and it is off by default. `sessions` stays labels
 * only, in its own database; content lives here, in a second file (`~/.metermark/content.db`), so
 * nothing on the labels side can leak it and the org tier syncs `sessions` without ever opening this.
 * A CEO who wants to audit prompt → response → turns reads it from their own deployment; the
 * transcripts were already on this disk, this just makes them durable past the vendor's retention
 * window and readable next to the numbers.
 *
 *   METERMARK_CONTENT   labels (default) · sample · prompts · conversation · trace
 *                    sample       the ≤9 KB slice the classifier saw
 *                    prompts      every human prompt
 *                    conversation + assistant text
 *                    trace        + tool calls and tool results
 *   METERMARK_CONTENT_DAYS   retention for turns, by session start (default 90)
 *   METERMARK_TRACE_DAYS     retention for tool-result blobs, shorter (default 30)
 *
 * Tool results are the bulk of a transcript and where secrets live, so they are content-addressed
 * (the same file read 30 times is stored once), capped per result, and expire first. Everything
 * written passes a redaction pass for known secret shapes. None of this is a substitute for the
 * labels-only posture; it is a knob for customers who want the trace on their own plane.
 */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { samplePrompts } from "./classify/classifier.ts";
import type { Turn } from "./collectors/types.ts";
import { envVar, homeDir } from "./env.ts";

export type ContentTier = "labels" | "sample" | "prompts" | "conversation" | "trace";
export const TIERS: ContentTier[] = ["labels", "sample", "prompts", "conversation", "trace"];
const rank = (t: ContentTier) => TIERS.indexOf(t);

export function contentTier(): ContentTier {
  const t = (envVar("CONTENT") ?? "labels") as ContentTier;
  return TIERS.includes(t) ? t : "labels";
}
export const contentDays = () => Number(envVar("CONTENT_DAYS") ?? 90);
export const traceDays = () => Number(envVar("TRACE_DAYS") ?? 30);
export function contentDbPath(): string { return envVar("CONTENT_DB") ?? join(homeDir(), "content.db"); }

export const MAX_TEXT = 64 * 1024; // per turn
export const MAX_SESSION = 4 * 1024 * 1024; // per session, all turns

export type { Turn } from "./collectors/types.ts";

// ---------- redaction ----------

/** [pattern, kind, keepPrefix]: with keepPrefix the first capture group (the `KEY=` part) survives so the trace still shows *what* was set. */
const SECRETS: [RegExp, string, boolean][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "private-key", false],
  [/\b(?:sk|rk)-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{20,}/g, "api-key", false],
  [/\bAKIA[0-9A-Z]{16}\b/g, "aws-key", false],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, "github-token", false],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "slack-token", false],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "google-key", false],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt", false],
  [/(\b(?:authorization|bearer)\s*[:=]\s*)(?:bearer\s+)?[A-Za-z0-9._~+/=-]{16,}/gi, "bearer", true],
  [/(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*["']?)[^\s"']{6,}/g, "env-secret", true],
];
export function redact(text: string): string {
  let out = text;
  for (const [re, kind, keep] of SECRETS) out = out.replace(re, (_m, pre) => (keep ? String(pre) : "") + `[redacted:${kind}]`);
  return out;
}

// ---------- store ----------

export function openContentDb(path = contentDbPath()): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS session_content (
    session_id TEXT PRIMARY KEY, source TEXT NOT NULL, tier TEXT NOT NULL, started_at TEXT NOT NULL,
    turns INTEGER NOT NULL, bytes INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, stored_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_content_started ON session_content(started_at);
  CREATE TABLE IF NOT EXISTS turns (
    session_id TEXT NOT NULL, idx INTEGER NOT NULL, ts TEXT, role TEXT NOT NULL, tool_name TEXT,
    text_gz BLOB, bytes INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, blob_hash TEXT,
    PRIMARY KEY (session_id, idx)
  );
  -- content-addressed tool results: the same file read thirty times is stored once
  CREATE TABLE IF NOT EXISTS blobs (hash TEXT PRIMARY KEY, gz BLOB NOT NULL, bytes INTEGER NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, first_seen TEXT NOT NULL);`);
  return db;
}

const cap = (t: string, max = MAX_TEXT): { text: string; truncated: boolean } => t.length > max ? { text: t.slice(0, max) + `\n…[truncated ${t.length - max} chars]`, truncated: true } : { text: t, truncated: false };

/** Reduce a full turn list to what the tier keeps. */
export function turnsForTier(turns: Turn[], tier: ContentTier): Turn[] {
  if (tier === "labels") return [];
  if (tier === "sample") return samplePrompts(turns.filter((t) => t.role === "human").map((t) => t.text)).map((text) => ({ ts: null, role: "human" as const, text }));
  if (tier === "prompts") return turns.filter((t) => t.role === "human");
  if (tier === "conversation") return turns.filter((t) => t.role === "human" || t.role === "assistant");
  return turns;
}

/** Replace a session's stored turns. Idempotent per session; a re-import at a lower tier drops what the lower tier does not keep. */
export function storeSessionContent(cdb: Database, s: { session_id: string; source: string; started_at: string }, allTurns: Turn[], tier: ContentTier): { turns: number; bytes: number } {
  const turns = turnsForTier(allTurns, tier);
  const now = new Date().toISOString();
  cdb.exec("BEGIN");
  try {
    cdb.query("DELETE FROM turns WHERE session_id = ?").run(s.session_id);
    let total = 0, anyTrunc = false, idx = 0;
    const ins = cdb.query("INSERT INTO turns (session_id, idx, ts, role, tool_name, text_gz, bytes, truncated, blob_hash) VALUES (?,?,?,?,?,?,?,?,?)");
    const hasBlob = cdb.query("SELECT 1 FROM blobs WHERE hash = ?");
    const insBlob = cdb.query("INSERT INTO blobs (hash, gz, bytes, truncated, first_seen) VALUES (?,?,?,?,?)");
    for (const t of turns) {
      if (total >= MAX_SESSION) { anyTrunc = true; break; }
      const c = cap(redact(t.text)); anyTrunc ||= c.truncated;
      if (t.role === "tool_result") {
        const hash = createHash("sha256").update(c.text).digest("hex").slice(0, 32);
        if (!hasBlob.get(hash)) { const gz = gzipSync(c.text); insBlob.run(hash, gz, c.text.length, c.truncated ? 1 : 0, now); total += gz.length; }
        ins.run(s.session_id, idx++, t.ts, t.role, t.tool_name ?? null, null, c.text.length, c.truncated ? 1 : 0, hash);
      } else {
        const gz = gzipSync(c.text); total += gz.length;
        ins.run(s.session_id, idx++, t.ts, t.role, t.tool_name ?? null, gz, c.text.length, c.truncated ? 1 : 0, null);
      }
    }
    cdb.query("INSERT OR REPLACE INTO session_content (session_id, source, tier, started_at, turns, bytes, truncated, stored_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(s.session_id, s.source, tier, s.started_at, idx, total, anyTrunc ? 1 : 0, now);
    cdb.exec("COMMIT");
    return { turns: idx, bytes: total };
  } catch (e) { cdb.exec("ROLLBACK"); throw e; }
}

export interface StoredTurn { idx: number; ts: string | null; role: Turn["role"]; tool_name: string | null; text: string; bytes: number; truncated: boolean; expired?: boolean }

export function readSessionContent(cdb: Database, sessionId: string): { tier: string; stored_at: string; truncated: boolean; turns: StoredTurn[] } | null {
  const meta = cdb.query("SELECT tier, stored_at, truncated FROM session_content WHERE session_id = ?").get(sessionId) as { tier: string; stored_at: string; truncated: number } | null;
  if (!meta) return null;
  const rows = cdb.query("SELECT t.idx, t.ts, t.role, t.tool_name, t.text_gz, t.bytes, t.truncated, b.gz blob_gz FROM turns t LEFT JOIN blobs b ON b.hash = t.blob_hash WHERE t.session_id = ? ORDER BY t.idx").all(sessionId) as any[];
  const turns = rows.map((r) => {
    const gz = r.text_gz ?? r.blob_gz;
    return { idx: r.idx, ts: r.ts, role: r.role, tool_name: r.tool_name, text: gz ? gunzipSync(gz).toString("utf8") : "", bytes: r.bytes, truncated: !!r.truncated, expired: r.role === "tool_result" && !gz };
  });
  return { tier: meta.tier, stored_at: meta.stored_at, truncated: !!meta.truncated, turns };
}

/** Human prompts from the store — the classifier's fallback when the transcript is gone from disk. */
export function readStoredPrompts(cdb: Database, sessionId: string): string[] | null {
  const c = readSessionContent(cdb, sessionId);
  if (!c) return null;
  return c.turns.filter((t) => t.role === "human").map((t) => t.text);
}

/** Retention: whole sessions past METERMARK_CONTENT_DAYS, tool-result blobs past METERMARK_TRACE_DAYS or unreferenced. */
export function pruneContent(cdb: Database, now = Date.now()): { sessions: number; blobs: number } {
  const cutoff = new Date(now - contentDays() * 864e5).toISOString();
  const old = cdb.query("SELECT session_id FROM session_content WHERE started_at < ?").all(cutoff) as { session_id: string }[];
  for (const o of old) { cdb.query("DELETE FROM turns WHERE session_id = ?").run(o.session_id); cdb.query("DELETE FROM session_content WHERE session_id = ?").run(o.session_id); }
  const traceCutoff = new Date(now - traceDays() * 864e5).toISOString();
  const blobs = cdb.query("DELETE FROM blobs WHERE first_seen < ? OR hash NOT IN (SELECT blob_hash FROM turns WHERE blob_hash IS NOT NULL)").run(traceCutoff).changes;
  return { sessions: old.length, blobs };
}

export function contentStatus(cdb: Database) {
  const s = cdb.query("SELECT COUNT(*) sessions, COALESCE(SUM(turns),0) turns, COALESCE(SUM(bytes),0) bytes, MIN(started_at) first_at, MAX(started_at) last_at FROM session_content").get() as any;
  const b = cdb.query("SELECT COUNT(*) n, COALESCE(SUM(length(gz)),0) bytes FROM blobs").get() as any;
  return { tier: contentTier(), days: contentDays(), trace_days: traceDays(), path: contentDbPath(), ...s, blobs: b.n, blob_bytes: b.bytes };
}
