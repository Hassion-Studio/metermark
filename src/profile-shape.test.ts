/**
 * The profile-shape snapshot. What a collector derives from a transcript is versioned (src/db.ts
 * PROFILE_VERSION): a release that derives something new must bump it, or no existing store re-reads its
 * transcripts and old history never gains the new field. This test pins the derived shape of one fixed
 * transcript to a checked-in snapshot keyed by PROFILE_VERSION. Change what is derived and it fails until
 * the version is bumped — at which point the snapshot for the new version is written and must be committed.
 *
 *   UPDATE_PROFILE_SNAPSHOT=1 bun test src/profile-shape.test.ts
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSession } from "./collectors/claude-local.ts";
import { PROFILE_VERSION } from "./db.ts";

const SNAPSHOT = join(import.meta.dir, "fixtures", "profile-shape.snapshot.json");
const SID = "0f0f0f0f-0000-4000-8000-000000000001";

/** A short, deterministic Claude Code transcript exercising every derived field: thinking, effort, turns, tools, subagents, incoming text. */
function fixture(): { main: string; subagents: string[] } {
  let t = Date.parse("2026-08-20T10:00:00.000Z");
  const ts = () => new Date((t += 1000)).toISOString();
  const row = (o: Record<string, unknown>) => ({ timestamp: ts(), sessionId: SID, cwd: "/w/repo", gitBranch: "main", version: "2.1.270", ...o });
  const user = (content: unknown) => row({ type: "user", message: { role: "user", content } });
  const tool = (id: string) => user([{ type: "tool_result", tool_use_id: id, content: "x".repeat(2000) }]);
  const asst = (requestId: string, thinking: number, context: number, output: number, o: { effort?: string; tool?: string; model?: string; use?: { name: string; input: Record<string, unknown> } } = {}) => row({
    type: "assistant", requestId, effort: o.effort ?? "high",
    message: { role: "assistant", model: o.model ?? "claude-fable-5", content: [{ type: "thinking", thinking: "…", signature: "s" }, { type: "text", text: "ok" }, ...(o.tool ? [{ type: "tool_use", id: o.tool, ...(o.use ?? { name: "Edit", input: { file_path: "/w/repo/a.ts" } }) }] : [])],
      usage: { input_tokens: 5, cache_read_input_tokens: context - 5, output_tokens: output, output_tokens_details: { thinking_tokens: thinking } } },
  });
  const main = [
    user("first ask"), asst("r1", 900, 20_000, 1100, { tool: "t1" }), tool("t1"), asst("r2", 0, 21_700, 60),
    user("second ask"), asst("r3", 3000, 22_400, 3200, { effort: "xhigh", tool: "t2" }), tool("t2"), asst("r4", 250, 23_100, 400, { effort: "xhigh", tool: "t3" }), tool("t3"), asst("r5", 0, 23_800, 90, { effort: "xhigh" }),
    row({ type: "system", subtype: "turn_duration", durationMs: 12_000 }),
    user("third ask"), asst("r6", 40, 24_500, 120, { effort: "medium" }),
    // outputs beyond git: a decision record, a review, a ticket from an MCP tool
    user("fourth ask"), asst("r7", 0, 25_000, 80, { tool: "t4", use: { name: "Write", input: { file_path: "/w/repo/docs/adr/0007-queue.md" } } }), tool("t4"),
    asst("r8", 0, 25_300, 60, { tool: "t5", use: { name: "Bash", input: { command: "gh pr review 42 --approve" } } }), tool("t5"),
    asst("r9", 0, 25_600, 60, { tool: "t6", use: { name: "mcp__linear__create_issue", input: { title: "x" } } }), tool("t6"),
  ];
  const sub = [
    { ...user("delegated"), isSidechain: true }, { ...asst("s1", 0, 8_000, 200, { model: "claude-haiku-4-5-20251001", tool: "t9" }), isSidechain: true },
  ];
  const dir = mkdtempSync(join(tmpdir(), "mm-shape-"));
  const mainPath = join(dir, `${SID}.jsonl`), subPath = join(dir, "agent-1.jsonl");
  writeFileSync(mainPath, main.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(subPath, sub.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return { main: mainPath, subagents: [subPath] };
}

describe("profile shape", () => {
  test(`what the collector derives is pinned to PROFILE_VERSION ${PROFILE_VERSION}`, () => {
    const p = parseSession({ sessionId: SID, ...fixture() }, { email: "ada@test.example", userId: null, orgId: null, authMode: "oauth" }, null)!;
    const { record } = p;
    // Everything derived from the transcript's content, minus what depends on where or when it ran.
    const { source_path: _p, imported_at: _i, cwd: _c, ...derived } = record;
    const current = { profile_version: PROFILE_VERSION, derived };
    const snapshot = existsSync(SNAPSHOT) ? JSON.parse(readFileSync(SNAPSHOT, "utf8")) : null;
    if (process.env.UPDATE_PROFILE_SNAPSHOT === "1" || !snapshot) {
      writeFileSync(SNAPSHOT, JSON.stringify(current, null, 2) + "\n");
      return;
    }
    if (snapshot.profile_version !== PROFILE_VERSION) {
      throw new Error(`PROFILE_VERSION is ${PROFILE_VERSION} but the snapshot is for ${snapshot.profile_version}: run UPDATE_PROFILE_SNAPSHOT=1 bun test src/profile-shape.test.ts and commit src/fixtures/profile-shape.snapshot.json`);
    }
    expect(derived, `the collector derives something different from the same transcript, but PROFILE_VERSION is still ${PROFILE_VERSION}. Bump it in src/db.ts (so existing stores re-read their transcripts), then UPDATE_PROFILE_SNAPSHOT=1 bun test src/profile-shape.test.ts`).toEqual(snapshot.derived);
  });
});
