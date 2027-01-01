/**
 * Outcome kinds and the session timeline (@metermark/core/outcomes): what each rule counts and ignores,
 * that only counts and offsets reach the record, that every transcript collector fills both, and that a
 * profile bump re-reads Codex and Cursor history too — including Cursor's whole-store stamp.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRecord } from "@metermark/core/schema";
import { kindOfPath, kindOfTool, kindsOfCommand, OutcomeTally, TimelineBuilder, TIMELINE_MAX_PER_TOOL, TIMELINE_MAX_PROMPTS } from "@metermark/core/outcomes";
import { parseRollout } from "./collectors/codex-local.ts";
import { tallyCursorTool } from "./collectors/cursor-local.ts";
import { fileSeen, getSession, markFile, openDb, PROFILE_VERSION, PROFILE_VERSION_KEY, REPROFILE_MARKED_KEY, setMeta, upsertSession } from "./db.ts";
import { scanOptions } from "./pipeline.ts";

describe("kinds", () => {
  test("files", () => {
    expect(kindOfPath("/w/repo/docs/adr/0042-queue.md")).toBe("decisions");
    expect(kindOfPath("notes/2026-09-12-sync.md")).toBe("decisions");
    expect(kindOfPath("/w/repo/specs/billing.md")).toBe("docs");
    expect(kindOfPath("README.md")).toBe("docs");
    expect(kindOfPath("/w/analysis/churn.ipynb")).toBe("analyses");
    expect(kindOfPath("/w/queries/weekly_active.sql")).toBe("analyses");
    expect(kindOfPath("/w/repo/db/migrations/0003_users.sql")).toBeNull(); // schema, not an analysis
    expect(kindOfPath("/w/prototypes/onboarding/index.html")).toBe("designs");
    expect(kindOfPath("brand/logo.fig")).toBe("designs");
    for (const p of ["/w/repo/src/app.ts", "/w/repo/node_modules/x/README.md", "/w/repo/CLAUDE.md", "/w/repo/.claude/commands/x.md", "/w/repo/CHANGELOG.md", "C:\\w\\repo\\dist\\README.md"]) expect(kindOfPath(p)).toBeNull();
  });
  test("commands", () => {
    expect(kindsOfCommand("gh pr review 12 --approve")).toEqual(["reviews"]);
    expect(kindsOfCommand("gh pr comment 12 --body-file /tmp/b")).toEqual(["reviews"]);
    expect(kindsOfCommand("gh issue create --title x && gh issue comment 3 -b y").sort()).toEqual(["reviews", "tickets"]);
    expect(kindsOfCommand("bq query --use_legacy_sql=false 'select 1'")).toEqual(["analyses"]);
    for (const c of ["gh pr view 12", "gh pr list", "git commit -m x", "ls docs/adr", "cat notes.md"]) expect(kindsOfCommand(c)).toEqual([]);
  });
  test("MCP tools: writes count, reads do not", () => {
    expect(kindOfTool("mcp__linear__create_issue")).toBe("tickets");
    expect(kindOfTool("mcp__github__create_pull_request_review")).toBe("reviews");
    expect(kindOfTool("mcp__slack__post_message")).toBe("reviews");
    expect(kindOfTool("mcp__notion__update_page")).toBe("docs");
    for (const t of ["mcp__linear__list_issues", "mcp__notion__search", "Read", "Edit", "Bash"]) expect(kindOfTool(t)).toBeNull();
  });
  test("a tally counts files once per path and commands per occurrence, and holds no text", () => {
    const t = new OutcomeTally();
    t.file("/w/docs/adr/1-x.md"); t.file("/w/docs/adr/1-x.md"); t.file("/w/SECRET-plan.md");
    t.command("gh pr review 1"); t.command("gh pr review 2");
    const r = t.result();
    expect(r).toEqual({ docs: 1, reviews: 2, decisions: 1 });
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });
});

describe("timeline", () => {
  test("offsets in seconds from the start, sorted; small tools fold into other", () => {
    const b = new TimelineBuilder();
    const at = (s: number) => new Date(Date.parse("2026-09-01T10:00:00Z") + s * 1000).toISOString();
    b.prompt(at(0)); b.prompt(at(90));
    for (const [name, s] of [["Read", 5], ["Read", 3], ["Edit", 40], ["Bash", 50], ["Grep", 60], ["Glob", 61], ["WebFetch", 70], ["Task", 80]] as const) b.tool(name, at(s));
    const t = b.build(at(0))!;
    expect(t.prompts).toEqual([0, 90]);
    expect(t.tools.Read).toEqual([3, 5]);
    expect(Object.keys(t.tools)).toHaveLength(6);
    expect(t.tools.other).toHaveLength(2);
  });
  test("caps thin evenly and keep the ends", () => {
    const b = new TimelineBuilder();
    for (let i = 0; i < 1000; i++) { b.prompt(new Date(i * 1000).toISOString()); b.tool("Read", new Date(i * 1000).toISOString()); }
    const t = b.build(new Date(0).toISOString())!;
    expect(t.prompts).toHaveLength(TIMELINE_MAX_PROMPTS);
    expect(t.tools.Read).toHaveLength(TIMELINE_MAX_PER_TOOL);
    expect([t.prompts[0], t.prompts.at(-1)]).toEqual([0, 999]);
    expect(JSON.stringify(t).length).toBeLessThan(2500);
  });
  test("nothing timed is null", () => { expect(new TimelineBuilder().build("2026-09-01T00:00:00Z")).toBeNull(); });
});

describe("collectors", () => {
  test("Codex: apply_patch files, shell commands and prompts land as kinds and offsets", () => {
    const dir = mkdtempSync(join(tmpdir(), "mm-codex-"));
    const f = join(dir, "rollout-2026-09-01T10-00-00-abc.jsonl");
    const ev = (s: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(Date.parse("2026-09-01T10:00:00Z") + s * 1000).toISOString(), type, payload });
    writeFileSync(f, [
      ev(0, "session_meta", { cwd: "/w/repo" }),
      ev(1, "event_msg", { type: "user_message", message: "write the spec" }),
      ev(5, "response_item", { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Add File: specs/billing.md\n+x\n*** End Patch" }),
      ev(9, "response_item", { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "gh issue create --title x"] }) }),
    ].join("\n") + "\n");
    const r = parseRollout(f, { email: "ada@test.example", userId: null, orgId: null, authMode: "oauth" }, null)!.record;
    expect(r.outcomes).toEqual({ docs: 1, tickets: 1 });
    expect(r.timeline).toEqual({ prompts: [1], tools: { apply_patch: [5], shell: [9] } });
  });
  test("Cursor: a tool call's params or raw args name the file and the command", () => {
    const t = new OutcomeTally();
    tallyCursorTool(t, "edit_file", { params: JSON.stringify({ relativeWorkspacePath: "docs/runbooks/deploy.md" }) });
    tallyCursorTool(t, "search_replace", { rawArgs: JSON.stringify({ file_path: "notebooks/churn.ipynb" }) });
    tallyCursorTool(t, "run_terminal_cmd", { rawArgs: JSON.stringify({ command: "gh pr review 9 --comment -b ok" }) });
    tallyCursorTool(t, "read_file", { rawArgs: JSON.stringify({ target_file: "docs/other.md" }) }); // read, not written
    tallyCursorTool(t, "edit_file", { rawArgs: "not json" });
    expect(t.result()).toEqual({ docs: 1, analyses: 1, reviews: 1 });
  });
  test("the store round-trips both fields", () => {
    const db = openDb(":memory:");
    const r = { ...emptyRecord("s1", "claude-code-local"), outcomes: { docs: 2 }, timeline: { prompts: [0, 30], tools: { Edit: [4] } } };
    upsertSession(db, r);
    expect(getSession(db, "s1")!.outcomes).toEqual({ docs: 2 });
    expect(getSession(db, "s1")!.timeline).toEqual(r.timeline);
    upsertSession(db, emptyRecord("s2", "codex-local", "openai", "codex"));
    expect([getSession(db, "s2")!.outcomes, getSession(db, "s2")!.timeline]).toEqual([{}, null]);
    db.close();
  });
});

describe("the v3 re-read", () => {
  test("Codex and Cursor stamps go stale with Claude Code's; Cursor's store stamp stays stale until its last composer is re-read", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mm-v3-")), "s.db");
    let db = openDb(path);
    upsertSession(db, emptyRecord("cx", "codex-local", "openai", "codex")); markFile(db, "/t/cx.jsonl", "cx", 10, 1000);
    for (const id of ["c1", "c2"]) { upsertSession(db, emptyRecord(id, "cursor-local", "cursor", "cursor")); markFile(db, `cursor:composer:${id}`, id, 3, 7); }
    markFile(db, "cursor:store", "", 100, 5000);
    setMeta(db, PROFILE_VERSION_KEY, String(PROFILE_VERSION - 1)); setMeta(db, REPROFILE_MARKED_KEY, String(PROFILE_VERSION - 1));
    db.close();
    db = openDb(path);
    expect(fileSeen(db, "/t/cx.jsonl", 10, 1000)).toBe(false);
    const store = [{ path: "cursor:store", size: 100, mtimeMs: 5000 }];
    const scan = scanOptions(db, false, () => {}, 2); // room for the store and one composer this run
    expect(scan.unchangedAll!(store)).toBe(false); // stale store: look inside
    expect(scan.unchangedAll!([{ path: "cursor:composer:c1", size: 3, mtimeMs: 7 }])).toBe(false);
    markFile(db, "cursor:composer:c1", "c1", 3, 7);
    expect(scan.unchangedAll!([{ path: "cursor:composer:c2", size: 3, mtimeMs: 7 }])).toBe(true); // past the cap: next run
    scan.remember!(store); // c2 still waits, so the store stays stale
    expect(scanOptions(db, false, () => {}, 2).unchangedAll!(store)).toBe(false);
    markFile(db, "cursor:composer:c2", "c2", 3, 7);
    scan.remember!(store);
    expect(fileSeen(db, "cursor:store", 100, 5000)).toBe(true);
    db.close();
  });
});
