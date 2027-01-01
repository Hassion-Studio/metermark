import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addInvocation, addTurn, bucketFloor, bucketOf, emptyThinking, mergeThinking, octaves, quantile, thinkingReport } from "@metermark/core/thinking";
import { emptyRecord } from "./schema.ts";
import { fileSeen, getMeta, openDb, getSession, markFile, PROFILE_VERSION, PROFILE_VERSION_KEY, REPROFILE_MARKED_KEY, setMeta, settleProfileVersion, staleFiles, upsertSession } from "./db.ts";
import { parseSession } from "./collectors/claude-local.ts";

describe("thinking buckets", () => {
  test("every count lands in the bucket whose edges contain it, exact powers of two included", () => {
    for (const n of [1, 2, 3, 63, 64, 65, 123, 1023, 1024, 4096, 32768, 145180]) {
      const b = bucketOf(n);
      expect(bucketFloor(b)).toBeLessThanOrEqual(n);
      expect(bucketFloor(b + 1)).toBeGreaterThan(n);
    }
    expect(bucketOf(64)).toBe(24);
    expect(bucketOf(63)).toBe(23);
  });

  test("zero is its own bucket and sorts first in a quantile", () => {
    const p = emptyThinking();
    for (const t of [0, 0, 0, 100, 200]) addInvocation(p, "m|high", t);
    const r = p.regimes["m|high"];
    expect(r.zero).toBe(3);
    expect(quantile(r.hist, r.zero, 0.5)).toBe(0);
    expect(quantile({}, 0, 0.5)).toBeNull();
  });

  test("a quantile is within one quarter-octave of the exact one", () => {
    const p = emptyThinking();
    const xs = Array.from({ length: 2000 }, (_, i) => Math.round(30 * 1.004 ** i));
    for (const x of xs) addInvocation(p, "m|max", x);
    const r = p.regimes["m|max"];
    for (const q of [0.25, 0.5, 0.75, 0.9]) {
      const exact = xs[Math.ceil(q * xs.length) - 1];
      const got = quantile(r.hist, r.zero, q)!;
      expect(Math.abs(Math.log2(got / exact))).toBeLessThan(0.25);
    }
    expect(r.max).toBe(xs[xs.length - 1]);
  });

  test("quarter-octaves collapse exactly into power-of-two buckets; everything under 64 reads <64", () => {
    const p = emptyThinking();
    for (const t of [1, 40, 63, 64, 100, 127, 128, 3000]) addInvocation(p, "m|high", t);
    expect(octaves(p.regimes["m|high"].hist)).toEqual([{ below: 64, count: 3 }, { below: 128, count: 3 }, { below: 256, count: 1 }, { below: 4096, count: 1 }]);
  });

  test("a turn records how much of its thinking sat in its largest invocation", () => {
    const p = emptyThinking();
    addTurn(p, "m|high", [1000, 0, 1000, 6000]); // 8000 in the turn, 6000 in one run
    addTurn(p, "m|high", [0, 0]);
    const r = p.regimes["m|high"];
    expect(r.turns).toBe(2);
    expect(r.turn_zero).toBe(1);
    expect(r.frag["12"]).toEqual([1, 8000, 6000, 4, 3]); // 4096 ≤ 8000 < 8192
  });

  test("profiles add: a report over two sessions equals the report over their merge", () => {
    const a = emptyThinking(), b = emptyThinking();
    for (const t of [0, 10, 500]) addInvocation(a, "m|high", t);
    for (const t of [0, 0, 9000]) addInvocation(b, "m|high", t);
    addInvocation(b, "n|unknown", 7);
    b.unmeasured = 4;
    const rep = thinkingReport([{ started_at: "2026-08-01T10:00:00Z", thinking: a }, { started_at: "2026-08-02T10:00:00Z", thinking: b }, { started_at: "2026-08-02T11:00:00Z", thinking: null }]);
    expect(rep.coverage).toEqual({ measured: 7, unmeasured: 4, sessions: 3, sessions_measured: 2 });
    expect(rep.regimes.map((r) => r.regime)).toEqual(["m|high", "n|unknown"]);
    expect(rep.regimes[0].invocations).toBe(6);
    expect(rep.regimes[0].zero_share).toBe(0.5);
    expect(rep.regimes[0].max).toBe(9000);
    expect(rep.series.map((s) => `${s.day} ${s.regime}`)).toEqual(["2026-08-01 m|high", "2026-08-02 m|high", "2026-08-02 n|unknown"]);
    const merged = mergeThinking(mergeThinking(emptyThinking(), a), b);
    expect(thinkingReport([{ started_at: "2026-08-01T00:00:00Z", thinking: merged }]).regimes[0]).toEqual(rep.regimes[0]);
  });

  test("drift survives reweighting only when it is everywhere: one busy project cannot fake it", () => {
    const turnsOf = (key: string, n: number, thinking: number) => { const p = emptyThinking(); for (let i = 0; i < n; i++) { addInvocation(p, key, thinking); addTurn(p, key, [thinking]); } return p; };
    const s = (id: string, day: string, project: string, n: number, thinking: number) => ({ session_id: id, project, started_at: `${day}T10:00:00Z`, thinking: turnsOf("m|high", n, thinking) });
    // earlier: three projects at 2000. later: two still at 2000 with few turns, one busy project at 500.
    const rep = thinkingReport([
      s("a1", "2026-07-01", "A", 10, 2000), s("b1", "2026-07-02", "B", 10, 2000), s("c1", "2026-07-03", "C", 10, 2000),
      s("a2", "2026-08-01", "A", 5, 2000), s("b2", "2026-08-02", "B", 5, 2000), s("c2", "2026-08-03", "C", 90, 500),
    ], { splitAt: "2026-07-15T00:00:00Z" });
    const by = Object.fromEntries(rep.drift_by.map((d) => [d.weighting, d]));
    expect(by.turn.change!).toBeLessThan(-0.6); // 90 of 100 later turns are the busy project's
    expect(Math.abs(by.project.change!)).toBeLessThan(0.1); // two of three projects did not move
    expect([by.turn.n_earlier, by.turn.n_later, by.project.n_earlier, by.project.n_later, by.session.n_later, by.day.n_later]).toEqual([30, 100, 3, 3, 3, 3]);
    expect(by.invocation.n_later).toBe(100);
  });

  test("the trend covers every day between the first and last measured, and smooths across gaps", () => {
    const one = (day: string, thinking: number) => { const p = emptyThinking(); for (let i = 0; i < 50; i++) addInvocation(p, "m|high", thinking); return { started_at: `${day}T10:00:00Z`, thinking: p }; };
    const rep = thinkingReport([one("2026-08-01", 1000), one("2026-08-11", 100)]);
    expect(rep.trend.map((t) => t.day)).toEqual(Array.from({ length: 11 }, (_, i) => `2026-08-${String(i + 1).padStart(2, "0")}`));
    const p50 = rep.trend.map((t) => t.p50!);
    expect(p50[0]).toBeGreaterThan(900);
    expect(p50[10]).toBeLessThan(120);
    for (let i = 1; i < p50.length; i++) expect(p50[i]).toBeLessThanOrEqual(p50[i - 1]);
    expect(rep.drift_by).toEqual([]);
  });

  test("input scaling: median thinking and thinking per 1,000 incoming tokens by input size, each half beside it", () => {
    const p = (day: string, rows: [number, number][]) => { const t = emptyThinking(); for (const [incoming, thinking] of rows) addTurn(t, "m|high", [thinking], incoming); return { started_at: `${day}T10:00:00Z`, thinking: t }; };
    const rep = thinkingReport([p("2026-07-01", [[1500, 2000], [1800, 2200], [40_000, 8000]]), p("2026-08-01", [[1600, 1000], [50_000, 4000], [100, 0]])], { splitAt: "2026-07-15T00:00:00Z" });
    const by = Object.fromEntries(rep.input_scaling.map((x) => [x.input_below, x]));
    expect(rep.input_scaling.map((x) => x.input_below)).toEqual([128, 2048, 65536]);
    expect([by[2048].turns, by[65536].turns, by[128].p50]).toEqual([3, 2, 0]);
    expect(by[2048].per_1k!).toBeCloseTo(((2000 + 2200 + 1000) / (1500 + 1800 + 1600)) * 1000, 5);
    expect(by[65536].per_1k!).toBeLessThan(by[2048].per_1k! / 5); // 25× the text, nowhere near 25× the thinking
    expect(by[2048].later_p50!).toBeLessThan(by[2048].earlier_p50!);
    expect(by[128].earlier_p50).toBeNull();
  });
});

// ---------- the collector ----------

const SID = "11111111-2222-4333-8444-555555555555";
let clock = Date.parse("2026-08-20T10:00:00.000Z");
const ts = () => new Date((clock += 1000)).toISOString();
const user = (content: unknown, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: ts(), sessionId: SID, cwd: "/w/repo", message: { role: "user", content }, ...extra });
const toolResult = (id: string) => user([{ type: "tool_result", tool_use_id: id, content: "SECRET-TOOL-OUTPUT" }]);
function assistant(requestId: string, thinking: number | null, o: { effort?: string; tool?: string; model?: string; block?: "thinking" | "text" } = {}) {
  const content: unknown[] = o.block === "thinking" ? [{ type: "thinking", thinking: "SECRET-REASONING", signature: "sig" }] : [{ type: "text", text: "ok" }];
  if (o.tool) content.push({ type: "tool_use", id: o.tool, name: "Read", input: { file_path: "/w/repo/a.ts" } });
  return {
    type: "assistant", timestamp: ts(), sessionId: SID, requestId, version: "2.1.270", ...(o.effort ? { effort: o.effort } : {}),
    message: { role: "assistant", model: o.model ?? "claude-fable-5", content, usage: { input_tokens: 10, output_tokens: 50 + (thinking ?? 0), ...(thinking === null ? {} : { output_tokens_details: { thinking_tokens: thinking } }) } },
  };
}

function writeTranscript(rows: unknown[], subagent?: unknown[]): { main: string; subagents: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "mm-thinking-"));
  const main = join(dir, `${SID}.jsonl`);
  writeFileSync(main, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const subagents: string[] = [];
  if (subagent) { const p = join(dir, "agent-1.jsonl"); writeFileSync(p, subagent.map((r) => JSON.stringify(r)).join("\n") + "\n"); subagents.push(p); }
  return { main, subagents };
}

const identity = { email: "ada@test.example", userId: null, orgId: null, authMode: "oauth" as const };

describe("claude-code-local: delivered thinking", () => {
  test("counts each request once, splits turns at prompts, and keeps tool results inside the turn", () => {
    const f = writeTranscript([
      user("first ask"),
      assistant("req_1", 1200, { effort: "xhigh", tool: "tu_1", block: "thinking" }),
      assistant("req_1", 1200, { effort: "xhigh", tool: "tu_1" }), // same request, second content block row
      toolResult("tu_1"),
      assistant("req_2", 0, { effort: "xhigh", tool: "tu_2" }),
      toolResult("tu_2"),
      assistant("req_3", 300, { effort: "xhigh" }),
      user("<task-notification>done</task-notification>"), // not typed by a person, still a new turn
      assistant("req_4", 0, { effort: "xhigh" }),
      user("second ask"),
      assistant("req_5", 64, { effort: "max" }),
    ]);
    const p = parseSession({ sessionId: SID, ...f }, identity, null)!;
    const t = p.record.thinking!;
    expect(t.unmeasured).toBe(0);
    const x = t.regimes["claude-fable-5|xhigh"];
    expect([x.invocations, x.zero, x.tokens, x.max]).toEqual([4, 2, 1500, 1200]);
    expect([x.turns, x.turn_zero, x.turn_max]).toEqual([2, 1, 1500]);
    expect(x.frag["10"]).toEqual([1, 1500, 1200, 3, 2]);
    const m = t.regimes["claude-fable-5|max"];
    expect([m.invocations, m.turns, m.max]).toEqual([1, 1, 64]);
    expect(p.record.human_turns).toBe(2);
  });

  test("incoming text per turn is the context's growth less what the model wrote; first turn, compaction, and images are unknown", () => {
    const req = (id: string, thinking: number, context: number, output: number, tool?: string) => { const a = assistant(id, thinking, { effort: "high", tool }); a.message.usage = { input_tokens: 5, cache_read_input_tokens: context - 5, output_tokens: output, output_tokens_details: { thinking_tokens: thinking } } as never; return a; };
    const f = writeTranscript([
      user("first"), req("r1", 100, 20_000, 300),                                  // system prompt arrives here: unknown
      user("second"), req("r2", 50, 20_200 + 1_000, 150, "t1"),                    // kept 300-100=200 → 1,000 arrived
      toolResult("t1"), req("r3", 0, 21_200 + 100 + 3_000, 80),                    // kept 150-50=100 → 3,000 arrived: 4,000 this turn
      user("third"), req("r4", 10, 9_000, 40),                                     // context shrank: a compaction, unknown
      user([{ type: "text", text: "look" }, { type: "image", source: {} }]), req("r5", 10, 9_030 + 2_000, 40), // an image is not text: unknown
      user("fifth"), req("r6", 700, 11_060 + 500, 900),                            // 500 arrived
    ]);
    const r = parseSession({ sessionId: SID, ...f }, identity, null)!.record.thinking!.regimes["claude-fable-5|high"];
    expect(r.turns).toBe(5);
    expect(Object.fromEntries(Object.entries(r.input!).map(([k, v]) => [k, [v.turns, v.incoming, v.thinking]]))).toEqual({ "11": [1, 4000, 50], "8": [1, 500, 700] });
  });

  test("a response with no thinking count is unmeasured, not zero, and its turn stays out of the turn distribution", () => {
    const f = writeTranscript([
      user("ask"),
      assistant("req_1", null, { tool: "tu_1" }),
      toolResult("tu_1"),
      assistant("req_2", 500),
    ]);
    const t = parseSession({ sessionId: SID, ...f }, identity, null)!.record.thinking!;
    expect(t.unmeasured).toBe(1);
    const r = t.regimes["claude-fable-5|unknown"];
    expect([r.invocations, r.zero, r.turns]).toEqual([1, 0, 0]);
  });

  test("a transcript that reports nothing leaves only the unmeasured count", () => {
    const f = writeTranscript([user("ask"), assistant("req_1", null)]);
    expect(parseSession({ sessionId: SID, ...f }, identity, null)!.record.thinking).toEqual({ unmeasured: 1, regimes: {} });
  });

  test("subagent requests are invocations under their own model; turns stay the main thread's", () => {
    const f = writeTranscript(
      [user("ask"), assistant("req_1", 100, { effort: "high", tool: "tu_1" }), toolResult("tu_1"), assistant("req_2", 50, { effort: "high" })],
      [{ ...user("sub prompt"), isSidechain: true }, { ...assistant("req_s1", 0, { effort: "high", model: "claude-haiku-4-5-20251001" }), isSidechain: true }],
    );
    const t = parseSession({ sessionId: SID, ...f }, identity, null)!.record.thinking!;
    expect(t.regimes["claude-fable-5|high"].turns).toBe(1);
    expect(t.regimes["claude-haiku-4-5|high"]).toMatchObject({ invocations: 1, zero: 1, turns: 0 });
  });

  test("the profile is numbers only and survives the store", () => {
    const f = writeTranscript([user("ask SECRET-PROMPT"), assistant("req_1", 900, { effort: "high", tool: "tu_1", block: "thinking" }), toolResult("tu_1"), assistant("req_2", 10, { effort: "high" })]);
    const rec = parseSession({ sessionId: SID, ...f }, identity, null)!.record;
    expect(JSON.stringify(rec.thinking)).not.toContain("SECRET");
    const db = openDb(join(mkdtempSync(join(tmpdir(), "mm-thinking-db-")), "t.db"));
    upsertSession(db, rec);
    upsertSession(db, emptyRecord("no-profile", "codex-local", "openai", "codex"));
    expect(getSession(db, SID)!.thinking).toEqual(rec.thinking);
    expect(getSession(db, "no-profile")!.thinking).toBeNull();
    db.close();
  });

  test("a store behind the profile version forgets its transcript stamps once; a fresh store and a current one keep them", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mm-thinking-db-")), "v.db");
    let db = openDb(path);
    expect(getMeta(db, PROFILE_VERSION_KEY)).toBe(String(PROFILE_VERSION)); // fresh: stamped current, nothing to redo
    upsertSession(db, emptyRecord("cc-1", "claude-code-local"));
    upsertSession(db, emptyRecord("ot-1", "claude-code-otel"));
    markFile(db, "/t/cc-1.jsonl", "cc-1", 10, 1000);
    markFile(db, "otel:ot-1", "ot-1", 10, 1000);
    db.close();
    db = openDb(path); // current: stamps kept
    expect(fileSeen(db, "/t/cc-1.jsonl", 10, 1000)).toBe(true);
    // The next release bumps the constant. From this store's side that is: its settled version and its marker are both below it.
    setMeta(db, PROFILE_VERSION_KEY, String(PROFILE_VERSION - 1)); setMeta(db, REPROFILE_MARKED_KEY, String(PROFILE_VERSION - 1));
    db.close();
    db = openDb(path);
    expect(fileSeen(db, "/t/cc-1.jsonl", 10, 1000)).toBe(false); // read again on the next import
    expect(fileSeen(db, "otel:ot-1", 10, 1000)).toBe(true); // nothing on disk to re-derive an OTel row from
    expect(getSession(db, "cc-1")).not.toBeNull(); // the row itself is untouched
    expect(staleFiles(db)).toBe(1);
    expect(getMeta(db, PROFILE_VERSION_KEY)).toBe(String(PROFILE_VERSION - 1)); // not settled until the re-read is done, so an interrupted one resumes
    db.close();
    db = openDb(path); // reopening in between marks nothing new and settles nothing
    expect(staleFiles(db)).toBe(1);
    markFile(db, "/t/cc-1.jsonl", "cc-1", 10, 1000); db.close(); db = openDb(path); // and it does not re-mark what a run already re-read
    expect(staleFiles(db)).toBe(0);
    db.query("UPDATE import_files SET stale = 1 WHERE path = '/t/cc-1.jsonl'").run(); // put it back for the settle check below
    markFile(db, "/t/cc-1.jsonl", "cc-1", 10, 1000); // the import re-read it
    settleProfileVersion(db);
    expect(staleFiles(db)).toBe(0);
    expect(getMeta(db, PROFILE_VERSION_KEY)).toBe(String(PROFILE_VERSION));
    expect(fileSeen(db, "/t/cc-1.jsonl", 10, 1000)).toBe(true);
    db.close();
  });

  test("a store from before versioning gains the column, and its Claude Code transcripts are read again once", () => {
    const path = join(mkdtempSync(join(tmpdir(), "mm-thinking-db-")), "old.db");
    let db = openDb(path);
    upsertSession(db, emptyRecord("cc-1", "claude-code-local"));
    upsertSession(db, emptyRecord("ot-1", "claude-code-otel"));
    markFile(db, "/t/cc-1.jsonl", "cc-1", 10, 1000);
    markFile(db, "otel:ot-1", "ot-1", 10, 1000);
    db.close();
    const raw = new Database(path); raw.exec("ALTER TABLE sessions DROP COLUMN thinking_json"); raw.exec(`DELETE FROM meta WHERE key IN ('${PROFILE_VERSION_KEY}', '${REPROFILE_MARKED_KEY}')`); raw.close();
    db = openDb(path);
    expect(getSession(db, "cc-1")!.thinking).toBeNull();
    expect(fileSeen(db, "/t/cc-1.jsonl", 10, 1000)).toBe(false);
    expect(fileSeen(db, "otel:ot-1", 10, 1000)).toBe(true);
    db.close();
    db = openDb(path); // second open: nothing left to forget
    expect(fileSeen(db, "otel:ot-1", 10, 1000)).toBe(true);
    db.close();
  });
});
