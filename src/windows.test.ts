/**
 * The Windows branches, exercised with the platform injected: there is no Windows machine in CI, so
 * everything a Windows build decides from pure data — paths, command lines, registry parsing, the
 * manifest key, terminal capabilities — is pinned here, and the shell-outs (schtasks, reg) are never run.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryName, homeDir } from "./env.ts";
import { MANAGED_REGISTRY_KEYS, parseRegQuery, readManagedPrefs } from "./managed.ts";
import {
  HEADLESS_CONSOLE, TASK_NAME, UNINSTALL_TASK_NAME, headlessConsoleAvailable, parseSchtasksQuery, renderSchtasksChange, renderSchtasksCreate, renderSchtasksDelete,
  renderSchtasksQuery, renderUninstallSweepCommands, renderUninstallSweeper, schedulePlatform, scheduleUninstallSweep, taskCommandLine,
} from "./schedule.ts";
import { assetUrlOk, parseManifest, platformKey, swapBinary } from "./update.ts";
import { detectCaps } from "./ui/ansi.ts";
import { normalizeCwd } from "./collectors/claude-local.ts";
import { rolloutDate } from "./collectors/codex-local.ts";
import { appSupport } from "./collectors/discovery.ts";
import { tccProtected } from "./attribution.ts";
import { interactiveTerminal, removeDataDir } from "./agent.ts";
import { ACTIVE_SETUP_ID, UPGRADE_CODE, activeSetupVersion, msiVersion, renderWxs } from "../scripts/msi.ts";
import { renderIco } from "../scripts/icon.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-win-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe("paths", () => {
  test("the home is %LOCALAPPDATA%\\Metermark, with a fallback under the profile", () => {
    expect(homeDir("win32", { LOCALAPPDATA: "C:\\Users\\dana\\AppData\\Local" }, "C:\\Users\\dana")).toBe(join("C:\\Users\\dana\\AppData\\Local", "Metermark"));
    expect(homeDir("win32", {}, "C:\\Users\\dana")).toBe(join("C:\\Users\\dana", "AppData", "Local", "Metermark"));
    // the other platforms' homes, joined with this host's separator (the test runs on Windows in CI too)
    expect(homeDir("darwin", { LOCALAPPDATA: "ignored" }, "/Users/dana")).toBe(join("/Users/dana", ".metermark"));
    expect(homeDir("linux", {}, "/home/dana")).toBe(join("/home/dana", ".metermark"));
  });

  test("the executable is metermark.exe; the release key is windows-x64", () => {
    expect(binaryName("win32")).toBe("metermark.exe");
    expect(binaryName("linux")).toBe("metermark");
    expect(platformKey("win32", "x64")).toBe("windows-x64");
    expect(platformKey("win32", "arm64")).toBeNull(); // no arm64 build yet
    const m = parseManifest({ version: "0.2.0", published_at: "now", assets: { "windows-x64": { url: "https://b/metermark-windows-x64.exe", sha256: "c".repeat(64), size: 70 } } });
    expect(m.assets["windows-x64"]).toEqual({ url: "https://b/metermark-windows-x64.exe", sha256: "c".repeat(64), size: 70 });
  });

  test("Electron user data lives under %APPDATA% on Windows", () => {
    expect(appSupport("Cursor", "win32", { APPDATA: "C:\\Users\\dana\\AppData\\Roaming" }, "C:\\Users\\dana")).toBe(join("C:\\Users\\dana\\AppData\\Roaming", "Cursor"));
    expect(appSupport("Cursor", "win32", {}, "C:\\Users\\dana")).toBe(join("C:\\Users\\dana", "AppData", "Roaming", "Cursor"));
    expect(appSupport("Code", "darwin", {}, "/Users/dana")).toBe(join("/Users/dana", "Library", "Application Support", "Code"));
    expect(appSupport("Code", "linux", { XDG_CONFIG_HOME: "/xdg" }, "/home/dana")).toBe(join("/xdg", "Code"));
  });

  test("collector path logic accepts backslashes", () => {
    expect(normalizeCwd("C:\\dev\\repo\\.claude\\worktrees\\agent-1\\src")).toBe("C:\\dev\\repo");
    expect(normalizeCwd("/Users/dana/dev/repo/.claude/worktrees/agent-1")).toBe("/Users/dana/dev/repo");
    expect(rolloutDate("C:\\Users\\dana\\.codex\\sessions\\2026\\09\\11\\rollout-x.jsonl")).toBe("2026-09-11");
    expect(rolloutDate("/home/dana/.codex/sessions/2026/09/10/rollout-y.jsonl")).toBe("2026-09-10");
    expect(rolloutDate(undefined)).toBeNull();
  });

  test("TCC protection is a macOS notion only", () => {
    expect(tccProtected("C:\\Users\\dana\\Documents\\proj", "win32", "C:\\Users\\dana")).toBe(false);
    // the macOS rule joins with the host separator, so the positive case only holds off Windows
    if (process.platform !== "win32") expect(tccProtected("/Users/dana/Documents/proj", "darwin", "/Users/dana")).toBe(true);
  });
});

describe("Task Scheduler", () => {
  const exe = "C:\\Users\\dana\\AppData\\Local\\Metermark\\bin\\metermark.exe";

  test("the platform is recognised and the task is per-user, every N minutes, replaced on reinstall", () => {
    expect(schedulePlatform("win32")).toBe("win32");
    expect(schedulePlatform("freebsd")).toBe("unsupported");
    expect(TASK_NAME).toBe("Metermark Agent");
    // hidden by default: conhost --headless hosts the run so no console window flashes every 15 minutes
    expect(renderSchtasksCreate({ command: [exe, "run"], intervalMinutes: 15 })).toEqual([
      "schtasks", "/Create", "/SC", "MINUTE", "/MO", "15", "/TN", "Metermark Agent", "/TR", `conhost.exe --headless ${exe} run`, "/F",
    ]);
    expect(renderSchtasksCreate({ command: [exe, "run"], intervalMinutes: 15 }, TASK_NAME, { hidden: false })[9]).toBe(`${exe} run`);
    const spaced = "C:\\Program Files\\Metermark\\metermark.exe";
    expect(taskCommandLine([spaced, "run"])).toBe(`"${spaced}" run`);
    expect(taskCommandLine([...HEADLESS_CONSOLE, spaced, "run"])).toBe(`conhost.exe --headless "${spaced}" run`);
    // no /RU and no /RP: it runs as the signing-in user with no stored password and never elevates
    const create = renderSchtasksCreate({ command: [exe, "run"], intervalMinutes: 0.2 });
    expect(create).not.toContain("/RU");
    expect(create[create.indexOf("/MO") + 1]).toBe("1"); // clamped to the scheduler's minimum
    expect(renderSchtasksCreate({ command: [exe, "run"], intervalMinutes: 100000 })[5]).toBe("1439");
  });

  test("the headless console is probed once, with the command the task will use", () => {
    const seen: string[][] = [];
    expect(headlessConsoleAvailable((cmd) => { seen.push(cmd); return { ok: true }; })).toBe(true);
    expect(seen).toEqual([["conhost.exe", "--headless", "cmd.exe", "/c", "exit 0"]]);
    expect(headlessConsoleAvailable(() => ({ ok: false }))).toBe(false);
  });

  test("pause, resume, delete and query are the documented schtasks verbs", () => {
    expect(renderSchtasksChange(false)).toEqual(["schtasks", "/Change", "/TN", "Metermark Agent", "/DISABLE"]);
    expect(renderSchtasksChange(true)).toEqual(["schtasks", "/Change", "/TN", "Metermark Agent", "/ENABLE"]);
    expect(renderSchtasksDelete()).toEqual(["schtasks", "/Delete", "/TN", "Metermark Agent", "/F"]);
    expect(renderSchtasksQuery()).toEqual(["schtasks", "/Query", "/TN", "Metermark Agent", "/FO", "LIST", "/V"]);
  });

  test("the verbose LIST output is read back: state, repeat interval, command line, last result", () => {
    const out = [
      "", "Folder: \\",
      "HostName:                             DANA-PC",
      "TaskName:                             \\Metermark Agent",
      "Next Run Time:                        9/11/2026 10:15:00 AM",
      "Status:                               Ready",
      "Logon Mode:                           Interactive only",
      "Last Run Time:                        9/11/2026 10:00:00 AM",
      "Last Result:                          0",
      "Author:                               DANA-PC\\dana",
      `Task To Run:                          ${exe} run`,
      "Scheduled Task State:                 Enabled",
      "Schedule Type:                        One Time Only, Minute",
      "Repeat: Every:                        0:15:00",
      "Repeat: Until: Time:                  None",
      "Repeat: Until: Duration:              Disabled",
    ].join("\r\n");
    const info = parseSchtasksQuery(out);
    expect(info).toEqual({ enabled: true, intervalMinutes: 15, status: "Ready", taskToRun: `${exe} run`, lastRunTime: "9/11/2026 10:00:00 AM", lastResult: 0 });
    expect(parseSchtasksQuery(out.replace("Enabled", "Disabled")).enabled).toBe(false);
    expect(parseSchtasksQuery(out.replace("Every:                        0:15:00", "Every:                        1:30:00")).intervalMinutes).toBe(90);
    // Windows Server 2022 (and some Windows 10/11 builds) spell the interval out instead
    expect(parseSchtasksQuery(out.replace("Every:                        0:15:00", "Every:                        0 Hour(s), 15 Minute(s)")).intervalMinutes).toBe(15);
    expect(parseSchtasksQuery(out.replace("Every:                        0:15:00", "Every:                        1 Hour(s), 30 Minute(s)")).intervalMinutes).toBe(90);
    expect(parseSchtasksQuery("").intervalMinutes).toBeNull();
  });
});

describe("managed configuration from the registry", () => {
  const HKLM = "HKLM\\SOFTWARE\\Policies\\Metermark";
  const HKCU = "HKCU\\SOFTWARE\\Policies\\Metermark";
  const REG_OUT = [
    "",
    `${HKLM}`,
    "    enrollment_key    REG_SZ    mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef",
    "    endpoint    REG_SZ    https://metermark.example/",
    "    user_email    REG_SZ    dana@corp.example",
    "    sync_interval_minutes    REG_DWORD    0x1e",
    "    content_mode    REG_SZ    metadata",
    "    update_channel    REG_SZ    managed",
    "    collectors    REG_MULTI_SZ    claude-code-local\\0cursor-local",
    "    identity_map    REG_SZ    {\"people\":[{\"person\":\"Dana\",\"canonical\":\"dana@corp.example\",\"emails\":[\"dana@home.example\"]}]}",
    "    (Default)    REG_SZ    Metermark policy",
    "    something_unknown    REG_BINARY    0102",
    "",
  ].join("\r\n");

  test("reg query output is parsed by type; DWORDs are hexadecimal, MULTI_SZ splits on \\0", () => {
    const raw = parseRegQuery(REG_OUT)!;
    expect(raw.enrollment_key).toBe("mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef");
    expect(raw.sync_interval_minutes).toBe(30);
    expect(raw.collectors).toEqual(["claude-code-local", "cursor-local"]);
    expect(raw["(Default)"]).toBeUndefined();
    expect(raw.something_unknown).toBeUndefined();
    expect(parseRegQuery("")).toBeNull();
    expect(parseRegQuery("ERROR: The system was unable to find the specified registry key or value.")).toBeNull();
    expect(parseRegQuery(`\r\n${HKLM}\r\n\r\n`)).toBeNull(); // the key exists but holds no value
  });

  test("the keys are machine then user; the machine policy wins key by key; nothing is read elsewhere", () => {
    expect([...MANAGED_REGISTRY_KEYS]).toEqual([HKLM, HKCU]);
    const readRegistry = (key: string) => (key === HKLM ? parseRegQuery(REG_OUT) : { user_email: "user@example.test", log_level: "debug", endpoint: "https://user.example" });
    const prefs = readManagedPrefs({ platform: "win32", readRegistry });
    expect(prefs.files).toEqual([HKLM, HKCU]);
    expect(prefs.values).toEqual({
      enrollment_key: "mm_enroll_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef", endpoint: "https://metermark.example", user_email: "dana@corp.example",
      sync_interval_minutes: 30, content_mode: "metadata", update_channel: "managed", collectors: ["claude-code-local", "cursor-local"],
      identity_map: { people: [{ person: "Dana", canonical: "dana@corp.example", emails: ["dana@home.example"], team: null }] },
      log_level: "debug", // only the user policy set it
    });
    expect(readManagedPrefs({ platform: "win32", readRegistry: () => null })).toEqual({ values: {}, files: [] });
    let asked = 0;
    expect(readManagedPrefs({ platform: "linux", readRegistry: () => { asked += 1; return { endpoint: "x" }; } })).toEqual({ values: {}, files: [] });
    expect(asked).toBe(0);
    // explicit keys read on any platform (tests, tooling)
    expect(readManagedPrefs({ platform: "darwin", regKeys: [HKCU], readRegistry: () => ({ endpoint: "https://k.example" }) }).values).toEqual({ endpoint: "https://k.example" });
  });
});

describe("setup without a terminal", () => {
  test("a browser sign-in needs somebody at a terminal on either end (what the Windows CI harness relies on)", () => {
    expect(interactiveTerminal({ isTTY: true }, { isTTY: true })).toBe(true);
    expect(interactiveTerminal({ isTTY: true }, { isTTY: false })).toBe(true); // `metermark setup | tee log`
    expect(interactiveTerminal({ isTTY: false }, { isTTY: true })).toBe(true);
    expect(interactiveTerminal({ isTTY: false }, { isTTY: false })).toBe(false); // a scheduled task, a fleet script, CI
    expect(interactiveTerminal({}, {})).toBe(false);
  });
});

describe("release manifest", () => {
  test("assets come over TLS, or from a loopback server for the CI harness", () => {
    expect(assetUrlOk("https://blob.example/releases/0.1.6/metermark-windows-x64.exe")).toBe(true);
    expect(assetUrlOk("http://127.0.0.1:8765/releases/0.1.6/metermark-windows-x64.exe")).toBe(true);
    expect(assetUrlOk("http://localhost/releases/x")).toBe(true);
    expect(assetUrlOk("http://blob.example/releases/x")).toBe(false);
    expect(assetUrlOk("http://127.0.0.1.evil.example/x")).toBe(false);
    expect(() => parseManifest({ version: "1", assets: { "windows-x64": { url: "http://blob.example/x", sha256: "a".repeat(64), size: 1 } } })).toThrow(/malformed/);
  });
});

describe("terminal", () => {
  test("a bare Windows console gets plain text; Windows Terminal, ConEmu and VS Code get colour", () => {
    const base = { isTTY: true, columns: 100, argv: [] as string[], platform: "win32" };
    expect(detectCaps({ ...base, env: {} }).color).toBe(0);
    expect(detectCaps({ ...base, env: { WT_SESSION: "abc" } }).color).toBe(3);
    expect(detectCaps({ ...base, env: { ConEmuANSI: "ON" } }).color).toBe(2);
    expect(detectCaps({ ...base, env: { TERM_PROGRAM: "vscode" } }).color).toBe(1);
    expect(detectCaps({ ...base, env: { TERM: "xterm-256color" } }).color).toBe(2);
    expect(detectCaps({ ...base, env: { WT_SESSION: "abc" }, isTTY: false }).color).toBe(0);
    expect(detectCaps({ ...base, env: { WT_SESSION: "abc", NO_COLOR: "" } }).color).toBe(0);
    expect(detectCaps({ ...base, env: { WT_SESSION: "abc" } }).unicode).toBe(true);
    expect(detectCaps({ ...base, env: {} }).unicode).toBe(false);
    // other platforms are untouched by the Windows rule
    expect(detectCaps({ ...base, platform: "linux", env: {} }).color).toBe(1);
  });
});

describe("fleet package (MSI)", () => {
  test("versions are numeric for Windows Installer and comma-separated for Active Setup", () => {
    expect(msiVersion("0.1.3")).toBe("0.1.3");
    expect(msiVersion("v1.2")).toBe("1.2.0");
    expect(msiVersion("1.2.3-beta.1")).toBe("1.2.3");
    expect(activeSetupVersion("0.1.3")).toBe("0,1,3");
  });

  test("the authoring installs per machine, puts the agent on PATH, and schedules per user through Active Setup", () => {
    const wxs = renderWxs({ version: "0.1.3", binary: "C:\\b\\metermark-windows-x64.exe", icon: "C:\\b\\Metermark.ico" });
    expect(wxs).toContain('xmlns="http://wixtoolset.org/schemas/v4/wxs"');
    expect(wxs).toContain(`UpgradeCode="${UPGRADE_CODE}"`);
    expect(wxs).toContain('Scope="perMachine"');
    expect(wxs).toContain("<MajorUpgrade ");
    expect(wxs).toContain('<StandardDirectory Id="ProgramFiles64Folder">');
    expect(wxs).toContain('Name="metermark.exe" KeyPath="yes"');
    expect(wxs).toContain('Name="PATH" Value="[INSTALLFOLDER]" Permanent="no" Part="last" Action="set" System="yes"');
    expect(wxs).toContain(`Key="SOFTWARE\\Microsoft\\Active Setup\\Installed Components\\${ACTIVE_SETUP_ID}"`);
    expect(wxs).toContain('Value="&quot;[INSTALLFOLDER]metermark.exe&quot; schedule --plain"');
    expect(wxs).toContain('Name="Version" Type="string" Value="0,1,3"');
    expect(wxs).toContain('<Icon Id="MetermarkIco" SourceFile="C:\\b\\Metermark.ico" />');
    expect(renderWxs({ version: "0.1.3", binary: "x.exe" })).not.toContain("ARPPRODUCTICON");
    // the MSI carries no configuration: the agent reads HKLM\SOFTWARE\Policies\Metermark itself
    expect(wxs).not.toContain("Policies\\Metermark");
  });

  test("the .ico is a valid PNG-bearing icon directory", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const ico = renderIco([{ size: 16, png }, { size: 256, png }]);
    const v = new DataView(ico.buffer);
    expect(v.getUint16(2, true)).toBe(1); // type: icon
    expect(v.getUint16(4, true)).toBe(2);
    expect(ico[6]).toBe(16); expect(ico[6 + 16]).toBe(0); // 256 is encoded as 0
    expect(v.getUint32(6 + 12, true)).toBe(6 + 32); // first image right after the directory
    expect(ico.slice(6 + 32, 6 + 32 + 7)).toEqual(png);
    expect(ico.byteLength).toBe(6 + 32 + 14);
  });
});

describe("files a running .exe locks", () => {
  test("swapBinary moves the running program aside on Windows and renames over it elsewhere", () => {
    const bin = join(dir, "metermark.exe");
    writeFileSync(bin, "old"); writeFileSync(`${bin}.new`, "new");
    swapBinary(`${bin}.new`, bin, "win32");
    expect(Bun.file(bin).size).toBe(3);
    expect(require("node:fs").readFileSync(bin, "utf8")).toBe("new");
    expect(require("node:fs").readFileSync(`${bin}.old`, "utf8")).toBe("old");
    writeFileSync(`${bin}.new`, "newer");
    swapBinary(`${bin}.new`, bin, "win32"); // the previous .old is replaced
    expect(require("node:fs").readFileSync(`${bin}.old`, "utf8")).toBe("new");
    const posix = join(dir, "metermark");
    writeFileSync(posix, "old"); writeFileSync(`${posix}.new`, "new");
    swapBinary(`${posix}.new`, posix, "linux");
    expect(require("node:fs").existsSync(`${posix}.old`)).toBe(false);
    expect(require("node:fs").readFileSync(posix, "utf8")).toBe("new");
  });

  test("uninstall removes everything but the running .exe now, and that later", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, "bin"), { recursive: true });
    mkdirSync(join(home, "logs"), { recursive: true });
    writeFileSync(join(home, "bin", "metermark.exe"), "exe");
    writeFileSync(join(home, "config.json"), "{}");
    writeFileSync(join(home, "logs", "agent.log"), "x");
    const fs = require("node:fs") as typeof import("node:fs");
    // off Windows schtasks is not there; the function must still clear what it can and report "later"
    const before = new Set(fs.readdirSync(tmpdir()).filter((f) => f.startsWith("metermark-uninstall-")));
    expect(removeDataDir(home, join(home, "bin", "metermark.exe"), "win32")).toBe("later");
    expect(fs.existsSync(join(home, "config.json"))).toBe(false);
    expect(fs.existsSync(join(home, "logs"))).toBe(false);
    expect(fs.existsSync(join(home, "bin", "metermark.exe"))).toBe(true);
    for (const f of fs.readdirSync(tmpdir()).filter((f) => f.startsWith("metermark-uninstall-") && !before.has(f))) fs.rmSync(join(tmpdir(), f), { force: true });
    expect(removeDataDir(home, join(home, "bin", "metermark.exe"), "darwin")).toBe("now");
    expect(fs.existsSync(home)).toBe(false);
  });

  test("the sweeper is a one-shot scheduled task: it waits, removes the directory, deletes its task and itself", () => {
    const script = renderUninstallSweeper("C:\\Users\\dana o'neil\\AppData\\Local\\Metermark");
    expect(script.split("\r\n")).toEqual([
      "Start-Sleep -Seconds 3",
      "Remove-Item -LiteralPath 'C:\\Users\\dana o''neil\\AppData\\Local\\Metermark' -Recurse -Force -ErrorAction SilentlyContinue",
      "schtasks /Delete /TN 'Metermark Uninstall' /F | Out-Null",
      "Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
      "",
    ]);
    const sweeper = "C:\\Users\\dana\\AppData\\Local\\Temp\\metermark-uninstall-1.ps1";
    const at = new Date(2026, 8, 12, 16, 58); // /ST is two minutes ahead, HH:MM
    const c = renderUninstallSweepCommands(sweeper, at);
    expect(c.create).toEqual(["schtasks", "/Create", "/TN", "Metermark Uninstall", "/SC", "ONCE", "/ST", "17:00", "/TR",
      `conhost.exe --headless powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ${sweeper}`, "/F"]);
    expect(c.run).toEqual(["schtasks", "/Run", "/TN", "Metermark Uninstall"]);
    expect(renderUninstallSweepCommands(sweeper, new Date(2026, 8, 12, 23, 59)).create[7]).toBe("00:01");
    expect(renderUninstallSweepCommands(sweeper, at, UNINSTALL_TASK_NAME, false).create[9]).toStartWith("powershell.exe");
    // the whole thing, with schtasks injected: the script is written, created, then run
    const calls: string[][] = [];
    const written = scheduleUninstallSweep("C:\\x\\Metermark", { tmp: dir, now: at, run: (cmd) => { calls.push(cmd); return { ok: true, out: "" }; } });
    expect(written.startsWith(join(dir, "metermark-uninstall-"))).toBe(true);
    expect(readFileSync(written, "utf8")).toContain("Remove-Item -LiteralPath 'C:\\x\\Metermark'");
    expect(calls.map((c) => c.slice(0, 2))).toEqual([["conhost.exe", "--headless"], ["schtasks", "/Create"], ["schtasks", "/Run"]]);
    expect(() => scheduleUninstallSweep("C:\\x\\Metermark", { tmp: dir, run: () => ({ ok: false, out: "denied" }) })).toThrow(/schtasks \/Create failed: denied/);
  });
});
