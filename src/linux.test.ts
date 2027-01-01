/**
 * The Linux branches, exercised with the platform injected. What a Linux box actually does with them
 * — a systemd user timer, the installer, a run on an empty machine — is proven on Ubuntu by
 * .github/workflows/agent-linux.yml (scripts/ci/agent-linux.sh); what is pure data is pinned here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUI, PLAIN } from "./ui/index.ts";
import { homeDir } from "./env.ts";
import { effectiveConfig } from "./config.ts";
import { MANAGED_ETC_FILE, NOTHING_MANAGED, __setManagedPrefsForTests, managedConfigPaths, readJsonObject, readManagedPrefs } from "./managed.ts";
import { enableUserTimer, renderSystemdUnits, systemdUnavailableReason, systemdUserAvailable } from "./schedule.ts";
import { EXIT, NO_TERMINAL_HINT, cmdSetup, interactiveTerminal } from "./agent.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-linux-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); __setManagedPrefsForTests(null); });

describe("paths", () => {
  test("the home is ~/.metermark, or METERMARK_HOME when set (the installer's prefix)", () => {
    expect(homeDir("linux", {}, "/home/dana")).toBe("/home/dana/.metermark");
    expect(homeDir("linux", { METERMARK_HOME: "/opt/metermark" }, "/home/dana")).toBe("/opt/metermark");
    expect(homeDir("linux", { METERMARK_HOME: "" }, "/home/dana")).toBe("/home/dana/.metermark");
    expect(homeDir("darwin", { METERMARK_HOME: "/opt/metermark" }, "/Users/dana")).toBe("/opt/metermark");
  });

  test("managed configuration: /etc first, then the XDG config directory", () => {
    expect(managedConfigPaths({}, "/home/dana")).toEqual([MANAGED_ETC_FILE, "/home/dana/.config/metermark/config.json"]);
    expect(managedConfigPaths({ XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/dana")).toEqual(["/etc/metermark/config.json", "/tmp/xdg/metermark/config.json"]);
    expect(managedConfigPaths({ XDG_CONFIG_HOME: " " }, "/home/dana")[1]).toBe("/home/dana/.config/metermark/config.json");
  });
});

describe("managed configuration files (Linux)", () => {
  test("the machine file wins for a key both set; each file contributes the rest; junk is ignored", () => {
    const etc = join(dir, "etc-config.json");
    const user = join(dir, "user-config.json");
    writeFileSync(etc, JSON.stringify({ endpoint: "https://fleet.example/", sync_interval_minutes: 30, collectors: ["claude-code-local"], bogus: 1 }));
    writeFileSync(user, JSON.stringify({ endpoint: "https://user.example", log_level: "debug", content_mode: "nope" }));
    const p = readManagedPrefs({ platform: "linux", configFiles: [etc, user] });
    expect(p.files).toEqual([etc, user]);
    expect(p.values).toEqual({ endpoint: "https://fleet.example", sync_interval_minutes: 30, collectors: ["claude-code-local"], log_level: "debug" });
    const cfg = effectiveConfig({ METERMARK_ENDPOINT: "https://env.example", METERMARK_LOG: "error" }, { endpoint: "https://file.example" }, p);
    expect(cfg.endpoint).toBe("https://fleet.example");
    expect(cfg.log_level).toBe("debug");
    expect(cfg.sources.endpoint).toBe("managed");
    expect(cfg.sources.log_level).toBe("managed");
    expect(cfg.managed_files).toEqual([etc, user]);
  });

  test("missing, malformed, or non-object files read as nothing managed", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    const list = join(dir, "list.json");
    writeFileSync(list, "[1,2]");
    expect(readJsonObject(bad)).toBeNull();
    expect(readJsonObject(list)).toBeNull();
    expect(readJsonObject(join(dir, "absent.json"))).toBeNull();
    expect(readManagedPrefs({ platform: "linux", configFiles: [join(dir, "absent.json"), bad, list] })).toBe(NOTHING_MANAGED);
  });

  test("on macOS and Windows the Linux files are not consulted unless injected", () => {
    const etc = join(dir, "etc2.json");
    writeFileSync(etc, JSON.stringify({ endpoint: "https://fleet.example" }));
    expect(readManagedPrefs({ platform: "darwin", paths: [join(dir, "no.plist")] })).toBe(NOTHING_MANAGED);
    expect(readManagedPrefs({ platform: "win32", regKeys: [], configFiles: [etc] }).values.endpoint).toBe("https://fleet.example");
  });
});

describe("systemd", () => {
  test("the units run the binary from a oneshot service every N minutes", () => {
    const u = renderSystemdUnits({ command: ["/home/dana/.metermark/bin/metermark", "run"], intervalMinutes: 15 });
    expect(u.service).toContain("ExecStart=/home/dana/.metermark/bin/metermark run");
    expect(u.timer).toContain("OnUnitActiveSec=15min");
    expect(u.timer).toContain("WantedBy=timers.target");
  });

  test("a manager that does not search this XDG_CONFIG_HOME gets the units linked by absolute path", () => {
    const calls: string[][] = [];
    const manager = (cmd: string[]) => {
      calls.push(cmd);
      if (cmd[2] === "enable" && cmd[4] === "metermark-agent.timer") return { ok: false, out: "Failed to enable unit: Unit file metermark-agent.timer does not exist." };
      return { ok: true, out: "" };
    };
    expect(enableUserTimer("/tmp/x/.config/systemd/user", manager)).toEqual({ ok: true, linked: true });
    expect(calls).toEqual([
      ["systemctl", "--user", "enable", "--now", "metermark-agent.timer"],
      ["systemctl", "--user", "link", "/tmp/x/.config/systemd/user/metermark-agent.service"],
      ["systemctl", "--user", "enable", "--now", "/tmp/x/.config/systemd/user/metermark-agent.timer"],
    ]);
    expect(enableUserTimer("/tmp/x", () => ({ ok: true, out: "" }))).toEqual({ ok: true, linked: false });
    const down = enableUserTimer("/tmp/x", () => ({ ok: false, out: "Failed to connect to bus: No medium found" }));
    expect(down.ok).toBe(false);
    if (!down.ok) expect(down.reason).toContain("loginctl enable-linger");
  });

  test("no session bus is explained with the fix, not systemctl's text", () => {
    for (const out of ["Failed to connect to bus: No medium found", "Failed to connect to bus: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined", "spawn systemctl ENOENT", ""]) {
      const reason = systemdUnavailableReason(out);
      expect(reason).toContain("no systemd user session");
      expect(reason).toContain("loginctl enable-linger $USER");
    }
    expect(systemdUnavailableReason("Unit metermark-agent.timer has a bad unit file setting.")).toContain("systemctl --user is not usable: Unit metermark-agent.timer");
    expect(systemdUserAvailable(() => ({ ok: true, out: "PATH=/usr/bin" }))).toEqual({ ok: true, reason: null });
    const down = systemdUserAvailable(() => ({ ok: false, out: "Failed to connect to bus: No medium found" }));
    expect(down.ok).toBe(false);
    expect(down.reason).toContain("loginctl enable-linger");
  });
});

describe("setup without a terminal", () => {
  test("a pipe on both ends is not interactive; a terminal on either end is", () => {
    expect(interactiveTerminal({ isTTY: false }, { isTTY: false })).toBe(false);
    expect(interactiveTerminal({}, {})).toBe(false);
    expect(interactiveTerminal({ isTTY: true }, { isTTY: false })).toBe(true);
    expect(interactiveTerminal({ isTTY: false }, { isTTY: true })).toBe(true);
  });

  test("setup explains how to sign in and exits 2 instead of polling the device flow", async () => {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const saved = { ...process.env };
    process.env.METERMARK_DB = join(home, "metermark.db");
    process.env.METERMARK_LOG_FILE = join(home, "agent.log");
    process.env.METERMARK_CREDENTIALS = join(home, "credentials.json");
    process.env.METERMARK_CONFIG = join(home, "config.json");
    delete process.env.METERMARK_API_KEY;
    __setManagedPrefsForTests(NOTHING_MANAGED);
    let out = "";
    const ui = createUI({ caps: PLAIN, sink: { write: (s) => { out += s; } } });
    try {
      const code = await cmdSetup({ root: home, ui, interactive: false });
      expect(code).toBe(EXIT.notSignedIn);
      expect(out).toContain("Not signed in");
      expect(out).toContain("metermark login");
      expect(out).toContain(NO_TERMINAL_HINT);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      __setManagedPrefsForTests(null);
    }
  });
});
