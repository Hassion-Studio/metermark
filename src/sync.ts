/**
 * Upload the labels-only store to your server (`POST /api/v1/sessions`).
 *
 * Every `sessions` row whose `imported_at` or `classified_at` has changed since the endpoint last
 * received it (all rows the first time) goes up as a SessionRecord — the same row→record mapping the
 * local API uses — in pages of UPLOAD_MAX_ROWS; then `usage_days` the same way. "Changed" is exact,
 * not a clock comparison: each row carries `synced_stamp`, the (imported_at, classified_at) the
 * endpoint acknowledged, and a row is due when its current stamp differs. A global "newer than
 * last_sync" test would skip a row written in the same millisecond as the previous high-water mark, or
 * one whose import computed `imported_at` before a concurrent sync queried and committed after it.
 * Stamps are written per page after the endpoint acknowledges it, so a failed run re-sends and never
 * skips; `last_sync` (meta) records when the last complete run finished.
 *
 * A stamp also carries the endpoint's PROFILE_VERSION at ack time (`<stamp>@<version>`). A sessions row
 * whose own profile_version is newer than that landed on a site whose validator dropped its newest
 * fields as unknown keys, so it is due again until a newer site acknowledges it. An endpoint from before
 * the field acks as version 0, which keeps every profiled row due until the site catches up — the
 * re-send costs a request, the alternative loses a field for good.
 *
 * The content store (content.db) is never opened here. Nothing in a SessionRecord is prompt text.
 */
import type { Database } from "bun:sqlite";
import { UPLOAD_MAX_ROWS, type SessionsUploadRequest, type SessionsUploadResponse } from "@metermark/core/wire";
import type { SessionRecord, UsageDay } from "@metermark/core/schema";
import { getMeta, rowToRecord, rowToUsageDay, setMeta } from "./db.ts";
import { apiFetch, errorFromResponse, withRetry, type ApiClientOptions } from "./api.ts";
import { endpointUrl } from "./auth.ts";

export const LAST_SYNC_KEY = "last_sync";

export interface SyncOptions extends ApiClientOptions {
  dryRun?: boolean;
  /** Re-upload every row regardless of what the endpoint already has (after a rule change, or a new endpoint). */
  full?: boolean;
  log?: (line: string) => void;
  /** Rows per request (default UPLOAD_MAX_ROWS; tests shrink it). */
  pageSize?: number;
}

export interface SyncResult {
  endpoint: string;
  /** `last_sync` before this run — when the previous complete run finished. */
  since: string | null;
  sessions: number;
  /** Of the sessions sent, how many the endpoint already had word for word (it did not rewrite them). */
  unchanged: number;
  usage_days: number;
  pages: number;
  /** The value `last_sync` was set to (null on a dry run). */
  last_sync: string | null;
  dry_run: boolean;
}

interface Table<T> {
  name: string;
  /** SQL for the row's current stamp. */
  stamp: string;
  /** SQL identifying one row for the stamp write, and the params it needs from the raw row. */
  key: string;
  keyParams: (row: Record<string, unknown>) => unknown[];
  map: (row: Record<string, unknown>) => T;
  body: (rows: T[]) => SessionsUploadRequest;
  count: (ack: SessionsUploadResponse) => number;
}

const SESSIONS: Table<SessionRecord> = {
  name: "sessions",
  stamp: "MAX(imported_at, COALESCE(classified_at, ''))",
  key: "session_id = ?",
  keyParams: (row) => [row.session_id],
  map: rowToRecord,
  body: (rows) => ({ sessions: rows }),
  count: (ack) => ack.sessions,
};
const USAGE_DAYS: Table<UsageDay> = {
  name: "usage_days",
  stamp: "imported_at",
  key: "source = ? AND user_email = ? AND day = ?",
  keyParams: (row) => [row.source, row.user_email, row.day],
  map: rowToUsageDay,
  body: (rows) => ({ usage_days: rows }),
  count: (ack) => ack.usage_days,
};

/** The stamp column holds `<stamp>@<acked profile version>`; rows written before that suffix existed read as version 0. */
const ackedVersion = "CAST(COALESCE(NULLIF(substr(synced_stamp, instr(synced_stamp, '@') + 1), synced_stamp), '0') AS INTEGER)";
const stampPart = "CASE WHEN instr(synced_stamp, '@') > 0 THEN substr(synced_stamp, 1, instr(synced_stamp, '@') - 1) ELSE synced_stamp END";
const due = <T>(t: Table<T>, full: boolean) => (full ? "1=1"
  : `(synced_stamp IS NULL OR ${stampPart} != ${t.stamp}${t.name === "sessions" ? ` OR ${ackedVersion} < COALESCE(profile_version, 0)` : ""})`);

async function upload(body: SessionsUploadRequest, endpoint: string, o: SyncOptions): Promise<SessionsUploadResponse> {
  return withRetry(async () => {
    const res = await apiFetch("/api/v1/sessions", { method: "POST", body: JSON.stringify(body) }, { ...o, endpoint });
    if (!res.ok) throw await errorFromResponse(res, endpoint);
    return (await res.json()) as SessionsUploadResponse;
  }, o);
}

/** Page through one table's due rows by rowid, uploading each page and stamping it once acknowledged. */
async function syncTable<T>(db: Database, t: Table<T>, endpoint: string, o: SyncOptions, r: SyncResult): Promise<number> {
  const pageSize = Math.min(UPLOAD_MAX_ROWS, Math.max(1, o.pageSize ?? UPLOAD_MAX_ROWS));
  const select = db.query(`SELECT rowid AS _rowid, ${t.stamp} AS _stamp, * FROM ${t.name} WHERE ${due(t, !!o.full)} AND rowid > ? ORDER BY rowid LIMIT ?`);
  const stampRow = db.query(`UPDATE ${t.name} SET synced_stamp = ? WHERE ${t.key}`);
  let uploaded = 0;
  for (let after = 0; ;) {
    const raw = select.all(after, pageSize) as Record<string, unknown>[];
    if (!raw.length) break;
    const stamps = raw.map((row) => ({ stamp: row._stamp as string, key: t.keyParams(row) }));
    const rows = raw.map((row) => { after = row._rowid as number; delete row._rowid; delete row._stamp; return t.map(row); });
    const ack = await upload(t.body(rows), endpoint, o);
    const acked = Number.isInteger(ack.profile_version) ? ack.profile_version! : 0;
    db.transaction(() => { for (const s of stamps) stampRow.run(`${s.stamp}@${acked}`, ...(s.key as never[])); })();
    uploaded += t.count(ack) ?? rows.length; r.pages += 1; r.unchanged += ack.unchanged ?? 0;
    if (raw.length < pageSize) break;
  }
  return uploaded;
}

function countDue<T>(db: Database, t: Table<T>, full: boolean): number {
  return (db.query(`SELECT COUNT(*) n FROM ${t.name} WHERE ${due(t, full)}`).get() as { n: number }).n;
}

/** Rows the endpoint has not acknowledged yet — what a sync would send. Local only; no request is made. */
export function pendingSync(db: Database): { sessions: number; usage_days: number } {
  return { sessions: countDue(db, SESSIONS, false), usage_days: countDue(db, USAGE_DAYS, false) };
}

export async function syncUp(db: Database, o: SyncOptions = {}): Promise<SyncResult> {
  const endpoint = o.endpoint ?? endpointUrl();
  const log = o.log ?? console.log;
  const pageSize = Math.min(UPLOAD_MAX_ROWS, Math.max(1, o.pageSize ?? UPLOAD_MAX_ROWS));
  const since = getMeta(db, LAST_SYNC_KEY);
  const t0 = Date.now();
  const r: SyncResult = { endpoint, since, sessions: 0, unchanged: 0, usage_days: 0, pages: 0, last_sync: null, dry_run: !!o.dryRun };

  if (o.dryRun) {
    r.sessions = countDue(db, SESSIONS, !!o.full);
    r.usage_days = countDue(db, USAGE_DAYS, !!o.full);
    r.pages = Math.ceil(r.sessions / pageSize) + Math.ceil(r.usage_days / pageSize);
    log(`sync (dry run): ${r.sessions} session(s) + ${r.usage_days} usage-day row(s) would upload to ${endpoint} in ${r.pages} request(s)${o.full ? " · --full, everything" : since ? ` · changed since the last sync (${since})` : " · first sync, everything"}`);
    return r;
  }

  r.sessions = await syncTable(db, SESSIONS, endpoint, o, r);
  r.usage_days = await syncTable(db, USAGE_DAYS, endpoint, o, r);

  r.last_sync = new Date().toISOString();
  setMeta(db, LAST_SYNC_KEY, r.last_sync);
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (r.pages === 0) log(`sync: nothing changed since the last sync${since ? ` (${since})` : ""} · ${endpoint}`);
  else log(`synced ${r.sessions} session(s)${r.unchanged ? ` (${r.unchanged} unchanged, not rewritten)` : ""} + ${r.usage_days} usage-day row(s) → ${endpoint} in ${r.pages} request(s), ${secs}s`);
  return r;
}
