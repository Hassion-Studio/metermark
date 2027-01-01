/**
 * The two halves of a cycle that the CLI commands and the background `run` share:
 *
 *   importSessions   every local tap → session records in the store (labels and numbers only)
 *   classifyPending  unlabeled sessions → the endpoint, newest first, until the quota says stop
 *
 * Both print through `log` so the foreground commands talk to the terminal and the scheduled cycle
 * talks to the log file. Nothing here writes prompt text anywhere; prompts are read into memory for
 * the classify request and dropped.
 */
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileSeen, fileStamp, healAttribution, listCorrections, listSessions, markFile, PROFILE_VERSION, recordAlias, saveClassification, setMeta, settleProfileVersion, staleFiles, staleWithin, upsertSession } from "./db.ts";
import { VERSION } from "./version.ts";
import type { Mapping, SessionScanOptions } from "./collectors/types.ts";
import { COLLECTORS, readPromptsFor } from "./collectors/index.ts";
import { contentTier, openContentDb, storeSessionContent, pruneContent, readStoredPrompts, contentStatus, contentDbPath } from "./content.ts";
import { classifySessions, loadTaxonomy } from "./classify/classifier.ts";
import { pickBackend, DEFAULT_CLASSIFIER_MODEL, type Backend } from "./classify/backends.ts";
import { QuotaExceededError, quotaMessage } from "./classify/managed.ts";
import { NotSignedInError, fmtQuota } from "./api.ts";
import { authSource, endpointUrl } from "./auth.ts";
import { syncUp, type SyncResult } from "./sync.ts";
import { repriceSessions } from "./reprice.ts";
import { identityRules, loadIdentityMap, personOf, resolveIdentity, type IdentityRules } from "./identity.ts";
import { effectiveConfig, readState } from "./config.ts";
import { applyAutomation, applyAutomationPass } from "./automation.ts";
import { applyWorkAttribution, applyWorkAttributionPass } from "./attribution.ts";
import type { Quota, TaxonomyState } from "@metermark/core/wire";

export type Log = (line: string) => void;

export const fmtUsd = (n: number) => "$" + n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Repo-relative config (config/mapping.json, config/identity.json) when running from a checkout; nothing in a compiled binary. */
export function loadMapping(root: string): Mapping | null {
  const p = join(root, "config", "mapping.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Mapping) : null;
}

export interface ImportOptions {
  root: string;
  force?: boolean;
  reattribute?: boolean;
  only?: string;
  /** Restrict to these collector ids (config `collectors`); undefined = all. */
  collectors?: string[];
  /** Who the sessions belong to (src/identity.ts). Default: from the effective configuration and every identity map on this machine. */
  identity?: IdentityRules;
  log?: Log;
  /** Terse output for the scheduled cycle. */
  quiet?: boolean;
  /** The terminal UI's hooks: one tool is about to be read; one tool is done (present or not). */
  onSourceStart?: (c: { id: string; label: string }) => void;
  onSource?: (row: SourceRow) => void;
}

/** What one tap contributed to an import — the row the setup screen draws. Never content. */
export interface SourceRow {
  id: string;
  label: string;
  present: boolean;
  sessionsOnDisk: number;
  /** Sessions this source has in the store after the run — what a person means by "sessions" (files scanned may be many more). */
  sessions: number;
  parsed: number;
  imported: number;
  identities: string[];
  ms: number;
  error: string | null;
}

export interface ImportResult {
  imported: number; skipped: number; total: number; seconds: number; sources: SourceRow[];
  /** Rows moved from a tool login onto the person they belong to (healAttribution), this run. */
  reattributed: number;
}

/** Let a live terminal draw between two synchronous parses. */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Sessions re-read per run after a PROFILE_VERSION bump. The rest wait for the next runs (every 15 minutes
 * on the schedule), so a month of history spreads over a few hours; `import --force` ignores the cap.
 */
export const REPROFILE_PER_RUN = 50;

/**
 * The predicate collectors use to skip unchanged sessions before parsing them; `onSkip` fires once per skipped
 * session. A session whose files are unchanged on disk but stale (a profile-version bump) is re-read, up to
 * REPROFILE_PER_RUN of them per run; past the cap it is skipped like an unchanged one and stays stale.
 */
export function scanOptions(db: Database, force: boolean | undefined, onSkip: () => void, cap = REPROFILE_PER_RUN): SessionScanOptions {
  let reprofiled = 0;
  return {
    unchangedAll(files) {
      if (force || files.length === 0) return false;
      const stamps = files.map((f) => fileStamp(db, f.path, f.size, f.mtimeMs));
      if (!stamps.every((s) => s.unchanged)) return false; // grew or new: read it, cap or no cap
      if (stamps.some((s) => s.stale)) { if (reprofiled < cap) { reprofiled += 1; return false; } onSkip(); return true; } // stale: this run's share, or next run's
      onSkip();
      return true;
    },
    remember(files) {
      if (force) return;
      for (const f of files) {
        // A collector that stamps a whole store (Cursor) must keep looking inside while any of its sessions still
        // waits to be re-read: clearing the store's stale mark early would skip the rest of a spread re-read.
        if (f.path.startsWith("cursor:store") && staleWithin(db, "cursor:composer:")) continue;
        markFile(db, f.path, "", f.size, f.mtimeMs);
      }
    },
  };
}

export async function importSessions(db: Database, o: ImportOptions): Promise<ImportResult> {
  const log = o.log ?? console.log;
  const mapping = loadMapping(o.root);
  const rules = o.identity ?? (() => { const cfg = effectiveConfig(); return identityRules(cfg, loadIdentityMap(o.root, cfg)); })();
  const idcfg = rules.map ?? null;
  const aliased = new Set<string>();
  // Which tool logins fold into which person, remembered once per (login, tool) per run.
  const attribute = (toolEmail: string | null, source: string): string | null => {
    const r = resolveIdentity(toolEmail, rules);
    if (r.alias && r.email && !aliased.has(`${source}:${r.alias}`)) {
      aliased.add(`${source}:${r.alias}`);
      recordAlias(db, { alias: r.alias, source, canonical: r.email, resolved_by: r.source });
    }
    return r.email;
  };
  const t0 = Date.now();
  let imported = 0, skipped = 0;
  const sources: SourceRow[] = [];
  // audit trace store: off unless METERMARK_CONTENT is set; lives in its own file, never in the labels db
  const tier = contentTier();
  const cdb = tier === "labels" ? null : openContentDb();
  let traced = 0, tracedBytes = 0;
  for (const c of COLLECTORS) {
    if (!c.sessions) continue;
    if (o.only && c.id !== o.only && c.harness !== o.only && c.vendor !== o.only) continue;
    if (o.collectors && !o.collectors.includes(c.id) && !o.collectors.includes(c.harness)) continue;
    const disc = c.discover();
    const identities = disc.identities.map((i) => i.email ?? "unknown").filter((v, i, a) => a.indexOf(v) === i);
    const row: SourceRow = { id: c.id, label: c.label, present: disc.present, sessionsOnDisk: disc.sessions_on_disk, sessions: 0, parsed: 0, imported: 0, identities, ms: 0, error: null };
    if (!disc.present) { if (!o.quiet) log(`${c.label}: not present`); sources.push(row); o.onSource?.(row); continue; }
    o.onSourceStart?.({ id: c.id, label: c.label });
    if (o.onSourceStart) await breathe();
    const t1 = Date.now();
    // Collectors that know their files up front ask before parsing; each "unchanged" answer is a session
    // we never read (Cursor's per-conversation rows, Claude Code's transcripts). Forced imports never skip.
    let unread = 0;
    const scan = scanOptions(db, o.force, () => { unread += 1; });
    let parsed: ReturnType<NonNullable<typeof c.sessions>>;
    try { parsed = c.sessions(mapping, scan); } catch (e) {
      row.error = (e as Error).message.slice(0, 200); row.ms = Date.now() - t1;
      log(`${c.label}: failed — ${(e as Error).message}`); sources.push(row); o.onSource?.(row); continue;
    }
    let n = 0;
    for (const p of parsed) {
      // Collectors that hand back every session (no scan) are filtered here: unchanged on disk and not stale.
      const unchanged = !o.force && p.files.length > 0 && p.files.every((f) => fileSeen(db, f.path, f.size, f.mtimeMs));
      if (unchanged) { skipped += 1; continue; }
      p.record.agent_version = VERSION; p.record.profile_version = PROFILE_VERSION;
      p.record.user_email = attribute(p.record.user_email, c.id);
      if (!p.record.team) p.record.team = personOf(p.record.user_email, idcfg)?.team ?? null;
      applyAutomation(p.record, mapping);
      applyWorkAttribution(p.record, mapping);
      upsertSession(db, p.record, { preserveLabels: true, preserveIdentity: !o.reattribute });
      for (const f of p.files) markFile(db, f.path, p.record.session_id, f.size, f.mtimeMs);
      imported += 1; n += 1;
      if (cdb && p.record.source_path && c.readTurns && !p.record.automated) {
        try { const r = storeSessionContent(cdb, p.record, c.readTurns(p.record.source_path), tier); traced += 1; tracedBytes += r.bytes; }
        catch (e) { log(`  trace failed for ${p.record.session_id.slice(0, 8)}: ${(e as Error).message.slice(0, 120)}`); }
      }
      // p.prompts is dropped here — nothing from it was written to the labels store.
    }
    const who = identities.join(", ") || "unknown";
    skipped += unread;
    row.parsed = parsed.length + unread; row.imported = n; row.ms = Date.now() - t1;
    row.sessions = (db.query("SELECT COUNT(*) n FROM sessions WHERE source = ?").get(c.id) as { n: number }).n;
    sources.push(row); o.onSource?.(row);
    log(`${c.label}: ${disc.sessions_on_disk} on disk, ${parsed.length} parsed${unread ? `, ${unread} unchanged (not read)` : ""}, ${n} (re)imported in ${(row.ms / 1000).toFixed(1)}s · ${who}`);
    // The tool's current login folds into the person even when this run parsed nothing new from it.
    for (const i of disc.identities) attribute(i.email, c.id);
  }
  // Older rows still carrying a tool login move onto the person in one UPDATE per alias — no re-parse.
  const moves = healAttribution(db);
  const reattributed = moves.reduce((n, m) => n + m.sessions, 0);
  for (const m of moves) log(`  ↳ ${m.sessions} session(s) re-attributed ${m.alias} → ${m.canonical}`);
  // Say so when history is attributed to a login that is neither current nor an alias of the person —
  // otherwise first-import-wins looks like the importer ignoring the account you are signed into now.
  if (!o.reattribute && !o.quiet) {
    const current = new Set([...aliased].map((k) => k.slice(k.indexOf(":") + 1).toLowerCase()));
    for (const row of sources) {
      if (!row.present) continue;
      const wanted = new Set(row.identities.map((e) => resolveIdentity(e === "unknown" ? null : e, rules).email?.toLowerCase()).filter(Boolean) as string[]);
      const held = db.query("SELECT user_email, COUNT(*) n FROM sessions WHERE source = ? AND user_email IS NOT NULL GROUP BY user_email").all(row.id) as { user_email: string; n: number }[];
      const stale = held.filter((h) => wanted.size > 0 && !wanted.has(h.user_email.toLowerCase()) && !current.has(h.user_email.toLowerCase()));
      for (const h of stale) log(`  ↳ ${h.n} ${row.label.split(" · ")[0]} session(s) keep ${h.user_email} (identity is frozen at first import; --reattribute to overwrite)`);
    }
  }
  const repriced = repriceSessions(db);
  if (repriced) log(`  ↳ ${repriced} session(s) priced now that their model has a list price`);
  applyAutomationPass(db, mapping);
  applyWorkAttributionPass(db, mapping);
  if (cdb) {
    const pruned = pruneContent(cdb);
    const st = contentStatus(cdb);
    log(`content (${tier}): ${traced} session(s) traced this run, ${(tracedBytes / 1024).toFixed(0)} KB · store ${st.sessions} sessions, ${(st.bytes / 1024 / 1024).toFixed(1)} MB + ${(st.blob_bytes / 1024 / 1024).toFixed(1)} MB tool results · pruned ${pruned.sessions} sessions, ${pruned.blobs} blobs · ${contentDbPath()}`);
  }
  setMeta(db, "last_import", new Date().toISOString());
  settleProfileVersion(db);
  const stale = staleFiles(db);
  if (stale > 0 && !o.quiet) log(`${stale} transcript(s) still to re-read for profile v${PROFILE_VERSION}; the next runs take ${REPROFILE_PER_RUN} each`);
  const total = db.query("SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) c, COUNT(DISTINCT user_email) u, COUNT(DISTINCT vendor) v, SUM(automated) a, COALESCE(SUM(CASE WHEN automated THEN cost_usd ELSE 0 END),0) ac FROM sessions").get() as { n: number; c: number; u: number; v: number; a: number; ac: number };
  const seconds = (Date.now() - t0) / 1000;
  log(`imported ${imported} session(s), ${skipped} unchanged, in ${seconds.toFixed(1)}s`);
  if (!o.quiet) {
    log(`store: ${total.n} sessions · ${total.v} vendor(s) · ${total.u} login(s) · ${fmtUsd(total.c)} API-equivalent (list price)`);
    if (total.a) {
      const bases = db.query("SELECT substr(automation_basis, 1, instr(automation_basis, ':') - 1) b, COUNT(*) n FROM sessions WHERE automated GROUP BY 1").all() as { b: string; n: number }[];
      log(`automated: ${total.a} session(s) · ${fmtUsd(total.ac)} · ${bases.map((x) => `${x.n} by ${x.b}`).join(", ")} — excluded from per-person views by default`);
    }
    const work = db.query(`SELECT COALESCE(work_relatedness, 'unresolved') k, CASE WHEN work_basis IS NULL THEN 'pending' WHEN work_basis = 'model' THEN 'model' WHEN work_basis = 'correction' THEN 'correction' ELSE substr(work_basis, 1, instr(work_basis, ':') - 1) END b, COUNT(*) n
      FROM sessions WHERE automated = 0 GROUP BY 1, 2 ORDER BY 3 DESC`).all() as { k: string; b: string; n: number }[];
    log(`work attribution (people): ${work.map((w) => `${w.n} ${w.k} by ${w.b}`).join(" · ")}`);
  }
  return { imported, skipped, total: total.n, seconds, sources, reattributed };
}

export interface ClassifyOptions {
  root: string;
  backend?: Backend;
  model?: string;
  limit?: number;
  concurrency?: number;
  all?: boolean;
  only?: string;
  includeAutomated?: boolean;
  /** Skip the upload after labeling (the caller syncs itself). */
  noSync?: boolean;
  log?: Log;
  quiet?: boolean;
  /** The org's label schema state; defaults to what the last /api/v1/me reported (RunState.taxonomy). Null turns the backfill off. */
  taxonomy?: TaxonomyState | null;
  /** `metadata` sends no prompt text: sessions are labeled from metadata alone (planned server-side; today they are left unlabeled). */
  contentMode?: "samples" | "metadata";
  /** Only sessions that started at or after this ISO time (the backfill bound / the setup time). */
  since?: string;
  /** The terminal UI's progress hook: called after every session settles (labeled or failed). */
  onProgress?: (done: number, total: number) => void;
}

/** The WHERE clause for "needs a label": has prompts on disk, a person ran it, not labeled yet. */
export function unlabeledWhere(o: { only?: string; includeAutomated?: boolean; since?: string; all?: boolean } = {}): string {
  const esc = (s: string) => s.replace(/'/g, "");
  const scope = (o.only ? ` AND (source = '${esc(o.only)}' OR vendor = '${esc(o.only)}')` : "") + (o.includeAutomated ? "" : " AND automated = 0")
    + (o.since ? ` AND started_at >= '${esc(o.since)}'` : "");
  return (o.all ? "source_path IS NOT NULL AND human_turns > 0" : "source_path IS NOT NULL AND human_turns > 0 AND classified_at IS NULL") + scope;
}

/** How many sessions a classify run would send, without sending anything. */
export function countUnlabeled(db: Database, o: { since?: string } = {}): number {
  return (db.query(`SELECT COUNT(*) n FROM sessions WHERE ${unlabeledWhere(o)}`).get() as { n: number }).n;
}

/** Sessions a published label schema asked to be labelled again, per run: a backfill spreads over the schedule and the month's quota. */
export const BACKFILL_PER_RUN = 50;

/**
 * Sessions labelled against an older org schema than the one now published, started inside the window the
 * publish asked for, and still readable on disk (or in the content store) — newest first. Empty unless the
 * org has dimensions and asked for a backfill (RunState.taxonomy, from /api/v1/me).
 */
export function relabelWhere(t: TaxonomyState | null | undefined): string | null {
  if (!t || !t.dimensions || !t.backfill_from || !Number.isInteger(t.version)) return null;
  const from = t.backfill_from.replace(/'/g, "");
  return `source_path IS NOT NULL AND human_turns > 0 AND automated = 0 AND classified_at IS NOT NULL AND (taxonomy_version IS NULL OR taxonomy_version < ${t.version}) AND started_at >= '${from}'`;
}

export interface ClassifyResult {
  attempted: number;
  ok: number;
  failed: number;
  fromStore: number;
  /** The 402 that stopped the run, if any. */
  stopped: QuotaExceededError | null;
  quota: Quota | null;
  sync: SyncResult | null;
}

export async function classifyPending(db: Database, o: ClassifyOptions): Promise<ClassifyResult> {
  const log = o.log ?? console.log;
  const tax = loadTaxonomy(o.root);
  const backend = o.backend ?? pickBackend();
  const managed = backend === "managed";
  const model = o.model ?? DEFAULT_CLASSIFIER_MODEL;
  const concurrency = o.concurrency ?? (managed ? 2 : 4);
  let sessions = listSessions(db, unlabeledWhere(o)); // newest first (listSessions orders by started_at DESC)
  // Then a share of the backfill a newly published label schema asked for: unlabeled work always goes first.
  const relabel = o.all ? null : relabelWhere(o.taxonomy === undefined ? readState()?.taxonomy : o.taxonomy);
  const backfill = relabel ? listSessions(db, relabel).slice(0, BACKFILL_PER_RUN) : [];
  if (backfill.length && !o.quiet) log(`${backfill.length} session(s) labelled against an older label schema are labelled again (${BACKFILL_PER_RUN} a run)`);
  sessions = [...sessions, ...backfill];
  if (o.limit) sessions = sessions.slice(0, o.limit);
  const empty: ClassifyResult = { attempted: 0, ok: 0, failed: 0, fromStore: 0, stopped: null, quota: null, sync: null };
  if (!sessions.length) { if (!o.quiet) log("nothing to classify"); return empty; }
  if (o.contentMode === "metadata") {
    log(`content_mode is metadata: ${sessions.length} session(s) stay unlabeled until metadata-only classification ships; they still sync`);
    return { ...empty, attempted: sessions.length };
  }
  if (managed && !authSource()) throw new NotSignedInError(); // one line, not one per session
  // Local backends take the corrections as few-shot examples; the endpoint applies the org's own from its store.
  const corrections = listCorrections(db).filter((c) => c.field === "intent" || c.field === "work_relatedness").map((c) => ({
    context: `${c.project ?? "unknown project"} — ${c.label ?? "session"}`,
    intent: c.field === "intent" ? c.new_value : "(unchanged)",
    work_relatedness: c.field === "work_relatedness" ? c.new_value : "(unchanged)",
    note: c.note,
  }));
  log(managed
    ? `classifying ${sessions.length} session(s) via ${endpointUrl()} (batches of 25, ${concurrency} in flight; prompts sampled in memory, labels only come back)…`
    : `classifying ${sessions.length} session(s) with ${model} via ${backend} (${concurrency} at a time)…`);
  const t0 = Date.now();
  let ok = 0, failed = 0, fromStore = 0;
  const cdb = contentTier() === "labels" ? null : openContentDb();
  const res = await classifySessions(sessions, (s) => {
    try { return readPromptsFor(s.source, s.source_path!); } // in memory only
    catch (e) {
      // the transcript is gone from disk (the vendor's retention window); the content store, if on, still has the prompts
      const stored = cdb ? readStoredPrompts(cdb, s.session_id) : null;
      if (!stored) throw e;
      fromStore += 1;
      return stored;
    }
  }, tax, {
    model, backend, corrections, concurrency,
    onResult: (s, c) => {
      saveClassification(db, s.session_id, c);
      ok += 1;
      o.onProgress?.(ok + failed, sessions.length);
      if (!o.quiet) log(`  ✓ ${s.started_at.slice(0, 10)}  ${s.harness.padEnd(11)} ${(s.project ?? "").padEnd(16).slice(0, 16)}  ${c.intent.padEnd(16)} ${c.work_relatedness.padEnd(8)} ${fmtUsd(s.cost_usd).padStart(9)}  ${c.label}`);
    },
    onError: (s, e) => {
      failed += 1;
      o.onProgress?.(ok + failed, sessions.length);
      log(`  ✗ ${s.session_id.slice(0, 8)} ${e.message.slice(0, 160)}`);
    },
  });
  const skipped = sessions.length - ok - failed;
  log(`done: ${ok} labeled, ${failed} failed${skipped ? `, ${skipped} not attempted` : ""}${fromStore ? `, ${fromStore} read from the content store (transcript gone from disk)` : ""}, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (res.stopped) log(quotaMessage(res.stopped));
  else if (res.quota) log(`quota: ${fmtQuota(res.quota)}`);
  let sync: SyncResult | null = null;
  // Labels are stored locally first; the upload is a separate step so a sync failure never costs a label.
  if (managed && !o.noSync && ok > 0) {
    try { sync = await syncUp(db, { log }); }
    catch (e) { log(`sync skipped: ${(e as Error).message.slice(0, 200)} — run \`metermark sync\` later`); }
  }
  return { attempted: sessions.length, ok, failed, fromStore, stopped: res.stopped, quota: res.quota, sync };
}
