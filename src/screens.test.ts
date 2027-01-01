import { describe, expect, test } from "bun:test";
import type { MeResponse } from "@metermark/core/wire";
import { createUI, visibleWidth, type Caps } from "./ui/index.ts";
import { QuotaExceededError } from "./api.ts";
import { accountSummary, cycleView, donePanel, helpScreen, hintFor, labelsLeft, quotaSummary, signInScreen, sourceName, statusScreen, type StatusData } from "./screens.ts";

const PLAIN: Caps = { color: 0, unicode: true, tty: false, links: false, columns: 80 };
const ESC = "\u001b";

/** A UI that writes to a string, with a clock the test advances. */
function harness(caps: Caps = PLAIN) {
  let out = "";
  let clock = 0;
  const ui = createUI({ caps, sink: { write: (s) => { out += s; } }, now: () => clock });
  return { ui, tick: (ms: number) => { clock += ms; }, lines: () => out.split("\n").map((l) => l.replace(/\s+$/, "")).filter(Boolean), raw: () => out };
}

const ME: MeResponse = {
  user: { id: "u_1", email: "dana@acme.example", name: "Dana" },
  org: { id: "o_1", slug: "u_1", name: "Dana (personal)", plan: "free", kind: "personal" },
  role: "owner",
  quota: { used: 20, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" },
};

describe("words", () => {
  test("account, quota and source names read as designed", () => {
    expect(accountSummary(ME)).toBe("dana@acme.example");
    expect(accountSummary({ ...ME, org: { ...ME.org, name: "Acme", kind: "company", plan: "team" } })).toBe("dana@acme.example · Acme");
    expect(quotaSummary(ME.quota)).toBe("20/50 labels used this month");
    expect(quotaSummary({ used: 3, limit: null, resets_at: "" })).toBe("unlimited labels");
    expect(labelsLeft(ME.quota)).toBe("30 labels left this month");
    expect(labelsLeft({ used: 60, limit: 50, resets_at: "" })).toBe("0 labels left this month");
    expect(sourceName("claude-code-local", "Claude Code · local history")).toBe("Claude Code");
    expect(sourceName("cursor-cli-local", "Cursor · CLI agent transcripts")).toBe("Cursor CLI");
    expect(sourceName("new-tool", "Windsurf · something")).toBe("Windsurf");
    expect(hintFor(2, "https://metermark.example")).toContain("metermark login");
    expect(hintFor(3, "https://metermark.example")).toContain("metermark.example");
  });
});

describe("setup flow (plain)", () => {
  test("sign in: where to create a key, then the check settles into the account", () => {
    const h = harness();
    h.ui.section("Sign in");
    const s = signInScreen(h.ui);
    s.onPrompt({ url: "https://metermark.example/settings", opened: true });
    s.onChecking();
    h.tick(4200);
    s.done(ME);
    const lines = h.lines();
    expect(lines[0]).toMatch(/^Sign in ─+$/);
    expect(lines[1]).toBe("  Create an API key in Settings, which is opening in your browser:");
    expect(lines[2]).toBe("  https://metermark.example/settings");
    expect(lines[3]).toBe("  Paste it here and press Enter. Nothing is shown as you paste.");
    expect(lines.at(-1)).toMatch(/^  ✓ Signed in as dana@acme\.example · 20\/50 labels used this month\s+4\.2s$/);
    expect(h.raw()).not.toContain(ESC);
  });

  test("a refused key is a red step with the reason", () => {
    const h = harness();
    const s = signInScreen(h.ui);
    s.onChecking();
    s.fail("The server did not accept that key.");
    expect(h.lines().at(-1)).toMatch(/^  ✗ Sign in · The server did not accept that key\./);
  });

  test("import rows, the classify bar, sync, and absent tools", () => {
    const h = harness();
    const v = cycleView(h.ui, { endpoint: "https://metermark.example" });
    v.importStart(["Claude Code", "Codex", "Cursor", "Cursor CLI"]);
    v.sourceStart({ id: "claude-code-local", label: "Claude Code · local history" });
    h.tick(1200);
    v.source({ id: "claude-code-local", label: "Claude Code · local history", present: true, sessionsOnDisk: 150, sessions: 144, parsed: 144, imported: 144, identities: ["dana@studio.example"], ms: 1200, error: null });
    v.sourceStart({ id: "codex-local", label: "Codex · local sessions" });
    h.tick(300);
    v.source({ id: "codex-local", label: "Codex · local sessions", present: true, sessionsOnDisk: 83, sessions: 83, parsed: 83, imported: 0, identities: ["dana@notebooks.example"], ms: 300, error: null });
    v.source({ id: "cursor-local", label: "Cursor · IDE chats", present: false, sessionsOnDisk: 0, sessions: 0, parsed: 0, imported: 0, identities: [], ms: 0, error: null });
    v.source({ id: "cursor-cli-local", label: "Cursor · CLI agent transcripts", present: false, sessionsOnDisk: 0, sessions: 0, parsed: 0, imported: 0, identities: [], ms: 0, error: null });
    v.importDone({ imported: 144, skipped: 83, total: 227, seconds: 1.5, sources: [], reattributed: 0 });
    v.classifyStart(20);
    for (let i = 1; i <= 20; i += 1) { h.tick(600); v.classifyProgress(i, 20); }
    v.classifyDone({ attempted: 20, ok: 20, failed: 0, fromStore: 0, stopped: null, quota: { used: 20, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }, sync: null }, { backfillDays: 14, quota: null });
    v.syncStart({ sessions: 320, usage_days: 0 });
    h.tick(900);
    v.syncDone({ endpoint: "https://metermark.example", since: null, sessions: 320, unchanged: 0, usage_days: 0, pages: 2, last_sync: "x", dry_run: false });
    const lines = h.lines();
    expect(lines[0]).toMatch(/^Import ─+$/);
    expect(lines[1]).toMatch(/^  ✓ Claude Code · 144 sessions · 144 new · dana@studio\.example\s+1\.2s$/);
    expect(lines[2]).toMatch(/^  ✓ Codex       · 83 sessions · nothing new · dana@notebooks\.example\s+300ms$/);
    expect(lines[3]).toBe("  – Cursor, Cursor CLI · not on this machine");
    expect(lines[4]).toMatch(/^Classify ─+$/);
    expect(lines[5]).toMatch(/^  ✓ Classify · 20 sessions labeled · newest 14 days · 30 labels left this month\s+12s$/);
    expect(lines[6]).toMatch(/^Sync ─+$/);
    expect(lines[7]).toMatch(/^  ✓ Sync · 320 sessions → metermark\.example\s+900ms$/);
    expect(h.raw()).not.toContain(ESC);
    expect(h.raw().match(/Claude Code/g)?.length).toBe(1); // printed once, never redrawn without a TTY
  });

  test("a quota stop is a warning with the reset date; a failure is red with one hint", () => {
    const h = harness();
    const v = cycleView(h.ui, { endpoint: "https://metermark.example" });
    v.classifyStart(30);
    const stopped = new QuotaExceededError("https://metermark.example", { used: 50, limit: 50, resets_at: "2026-10-01T00:00:00.000Z" }, "monthly quota reached");
    v.classifyDone({ attempted: 30, ok: 12, failed: 0, fromStore: 0, stopped, quota: stopped.quota, sync: null }, { quota: null });
    v.syncStart({ sessions: 3, usage_days: 0 });
    v.failed("sync", "fetch failed", 3);
    const lines = h.lines();
    expect(lines[1]).toMatch(/^  ! Classify · 12 sessions labeled · monthly limit reached 50\/50 · resets 2026-10-01/);
    expect(lines[2]).toContain("Labeling pauses until the monthly limit resets");
    expect(lines[4]).toMatch(/^  ✗ Sync · fetch failed/);
    expect(lines[5]).toBe("  Could not reach metermark.example. Check the connection and run `metermark run`; the schedule retries on its own.");
  });

  test("a re-run reads clean: nothing new, no requests", () => {
    const h = harness();
    const v = cycleView(h.ui, { endpoint: "https://metermark.example" });
    v.idle();
    expect(h.lines()).toEqual(["Classify " + "─".repeat(69), "  – Classify · nothing new to label", "Sync " + "─".repeat(73), "  – Sync · nothing waiting · no requests made"]);
  });

  test("the Done panel is a box that fits a narrow terminal", () => {
    const h = harness({ ...PLAIN, columns: 48 });
    donePanel(h.ui, { dashboard: "https://metermark.example/dashboard", imported: 227, labeled: 20, synced: 320, quota: ME.quota, backfillDays: 14, quotaHit: false, cadence: "every 15 minutes" });
    const lines = h.lines();
    expect(lines[0]).toMatch(/^  ╭─ Done ─+╮$/);
    expect(lines.at(-1)).toMatch(/^  ╰─+╯$/);
    expect(lines.every((l) => visibleWidth(l) === visibleWidth(lines[0]))).toBe(true);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(48);
    const text = lines.join("\n");
    expect(text).toContain("https://metermark.example/dashboard");
    expect(text).toContain("20 sessions labeled from the last 14 days");
    expect(text).toContain("30 labels left this month");
    expect(text).toContain("metermark status");
    expect(text).toContain("metermark uninstall");
  });
});

describe("status panel (plain)", () => {
  const data: StatusData = {
    version: "0.1.1", binary: "/Users/dana/.metermark/bin/metermark", endpoint: "https://metermark.example",
    account: { kind: "ok", me: ME, via: "login" },
    identity: { email: "dev@example.com", source: "account", aliases: [{ alias: "dana@studio.example", tools: ["Claude Code"] }, { alias: "dana@notebooks.example", tools: ["Codex", "Cursor"] }] },
    managed: { values: [], files: [] },
    schedule: { platform: "darwin", installed: true, active: true, paused: false, intervalMinutes: 15, file: "/x", via: "launchd ai.metermark.agent", nextRunAt: "2026-09-11T02:12:00.000Z", lastRunAt: "2026-09-11T01:57:00.000Z", lastExit: 0 },
    state: { last_run_at: "2026-09-11T01:57:00.000Z", last_exit: 0, idle: true, version: "0.1.1" },
    sources: [
      { label: "Claude Code", sessions: 144, labeled: 20, identity: "dana@studio.example", lastSeen: "2026-09-11T00:00:00.000Z" },
      { label: "Codex", sessions: 83, labeled: 0, identity: "dana@notebooks.example", lastSeen: "2026-09-03T00:00:00.000Z" },
    ],
    store: { sessions: 227, cost: 1234.5, first: "2026-06-01T00:00:00.000Z", lastSync: "2026-09-11T01:57:00.000Z", pending: 0 },
    update: { status: "available", current: "0.1.1", latest: "0.1.2" },
    now: Date.parse("2026-09-11T02:00:00.000Z"),
  };
  test("account with a quota bar, the schedule and next run, the sources table, the update line", () => {
    const h = harness();
    statusScreen(h.ui, data);
    const lines = h.lines();
    expect(lines[0]).toBe("◆ Metermark 0.1.1  " + (process.env.HOME && "/Users/dana/.metermark/bin/metermark".startsWith(process.env.HOME) ? "~/.metermark/bin/metermark" : "/Users/dana/.metermark/bin/metermark"));
    expect(lines).toContain("  dana@acme.example · via login");
    expect(lines).toContain("  █████░░░░░░░ 20/50 labels used this month · resets 2026-10-01");
    expect(lines).toContain("  ✓ Active · every 15 minutes · launchd ai.metermark.agent");
    expect(lines).toContain("    next run in 12 minutes · last run 3 minutes ago · nothing new, no requests");
    expect(lines).toContain("  Tool         Sessions  Labeled  Identity                Last seen");
    expect(lines).toContain("  Claude Code       144       20  dana@studio.example     2 hours ago");
    expect(lines).toContain("  Codex              83        0  dana@notebooks.example  8 days ago");
    expect(lines).toContain("  227 sessions · $1,235 API-equivalent · since 2026-06-01 · last sync 3 minutes ago");
    expect(lines).toContain("  ! 0.1.2 is available · you have 0.1.1 · `metermark update`");
    expect(h.raw()).not.toContain(ESC);
  });
  test("signed out, paused, and no sessions are states, not errors", () => {
    const h = harness();
    statusScreen(h.ui, { ...data, account: { kind: "signed-out" }, schedule: { ...data.schedule, paused: true }, sources: [], update: { status: "up-to-date", current: "0.1.1" } });
    const lines = h.lines();
    expect(lines).toContain("  – Not signed in · `metermark login` (or set METERMARK_API_KEY)");
    expect(lines).toContain("  ! Paused · every 15 minutes · `metermark resume` restarts it · launchd ai.metermark.agent");
    expect(lines).toContain("  – No sessions yet · `metermark run` reads Claude Code, Codex and Cursor history");
    expect(lines).toContain("  ✓ 0.1.1 is the latest release");
  });
  test("ascii mode draws the same panel without unicode", () => {
    const h = harness({ ...PLAIN, unicode: false });
    statusScreen(h.ui, data);
    const text = h.raw();
    expect(text).not.toMatch(/[◆✓█░─·]/);
    expect(text).toContain("# Metermark 0.1.1");
    expect(text).toContain("+ Active . every 15 minutes");
  });
});

describe("help", () => {
  test("is grouped Everyday, Setup, Advanced with aligned commands", () => {
    const h = harness();
    helpScreen(h.ui, "0.1.1");
    const lines = h.lines();
    const groups = lines.filter((l) => /^[A-Z][a-z]+ ─+$/.test(l)).map((l) => l.split(" ")[0]);
    expect(groups).toEqual(["Everyday", "Setup", "Advanced", "Environment"]);
    expect(lines[0]).toBe("◆ Metermark 0.1.1  Know what your AI spend buys.");
    expect(lines.find((l) => l.includes("metermark status"))).toMatch(/^  metermark status\s{2,}the account/);
    expect(h.raw()).not.toContain(ESC);
  });
});
