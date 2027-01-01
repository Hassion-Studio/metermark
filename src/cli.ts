#!/usr/bin/env bun
/**
 * metermark — the Metermark agent. Know what your AI spend buys.
 *
 *   metermark setup      sign in, import, classify, sync, and install the background schedule
 *   metermark run        one quiet cycle (import → classify → sync); what the schedule calls (--verbose draws it)
 *   metermark status     the account, the schedule, what each tool contributed, whether an update is out
 *   metermark import     read every local tap (Claude Code, Codex, Cursor) → session records
 *   metermark classify   label unclassified sessions via Metermark's endpoint (content discarded), then sync
 *   metermark sync       upload label rows + usage_days changed since the last sync
 *   metermark update     fetch the latest release · pause · resume · schedule · uninstall
 *   metermark login      connect with an API key from your server · logout · whoami
 *   metermark poll       vendor admin APIs (Cursor Admin, Claude Code Analytics) → org usage_days
 *   metermark coverage   what each tap can see on this machine and org
 *   metermark thinking   delivered thinking per model × effort: per invocation, per turn, zero share, drift
 *   metermark serve      JSON API (incl. NL query) + OTLP receiver — headless; the dashboard UI lives in site/
 *
 * The compiled binary reads no repository files: taxonomy, mapping and identity fall back to their
 * built-in defaults when `config/` is absent. Output degrades to plain lines under a pipe, `--plain`,
 * NO_COLOR or TERM=dumb (src/ui).
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, defaultDbPath, setMeta, getMeta, listAliases } from "./db.ts";
import type { Mapping } from "./collectors/types.ts";
import { COLLECTORS } from "./collectors/index.ts";
import { isInternal, pickBackend, pickLocalBackend, DEFAULT_CLASSIFIER_MODEL, type Backend } from "./classify/backends.ts";
import { ApiRequestError, NotSignedInError, me } from "./api.ts";
import { LoginError, authSource, credentialsPath, describeAuthSource, endpointUrl, login, logout, rememberEndpoint } from "./auth.ts";
import { syncUp } from "./sync.ts";
import { envSnippet } from "./collectors/claude-otel.ts";
import { startServer, thinking } from "./server/server.ts";
import { identityRules, loadIdentity, loadIdentityMap, resolveIdentity } from "./identity.ts";
import { writePlaybook } from "./playbook.ts";
import { distill, applyToRepo, type Target } from "./distill.ts";
import { POLLERS } from "./pollers/index.ts";
import { classifyPending, countUnlabeled, fmtUsd, importSessions, loadMapping as loadMappingFrom } from "./pipeline.ts";
import { BACKLOG_PER_RUN, EXIT, NO_TERMINAL_HINT, cmdRun, labelsUnlimited, cmdSchedule, cmdSetup, cmdUninstall, interactiveTerminal } from "./agent.ts";
import { bundleDir, bundleSignature, installedBundleBinary } from "./bundle.ts";
import { pauseSchedule, resumeSchedule, scheduleStatus } from "./schedule.ts";
import { selfUpdate, type UpdateOutcome } from "./update.ts";
import { binaryPath, effectiveConfig, isCompiled, managedSummary, readState, updateConfigFile } from "./config.ts";
import { VERSION } from "./version.ts";
import { uiFor } from "./ui/index.ts";
import { helpScreen, hostOf, quotaSummary, signInScreen, sourceName, statusScreen, tilde, whoLabel, type StatusData } from "./screens.ts";

/** The checkout root when running from source; inside a compiled binary this points nowhere useful and every lookup falls back. */
export const ROOT = isCompiled() ? process.cwd() : dirname(dirname(fileURLToPath(import.meta.url)));

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return def;
}
const flag = (name: string) => process.argv.includes(name);

export function loadMapping(): Mapping | null {
  return loadMappingFrom(ROOT);
}

async function cmdImport() {
  const db = openDb(arg("--db", defaultDbPath()));
  await importSessions(db, { root: ROOT, force: flag("--force"), reattribute: flag("--reattribute"), only: arg("--only"), collectors: effectiveConfig().collectors });
  console.log(`db: ${arg("--db", defaultDbPath())}`);
}

/** `--backend` is honoured only for our eval work (METERMARK_INTERNAL=1); the shipped agent classifies through the endpoint. */
function classifyBackend(): Backend {
  const forced = arg("--backend");
  if (!forced) return pickBackend();
  if (isInternal() && (forced === "cli" || forced === "api" || forced === "managed")) return forced;
  console.log(`note: --backend ${forced} is internal-only (METERMARK_INTERNAL=1); classifying via ${endpointUrl()}`);
  return "managed";
}

async function cmdClassify() {
  const db = openDb(arg("--db", defaultDbPath()));
  const backend = classifyBackend();
  await classifyPending(db, {
    root: ROOT, backend, model: arg("--model", DEFAULT_CLASSIFIER_MODEL), limit: Number(arg("--limit", "0")),
    concurrency: Number(arg("--concurrency", backend === "managed" ? "2" : "4")), all: flag("--all"), only: arg("--only"),
    includeAutomated: flag("--include-automated"), noSync: flag("--no-sync"), contentMode: effectiveConfig().content_mode,
  });
}

// ---------- account ----------

const viaOf = describeAuthSource;

/** The Account block for `whoami` and after `login`. */
function accountBlock(m: Awaited<ReturnType<typeof me>>, via: string): void {
  const ui = uiFor();
  const t = ui.theme;
  const dot = ` ${t.sym.dot} `;
  const who = m.user ? `${m.user.email}${m.user.name ? ` (${m.user.name})` : ""}` : whoLabel(m);
  ui.line(`${t.s.bold(who)}${dot}${m.org.name}${m.org.kind === "personal" ? "" : ` (${m.org.slug})`}${m.role ? dot + m.role : ""}${dot}${t.s.muted(`via ${via}`)}`);
  ui.line(`${quotaSummary(m.quota)}${t.s.muted(`${dot}resets ${m.quota.resets_at.slice(0, 10)}`)}`);
  ui.line(t.s.muted(hostOf(endpointUrl())));
}

async function cmdLogin(): Promise<number> {
  const ui = uiFor();
  const endpoint = rememberEndpoint(arg("--endpoint"));
  ui.header(VERSION, hostOf(endpointUrl()));
  ui.section("Sign in");
  if (process.env.METERMARK_API_KEY) ui.line(ui.theme.s.muted("note: METERMARK_API_KEY is set and takes precedence over a login while it is in the environment."));
  if (!interactiveTerminal()) {
    ui.mark("fail", "Not signed in", "pasting a key needs a terminal, and there is none here");
    ui.line(NO_TERMINAL_HINT);
    ui.line(); ui.close();
    return EXIT.notSignedIn;
  }
  const screen = signInScreen(ui);
  try {
    const r = await login({ endpoint, onPrompt: screen.onPrompt, onChecking: screen.onChecking });
    if (r.credentials.email) updateConfigFile({ user_email: r.credentials.email });
    screen.done(r.me);
    ui.line(ui.theme.s.muted(`credentials in ${tilde(credentialsPath())} · mode 0600`));
  } catch (e) {
    screen.fail((e as Error).message.slice(0, 200));
    ui.line(); ui.close();
    return e instanceof LoginError ? EXIT.revoked : EXIT.unreachable;
  }
  ui.line(); ui.close();
  return 0;
}

function cmdLogout() {
  const ui = uiFor();
  ui.header(VERSION);
  ui.line();
  if (logout()) ui.mark("ok", "Signed out", `removed ${tilde(credentialsPath())}`);
  else ui.mark("skip", "Not signed in", "no credentials file");
  if (process.env.METERMARK_API_KEY) ui.line(ui.theme.s.muted("note: METERMARK_API_KEY is still set in this shell."));
  ui.line(); ui.close();
}

async function cmdWhoami(): Promise<number> {
  const ui = uiFor();
  ui.header(VERSION, hostOf(endpointUrl()));
  ui.section("Account");
  const src = authSource();
  if (!src) { ui.mark("skip", "Not signed in", "`metermark login` (or set METERMARK_API_KEY)"); ui.line(); ui.close(); return EXIT.notSignedIn; }
  const stop = ui.busy("Reading the account", hostOf(endpointUrl()));
  try { const m = await me(); stop(); accountBlock(m, viaOf(src)); }
  catch (e) { stop(); throw e; }
  ui.line(); ui.close();
  return 0;
}

async function cmdSync() {
  const db = openDb(arg("--db", defaultDbPath()));
  await syncUp(db, { dryRun: flag("--dry-run"), full: flag("--full") });
}

async function cmdPlaybook() {
  const db = openDb(arg("--db", defaultDbPath()));
  const dry = flag("--dry-run");
  const opts = { from: arg("--from") ?? null, to: arg("--to") ?? null, team: arg("--team") ?? null, model: arg("--model"), backend: arg("--backend") as "cli" | "api" | undefined, dryRun: dry };
  if (!dry) console.log(`writing playbook with ${opts.model ?? "default model"} via ${opts.backend ?? pickLocalBackend()} — numbers only, no session content leaves this machine beyond the model call…`);
  const r = await writePlaybook(db, opts);
  if (dry) { console.log(r.brief); return; }
  console.log(r.markdown); console.log(`
saved → ${r.path} (and latest.md); the brief it was written from is beside it.`);
}

async function cmdDistill() {
  const db = openDb(arg("--db", defaultDbPath()));
  const intent = arg("--intent"); if (!intent) { console.log("usage: distill --intent <intent> [--limit N] [--apply <repo>] [--target claude|agents|cursor] [--dry-run]"); return; }
  const dry = flag("--dry-run");
  const r = await distill(db, { intent, limit: Number(arg("--limit", "5")), from: arg("--from") ?? null, to: arg("--to") ?? null, model: arg("--model"), backend: arg("--backend") as "cli" | "api" | undefined, dryRun: dry });
  if (dry) { console.log(r.brief); console.log(`
(${r.exemplars} exemplars, ${r.prompts} sampled prompts, read from ${r.source} — this is what would be sent, on this machine's credentials)`); return; }
  console.log(r.markdown);
  console.log(`
saved → ${r.path} · ${r.exemplars} exemplars, ${r.prompts} prompts read from ${r.source}`);
  const repo = arg("--apply");
  if (repo) {
    const a = applyToRepo(repo, intent, r.markdown, (arg("--target", "claude") as Target));
    console.log(`${a.replaced ? "replaced" : "added"} the metermark:distilled:${intent} block in ${a.file} — review and commit it yourself.`);
  }
}

async function cmdPoll() {
  const db = openDb(arg("--db", defaultDbPath()));
  const idcfg = loadIdentity(ROOT);
  const only = arg("--only");
  const to = arg("--to", new Date().toISOString().slice(0, 10))!;
  const from = arg("--from", new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10))!;
  const fixture = flag("--fixture");
  for (const p of POLLERS) {
    if (only && p.id !== only && p.vendor !== only) continue;
    const fixturePath = fixture ? join(ROOT, "fixtures", `${p.id}.json`) : undefined;
    if (!fixturePath && !p.configured()) { console.log(`${p.label}: not configured — set ${p.envKey} (or try --fixture)`); continue; }
    const t0 = Date.now();
    try {
      const res = await p.poll(db, { from, to }, idcfg, fixturePath);
      console.log(`${p.label}: ${res.rows} user-day row(s) · ${res.users} user(s) · ${res.days} day(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s${res.note ? " · " + res.note : ""}`);
    } catch (e) { console.log(`${p.label}: failed — ${(e as Error).message}`); }
  }
  setMeta(db, "last_poll", new Date().toISOString());
}

// ---------- status ----------

/** Everything the status panel shows, gathered once. Network calls are bounded; signed out and offline are states, not failures. */
async function statusData(): Promise<StatusData> {
  const db = openDb(arg("--db", defaultDbPath()));
  const endpoint = endpointUrl();
  const src = authSource();
  let account: StatusData["account"] = { kind: "signed-out" };
  if (src) {
    try { account = { kind: "ok", me: await me({ timeoutMs: 4000 }), via: viaOf(src) }; }
    catch (e) {
      const who = src.kind !== "login" ? viaOf(src) : `login${src.credentials.email ? ` as ${src.credentials.email}` : ""}`;
      account = { kind: "offline", who, error: (e as Error).message.slice(0, 120) };
    }
  }
  const cfg = effectiveConfig();
  const rules = identityRules(cfg, loadIdentityMap(ROOT, cfg));
  const resolved = resolveIdentity(null, rules);
  const byAlias = new Map<string, string[]>();
  for (const a of listAliases(db)) byAlias.set(a.alias, [...(byAlias.get(a.alias) ?? []), sourceName(a.source, COLLECTORS.find((c) => c.id === a.source)?.label ?? a.source)]);
  const identity: StatusData["identity"] = {
    email: resolved.email, source: resolved.source,
    aliases: [...byAlias].map(([alias, tools]) => ({ alias, tools })).filter((a) => a.alias.toLowerCase() !== resolved.email?.toLowerCase()),
  };
  const managed: StatusData["managed"] = { values: managedSummary(cfg).map((m) => ({ key: m.key, value: m.value })), files: cfg.managed_files };
  const bySource = db.query(`SELECT source, COUNT(*) n, SUM(CASE WHEN classified_at IS NOT NULL THEN 1 ELSE 0 END) labeled, MAX(started_at) last FROM sessions GROUP BY source ORDER BY n DESC`).all() as { source: string; n: number; labeled: number; last: string | null }[];
  const topEmail = db.query("SELECT user_email FROM sessions WHERE source = ? AND user_email IS NOT NULL GROUP BY user_email ORDER BY COUNT(*) DESC LIMIT 1");
  const sources = bySource.map((r) => ({
    label: sourceName(r.source, COLLECTORS.find((c) => c.id === r.source)?.label ?? r.source), sessions: r.n, labeled: r.labeled,
    identity: (topEmail.get(r.source) as { user_email: string } | null)?.user_email ?? "unknown", lastSeen: r.last,
  }));
  const s = db.query("SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) cost, MIN(started_at) a FROM sessions").get() as { n: number; cost: number; a: string | null };
  const due = db.query("SELECT (SELECT COUNT(*) FROM sessions WHERE synced_stamp IS NULL OR synced_stamp != MAX(imported_at, COALESCE(classified_at, ''))) s, (SELECT COUNT(*) FROM usage_days WHERE synced_stamp IS NULL OR synced_stamp != imported_at) u").get() as { s: number; u: number };
  let update: StatusData["update"] = null;
  if (!flag("--offline")) {
    try { update = await selfUpdate({ check: true, timeoutMs: 4000 }); }
    catch (e) { update = { status: "unknown", error: (e as Error).message.slice(0, 120) }; }
  }
  const bundle = installedBundleBinary() ? { dir: bundleDir(), signature: bundleSignature() } : null;
  return {
    version: VERSION, binary: binaryPath(), endpoint, account, identity, managed, schedule: scheduleStatus(), state: readState(), sources,
    store: { sessions: s.n, cost: s.cost, first: s.a, lastSync: getMeta(db, "last_sync"), pending: due.s + due.u }, update, bundle,
    backlog: { count: countUnlabeled(db), perRun: (account.kind === "ok" ? account.me.quota.limit == null : labelsUnlimited(readState())) ? BACKLOG_PER_RUN : 0 },
  };
}

async function cmdStatus() {
  const ui = uiFor();
  const stop = ui.busy("Reading", "the ledger, the account, the schedule…");
  let data: StatusData;
  try { data = await statusData(); } finally { stop(); }
  statusScreen(ui, data);
  ui.close();
}

/** The developer's view of the ledger: counts by vendor, intent, and org tap. */
function cmdLedger() {
  const db = openDb(arg("--db", defaultDbPath()));
  const s = db.query(`SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) cost, MIN(started_at) a, MAX(ended_at) b,
      SUM(CASE WHEN classified_at IS NOT NULL THEN 1 ELSE 0 END) labeled,
      SUM(CASE WHEN human_turns > 0 THEN 1 ELSE 0 END) withPrompts,
      SUM(output_tokens) outp, SUM(cache_read_tokens) cr, SUM(active_ms) act, AVG(record_bytes) bytes FROM sessions`).get() as any;
  console.log(`sessions: ${s.n}  (${s.a?.slice(0, 10)} → ${s.b?.slice(0, 10)})`);
  console.log(`API-equivalent spend: ${fmtUsd(s.cost)}   output tokens: ${(s.outp / 1e6).toFixed(1)}M   cache reads: ${(s.cr / 1e9).toFixed(2)}B`);
  console.log(`semantic coverage: ${s.labeled}/${s.withPrompts} sessions with prompts are labeled (${s.n - s.withPrompts} metadata-only)`);
  console.log(`active agent time: ${(s.act / 3.6e6).toFixed(1)} h   avg record size: ${Math.round(s.bytes ?? 0)} bytes`);
  console.log("by vendor / harness:");
  const byVendor = db.query("SELECT vendor, harness, COUNT(*) n, SUM(cost_usd) c, SUM(CASE WHEN cost_basis='list' THEN 1 ELSE 0 END) priced, COUNT(DISTINCT user_email) users FROM sessions GROUP BY 1,2 ORDER BY 4 DESC").all() as any[];
  for (const r of byVendor) console.log(`  ${r.vendor.padEnd(10)} ${r.harness.padEnd(14)} ${String(r.n).padStart(4)}  ${fmtUsd(r.c).padStart(10)}  ${r.priced}/${r.n} at list · ${r.users} login(s)`);
  console.log("by intent:");
  const byIntent = db.query("SELECT COALESCE(intent,'(unlabeled)') k, COUNT(*) n, SUM(cost_usd) c FROM sessions GROUP BY 1 ORDER BY 3 DESC").all() as any[];
  for (const r of byIntent) console.log(`  ${r.k.padEnd(18)} ${String(r.n).padStart(4)}  ${fmtUsd(r.c).padStart(10)}`);
  const ud = db.query("SELECT COUNT(*) n, COUNT(DISTINCT user_email) u, COALESCE(SUM(cost_usd),0) c, MIN(day) a, MAX(day) b FROM usage_days").get() as any;
  if (ud.n) {
    console.log(`org taps (usage_days): ${ud.n} user-day rows · ${ud.u} user(s) · ${fmtUsd(ud.c)} vendor-reported (${ud.a} → ${ud.b})`);
    const bySrc = db.query("SELECT source, COUNT(*) n, COUNT(DISTINCT user_email) u, SUM(cost_usd) c FROM usage_days GROUP BY 1 ORDER BY 4 DESC").all() as any[];
    for (const r of bySrc) console.log(`  ${r.source.padEnd(24)} ${String(r.n).padStart(4)}  ${String(r.u).padStart(3)} user(s)  ${fmtUsd(r.c).padStart(10)}`);
    console.log("  note: org rollups overlap local sessions for the same person+day — compare, don't sum.");
  }
}

/** Delivered thinking from the local store. `--from` / `--to` (ISO dates), `--model`, `--effort`, `--json`. */
function cmdThinking() {
  const db = openDb(arg("--db", defaultDbPath()));
  const url = new URL("http://local/api/thinking?automated=include");
  for (const k of ["from", "to", "model", "effort"]) { const v = arg(`--${k}`); if (v) url.searchParams.set(k, v); }
  const r = thinking(db, url);
  if (flag("--json")) { console.log(JSON.stringify(r, null, 2)); return; }
  const n = (v: number | null) => (v == null ? "—" : Math.round(v).toLocaleString("en-US")), pct = (v: number | null) => (v == null ? "—" : `${(v * 100).toFixed(1)}%`);
  const c = r.coverage;
  console.log(`${c.measured.toLocaleString("en-US")} invocation(s) measured in ${c.sessions_measured} session(s) · ${c.unmeasured.toLocaleString("en-US")} reported no thinking count (unknown, not zero)`);
  if (!c.measured) { console.log("Claude Code reports thinking counts from 2.1.239 on. Run `metermark import` after a newer session."); return; }
  const cols = ["model · effort", "invocations", "zero", "p50", "p75", "p90", "longest", "turns", "turn p50", "turn p90"];
  const rows = r.regimes.map((g) => [`${g.model} · ${g.effort}`, n(g.invocations), pct(g.zero_share), n(g.p50), n(g.p75), n(g.p90), n(g.max), n(g.turns), g.turns ? n(g.turn_p50) : "—", g.turns ? n(g.turn_p90) : "—"]);
  const w = cols.map((h, i) => Math.max(h.length, ...rows.map((x) => x[i].length)));
  const line = (x: string[]) => x.map((v, i) => (i === 0 ? v.padEnd(w[i]) : v.padStart(w[i]))).join("  ");
  console.log(`\n${line(cols)}`);
  for (const x of rows) console.log(line(x));
  if (r.drift && r.drift.earlier.invocations && r.drift.later.invocations) {
    const d = r.drift;
    console.log(`\nbefore ${d.at.slice(0, 10)}: p50 ${n(d.earlier.p50)} per invocation, ${n(d.earlier.turn_p50)} per turn, ${pct(d.earlier.zero_share)} zero`);
    console.log(`from   ${d.at.slice(0, 10)}: p50 ${n(d.later.p50)} per invocation, ${n(d.later.turn_p50)} per turn, ${pct(d.later.zero_share)} zero`);
  }
  console.log("\nper invocation = one uninterrupted run of thinking · per turn = summed across the turn's invocations · token counts only, no text");
}

function cmdCoverage() {
  const db = openDb(arg("--db", defaultDbPath()));
  for (const c of COLLECTORS) {
    const d = c.discover();
    const inStore = (db.query("SELECT COUNT(*) n, COALESCE(SUM(cost_usd),0) c FROM sessions WHERE source = ?").get(c.id) as { n: number; c: number });
    const who = d.identities.map((i) => i.email ?? "?").join(", ");
    console.log(`${d.present ? "●" : "○"} ${c.label.padEnd(34)} ${d.depth.padEnd(9)} ${d.present ? `${d.sessions_on_disk} on disk · ${inStore.n} in store · ${fmtUsd(inStore.c)}` : "not present"}${who ? ` · ${who}` : ""}`);
    console.log(`    ${d.note}`);
  }
  for (const p of POLLERS) {
    const n = (db.query("SELECT COUNT(*) n FROM usage_days WHERE source = ?").get(p.id) as { n: number }).n;
    console.log(`${p.configured() ? "●" : "○"} ${p.label.padEnd(34)} ${"org".padEnd(9)} ${p.configured() ? `configured · ${n} user-day row(s) in store` : `set ${p.envKey} (or \`poll --fixture\`)${n ? ` · ${n} row(s) in store` : ""}`}`);
    console.log(`    ${p.tap}`);
  }
}

function cmdEnv() {
  const port = arg("--otel-port", "4318");
  console.log(envSnippet(`http://localhost:${port}`, flag("--with-prompts")));
}

// ---------- update · pause · resume ----------

function markUpdate(u: UpdateOutcome): void {
  const ui = uiFor();
  const dot = ` ${ui.theme.sym.dot} `;
  switch (u.status) {
    case "managed": return ui.mark("skip", "Updates are managed by your organization", "update_channel: managed");
    case "not-compiled": return ui.mark("skip", `Running from source (${u.current})`, "self-update applies to the installed binary only");
    case "unsupported": return ui.mark("skip", "No release build", `for ${u.platform}`);
    case "up-to-date":
      if (u.healed) return ui.mark("ok", `${u.current} is the latest release`, `Metermark.app replaced with the release build${dot}${u.healed}`);
      if (u.heal_error) return ui.mark("ok", `${u.current} is the latest release`, `signed bundle not installed${dot}${u.heal_error}`);
      return ui.mark("ok", `${u.current} is the latest release`);
    case "available": return ui.mark("warn", `${u.latest} is available`, `you have ${u.current}${dot}run \`metermark update\``);
    case "updated": return ui.mark("ok", `Updated ${u.from} ${ui.theme.sym.arrow} ${u.to}`, `${tilde(u.path)}${u.bundle ? `${dot}Metermark.app ${u.bundle}` : ""}`);
  }
}

async function cmdUpdate(): Promise<number | void> {
  const ui = uiFor();
  ui.header(VERSION);
  ui.line();
  const check = flag("--check");
  const stop = ui.busy(check ? "Checking for updates" : "Updating", hostOf(endpointUrl()));
  try {
    const u = await selfUpdate({ check, heal: !check }); // an ad-hoc bundle is swapped for the release's signed one even when the version is current
    stop();
    markUpdate(u);
  } catch (e) { stop(); ui.mark("fail", check ? "Update check failed" : "Update failed", (e as Error).message.slice(0, 200)); ui.line(); ui.close(); return 1; }
  ui.line(); ui.close();
}

function cmdPause(): number {
  const ui = uiFor();
  ui.header(VERSION); ui.line();
  try {
    const r = pauseSchedule();
    if (r.startsWith("paused:")) ui.mark("ok", "Paused", r.slice("paused:".length).trim());
    else ui.mark("skip", "No schedule", r);
  } catch (e) { ui.mark("fail", "Pause failed", (e as Error).message.slice(0, 300)); ui.line(); ui.close(); return 1; }
  ui.line(); ui.close();
  return 0;
}

function cmdResume(): number {
  const ui = uiFor();
  ui.header(VERSION); ui.line();
  try {
    const r = resumeSchedule();
    if (r.startsWith("resumed:")) ui.mark("ok", "Resumed", r.slice("resumed:".length).trim());
    else ui.mark("skip", "No schedule", r);
  } catch (e) { ui.mark("fail", "Resume failed", (e as Error).message.slice(0, 300)); ui.line(); ui.close(); return 1; }
  ui.line(); ui.close();
  return 0;
}

async function main(): Promise<number | void> {
  const cmd = process.argv[2];
  if (cmd === "--version" || cmd === "-v" || cmd === "version") { console.log(VERSION); return; }
  switch (cmd) {
    case "setup": return cmdSetup({ root: ROOT, apiKey: arg("--api-key"), endpoint: arg("--endpoint"), noSchedule: flag("--no-schedule") });
    case "run": return cmdRun(ROOT, { verbose: flag("--verbose") });
    case "pause": return cmdPause();
    case "resume": return cmdResume();
    case "schedule": return cmdSchedule();
    case "uninstall": return cmdUninstall();
    case "update": return cmdUpdate();
    case "import": return cmdImport();
    case "poll": return cmdPoll();
    case "classify": return cmdClassify();
    case "serve": { startServer({ dbPath: arg("--db", defaultDbPath())!, port: Number(arg("--port", "4820")), otelPort: Number(arg("--otel-port", "4318")), root: ROOT, mapping: loadMapping() }); return; }
    case "status": return cmdStatus();
    case "ledger": return cmdLedger();
    case "coverage": return cmdCoverage();
    case "thinking": return cmdThinking();
    case "playbook": return cmdPlaybook();
    case "distill": return cmdDistill();
    case "env": return cmdEnv();
    case "login": return cmdLogin();
    case "logout": return cmdLogout();
    case "whoami": return cmdWhoami();
    case "sync": return cmdSync();
    default: {
      const ui = uiFor();
      helpScreen(ui, VERSION);
      ui.close();
      if (cmd && cmd !== "--help" && cmd !== "-h" && cmd !== "help") { console.error(`${ui.theme.s.err(ui.theme.sym.fail)} unknown command: ${cmd}`); return 1; }
    }
  }
}

main().then((code) => { if (typeof code === "number" && code !== 0) process.exit(code); }).catch((e) => {
  // Account and endpoint errors are one-line conditions, not crashes.
  const ui = uiFor();
  ui.close();
  if (e instanceof NotSignedInError || e instanceof ApiRequestError || e instanceof LoginError) console.error(`${ui.theme.s.err(ui.theme.sym.fail)} ${e.message}`);
  else console.error(e);
  process.exit(1);
});
