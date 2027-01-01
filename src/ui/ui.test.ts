import { describe, expect, test } from "bun:test";
import { PLAIN, detectCaps, stripAnsi, styleFor, truncate, visibleWidth, type Caps } from "./ansi.ts";
import { bar, box, fmtDuration, fmtRelative, header, keyValues, quotaLine, section, stepLine, table, themeFor, wrap } from "./render.ts";
import { createUI, plainUI } from "./live.ts";

const RICH: Caps = { color: 3, unicode: true, tty: true, links: true, columns: 80 };
const NOCOLOR: Caps = { color: 0, unicode: true, tty: false, links: false, columns: 80 };
const ESC = "\u001b";

describe("capabilities", () => {
  test("a pipe, NO_COLOR, TERM=dumb and --plain all mean no color and no animation", () => {
    expect(detectCaps({ env: { TERM: "xterm-256color", COLORTERM: "truecolor" }, isTTY: false, argv: [] }).color).toBe(0);
    expect(detectCaps({ env: { TERM: "xterm-256color", NO_COLOR: "" }, isTTY: true, argv: [] }).color).toBe(0);
    expect(detectCaps({ env: { TERM: "dumb" }, isTTY: true, argv: [] })).toMatchObject({ color: 0, unicode: false, links: false });
    expect(detectCaps({ env: { TERM: "xterm-256color" }, isTTY: true, argv: ["bun", "cli", "--plain"] }).color).toBe(0);
  });
  test("truecolor, 256 and 16 are told apart; Terminal.app gets no OSC 8", () => {
    expect(detectCaps({ env: { TERM: "xterm-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8" }, isTTY: true, argv: [], platform: "linux" })).toMatchObject({ color: 3, unicode: true, links: true });
    expect(detectCaps({ env: { TERM: "xterm-256color", LANG: "C" }, isTTY: true, argv: [], platform: "linux" })).toMatchObject({ color: 2, unicode: false });
    expect(detectCaps({ env: { TERM: "xterm" }, isTTY: true, argv: [] }).color).toBe(1);
    expect(detectCaps({ env: { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, isTTY: true, argv: [] }).links).toBe(false);
    expect(detectCaps({ env: { TERM: "xterm-256color", FORCE_COLOR: "3" }, isTTY: false, argv: [] })).toMatchObject({ color: 3, tty: false });
  });
});

describe("styles", () => {
  test("no color means the text is returned untouched", () => {
    const s = styleFor(PLAIN);
    expect(s.bold("x")).toBe("x");
    expect(s.brand("x")).toBe("x");
    expect(s.badge("brand", "ABCD-EFGH")).toBe("[ ABCD-EFGH ]");
    expect(s.link("https://mm.example.com/dashboard", "your dashboard")).toBe("your dashboard (https://mm.example.com/dashboard)");
    expect(s.link("https://mm.example.com")).toBe("https://mm.example.com");
  });
  test("truecolor uses the brand hex; 256-color falls back to the palette index; links use OSC 8", () => {
    expect(styleFor(RICH).brand("x")).toBe(`${ESC}[38;2;59;63;242mx${ESC}[39m`);
    expect(styleFor({ ...RICH, color: 2 }).brand("x")).toBe(`${ESC}[38;5;63mx${ESC}[39m`);
    expect(styleFor({ ...RICH, color: 1 }).ok("x")).toBe(`${ESC}[32mx${ESC}[39m`);
    const link = styleFor(RICH).link("https://mm.example.com", "site");
    expect(link.startsWith(`${ESC}]8;;https://mm.example.com${ESC}\\`)).toBe(true);
    expect(stripAnsi(link)).toBe("site");
  });
  test("width and truncation ignore escapes and keep them intact", () => {
    const s = styleFor(RICH);
    const styled = s.brand("Metermark") + " " + s.muted("0.1.0");
    expect(visibleWidth(styled)).toBe(15);
    expect(stripAnsi(truncate(styled, 8))).toBe("Meterma…");
    expect(truncate("plain text here", 6)).toBe("plain…");
    expect(truncate("short", 10)).toBe("short");
    expect(visibleWidth("日本")).toBe(4);
  });
});

describe("renderers (no color)", () => {
  const t = themeFor(NOCOLOR);
  test("header, section and step lines read as designed", () => {
    expect(header(t, "0.1.1", "mm.example.com")).toBe("◆ Metermark 0.1.1  mm.example.com");
    expect(section(t, "Sign in")).toMatch(/^\nSign in ─+$/);
    expect(stepLine(t, { state: "ok", label: "Signed in", detail: "dana@x.io", meta: "1.2s" })).toMatch(/^  ✓ Signed in · dana@x\.io\s+1\.2s$/);
    expect(stepLine(t, { state: "fail", label: "Sync", detail: "endpoint unreachable" })).toBe("  ✗ Sync · endpoint unreachable");
    expect(stepLine(t, { state: "skip", label: "Schedule", detail: "--no-schedule" })).toBe("  – Schedule · --no-schedule");
    expect(stepLine(t, { state: "running", label: "Waiting", frame: 3 })).toBe("  ⠸ Waiting");
  });
  test("ascii symbols when unicode is off", () => {
    const a = themeFor({ ...NOCOLOR, unicode: false });
    expect(header(a, "0.1.1")).toBe("# Metermark 0.1.1");
    expect(stepLine(a, { state: "ok", label: "Done" })).toBe("  + Done");
    expect(bar(a, 2, 4, { width: 8 })).toBe("  ####----  2/4");
  });
  test("bars count and clamp", () => {
    expect(bar(t, 5, 20, { width: 10, label: "Classify", suffix: "~4s left" })).toBe("  Classify  ███░░░░░░░  5/20  ~4s left");
    expect(bar(t, 30, 20, { width: 10 })).toBe("  ██████████  30/20");
    expect(bar(t, 3, 0, { width: 10 })).toBe("  ░░░░░░░░░░  3");
  });
  test("tables align, right-justify numbers and truncate the flex column", () => {
    const cols = [{ key: "tool", title: "Tool", flex: true }, { key: "n", title: "Sessions", align: "right" as const }, { key: "who", title: "Identity" }];
    const rows = [{ tool: "Claude Code", n: "144", who: "dana@studio.example" }, { tool: "Codex", n: "83", who: "dana@notebooks.example" }];
    const lines = table(t, cols, rows, { width: 80 });
    expect(lines[0]).toBe("  Tool         Sessions  Identity");
    expect(lines[1]).toBe("  Claude Code       144  dana@studio.example");
    expect(lines[2]).toBe("  Codex              83  dana@notebooks.example");
    const narrow = table(t, cols, rows, { width: 34 });
    expect(narrow[1].length).toBeLessThanOrEqual(34);
    expect(narrow[1]).toContain("…");
    expect(narrow.every((l) => visibleWidth(l) <= 34)).toBe(true);
  });
  test("boxes wrap long lines to the width and keep the title in the rule", () => {
    const lines = box(t, ["Your dashboard: https://mm.example.com/dashboard", "a ".repeat(40).trim()], { title: "Done", width: 40 });
    expect(lines[0].startsWith("  ╭─ Done ─")).toBe(true);
    expect(lines[0].endsWith("╮")).toBe(true);
    expect(visibleWidth(lines[0])).toBe(40);
    expect(lines.at(-1)).toBe(`  ╰${"─".repeat(36)}╯`);
    expect(lines.every((l) => visibleWidth(l) === visibleWidth(lines[0]))).toBe(true);
    expect(lines.length).toBeGreaterThan(4);
    expect(wrap("one two three four", 9)).toEqual(["one two", "three", "four"]);
  });
  test("key/value blocks, the quota line and relative times", () => {
    expect(keyValues(t, [["Account", "dana@x.io"], ["Plan", "Free"]])).toEqual(["  Account  dana@x.io", "  Plan     Free"]);
    expect(quotaLine(t, 20, 50, "2026-10-01")).toBe("█████░░░░░░░ 20/50 labels used this month · resets 2026-10-01");
    expect(quotaLine(t, 3, null)).toBe("3 labels this month · unlimited");
    const now = Date.parse("2026-09-11T02:00:00.000Z");
    expect(fmtRelative("2026-09-11T01:57:00.000Z", now)).toBe("3 minutes ago");
    expect(fmtRelative("2026-09-11T02:12:00.000Z", now)).toBe("in 12 minutes");
    expect(fmtRelative("2026-08-01T00:00:00.000Z", now)).toBe("2026-08-01");
    expect(fmtRelative(null, now)).toBe("never");
    expect(fmtDuration(850)).toBe("850ms");
    expect(fmtDuration(1234)).toBe("1.2s");
    expect(fmtDuration(65_000)).toBe("1m 05s");
  });
});

describe("live layer", () => {
  test("without a TTY every step prints exactly once, settled, with no escape codes", () => {
    let out = "";
    let clock = 1000;
    const ui = createUI({ caps: NOCOLOR, sink: { write: (s) => { out += s; } }, now: () => clock });
    ui.header("0.1.1");
    ui.section("Import");
    const s = ui.step("Claude Code", "reading…");
    s.update("144 sessions");
    s.note("identity dana@studio.example");
    clock += 3100;
    s.done("144 sessions");
    const p = ui.progress("Classify", 20);
    p.tick(10); clock += 2000; p.tick(20); p.done("20 sessions labeled");
    ui.mark("skip", "Schedule", "--no-schedule");
    ui.close();
    expect(out).not.toContain(ESC);
    const lines = out.split("\n").filter(Boolean);
    expect(lines[0]).toBe("◆ Metermark 0.1.1");
    expect(lines[1]).toMatch(/^Import ─+$/);
    expect(lines[2]).toMatch(/^  ✓ Claude Code · 144 sessions\s+3\.1s$/);
    expect(lines[3]).toBe("      identity dana@studio.example");
    expect(lines[4]).toMatch(/^  ✓ Classify · 20 sessions labeled\s+2\.0s$/);
    expect(lines[5]).toBe("  – Schedule · --no-schedule");
    expect(out.match(/Claude Code/g)?.length).toBe(1);
  });
  test("on a TTY the running step is redrawn in place and the cursor is restored", () => {
    let out = "";
    const ui = createUI({ caps: RICH, sink: { write: (s) => { out += s; } }, fps: 1000 });
    const s = ui.step("Waiting for you to confirm");
    s.done("signed in");
    ui.close();
    expect(out).toContain(`${ESC}[?25l`);
    expect(out).toContain(`\r${ESC}[2K`);
    expect(out.endsWith(`${ESC}[?25h`)).toBe(true);
    expect(stripAnsi(out)).toContain("✓ Waiting for you to confirm · signed in");
  });
  test("plainUI feeds single plain lines to a logger", () => {
    const lines: string[] = [];
    const ui = plainUI((l) => lines.push(l), RICH);
    ui.step("Import").done("3 sessions");
    ui.mark("ok", "Sync", "3 rows");
    expect(lines.map((l) => l.replace(/\s+\d+ms$/, ""))).toEqual(["✓ Import · 3 sessions", "✓ Sync · 3 rows"]);
    expect(lines.join("")).not.toContain(ESC);
  });
});
