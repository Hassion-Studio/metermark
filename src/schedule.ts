/**
 * The background schedule: one `metermark run` every N minutes, as the signed-in user, started by the
 * operating system — a LaunchAgent on macOS, a `systemd --user` timer on Linux, a per-user Scheduled
 * Task on Windows. Nothing here needs root or an administrator. The renderers are pure so tests can
 * pin the exact files and command lines; install/remove shell out to launchctl / systemctl / schtasks
 * and report what they did.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_INTERVAL_MINUTES, agentCommand, dataDir, logPath, readState } from "./config.ts";

export const LAUNCHD_LABEL = "ai.metermark.agent";
export const SYSTEMD_UNIT = "metermark-agent";
/** The Windows Task Scheduler entry (per user, in the root folder of the Task Scheduler Library). */
export const TASK_NAME = "Metermark Agent";

export type Platform = "darwin" | "linux" | "win32" | "unsupported";

export function schedulePlatform(p = process.platform): Platform {
  return p === "darwin" ? "darwin" : p === "linux" ? "linux" : p === "win32" ? "win32" : "unsupported";
}

export interface ScheduleSpec {
  /** argv for one cycle, e.g. ["/Users/me/Applications/Metermark.app/Contents/MacOS/metermark", "run"]. */
  command: string[];
  intervalMinutes: number;
  /**
   * launchd's own capture of stdout/stderr (the agent writes its real log itself). Omitted for the
   * fleet package's system LaunchAgent, which runs in every user's session and has no per-user path.
   */
  stdoutPath?: string;
  /** macOS: the app bundle Login Items should show for this agent (name + icon). */
  bundleId?: string;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** ~/Library/LaunchAgents/ai.metermark.agent.plist — runs at load and every `StartInterval` seconds. */
export function renderLaunchdPlist(spec: ScheduleSpec): string {
  const args = spec.command.map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const bundle = spec.bundleId ? `  <key>AssociatedBundleIdentifiers</key>
  <array>
    <string>${xml(spec.bundleId)}</string>
  </array>
` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
${bundle}  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${Math.max(60, Math.round(spec.intervalMinutes * 60))}</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
${spec.stdoutPath ? `  <key>StandardOutPath</key>
  <string>${xml(spec.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.stdoutPath)}</string>
` : ""}  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin</string>
  </dict>
</dict>
</plist>
`;
}

/** ~/.config/systemd/user/metermark-agent.{service,timer}. */
export function renderSystemdUnits(spec: ScheduleSpec): { service: string; timer: string } {
  const exec = spec.command.map((a) => (/[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
  const service = `[Unit]
Description=Metermark agent — one import/classify/sync cycle
After=network-online.target

[Service]
Type=oneshot
ExecStart=${exec}
Nice=10
IOSchedulingClass=idle
`;
  const timer = `[Unit]
Description=Run the Metermark agent every ${spec.intervalMinutes} minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=${Math.max(1, Math.round(spec.intervalMinutes))}min
AccuracySec=1min
Persistent=true

[Install]
WantedBy=timers.target
`;
  return { service, timer };
}

// ---------- Windows: Task Scheduler ----------

/** The `/TR` value: the command line Task Scheduler runs. Paths with spaces are quoted the way cmd.exe expects. */
export function taskCommandLine(command: string[]): string {
  return command.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(" ");
}

/**
 * A console program started by Task Scheduler in an interactive session opens a console window for
 * as long as it runs. `conhost.exe --headless` (Windows 10 1903 and later, every Windows 11 and
 * Server 2022) hosts it on a pseudo console instead, so nothing flashes every 15 minutes. The task
 * command line is prefixed with it when the machine has it (`headlessConsoleAvailable`).
 */
export const HEADLESS_CONSOLE = ["conhost.exe", "--headless"] as const;

export interface SchtasksOptions {
  /** Wrap the command in `conhost.exe --headless` so no window appears (default true; the installer probes first). */
  hidden?: boolean;
}

/**
 * `schtasks /Create`: a per-user task (no `/RU`, so it runs as the signing-in user, only while they
 * are logged on, with no stored password and no elevation), repeating every N minutes from now and
 * again after each logon. `/F` replaces an existing task of the same name, which makes install
 * idempotent. `/Change /DISABLE` and `/ENABLE` are pause and resume; `/Delete /F` removes it.
 */
export function renderSchtasksCreate(spec: ScheduleSpec, taskName = TASK_NAME, o: SchtasksOptions = {}): string[] {
  const every = Math.min(1439, Math.max(1, Math.round(spec.intervalMinutes)));
  const command = o.hidden === false ? spec.command : [...HEADLESS_CONSOLE, ...spec.command];
  return ["schtasks", "/Create", "/SC", "MINUTE", "/MO", String(every), "/TN", taskName, "/TR", taskCommandLine(command), "/F"];
}

/** Does this Windows have `conhost.exe --headless`? One probe, at install time only. */
export function headlessConsoleAvailable(run: (cmd: string[]) => { ok: boolean } = sh): boolean {
  return run([...HEADLESS_CONSOLE, "cmd.exe", "/c", "exit 0"]).ok;
}

/** The one-shot task `metermark uninstall` leaves behind to delete its own .exe once it has exited. */
export const UNINSTALL_TASK_NAME = "Metermark Uninstall";

/**
 * The sweeper `metermark uninstall` schedules on Windows: a PowerShell script in %TEMP% that waits for
 * the uninstalling process to exit, removes the data directory (with the .exe Windows would not let the
 * running program delete), deletes its own task, and deletes itself. Single quotes throughout, so a
 * profile path with spaces needs no nested double quotes on any command line.
 */
export function renderUninstallSweeper(dir: string, taskName = UNINSTALL_TASK_NAME): string {
  const q = (s: string) => s.replace(/'/g, "''");
  return [
    "Start-Sleep -Seconds 3",
    `Remove-Item -LiteralPath '${q(dir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
    `schtasks /Delete /TN '${q(taskName)}' /F | Out-Null`,
    "Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
    "",
  ].join("\r\n");
}

/**
 * `schtasks /Create /SC ONCE` for the sweeper, then `/Run` so it starts now rather than at `/ST` (which
 * schtasks insists on; a couple of minutes ahead keeps it from warning). Task Scheduler's service owns
 * the process, so it outlives the uninstalling program — a child process would not (the runtime keeps
 * its children in a job that closes when it exits).
 */
export function renderUninstallSweepCommands(sweeper: string, now = new Date(), taskName = UNINSTALL_TASK_NAME, hidden = true): { create: string[]; run: string[] } {
  const at = new Date(now.getTime() + 2 * 60_000);
  const st = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
  const command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", sweeper];
  return {
    create: ["schtasks", "/Create", "/TN", taskName, "/SC", "ONCE", "/ST", st, "/TR", taskCommandLine(hidden ? [...HEADLESS_CONSOLE, ...command] : command), "/F"],
    run: ["schtasks", "/Run", "/TN", taskName],
  };
}

/** Write the sweeper next to the other temporary files and hand it to Task Scheduler. Throws when schtasks refuses. */
export function scheduleUninstallSweep(dir: string, o: { tmp?: string; run?: (cmd: string[]) => Run; now?: Date } = {}): string {
  const sweeper = join(o.tmp ?? tmpdir(), `metermark-uninstall-${Date.now()}.ps1`);
  writeFileSync(sweeper, renderUninstallSweeper(dir));
  const run = o.run ?? sh;
  const cmds = renderUninstallSweepCommands(sweeper, o.now, UNINSTALL_TASK_NAME, headlessConsoleAvailable(run));
  const c = run(cmds.create);
  if (!c.ok) throw new Error(`schtasks /Create failed: ${c.out || "unknown error"}`);
  const r = run(cmds.run);
  if (!r.ok) throw new Error(`schtasks /Run failed: ${r.out || "unknown error"}`);
  return sweeper;
}
export function renderSchtasksChange(enable: boolean, taskName = TASK_NAME): string[] {
  return ["schtasks", "/Change", "/TN", taskName, enable ? "/ENABLE" : "/DISABLE"];
}
export function renderSchtasksDelete(taskName = TASK_NAME): string[] {
  return ["schtasks", "/Delete", "/TN", taskName, "/F"];
}
export function renderSchtasksQuery(taskName = TASK_NAME): string[] {
  return ["schtasks", "/Query", "/TN", taskName, "/FO", "LIST", "/V"];
}

export interface TaskInfo {
  /** "Enabled" / "Disabled" (Scheduled Task State). */
  enabled: boolean;
  /** Minutes between runs, from "Repeat: Every:" (h:mm:ss); null when not repeating. */
  intervalMinutes: number | null;
  /** "Ready" / "Running" / "Disabled" / …, verbatim. */
  status: string | null;
  /** The command line, from "Task To Run:". */
  taskToRun: string | null;
  lastRunTime: string | null;
  lastResult: number | null;
}

/**
 * Parse `schtasks /Query /FO LIST /V`, which prints `Label:   value` lines. The labels are stable
 * across Windows versions in the English locale; on a localised Windows the labels differ and this
 * reads nothing, in which case `scheduleStatus` reports the task as installed (the query succeeded)
 * but with an unknown interval.
 */
export function parseSchtasksQuery(out: string): TaskInfo {
  const fields = new Map<string, string>();
  for (const raw of out.split(/\r?\n/)) {
    // labels are padded to a column: "Repeat: Every:        0:15:00" — the label ends at the first colon followed by 2+ spaces
    const m = /^([A-Za-z][^\t]*?):\s{2,}(.*)$/.exec(raw.trim());
    if (m && !fields.has(m[1].trim())) fields.set(m[1].trim(), m[2].trim());
  }
  const get = (k: string) => fields.get(k) ?? null;
  // "0:15:00" on some builds, "0 Hour(s), 15 Minute(s)" on others (Windows Server 2022 prints the latter)
  const repeat = get("Repeat: Every");
  let intervalMinutes: number | null = null;
  const t = repeat && /^(\d+):(\d{2}):(\d{2})$/.exec(repeat);
  const words = repeat && /^(\d+) Hour\(s\), (\d+) Minute\(s\)$/i.exec(repeat);
  if (t) intervalMinutes = Number(t[1]) * 60 + Number(t[2]) + (Number(t[3]) ? 1 : 0);
  else if (words) intervalMinutes = Number(words[1]) * 60 + Number(words[2]);
  const state = get("Scheduled Task State");
  const result = get("Last Result");
  return {
    enabled: state ? /^enabled$/i.test(state) : true,
    intervalMinutes,
    status: get("Status"),
    taskToRun: get("Task To Run"),
    lastRunTime: get("Last Run Time"),
    lastResult: result && /^-?\d+$/.test(result) ? Number(result) : null,
  };
}

export function launchdPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitDir(): string {
  return process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "systemd", "user") : join(homedir(), ".config", "systemd", "user");
}

/** launchd's stdout capture sits next to the agent log. */
export function launchdLogPath(): string {
  return join(dirname(logPath()), "launchd.log");
}

function pausedMarker(): string {
  return join(dataDir(), "paused");
}

interface Run { ok: boolean; out: string }

function sh(cmd: string[]): Run {
  try {
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    const out = `${r.stdout.toString()}${r.stderr.toString()}`.trim();
    return { ok: r.exitCode === 0, out };
  } catch (e) { return { ok: false, out: (e as Error).message }; }
}

const uid = () => String(process.getuid?.() ?? 501);

// ---------- Linux: the systemd user manager ----------

/**
 * Turn systemctl's failure text into one actionable line. Without a login session there is no user
 * manager and no session bus ("Failed to connect to bus: No medium found" on a CI runner, in a plain
 * `ssh` without a PAM session, or on a box that never had a graphical login): the fix is a real login
 * session, or lingering so the user manager runs at boot.
 */
export function systemdUnavailableReason(out: string): string {
  const noBus = /connect to bus|No medium found|DBUS_SESSION_BUS_ADDRESS|XDG_RUNTIME_DIR|not been booted with systemd|ENOENT|not found|No such file/i.test(out);
  if (noBus || !out.trim()) {
    return "no systemd user session (no session bus): sign in to a desktop or SSH session and run `metermark schedule`, or run `loginctl enable-linger $USER` once on a headless machine";
  }
  return `systemctl --user is not usable: ${out.slice(0, 160)}`;
}

/** Linux: can this process talk to a `systemd --user` manager? Cheap (`show-environment`), no side effects. */
export function systemdUserAvailable(run: (cmd: string[]) => Run = sh): { ok: boolean; reason: string | null } {
  const r = run(["systemctl", "--user", "show-environment"]);
  return r.ok ? { ok: true, reason: null } : { ok: false, reason: systemdUnavailableReason(r.out) };
}

/**
 * `systemctl --user enable --now metermark-agent.timer`, by name first. The user manager searches
 * its own `$XDG_CONFIG_HOME/systemd/user`, which is not always the one this shell has: a login
 * session started before the variable was set, `XDG_CONFIG_HOME` exported only in a profile, or a
 * CI runner whose manager belongs to another home. Then the manager answers "Unit file … does not
 * exist", and the units are linked into its search path by absolute path instead — the service
 * first (the timer refers to it by name), then the timer, enabled and started.
 */
export function enableUserTimer(dir: string, run: (cmd: string[]) => Run = sh): { ok: true; linked: boolean } | { ok: false; reason: string } {
  const byName = run(["systemctl", "--user", "enable", "--now", `${SYSTEMD_UNIT}.timer`]);
  if (byName.ok) return { ok: true, linked: false };
  if (!/does not exist|No such file|not found/i.test(byName.out)) return { ok: false, reason: systemdUnavailableReason(byName.out) };
  run(["systemctl", "--user", "link", join(dir, `${SYSTEMD_UNIT}.service`)]); // "already exists" when it is on the path: harmless
  const byPath = run(["systemctl", "--user", "enable", "--now", join(dir, `${SYSTEMD_UNIT}.timer`)]);
  if (byPath.ok) return { ok: true, linked: true };
  return { ok: false, reason: systemdUnavailableReason(byPath.out) };
}

export interface ScheduleStatus {
  platform: Platform;
  installed: boolean;
  active: boolean;
  paused: boolean;
  intervalMinutes: number | null;
  file: string | null;
  /** "launchd ai.metermark.agent" / "systemd metermark-agent.timer" / "Task Scheduler \\Metermark Agent". */
  via: string | null;
  /** Estimated from the last recorded run and the interval; null before the first run. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastExit: number | null;
}

export interface InstalledSchedule {
  file: string;
  note: string;
  /** "launchd ai.metermark.agent" / "systemd metermark-agent.timer" / "Task Scheduler \\Metermark Agent" for the step line. */
  via: string;
  intervalMinutes: number;
}

const TASK_VIA = `Task Scheduler \\${TASK_NAME}`;

/** Install (or refresh) the schedule for the current platform. Idempotent. */
export function installSchedule(intervalMinutes = DEFAULT_INTERVAL_MINUTES, command = agentCommand(), o: { bundleId?: string } = {}): InstalledSchedule {
  const spec: ScheduleSpec = { command, intervalMinutes, stdoutPath: launchdLogPath(), bundleId: o.bundleId };
  const platform = schedulePlatform();
  if (platform === "darwin") {
    const file = launchdPlistPath();
    mkdirSync(dirname(file), { recursive: true });
    if (spec.stdoutPath) mkdirSync(dirname(spec.stdoutPath), { recursive: true });
    writeFileSync(file, renderLaunchdPlist(spec), { mode: 0o644 });
    sh(["launchctl", "bootout", `gui/${uid()}/${LAUNCHD_LABEL}`]); // ignore: not loaded yet on a fresh install
    const r = sh(["launchctl", "bootstrap", `gui/${uid()}`, file]);
    if (!r.ok) throw new Error(`launchctl bootstrap failed: ${r.out || "unknown error"}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    return { file, note: `LaunchAgent ${LAUNCHD_LABEL} loaded; runs now and every ${intervalMinutes} min`, via: `launchd ${LAUNCHD_LABEL}`, intervalMinutes };
  }
  if (platform === "linux") {
    const dir = systemdUnitDir();
    mkdirSync(dir, { recursive: true });
    const units = renderSystemdUnits(spec);
    writeFileSync(join(dir, `${SYSTEMD_UNIT}.service`), units.service, { mode: 0o644 });
    writeFileSync(join(dir, `${SYSTEMD_UNIT}.timer`), units.timer, { mode: 0o644 });
    // The units are in place either way; without a user manager they wait for `metermark schedule` from a login session.
    const avail = systemdUserAvailable();
    if (!avail.ok) throw new Error(`timer not enabled: ${avail.reason}`);
    const reload = sh(["systemctl", "--user", "daemon-reload"]);
    if (!reload.ok) throw new Error(`timer not enabled: ${systemdUnavailableReason(reload.out)}`);
    const en = enableUserTimer(dir);
    if (!en.ok) throw new Error(`timer not enabled: ${en.reason}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    const linked = en.linked ? " (linked into the user manager's unit path)" : "";
    return { file: join(dir, `${SYSTEMD_UNIT}.timer`), note: `systemd user timer ${SYSTEMD_UNIT}.timer enabled${linked}; runs every ${intervalMinutes} min`, via: `systemd ${SYSTEMD_UNIT}.timer`, intervalMinutes };
  }
  if (platform === "win32") {
    const hidden = headlessConsoleAvailable();
    const r = sh(renderSchtasksCreate(spec, TASK_NAME, { hidden }));
    if (!r.ok) throw new Error(`schtasks /Create failed: ${r.out || "unknown error"}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    const window = hidden ? "no window" : "a console window may flash when it fires (this Windows has no conhost --headless)";
    return { file: `\\${TASK_NAME}`, note: `scheduled task "${TASK_NAME}" created; runs every ${intervalMinutes} min while you are signed in · ${window}`, via: TASK_VIA, intervalMinutes };
  }
  throw new Error(`no background schedule for ${process.platform} yet — run \`metermark run\` from your own scheduler`);
}

/** Stop the schedule without deleting anything; `resume` reverses it. */
export function pauseSchedule(): string {
  const platform = schedulePlatform();
  if (platform === "darwin") {
    if (!existsSync(launchdPlistPath())) return "no schedule installed";
    sh(["launchctl", "bootout", `gui/${uid()}/${LAUNCHD_LABEL}`]);
    writeFileSync(pausedMarker(), new Date().toISOString() + "\n");
    return "paused: the LaunchAgent is unloaded until `metermark resume`";
  }
  if (platform === "linux") {
    if (!existsSync(join(systemdUnitDir(), `${SYSTEMD_UNIT}.timer`))) return "no schedule installed";
    sh(["systemctl", "--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`]);
    writeFileSync(pausedMarker(), new Date().toISOString() + "\n");
    return "paused: the timer is stopped until `metermark resume`";
  }
  if (platform === "win32") {
    if (!sh(renderSchtasksQuery()).ok) return "no schedule installed";
    const r = sh(renderSchtasksChange(false));
    if (!r.ok) throw new Error(`schtasks /Change /DISABLE failed: ${r.out}`);
    writeFileSync(pausedMarker(), new Date().toISOString() + "\n");
    return "paused: the scheduled task is disabled until `metermark resume`";
  }
  return "no schedule on this platform";
}

export function resumeSchedule(): string {
  const platform = schedulePlatform();
  if (platform === "darwin") {
    const file = launchdPlistPath();
    if (!existsSync(file)) return "no schedule installed — run `metermark setup`";
    const r = sh(["launchctl", "bootstrap", `gui/${uid()}`, file]);
    if (!r.ok && !/already loaded|Bootstrap failed: 37/i.test(r.out)) throw new Error(`launchctl bootstrap failed: ${r.out}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    return "resumed: the LaunchAgent is loaded again";
  }
  if (platform === "linux") {
    if (!existsSync(join(systemdUnitDir(), `${SYSTEMD_UNIT}.timer`))) return "no schedule installed — run `metermark setup`";
    const avail = systemdUserAvailable();
    if (!avail.ok) throw new Error(`timer not enabled: ${avail.reason}`);
    const en = enableUserTimer(systemdUnitDir());
    if (!en.ok) throw new Error(`timer not enabled: ${en.reason}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    return "resumed: the timer is enabled again";
  }
  if (platform === "win32") {
    if (!sh(renderSchtasksQuery()).ok) return "no schedule installed — run `metermark setup`";
    const r = sh(renderSchtasksChange(true));
    if (!r.ok) throw new Error(`schtasks /Change /ENABLE failed: ${r.out}`);
    if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
    return "resumed: the scheduled task is enabled again";
  }
  return "no schedule on this platform";
}

/** Unload and delete the schedule files. Safe to call when nothing is installed. */
export function removeSchedule(): string[] {
  const done: string[] = [];
  const platform = schedulePlatform();
  if (platform === "darwin") {
    sh(["launchctl", "bootout", `gui/${uid()}/${LAUNCHD_LABEL}`]);
    const file = launchdPlistPath();
    if (existsSync(file)) { unlinkSync(file); done.push(`removed ${file}`); }
  } else if (platform === "linux") {
    sh(["systemctl", "--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`]);
    for (const f of [`${SYSTEMD_UNIT}.timer`, `${SYSTEMD_UNIT}.service`]) {
      const p = join(systemdUnitDir(), f);
      if (existsSync(p)) { unlinkSync(p); done.push(`removed ${p}`); }
    }
    sh(["systemctl", "--user", "daemon-reload"]);
  } else if (platform === "win32") {
    if (sh(renderSchtasksQuery()).ok && sh(renderSchtasksDelete()).ok) done.push(`removed scheduled task "${TASK_NAME}"`);
  }
  if (existsSync(pausedMarker())) unlinkSync(pausedMarker());
  return done;
}

export function scheduleStatus(): ScheduleStatus {
  const platform = schedulePlatform();
  const state = readState();
  const base: ScheduleStatus = {
    platform, installed: false, active: false, paused: existsSync(pausedMarker()), intervalMinutes: null, file: null, via: null,
    nextRunAt: null, lastRunAt: state?.last_run_at ?? null, lastExit: state?.last_exit ?? null,
  };
  if (platform === "darwin") {
    const file = launchdPlistPath();
    if (!existsSync(file)) return base;
    const m = readFileSync(file, "utf8").match(/<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/);
    base.installed = true; base.file = file; base.via = `launchd ${LAUNCHD_LABEL}`;
    base.intervalMinutes = m ? Math.round(Number(m[1]) / 60) : null;
    base.active = sh(["launchctl", "print", `gui/${uid()}/${LAUNCHD_LABEL}`]).ok;
  } else if (platform === "linux") {
    const timer = join(systemdUnitDir(), `${SYSTEMD_UNIT}.timer`);
    if (!existsSync(timer)) return base;
    const m = readFileSync(timer, "utf8").match(/OnUnitActiveSec=(\d+)min/);
    base.installed = true; base.file = timer; base.via = `systemd ${SYSTEMD_UNIT}.timer`;
    base.intervalMinutes = m ? Number(m[1]) : null;
    base.active = sh(["systemctl", "--user", "is-active", `${SYSTEMD_UNIT}.timer`]).ok;
  } else if (platform === "win32") {
    const q = sh(renderSchtasksQuery());
    if (!q.ok) return base;
    const info = parseSchtasksQuery(q.out);
    base.installed = true; base.file = `\\${TASK_NAME}`; base.via = TASK_VIA;
    base.intervalMinutes = info.intervalMinutes;
    base.active = info.enabled;
  }
  if (base.active && base.lastRunAt && base.intervalMinutes) {
    base.nextRunAt = new Date(Date.parse(base.lastRunAt) + base.intervalMinutes * 60_000).toISOString();
  }
  return base;
}
