/**
 * The customer-facing lifecycle: `metermark setup` (sign in, first cycle, schedule), `metermark run`
 * (one quiet cycle for the scheduler, with exit codes the config reference documents), `metermark
 * schedule` (reinstall the schedule and, on macOS, the app bundle) and `metermark uninstall`. The
 * pieces they compose live in pipeline.ts, schedule.ts, bundle.ts, update.ts; what they draw lives in
 * screens.ts.
 *
 * A run costs nothing when nothing changed: import is local; if it found no new session, nothing is
 * waiting for a label, and nothing is waiting to sync, the run ends with no request at all. Only new
 * work reaches the endpoint — each unlabeled session once (the quota counts sessions, never runs) —
 * and the release manifest is checked at most once a day, idle runs included, so a release that changes what
 * the collectors derive from transcripts already on disk reaches a quiet machine too.
 *
 *   exit 0  ok                       exit 3  endpoint unreachable (the schedule retries)
 *   exit 2  not signed in            exit 4  quota reached; labeling paused, everything still synced
 *                                    exit 5  credential revoked or expired for good — sign in again
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MeResponse, Quota, TaxonomyState } from "@metermark/core/wire";
import { openDb, defaultDbPath } from "./db.ts";
import { ApiRequestError, NotSignedInError, QuotaExceededError, apiJson, me, quotaMessage } from "./api.ts";
import { readOrgTaxonomy, writeOrgTaxonomy } from "./classify/classifier.ts";
import type { Dimension } from "@metermark/core/dimensions";
import { LoginError, authSource, endpointUrl, isEnrollmentKey, login, rememberEndpoint } from "./auth.ts";
import { pickBackend } from "./classify/backends.ts";
import { COLLECTORS } from "./collectors/index.ts";
import { pendingSync, syncUp } from "./sync.ts";
import { classifyPending, countUnlabeled, importSessions, type Log } from "./pipeline.ts";
import { effectiveConfig, managedBinDir, managedSummary, binaryPath, readConfigFile, updateConfigFile, readState, writeState, dataDir, agentCommand, type EffectiveConfig, type RunState } from "./config.ts";
import { fileLogger, type Logger } from "./log.ts";
import { installSchedule, removeSchedule, scheduleUninstallSweep, type InstalledSchedule } from "./schedule.ts";
import { BUNDLE_ID, bundleBinary, bundleDir, describeSignature, installBundle, removeBundle, resolveBinary, sameFile, verifySignedBundle, type BundleResult } from "./bundle.ts";
import { selfUpdate, describeUpdate, fetchManifest, installSignedApp } from "./update.ts";
import type { FetchLike } from "./auth.ts";
import { homeDir } from "./env.ts";
import { identityRules, loadIdentityMap } from "./identity.ts";
import { VERSION } from "./version.ts";
import { uiFor, type UI } from "./ui/index.ts";
import { cycleView, donePanel, hintFor, hostOf, quotaSummary, signInScreen, sourceName, tilde, whoLabel, type CycleView } from "./screens.ts";

export const EXIT = { ok: 0, notSignedIn: 2, unreachable: 3, quota: 4, revoked: 5 } as const;

/** What `setup` labels when the server sets a monthly limit: the newest sessions of the last two weeks, and no more than this many. */
export const CAPPED_BACKFILL = { days: 14, maxSessions: 20 } as const;
/** How much of the backlog a server without a monthly limit labels per run: a year of history in a day at the default cadence, and one run stays minutes. */
export const BACKLOG_PER_RUN = 100;
export const UPDATE_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

export interface CycleResult {
  code: number;
  /** Nothing new: no import, nothing to label, nothing to sync — and no request was made. */
  idle: boolean;
  imported: number;
  labeled: number;
  synced: number;
  /** The month's quota as the endpoint last reported it (null when no classify request was made). */
  quota: Quota | null;
  error: string | null;
}

/** Map a failure to the documented exit code. */
export function exitCodeFor(e: unknown): number {
  if (e instanceof QuotaExceededError) return EXIT.quota;
  if (e instanceof NotSignedInError) return EXIT.notSignedIn;
  if (e instanceof LoginError) return EXIT.revoked;
  if (e instanceof ApiRequestError) return e.status === 401 || e.status === 403 ? EXIT.revoked : EXIT.unreachable;
  return EXIT.unreachable; // fetch failures, DNS, timeouts
}

export interface ClassifyBounds {
  /** Only sessions started at or after this ISO time. */
  since?: string;
  /** At most this many sessions this run (newest first). */
  limit?: number;
}

/** What setup labels: everything (BACKLOG_PER_RUN now, the rest over the next runs), or two weeks and twenty sessions when the server sets a monthly limit. */
export function backfillBounds(m: Pick<MeResponse, "quota">, now = Date.now()): ClassifyBounds {
  if (m.quota.limit == null) return { limit: BACKLOG_PER_RUN };
  return { since: new Date(now - CAPPED_BACKFILL.days * 86_400_000).toISOString(), limit: CAPPED_BACKFILL.maxSessions };
}

/** True once a classify or `me` response said there is no monthly limit. Never learned counts as capped. */
export function labelsUnlimited(state: RunState | null): boolean {
  return !!state?.plan_checked_at && state.quota_limit === null;
}

/** True when the limit was never learned, or a day has passed since it was. */
export function quotaCheckDue(state: RunState | null, now = Date.now()): boolean {
  const last = state?.plan_checked_at ? Date.parse(state.plan_checked_at) : NaN;
  return Number.isNaN(last) || now - last >= UPDATE_CHECK_EVERY_MS;
}

/**
 * What a scheduled run labels. With no monthly limit it works through the backlog:
 * everything with prompts on disk that was never labeled, newest first, BACKLOG_PER_RUN per run. When
 * the server sets a limit, only what started after setup (`classify_since`) is labeled, so the month's
 * labels go to new work; lifting the limit labels the whole history over the next few runs.
 */
export function runBounds(cfg: { classify_since?: string | null }, state: RunState | null): ClassifyBounds | undefined {
  if (labelsUnlimited(state)) return { limit: BACKLOG_PER_RUN };
  return cfg.classify_since ? { since: cfg.classify_since } : undefined;
}

/** Keep what the endpoint said about the limit in state.json, so the next run decides without a request. */
export function rememberQuota(quota: Pick<Quota, "limit"> | null | undefined, now = new Date()): void {
  if (!quota) return;
  const s = readState() ?? { last_run_at: now.toISOString(), last_exit: 0, idle: true, version: VERSION };
  writeState({ ...s, quota_limit: quota.limit ?? null, plan_checked_at: now.toISOString() });
}

/**
 * Remember where the org's label schema stands (it decides what a run re-labels, src/pipeline.ts), and keep
 * the cached copy a local model classifies against in step with it: fetched only when the version moved.
 */
export async function rememberTaxonomy(t: TaxonomyState | null | undefined, fetchSchema: () => Promise<{ version: number; dimensions?: Dimension[] }> = () => apiJson("/api/v1/taxonomy", { method: "GET" }, { timeoutMs: 8000 })): Promise<void> {
  if (!t) return;
  const s = readState() ?? { last_run_at: new Date().toISOString(), last_exit: 0, idle: true, version: VERSION };
  writeState({ ...s, taxonomy: t });
  const cached = readOrgTaxonomy();
  if (!t.dimensions) { if (cached?.dimensions.length) writeOrgTaxonomy({ version: t.version, dimensions: [] }); return; }
  if (cached && cached.version >= t.version) return;
  const got = await fetchSchema();
  writeOrgTaxonomy({ version: got.version, dimensions: got.dimensions ?? [] });
}

export interface CycleOptions {
  root: string;
  log: Log;
  cfg?: EffectiveConfig;
  /** Terse output (the scheduled run). */
  quiet?: boolean;
  /** Which sessions may be labeled this run. */
  bounds?: ClassifyBounds;
  /** The terminal screen to draw on (setup, run --verbose); absent under the scheduler. */
  view?: CycleView;
  /** For the screen: the window that bounded classify under a monthly limit (setup only). */
  backfillDays?: number;
}

/** The taps a cycle reads, for the import screen's column width. */
export function sessionSourceLabels(collectors?: string[]): string[] {
  return COLLECTORS.filter((c) => c.sessions && (!collectors || collectors.includes(c.id) || collectors.includes(c.harness))).map((c) => sourceName(c.id, c.label));
}

/**
 * import → (classify → sync) only when there is something to do. Never throws; the outcome carries the
 * exit code. With nothing new the function returns before any network call.
 */
export async function runCycle(o: CycleOptions): Promise<CycleResult> {
  const cfg = o.cfg ?? effectiveConfig();
  const db = openDb(defaultDbPath());
  const v = o.view;
  const out: CycleResult = { code: EXIT.ok, idle: false, imported: 0, labeled: 0, synced: 0, quota: null, error: null };
  let stage: "import" | "classify" | "sync" = "import";
  try {
    v?.importStart(sessionSourceLabels(cfg.collectors));
    const imp = await importSessions(db, {
      root: o.root, collectors: cfg.collectors, log: o.log, quiet: o.quiet, identity: identityRules(cfg, loadIdentityMap(o.root, cfg)),
      onSourceStart: v ? (c) => v.sourceStart(c) : undefined, onSource: v ? (r) => v.source(r) : undefined,
    });
    v?.importDone(imp);
    out.imported = imp.imported;
    const toLabel = cfg.content_mode === "metadata" ? 0 : countUnlabeled(db, { since: o.bounds?.since });
    const due = pendingSync(db);
    if (imp.imported === 0 && toLabel === 0 && due.sessions + due.usage_days === 0) {
      out.idle = true;
      o.log("nothing new: no sessions imported, none waiting for a label, nothing to sync — no requests made");
      v?.idle();
      return finish(out);
    }
    if (toLabel > 0) {
      stage = "classify";
      v?.classifyStart(o.bounds?.limit ? Math.min(toLabel, o.bounds.limit) : toLabel);
      const cls = await classifyPending(db, {
        root: o.root, backend: pickBackend(), log: o.log, quiet: o.quiet, noSync: true, contentMode: cfg.content_mode,
        since: o.bounds?.since, limit: o.bounds?.limit, onProgress: v ? (d, t) => v.classifyProgress(d, t) : undefined,
      });
      out.labeled = cls.ok;
      out.quota = cls.stopped?.quota ?? cls.quota;
      if (cls.stopped) { out.code = EXIT.quota; out.error = quotaMessage(cls.stopped); }
      v?.classifyDone(cls, { backfillDays: o.backfillDays, quota: out.quota });
    } else {
      v?.classifySkipped(cfg.content_mode === "metadata" ? "content_mode is metadata · sessions sync unlabeled" : "nothing new to label");
    }
    stage = "sync";
    v?.syncStart(pendingSync(db));
    const s = await syncUp(db, { log: o.log });
    v?.syncDone(s);
    out.synced = s.sessions + s.usage_days;
  } catch (e) {
    out.code = exitCodeFor(e);
    out.error = (e as Error).message.slice(0, 300);
    o.log(`cycle stopped (exit ${out.code}): ${out.error}`);
    v?.failed(stage, out.error, out.code);
  }
  return finish(out);
}

function finish(out: CycleResult): CycleResult {
  const prev = readState();
  writeState({
    last_run_at: new Date().toISOString(), last_exit: out.code, last_error: out.error, idle: out.idle,
    imported: out.imported, labeled: out.labeled, synced: out.synced, last_update_check_at: prev?.last_update_check_at ?? null,
    signed_bundle_version: prev?.signed_bundle_version ?? null, version: VERSION,
    // A classify response is the freshest word on the limit; otherwise keep what was learned before.
    quota_limit: out.quota ? (out.quota.limit ?? null) : (prev?.quota_limit ?? null),
    plan_checked_at: out.quota ? new Date().toISOString() : (prev?.plan_checked_at ?? null),
  });
  return out;
}

/** True when the manifest has not been consulted in the last day. */
export function updateCheckDue(state: RunState | null, now = Date.now()): boolean {
  const last = state?.last_update_check_at ? Date.parse(state.last_update_check_at) : NaN;
  return Number.isNaN(last) || now - last >= UPDATE_CHECK_EVERY_MS;
}

/**
 * Whether a finished run should consult the release manifest: healthy, on the stable channel, installed as a
 * binary, and not checked today. An idle run qualifies — a release can change what the collectors derive from
 * transcripts already on disk, and only the new binary can re-read them, so a machine with no new sessions
 * must take the release too.
 */
export function shouldCheckForUpdate(r: Pick<CycleResult, "code" | "idle">, cfg: Pick<EffectiveConfig, "update_channel">, installed: boolean, state: RunState | null, now = Date.now()): boolean {
  return r.code === EXIT.ok && cfg.update_channel === "stable" && installed && updateCheckDue(state, now);
}

/**
 * True until this version's bundle has been offered the release's signed build once: an install that
 * still carries an ad-hoc `Metermark.app` is swapped for the signed one on the daily update check, and
 * a version whose release has no signed bundle is not asked again (src/update.ts `heal`).
 */
export function healDue(state: RunState | null, version = VERSION): boolean {
  return state?.signed_bundle_version !== version;
}

const summarize = (r: CycleResult) => r.idle ? "nothing new, no requests" : `imported ${r.imported}, labeled ${r.labeled}, synced ${r.synced}${r.error ? ` · ${r.error}` : ""}`;

/**
 * `metermark run`: the scheduled entry point. Logs to the file, prints one plain summary line, exits with
 * the code. `--verbose` draws every step on the terminal instead (the log file is written either way).
 */
export async function cmdRun(root: string, o: { verbose?: boolean; ui?: UI } = {}): Promise<number> {
  const cfg = effectiveConfig();
  const logger: Logger = fileLogger({ level: cfg.log_level });
  const endpoint = endpointUrl();
  logger.info(`run start · metermark ${VERSION} · ${endpoint}${cfg.managed_files.length ? ` · managed: ${managedSummary(cfg).map((m) => m.key).join(", ")}` : ""}`);
  const ui = o.verbose ? (o.ui ?? uiFor()) : null;
  ui?.header(VERSION, hostOf(endpoint));
  // A fleet profile with `sync_interval_minutes: 0` stops the machine entirely (mdm.md §7); the system LaunchAgent still ticks.
  if (cfg.sync_interval_minutes <= 0 && cfg.sources.sync_interval_minutes === "managed") {
    logger.info("run end · exit 0 · paused by managed configuration (sync_interval_minutes is 0)");
    if (ui) { ui.mark("skip", "Paused by your organization", "sync_interval_minutes is 0 in the managed configuration"); ui.line(); ui.close(); }
    else console.log("metermark run · exit 0 · paused by managed configuration (sync_interval_minutes is 0)");
    return EXIT.ok;
  }
  // The monthly limit decides whether the backlog gets labeled (runBounds). Learn it once when there is a
  // backlog and it was never learned — one GET — and refresh it on the daily update check below;
  // an idle run still makes no request.
  if (!readState()?.plan_checked_at && cfg.classify_since && authSource()) {
    const db = openDb(defaultDbPath());
    const older = countUnlabeled(db) - countUnlabeled(db, { since: cfg.classify_since });
    db.close();
    if (older > 0) {
      try {
        const m = await me({ timeoutMs: 8000 });
        rememberQuota(m.quota);
        await rememberTaxonomy(m.taxonomy).catch((e: unknown) => logger.debug(`label schema not refreshed: ${(e as Error).message.slice(0, 160)}`));
        logger.info(`labels: ${m.quota.limit == null ? `no monthly limit · ${older} older sessions label ${BACKLOG_PER_RUN} per run` : `${m.quota.limit} labels a month · ${older} older sessions stay unlabeled`}`);
      } catch (e) { logger.debug(`limit check skipped: ${(e as Error).message.slice(0, 160)}`); }
    }
  }
  const r = await runCycle({
    root, log: (l) => logger.info(l), cfg, quiet: true, bounds: runBounds(cfg, readState()),
    view: ui ? cycleView(ui, { endpoint }) : undefined,
  });
  const summary = summarize(r);
  logger.info(`run end · exit ${r.code} · ${summary}`);
  if (ui) { ui.line(); ui.mark(r.code === EXIT.ok ? "ok" : r.code === EXIT.quota ? "warn" : "fail", "Run finished", `exit ${r.code} · ${summary}`); }
  else console.log(`metermark run · exit ${r.code} · ${summary} · log ${logger.path}`);
  // Self-update: at most once a day, on any healthy run. An idle run still checks, so a machine with no new
  // sessions takes a release too: a release can change what the collectors derive from transcripts already
  // on disk, and only the new binary can re-read them.
  if (shouldCheckForUpdate(r, cfg, !!binaryPath(), readState())) {
    const step = ui?.step("Update", "checking the release manifest…");
    const heal = healDue(readState()); // the same manifest fetch also offers an ad-hoc bundle the signed build, once per version
    try {
      const u = await selfUpdate({ check: false, heal });
      logger.info(`update: ${describeUpdate(u)}`);
      step?.done(describeUpdate(u));
    } catch (e) { logger.debug(`update skipped: ${(e as Error).message.slice(0, 200)}`); step?.skip(`skipped · ${(e as Error).message.slice(0, 120)}`); }
    const s = readState(); if (s) writeState({ ...s, last_update_check_at: new Date().toISOString(), ...(heal ? { signed_bundle_version: VERSION } : {}) });
    // The same daily moment refreshes the limit when no classify response did, so a change is noticed within a day of activity.
    if (authSource() && quotaCheckDue(readState())) {
      try { const m = await me({ timeoutMs: 8000 }); rememberQuota(m.quota); await rememberTaxonomy(m.taxonomy); }
      catch (e) { logger.debug(`limit check skipped: ${(e as Error).message.slice(0, 160)}`); }
    }
  }
  if (ui) { ui.line(ui.theme.s.muted(`log ${tilde(logger.path)}`)); ui.line(); ui.close(); }
  return r.code;
}

export interface SetupOptions {
  root: string;
  apiKey?: string;
  /** `--endpoint`: the server to report to; remembered in config.json. */
  endpoint?: string;
  noSchedule?: boolean;
  ui?: UI;
  /** Whether a person can paste a key (default: stdin or stdout is a terminal). */
  interactive?: boolean;
}

/**
 * Signing in needs someone at a terminal to paste a key. A pipe on both ends (CI, a provisioning
 * script, `ssh host 'curl … | sh'`) has nobody; those installs use a fleet key or do not sign in.
 */
export function interactiveTerminal(stdin: { isTTY?: boolean } = process.stdin, stdout: { isTTY?: boolean } = process.stdout): boolean {
  return Boolean(stdin.isTTY || stdout.isTTY);
}

/** The one-line explanation for a sign-in that cannot happen here. */
export const NO_TERMINAL_HINT = "From a terminal: `metermark login`, then `metermark setup`. Without one, a fleet key signs in: `metermark setup --api-key mm_enroll_…` or METERMARK_API_KEY.";

/** The schedule as this machine gets it: on macOS the app bundle first, then the LaunchAgent that points at it. */
export interface AgentSchedule extends InstalledSchedule {
  bundle: BundleResult | null;
  /** Dim lines under the schedule step. */
  notes: string[];
}

export async function installAgentSchedule(intervalMinutes: number, o: { fetch?: FetchLike; endpoint?: string } = {}): Promise<AgentSchedule> {
  let bundle: BundleResult | null = null;
  const notes: string[] = [];
  let command = agentCommand();
  const bin = binaryPath();
  if (process.platform === "darwin" && bin) {
    const binary = resolveBinary(bin);
    const dir = bundleDir();
    // The release's signed bundle, when this version has one: downloaded, verified, swapped in untouched.
    // Already running from a signed bundle → nothing to fetch. No signed build, offline, or a bad
    // archive → the ad-hoc bundle around the running binary, as before.
    const keep = sameFile(binary, bundleBinary(dir)) && verifySignedBundle(dir).ok;
    let why: string | null = null;
    if (!keep && VERSION !== "dev") {
      try {
        const manifest = await fetchManifest(o.endpoint, o.fetch, 8000, VERSION);
        const signed = manifest.version === VERSION ? manifest.assets["darwin-app"] : undefined;
        if (signed) bundle = await installSignedApp(signed, VERSION, { fetch: o.fetch });
        else why = `release ${VERSION} has no signed bundle`;
      } catch (e) { why = (e as Error).message.slice(0, 120); }
    }
    if (!bundle) bundle = installBundle({ binary, version: VERSION });
    command = [bundle.binary, "run"];
    notes.push(`${tilde(bundle.dir)} · ${describeSignature(bundle.signature)} · Login Items shows "Metermark"`);
    if (why && bundle.signature.kind !== "developer-id") notes.push(`signed build not used: ${why}`);
    notes.push(...bundle.warnings);
  }
  const inst = installSchedule(intervalMinutes, command, { bundleId: bundle ? BUNDLE_ID : undefined });
  return { ...inst, bundle, notes };
}

/**
 * `metermark setup`: sign in unless already signed in, run the first cycle in the foreground, install the
 * schedule, say where the data went. Idempotent — running it again refreshes the schedule and re-syncs.
 */
export async function cmdSetup(o: SetupOptions): Promise<number> {
  const ui = o.ui ?? uiFor();
  const t = ui.theme;
  const endpoint = rememberEndpoint(o.endpoint);
  const dashboard = `${endpoint}/dashboard`;
  const startedAt = new Date().toISOString();
  const logger = fileLogger({ level: effectiveConfig().log_level }); // setup writes the same log the scheduler does
  const log: Log = (l) => logger.info(l);
  logger.info(`setup start · metermark ${VERSION} · ${endpoint}`);
  const leave = (code: number) => { logger.info(`setup end · exit ${code}`); ui.line(); ui.close(); return code; };
  ui.header(VERSION, hostOf(endpoint));

  // 1. credentials, and the limit that decides how much history to label
  ui.section("Sign in");
  const managedKey = effectiveConfig().sources.enrollment_key === "managed";
  if (o.apiKey && managedKey) ui.mark("warn", "Enrollment key is managed by your organization", "--api-key ignored · the managed configuration wins");
  else if (o.apiKey) {
    updateConfigFile({ enrollment_key: o.apiKey });
    ui.mark("ok", `${isEnrollmentKey(o.apiKey) ? "Enrollment" : "API"} key saved`, `${tilde(join(dataDir(), "config.json"))} · mode 0600`);
  } else if (managedKey) ui.mark("ok", "Enrollment key", "from the managed configuration · no sign-in needed");
  // One human, one row: the account this machine signs in as is the person every tool's sessions belong to
  // (src/identity.ts). A key is a machine or org credential and names nobody.
  const rememberAccount = (a: MeResponse) => {
    const email = a.user?.email;
    if (email && authSource()?.kind === "login" && readConfigFile().user_email !== email) updateConfigFile({ user_email: email });
  };
  let account: MeResponse | null = null;
  if (authSource()) {
    const check = ui.step("Checking your sign-in", hostOf(endpoint));
    try {
      account = await me({ timeoutMs: 8000 });
      rememberAccount(account);
      check.setLabel(`Signed in as ${whoLabel(account)}`);
      check.done(`${account.org.kind === "personal" ? "" : `${account.org.name} ${t.sym.dot} `}${quotaSummary(account.quota)}`);
    } catch (e) {
      if (e instanceof ApiRequestError && (e.status === 401 || e.status === 403)) check.warn("stored credentials were rejected · signing in again");
      else { check.fail((e as Error).message.slice(0, 200)); ui.line(hintFor(EXIT.unreachable, endpoint)); return leave(EXIT.unreachable); }
    }
  }
  if (!account) {
    if (o.apiKey || managedKey) { ui.mark("fail", "Key rejected", "check it in Settings → Machines (enrollment keys) or Settings → API keys"); return leave(EXIT.revoked); }
    if (!(o.interactive ?? interactiveTerminal())) {
      ui.mark("fail", "Not signed in", "pasting a key needs a terminal, and there is none here");
      ui.line(NO_TERMINAL_HINT);
      return leave(EXIT.notSignedIn);
    }
    const screen = signInScreen(ui);
    try {
      account = (await login({ endpoint, onPrompt: screen.onPrompt, onChecking: screen.onChecking })).me;
      rememberAccount(account);
      screen.done(account);
    } catch (e) {
      screen.fail((e as Error).message.slice(0, 200));
      if (!(e instanceof LoginError)) ui.line(hintFor(EXIT.unreachable, endpoint));
      return leave(e instanceof LoginError ? EXIT.revoked : EXIT.unreachable);
    }
  }

  // 2. first cycle, visible, bounded by the limit
  const cfg = effectiveConfig();
  const prior = cfg.classify_since; // a re-run keeps labeling only what started after the first setup (or the backlog, without a limit)
  const bounds = prior ? (account.quota.limit == null ? { limit: BACKLOG_PER_RUN } : { since: prior }) : backfillBounds(account);
  const r = await runCycle({ root: o.root, log, cfg, quiet: true, bounds, view: cycleView(ui, { endpoint }), backfillDays: !prior && bounds.since ? CAPPED_BACKFILL.days : undefined });
  if (r.code === EXIT.notSignedIn || r.code === EXIT.revoked) return leave(r.code);
  if (!prior) updateConfigFile({ classify_since: startedAt });
  rememberQuota(account.quota);
  const backlogDb = openDb(defaultDbPath());
  const backlog = countUnlabeled(backlogDb);
  backlogDb.close();

  // 3. schedule
  ui.section("Schedule");
  let cadence: string | null = null;
  if (o.noSchedule) ui.mark("skip", "Schedule", "--no-schedule · run `metermark run` yourself");
  else if (cfg.sync_interval_minutes <= 0) ui.mark("skip", "Schedule", "disabled · sync_interval_minutes is 0");
  else {
    const step = ui.step("Schedule", "installing…");
    try {
      const inst = await installAgentSchedule(cfg.sync_interval_minutes);
      for (const n of inst.notes) step.note(n);
      step.setLabel(`every ${inst.intervalMinutes} minutes`);
      step.done(inst.via);
      cadence = `every ${inst.intervalMinutes} minutes`;
      logger.info(`schedule: ${inst.note}`);
    } catch (e) {
      step.fail((e as Error).message.slice(0, 300));
      ui.line("`metermark run` still works by hand; `metermark schedule` retries the install.");
      logger.error(`schedule: ${(e as Error).message}`);
    }
  }

  // 4. what happened, and where it went
  donePanel(ui, {
    dashboard, imported: r.imported, labeled: r.labeled, synced: r.synced, quota: r.quota ?? account.quota,
    backfillDays: !prior && bounds.since ? CAPPED_BACKFILL.days : undefined, quotaHit: r.code === EXIT.quota, cadence,
    backlog: backlog > 0 ? { count: backlog, perRun: account.quota.limit == null ? BACKLOG_PER_RUN : 0 } : undefined,
  });
  return leave(r.code === EXIT.quota || r.code === EXIT.unreachable ? EXIT.ok : r.code);
}

/** `metermark schedule`: (re)install the background schedule — and on macOS the app bundle — without touching anything else. */
export async function cmdSchedule(ui: UI = uiFor()): Promise<number> {
  const cfg = effectiveConfig();
  ui.header(VERSION);
  ui.section("Schedule");
  if (cfg.sync_interval_minutes <= 0) { ui.mark("skip", "Schedule", "disabled · sync_interval_minutes is 0"); ui.line(); ui.close(); return 0; }
  const step = ui.step("Schedule", "installing…");
  try {
    const inst = await installAgentSchedule(cfg.sync_interval_minutes);
    for (const n of inst.notes) step.note(n);
    step.setLabel(`every ${inst.intervalMinutes} minutes`);
    step.done(inst.via);
  } catch (e) {
    step.fail((e as Error).message.slice(0, 300));
    ui.line("`metermark run` still works by hand.");
    ui.line(); ui.close();
    return 1;
  }
  ui.line(); ui.close();
  return 0;
}

/**
 * Delete the data directory. macOS and Linux let a running program delete its own file; Windows locks
 * a running .exe, so there everything else goes now and a detached `cmd` removes the directory once
 * this process has exited. Returns how the binary went.
 */
export function removeDataDir(dir: string, runningBinary: string | null, platform: NodeJS.Platform = process.platform): "now" | "later" {
  if (platform !== "win32" || !runningBinary || !runningBinary.startsWith(dir)) {
    rmSync(dir, { recursive: true, force: true });
    return "now";
  }
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (runningBinary.startsWith(p)) continue; // bin\ holds the running .exe
    rmSync(p, { recursive: true, force: true });
  }
  // Wait for this process to exit, then remove what is left (the bin directory with the .exe). A child
  // process cannot do it: the runtime keeps its children in a job that closes when it exits, so they die
  // with it (verified in CI). Task Scheduler's service is not in that job — a one-shot task runs the
  // sweeper (src/schedule.ts), the same way the agent's own schedule runs.
  try { scheduleUninstallSweep(dir); } catch { /* the directory stays; the docs say how to remove it by hand */ }
  return "later";
}

/** `metermark uninstall`: schedule, app bundle, credentials, store, logs, and the binary if the installer put it in ~/.metermark/bin. */
export function cmdUninstall(ui: UI = uiFor()): void {
  ui.header(VERSION);
  ui.section("Uninstall");
  const schedule = removeSchedule();
  ui.mark(schedule.length ? "ok" : "skip", "Schedule", schedule.length ? schedule.map((l) => tilde(l.replace(/^removed /, ""))).join(", ") : "none installed");
  if (process.platform === "darwin") {
    const gone = removeBundle();
    ui.mark(gone.length ? "ok" : "skip", "Metermark.app", gone.length ? `removed ${tilde(bundleDir())}` : "not installed");
  }
  const bin = binaryPath();
  const managed = !!bin && (dirname(bin) === managedBinDir() || resolveBinary(bin).startsWith(bundleDir()));
  const dir = homeDir();
  if (existsSync(dir)) {
    const how = removeDataDir(dir, managed ? bin : null);
    ui.mark("ok", "Data", `${how === "later" ? "removing" : "removed"} ${tilde(dir)} · credentials, the ledger, config, the binary${how === "later" ? " (the running program is deleted once it exits)" : ""}`);
  } else ui.mark("skip", "Data", `${tilde(dir)} was already gone`);
  if (bin && !managed) ui.mark("skip", "Binary", `left ${tilde(bin)} in place (not installed by the Metermark installer)`);
  ui.line();
  ui.line("Metermark is uninstalled. Data already synced stays in your organization until an admin deletes it.");
  ui.line();
  ui.close();
}
