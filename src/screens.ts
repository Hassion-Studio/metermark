/**
 * The screens the customer-facing commands draw: the setup flow (sign in → import → classify → sync →
 * schedule → done), the status panel, and help. Every function takes a `UI` and plain data — nothing
 * here reads the store or the network — so tests render them against a string sink, and `run` under
 * the scheduler renders the same events as one plain line each.
 *
 * Nothing on these screens is ever prompt content: counts, identities, paths, durations.
 */
import { homedir } from "node:os";
import type { MeResponse, Quota } from "@metermark/core/wire";
import type { SourceRow, ClassifyResult, ImportResult } from "./pipeline.ts";
import type { SyncResult } from "./sync.ts";
import type { ScheduleStatus } from "./schedule.ts";
import type { RunState } from "./config.ts";
import type { UpdateOutcome } from "./update.ts";
import { describeSignature, type BundleSignature } from "./bundle.ts";
import { describeIdentitySource, type IdentitySource } from "./identity.ts";
import { fmtDay, fmtInt, fmtRelative, keyValues, padEnd, quotaLine, table, box, visibleWidth, type Progress, type Step, type UI } from "./ui/index.ts";

export const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url; } };

const SOURCE_NAMES: Record<string, string> = { "claude-code-local": "Claude Code", "codex-local": "Codex", "cursor-local": "Cursor", "cursor-cli-local": "Cursor CLI" };
/** The short name a tool gets on a screen: "Claude Code", not "Claude Code · local history". */
export const sourceName = (id: string, label: string): string => SOURCE_NAMES[id] ?? label.split(" · ")[0];
const plural = (n: number, one: string, many = `${one}s`) => `${fmtInt(n)} ${n === 1 ? one : many}`;

/** Who the endpoint says is calling: a person, a machine on an enrollment key, or an API key. */
export function whoLabel(m: MeResponse): string {
  if (m.key?.scope === "ingest") return `machine (enrollment key ${m.key.name})`;
  if (m.user) return m.user.email;
  return m.key ? `API key ${m.key.name}` : "service account";
}

/** `dana@example.com · Acme` (the org is left out when it is the personal one). */
export function accountSummary(m: MeResponse): string {
  const org = m.org.kind === "personal" ? null : m.org.name;
  return [whoLabel(m), org].filter(Boolean).join(" · ");
}

/** `20/50 labels used this month` / `unlimited labels`. */
export function quotaSummary(q: Quota): string {
  return q.limit == null ? "unlimited labels" : `${fmtInt(q.used)}/${fmtInt(q.limit)} labels used this month`;
}

/** `30 labels left this month`, or null when the server sets no limit. */
export function labelsLeft(q: Quota): string | null {
  if (q.limit == null) return null;
  return `${fmtInt(Math.max(0, q.limit - q.used))} labels left this month`;
}

/** One actionable line for a cycle's exit code. */
export function hintFor(code: number, endpoint: string): string {
  switch (code) {
    case 2: return "Run `metermark login`, then `metermark setup` again.";
    case 5: return "The server no longer accepts this key. Create another in Settings and run `metermark login`.";
    case 4: return "Labeling pauses until the monthly limit resets; everything still syncs unlabeled.";
    default: return `Could not reach ${hostOf(endpoint)}. Check the connection and run \`metermark run\`; the schedule retries on its own.`;
  }
}

// ---------- sign in ----------

export interface SignInScreen {
  onPrompt(info: { url: string; opened: boolean }): void;
  onChecking(): void;
  /** Settle the line as "Signed in as …". */
  done(m: MeResponse): void;
  fail(message: string): void;
}

export function signInScreen(ui: UI): SignInScreen {
  const t = ui.theme;
  let checking: Step | null = null;
  return {
    onPrompt: ({ url, opened }) => {
      ui.line(`Create an API key in Settings${opened ? ", which is opening in your browser" : ""}:`);
      ui.line(t.s.link(url));
      ui.line();
      ui.line(`Paste it here and press Enter. ${t.s.muted("Nothing is shown as you paste.")}`);
    },
    onChecking: () => { checking = ui.step("Checking the key", "…"); },
    done: (m) => {
      const detail = quotaSummary(m.quota);
      if (checking) { checking.setLabel(`Signed in as ${whoLabel(m)}`); checking.done(detail); checking = null; }
      else ui.mark("ok", `Signed in as ${whoLabel(m)}`, detail);
    },
    fail: (message) => {
      if (checking) { checking.setLabel("Sign in"); checking.fail(message); checking = null; }
      else ui.mark("fail", "Sign in", message);
    },
  };
}

// ---------- the cycle: import → classify → sync ----------

export interface CycleView {
  importStart(labels: string[]): void;
  sourceStart(c: { id: string; label: string }): void;
  source(row: SourceRow): void;
  importDone(r: ImportResult): void;
  classifyStart(total: number): void;
  classifyProgress(done: number, total: number): void;
  classifyDone(r: ClassifyResult, o: { backfillDays?: number; quota: Quota | null }): void;
  classifySkipped(reason: string): void;
  syncStart(due: { sessions: number; usage_days: number }): void;
  syncDone(r: SyncResult): void;
  idle(): void;
  failed(stage: "import" | "classify" | "sync", message: string, code: number): void;
}

export function cycleView(ui: UI, o: { endpoint: string }): CycleView {
  const t = ui.theme;
  const dot = ` ${t.sym.dot} `;
  const host = hostOf(o.endpoint);
  let width = 0;
  let step: Step | null = null;
  let progress: Progress | null = null;
  const absent: string[] = [];
  return {
    importStart: (labels) => { ui.section("Import"); width = Math.max(0, ...labels.map((l) => visibleWidth(l))); absent.length = 0; },
    sourceStart: (c) => { step = ui.step(padEnd(sourceName(c.id, c.label), width), "reading…"); },
    source: (row) => {
      if (!row.present) { absent.push(sourceName(row.id, row.label)); return; }
      const s = step ?? ui.step(padEnd(sourceName(row.id, row.label), width));
      step = null;
      if (row.error) { s.fail(row.error); return; }
      s.done([plural(row.sessions || row.parsed, "session"), row.imported ? `${fmtInt(row.imported)} new` : "nothing new", row.identities.join(", ") || "unknown identity"].join(dot));
    },
    importDone: (r) => {
      if (absent.length) ui.mark("skip", absent.join(", "), "not on this machine");
      if (r.reattributed) ui.mark("ok", "Identity", `${plural(r.reattributed, "session")} moved from a tool login onto your account`);
    },
    classifyStart: (total) => { ui.section("Classify"); progress = ui.progress("Classify", total); },
    classifyProgress: (done) => { progress?.tick(done); },
    classifyDone: (r, x) => {
      const p = progress; progress = null;
      const q = r.stopped?.quota ?? r.quota ?? x.quota;
      const parts = [`${plural(r.ok, "session")} labeled`];
      if (x.backfillDays) parts.push(`newest ${x.backfillDays} days`);
      if (r.failed) parts.push(`${fmtInt(r.failed)} failed`);
      if (r.stopped) {
        parts.push(`monthly limit reached ${fmtInt(r.stopped.quota.used)}/${fmtInt(r.stopped.quota.limit ?? r.stopped.quota.used)}`, `resets ${fmtDay(r.stopped.quota.resets_at)}`);
        p?.warn(parts.join(dot));
        ui.line(t.s.muted(hintFor(4, o.endpoint)));
        return;
      }
      const left = q ? labelsLeft(q) : null;
      if (left) parts.push(left);
      p?.done(parts.join(dot));
    },
    classifySkipped: (reason) => { ui.section("Classify"); ui.mark("skip", "Classify", reason); },
    syncStart: (due) => { ui.section("Sync"); step = ui.step("Sync", `${plural(due.sessions + due.usage_days, "row")} ${t.sym.arrow} ${host}`); },
    syncDone: (r) => {
      const s = step; step = null;
      if (!r.pages) { s?.done(`nothing changed${dot}${host}`); return; }
      const what = `${plural(r.sessions, "session")}${r.usage_days ? ` + ${plural(r.usage_days, "usage day")}` : ""}`;
      s?.done(`${what} ${t.sym.arrow} ${host}`);
    },
    idle: () => {
      ui.section("Classify"); ui.mark("skip", "Classify", "nothing new to label");
      ui.section("Sync"); ui.mark("skip", "Sync", `nothing waiting${dot}no requests made`);
    },
    failed: (stage, message, code) => {
      if (progress) { progress.fail(message); progress = null; }
      else if (step) { step.fail(message); step = null; }
      else ui.mark("fail", stage.charAt(0).toUpperCase() + stage.slice(1), message);
      ui.line(hintFor(code, o.endpoint));
    },
  };
}

// ---------- schedule + done ----------

export interface DoneData {
  dashboard: string;
  imported: number;
  labeled: number;
  synced: number;
  quota: Quota | null;
  backfillDays?: number;
  quotaHit: boolean;
  /** "every 15 minutes", or null when the schedule was skipped. */
  cadence: string | null;
  /** Sessions with prompts on disk that are still unlabeled; perRun 0 means the server's monthly limit keeps them unlabeled. */
  backlog?: { count: number; perRun: number };
}

/** `285 older sessions still to label · 100 per run` or, under a monthly limit, that they stay unlabeled. */
export function backlogLine(b: { count: number; perRun: number }, dot: string): string {
  const n = `${plural(b.count, "older session")}`;
  return b.perRun > 0 ? `${n} still to label${dot}${b.perRun} per run, newest first` : `${n} stay unlabeled${dot}the monthly limit goes to new work`;
}

export function donePanel(ui: UI, d: DoneData): void {
  const t = ui.theme;
  const dot = ` ${t.sym.dot} `;
  const left = d.quota ? labelsLeft(d.quota) : null;
  const labeled = d.labeled
    ? `${plural(d.labeled, "session")} labeled${d.backfillDays ? ` from the last ${d.backfillDays} days` : ""}${left ? dot + left : ""}`
    : `Nothing new to label${left ? dot + left : ""}`;
  const lines = [
    `${t.s.bold("Your dashboard")}  ${t.s.link(d.dashboard)}`,
    "",
    labeled,
    ...(d.backlog ? [backlogLine(d.backlog, dot)] : []),
    `${plural(d.imported, "session")} imported${dot}${plural(d.synced, "row")} synced${d.quotaHit ? `${dot}the rest syncs unlabeled` : ""}`,
    d.cadence ? `From now on new sessions are labeled as they happen, ${d.cadence}.` : "Run `metermark run` to sync again; nothing is scheduled.",
    "",
    ...keyValues(t, [
      ["metermark status", "what the agent has and when it last synced"],
      ["metermark pause", "stop the background schedule (resume restarts it)"],
      ["metermark uninstall", "remove the schedule, the app and ~/.metermark"],
    ], { indent: "" }),
  ];
  ui.line();
  ui.lines(box(t, lines, { title: "Done", tone: "ok", width: Math.min(ui.caps.columns, 84) }));
}

// ---------- status ----------

export interface StatusSource { label: string; sessions: number; labeled: number; identity: string; lastSeen: string | null }

export interface StatusData {
  version: string;
  /** The installed binary (null from source). */
  binary: string | null;
  endpoint: string;
  account:
    | { kind: "signed-out" }
    | { kind: "offline"; who: string; error: string }
    | { kind: "ok"; me: MeResponse; via: string };
  /** Who the sessions belong to and which tool logins fold into that person (src/identity.ts). */
  identity: { email: string | null; source: IdentitySource; aliases: { alias: string; tools: string[] }[] };
  /** Values a fleet profile set (empty when nothing is managed), and the files they came from. */
  managed: { values: { key: string; value: string }[]; files: string[] };
  schedule: ScheduleStatus;
  state: RunState | null;
  sources: StatusSource[];
  store: { sessions: number; cost: number; first: string | null; lastSync: string | null; pending: number };
  update: UpdateOutcome | { status: "unknown"; error: string } | null;
  /** macOS: the installed app bundle and what signs it (null elsewhere or before setup). */
  bundle?: { dir: string; signature: BundleSignature } | null;
  /** Unlabeled sessions with prompts on disk, and how many a run labels (0 under a monthly limit). */
  backlog?: { count: number; perRun: number };
  now?: number;
}

/** `/Users/me/.metermark/bin/metermark` → `~/.metermark/bin/metermark`. */
export function tilde(p: string): string {
  const home = process.env.HOME || homedir(); // Windows has USERPROFILE, not HOME
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

export function statusScreen(ui: UI, d: StatusData): void {
  const t = ui.theme;
  const dot = ` ${t.sym.dot} `;
  const now = d.now ?? Date.now();
  ui.header(d.version, d.binary ? tilde(d.binary) : "from source");

  ui.section("Account");
  if (d.account.kind === "signed-out") {
    ui.mark("skip", "Not signed in", "`metermark login` (or set METERMARK_API_KEY)");
  } else if (d.account.kind === "offline") {
    ui.mark("warn", d.account.who, `offline${dot}${d.account.error}`);
  } else {
    const m = d.account.me;
    ui.line(`${t.s.bold(whoLabel(m))}${m.org.kind === "personal" ? "" : dot + m.org.name}${dot}${t.s.muted(`via ${d.account.via}`)}`);
    ui.line(quotaLine(t, m.quota.used, m.quota.limit, fmtDay(m.quota.resets_at)));
  }
  ui.line(t.s.muted(hostOf(d.endpoint)));
  const id = d.identity;
  if (id.email) {
    const aliases = id.aliases.map((a) => `${a.alias} (${a.tools.join(", ")})`).join(", ");
    ui.line(`${t.s.muted("Sessions belong to")} ${t.s.bold(id.email)}${dot}${t.s.muted(describeIdentitySource(id.source))}`);
    if (aliases) ui.line(t.s.muted(`  also this person: ${aliases}`));
  } else if (d.sources.length) {
    ui.line(t.s.muted(`Sessions keep each tool's own login (${describeIdentitySource(id.source)}) ${t.sym.dot} \`metermark login\` folds them into one account`));
  }

  if (d.managed.values.length) {
    ui.section("Configuration");
    ui.mark("ok", "Managed by your organization", d.managed.values.map((v) => v.key).join(", "));
    ui.lines(keyValues(t, d.managed.values.map((v) => [`  ${v.key}`, v.value] as [string, string])));
    for (const f of d.managed.files) ui.line(t.s.muted(`  ${f}`));
    ui.line(t.s.muted("  these values cannot be changed by METERMARK_* variables or config.json"));
  }

  ui.section("Schedule");
  const s = d.schedule;
  const every = s.intervalMinutes ? `every ${s.intervalMinutes} minutes` : "interval unknown";
  if (s.platform === "unsupported") ui.mark("skip", "No schedule on this platform", "`metermark run` from your own scheduler");
  else if (!s.installed) ui.mark("skip", "Not installed", "`metermark setup` installs it");
  else if (s.paused) ui.mark("warn", "Paused", `${every}${dot}\`metermark resume\` restarts it${s.via ? dot + s.via : ""}`);
  else if (!s.active) ui.mark("warn", "Installed but not loaded", `${every}${dot}\`metermark resume\` loads it${s.via ? dot + s.via : ""}`);
  else ui.mark("ok", "Active", `${every}${dot}${s.via ?? ""}`);
  const st = d.state;
  if (st) {
    const what = st.idle ? "nothing new, no requests" : `exit ${st.last_exit}${dot}imported ${fmtInt(st.imported ?? 0)}, labeled ${fmtInt(st.labeled ?? 0)}, synced ${fmtInt(st.synced ?? 0)}${st.last_error ? dot + st.last_error : ""}`;
    const next = s.nextRunAt && s.active && !s.paused ? `next run ${fmtRelative(s.nextRunAt, now)}${dot}` : "";
    ui.line(t.s.muted(`  ${next}last run ${fmtRelative(st.last_run_at, now)}${dot}${what}`));
  }
  if (d.backlog && d.backlog.count > 0) ui.line(t.s.muted(`  ${backlogLine(d.backlog, dot)}`));
  if (d.bundle) {
    const sig = d.bundle.signature;
    const how = sig.kind === "developer-id" ? describeSignature(sig) : `${describeSignature(sig)}${dot}the release's signed build replaces it on the next daily check`;
    ui.line(t.s.muted(`  ${tilde(d.bundle.dir)}${dot}${how}`));
  }

  ui.section("Sources");
  if (d.sources.length) {
    ui.lines(table(t, [
      { key: "tool", title: "Tool", flex: true, min: 8 },
      { key: "sessions", title: "Sessions", align: "right" },
      { key: "labeled", title: "Labeled", align: "right" },
      { key: "identity", title: "Identity", flex: true, min: 10 },
      { key: "seen", title: "Last seen" },
    ], d.sources.map((r) => ({
      tool: r.label, sessions: fmtInt(r.sessions), labeled: fmtInt(r.labeled), identity: r.identity, seen: r.lastSeen ? fmtRelative(r.lastSeen, now) : "—",
    }))));
  } else {
    ui.mark("skip", "No sessions yet", "`metermark run` reads Claude Code, Codex and Cursor history");
  }
  const spend = d.store.cost > 0 ? `${dot}$${d.store.cost.toLocaleString("en-US", { maximumFractionDigits: 0 })} API-equivalent` : "";
  const since = d.store.first ? `${dot}since ${fmtDay(d.store.first)}` : "";
  const pending = d.store.pending ? `${dot}${plural(d.store.pending, "row")} waiting` : "";
  ui.line(t.s.muted(`${plural(d.store.sessions, "session")}${spend}${since}${dot}last sync ${fmtRelative(d.store.lastSync, now)}${pending}`));

  ui.section("Version");
  const u = d.update;
  if (!u) ui.mark("skip", d.version, "update check skipped");
  else if (u.status === "up-to-date") ui.mark("ok", `${u.current} is the latest release`);
  else if (u.status === "available") ui.mark("warn", `${u.latest} is available`, `you have ${u.current}${dot}\`metermark update\``);
  else if (u.status === "not-compiled") ui.mark("skip", `running from source (${u.current})`);
  else if (u.status === "managed") ui.mark("skip", d.version, "updates are managed by your organization");
  else if (u.status === "unsupported") ui.mark("skip", d.version, `no release build for ${u.platform}`);
  else if (u.status === "updated") ui.mark("ok", `updated ${u.from} ${t.sym.arrow} ${u.to}`);
  else ui.mark("skip", d.version, `could not check for updates${dot}${u.error}`);
  ui.line();
}

// ---------- help ----------

export function helpScreen(ui: UI, version: string): void {
  const t = ui.theme;
  ui.header(version, "Know what your AI spend buys.");
  const group = (title: string, rows: [string, string][]) => { ui.section(title); ui.lines(keyValues(t, rows.map(([k, v]) => [t.s.bold(k), v] as [string, string]))); };
  group("Everyday", [
    ["metermark status", "the account, the schedule, what each tool contributed, whether an update is out"],
    ["metermark run", `one cycle now: import ${t.sym.arrow} classify ${t.sym.arrow} sync ${t.s.muted("(--verbose shows each step; the schedule calls this)")}`],
    ["metermark update", `fetch the latest release and replace this binary ${t.s.muted("(--check only reports)")}`],
  ]);
  group("Setup", [
    ["metermark setup", `sign in, first import ${t.sym.arrow} classify ${t.sym.arrow} sync, install the schedule ${t.s.muted("(--endpoint URL · --api-key KEY · --no-schedule)")}`],
    ["metermark login", `connect with an API key from your server's Settings ${t.s.muted("(--endpoint URL) · logout · whoami")}`],
    ["metermark pause", `stop the background schedule ${t.s.muted("· resume · schedule (reinstall it) · uninstall")}`],
  ]);
  group("Advanced", [
    ["metermark import", `every local tap ${t.sym.arrow} the ledger ${t.s.muted("(--only <tool> · --force · --reattribute · --db PATH)")}`],
    ["metermark classify", `label unlabeled sessions via the endpoint, then sync ${t.s.muted("(--all · --only · --limit N · --no-sync)")}`],
    ["metermark sync", `upload changed rows ${t.s.muted("(--dry-run · --full)")}`],
    ["metermark coverage", "what each tap can see on this machine and org"],
    ["metermark thinking", `delivered thinking per model × effort ${t.s.muted("(--from · --to · --model · --effort · --json)")}`],
    ["metermark poll", `vendor admin APIs ${t.sym.arrow} org usage_days ${t.s.muted("(--only · --from · --to · --fixture)")}`],
    ["metermark playbook", `the benchmark differential as practices ${t.s.muted("(--from · --to · --team · --dry-run)")}`],
    ["metermark distill", `--intent <intent> ${t.s.muted("[--limit N] [--apply <repo>] [--target claude|agents|cursor] [--dry-run]")}`],
    ["metermark serve", `JSON API + OTLP receiver, no UI ${t.s.muted("(--port 4820 · --otel-port 4318)")}`],
    ["metermark env", `the OTLP environment snippet ${t.s.muted("(--with-prompts · --otel-port)")}`],
  ]);
  group("Environment", [
    ["METERMARK_ENDPOINT", `your Metermark server ${t.s.muted("(default http://localhost:3000; setup remembers it)")}`],
    ["METERMARK_API_KEY", `an API key or enrollment key (mm_enroll_…) instead of a login ${t.s.muted("(fleets: managed configuration)")}`],
    ["METERMARK_UPDATE_CHANNEL", `managed ${t.sym.arrow} no self-update`],
    ["--plain / NO_COLOR", `no colour, no animation ${t.s.muted("(also under a pipe or TERM=dumb)")}`],
  ]);
  ui.line();
  ui.line(t.s.muted(`Logs: ~/Library/Logs/Metermark/agent.log (macOS) · ~/.metermark/logs/agent.log (Linux) · docs at <your server>/docs`));
  ui.line();
}
