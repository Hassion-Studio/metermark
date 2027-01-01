#!/usr/bin/env bun
/**
 * The upgrade chain, end to end: a store built by the previous agent, opened by this one.
 *
 *   bun run scripts/upgrade-chain.ts --old <binary> --new <binary> [--transcripts <dir>]
 *
 * Both binaries run against a scratch HOME (their own config, credentials and store), a scratch Claude
 * Code config dir holding the transcripts, and the test suite's stub endpoint. Nothing under ~/.metermark
 * or ~/.claude is read or written. Without --transcripts, a fixture transcript is generated (the same shape
 * src/profile-shape.test.ts pins); with it, real transcripts on this machine are copied in read-only.
 *
 * What it asserts, in order:
 *   1. the old agent imports, labels, and syncs; its store has no profile columns and no profile_version
 *   2. the new agent's first `run` adds the columns and marks every transcript stale; each run re-reads at
 *      most REPROFILE_PER_RUN of them (a month of history spreads over the schedule) and syncs those rows;
 *      the store's PROFILE_VERSION settles only once none is left. Across the runs it takes: every session
 *      that has API usage is profiled (and only those), every label and identity survives byte for byte,
 *      and every re-derived row is re-uploaded with `thinking` and both versions
 *   3. one more `run` re-reads nothing that did not grow on disk and sends nothing
 *   4. the old agent can still open the migrated store
 * CI runs it with the old agent built from the PR's merge base (.github/workflows/ci.yml `upgrade-chain`).
 * That old agent may already write the current profile (a PR that does not bump PROFILE_VERSION): then the
 * chain asserts the no-op — nothing re-read, nothing re-sent — which is the other half of the contract.
 */
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { REPROFILE_PER_RUN } from "../src/pipeline.ts";
import { startStub } from "../src/test/stub-endpoint.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1] ?? "");
const OLD = args.get("old"), NEW = args.get("new");
if (!OLD || !NEW || !existsSync(OLD) || !existsSync(NEW)) { console.error("usage: upgrade-chain --old <binary> --new <binary> [--transcripts <dir>]"); process.exit(2); }

const ROOT = mkdtempSync(join(tmpdir(), "mm-upgrade-"));
const HOME = join(ROOT, "home"), CLAUDE = join(ROOT, "claude"), PROJECTS = join(CLAUDE, "projects", "-w-repo");
mkdirSync(HOME, { recursive: true }); mkdirSync(PROJECTS, { recursive: true });

// ---------- transcripts ----------

const SID = "0f0f0f0f-0000-4000-8000-000000000001";
/** One Claude Code transcript with every derived field: thinking counts, effort, tool calls, a subagent, incoming text. */
function fixtureTranscript(): void {
  let t = Date.parse("2026-08-20T10:00:00.000Z");
  const ts = () => new Date((t += 1000)).toISOString();
  const row = (o: Record<string, unknown>) => ({ timestamp: ts(), sessionId: SID, cwd: "/w/repo", gitBranch: "main", version: "2.1.270", ...o });
  const user = (content: unknown) => row({ type: "user", message: { role: "user", content } });
  const tool = (id: string) => user([{ type: "tool_result", tool_use_id: id, content: "x".repeat(2000) }]);
  const asst = (requestId: string, thinking: number, context: number, output: number, o: { effort?: string; tool?: string; model?: string } = {}) => row({
    type: "assistant", requestId, effort: o.effort ?? "high",
    message: { role: "assistant", model: o.model ?? "claude-fable-5", content: [{ type: "thinking", thinking: "…", signature: "s" }, { type: "text", text: "ok" }, ...(o.tool ? [{ type: "tool_use", id: o.tool, name: "Edit", input: { file_path: "/w/repo/a.ts" } }] : [])],
      usage: { input_tokens: 5, cache_read_input_tokens: context - 5, output_tokens: output, output_tokens_details: { thinking_tokens: thinking } } },
  });
  const main = [
    user("first ask"), asst("r1", 900, 20_000, 1100, { tool: "t1" }), tool("t1"), asst("r2", 0, 21_700, 60),
    user("second ask"), asst("r3", 3000, 22_400, 3200, { effort: "xhigh", tool: "t2" }), tool("t2"), asst("r4", 250, 23_100, 400, { effort: "xhigh" }),
    user("third ask"), asst("r6", 40, 24_500, 120, { effort: "medium" }),
  ];
  writeFileSync(join(PROJECTS, `${SID}.jsonl`), main.map((r) => JSON.stringify(r)).join("\n") + "\n");
  // a session with a prompt but no API usage: the collector must leave its profile null, not zero
  const quiet = "0f0f0f0f-0000-4000-8000-000000000002";
  writeFileSync(join(PROJECTS, `${quiet}.jsonl`), [{ ...user("nothing happened"), sessionId: quiet }, { ...row({ type: "system", subtype: "turn_duration", durationMs: 10 }), sessionId: quiet }].map((r) => JSON.stringify(r)).join("\n") + "\n");
}
const src = args.get("transcripts");
if (src) { for (const proj of readdirSync(src)) { const d = join(src, proj); if (statSync(d).isDirectory()) cpSync(d, join(CLAUDE, "projects", basename(d)), { recursive: true }); } }
else fixtureTranscript();

// ---------- the two agents, isolated ----------

const stub = startStub({ tokens: ["mm_chain_key"], quotaLimit: null });
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "", HOME, USERPROFILE: HOME, CLAUDE_CONFIG_DIR: CLAUDE,
  METERMARK_HOME: HOME, METERMARK_DB: join(HOME, "metermark.db"), METERMARK_ENDPOINT: stub.url, METERMARK_API_KEY: "mm_chain_key",
  METERMARK_NO_BROWSER: "1", METERMARK_UPDATE_CHANNEL: "managed", NO_COLOR: "1", TERM: "dumb",
};
async function agent(bin: string, ...a: string[]): Promise<{ code: number; out: string }> {
  const p = Bun.spawn([bin, ...a], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: out + err };
}
const db = () => new Database(join(HOME, "metermark.db"), { readonly: true });
const q = <T,>(sql: string, params: unknown[] = []): T => { const d = db(); try { return d.query(sql).get(...(params as never[])) as T; } finally { d.close(); } };
const last = (s: string) => s.trim().split("\n").filter(Boolean).pop() ?? "";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  · ${detail}` : ""}`); if (!ok) failed += 1; };

try {
  // ---- 1 · the old agent
  let r = await agent(OLD, "import", "--only", "claude-code");
  check("old agent imports", r.code === 0, last(r.out));
  const n = q<{ n: number }>("SELECT COUNT(*) n FROM sessions WHERE source='claude-code-local'").n;
  check("old store has sessions", n > 0, `${n}`);
  {
    // Label some rows the way the endpoint would. (A free plan labels nothing from before setup, so `classify` would find nothing.)
    const w = new Database(join(HOME, "metermark.db"));
    const ids = (w.query("SELECT session_id FROM sessions WHERE source='claude-code-local' ORDER BY session_id LIMIT 8").all() as { session_id: string }[]).map((x) => x.session_id);
    for (const id of ids) w.query("UPDATE sessions SET intent='fix-bug', intents_json='[{\"label\":\"fix-bug\",\"share\":1}]', label=?, work_relatedness='work', work_confidence=0.9, work_basis='model', classifier_model='mock-1', classified_at='2026-09-20T00:00:00.000Z', semantic_coverage='full' WHERE session_id=?").run(`old label ${id.slice(0, 6)}`, id);
    w.close();
    check("old store labeled", ids.length > 0, `${ids.length} rows`);
  }
  r = await agent(OLD, "sync");
  check("old agent syncs", r.code === 0 && stub.received.sessions.length === n, last(r.out));
  const oldCols = q<{ c: number }>("SELECT COUNT(*) c FROM pragma_table_info('sessions') WHERE name IN ('thinking_json','agent_version','profile_version')").c;
  const oldProfile = Number(q<{ v: string | null }>("SELECT (SELECT value FROM meta WHERE key='profile_version') v").v ?? 0);
  const oldVersion = (await agent(OLD, "--version")).out.trim();
  // Which old agent did we get? One from before profiles (a real upgrade) or one already at this profile (a no-op upgrade).
  const upgrade = oldCols === 0 || oldProfile < PROFILE_VERSION;
  console.log(`old agent ${oldVersion}: ${upgrade ? `profile v${oldProfile} → this agent writes v${PROFILE_VERSION}: a re-read is due` : `already at profile v${oldProfile}: nothing to re-derive, the chain must be a no-op`}`);
  if (upgrade) {
    check("old store has no profile columns, or an older profile version", oldCols === 0 || oldProfile < PROFILE_VERSION, `columns ${oldCols} · profile v${oldProfile}`);
    check("old rows carry no current profile", stub.received.sessions.every((s) => !("thinking" in s) || (s as unknown as Record<string, unknown>).profile_version !== PROFILE_VERSION));
  } else {
    check("old rows already carry this profile version", stub.received.sessions.every((s) => (s as unknown as Record<string, unknown>).profile_version === PROFILE_VERSION));
  }
  const labelsBefore = q<{ j: string }>("SELECT json_group_array(session_id || '|' || COALESCE(intent,'') || '|' || COALESCE(label,'') || '|' || COALESCE(classified_at,'')) j FROM (SELECT * FROM sessions WHERE source='claude-code-local' AND classified_at IS NOT NULL ORDER BY session_id)").j;
  const identBefore = q<{ j: string }>("SELECT json_group_array(session_id || '|' || COALESCE(user_email,'')) j FROM (SELECT * FROM sessions WHERE source='claude-code-local' ORDER BY session_id)").j;
  const stampsBefore = q<{ s: number }>("SELECT COUNT(*) s FROM import_files").s;

  // ---- 2 · the new agent: as many runs as the spread re-read needs
  stub.received.sessions.length = 0;
  const t0 = Date.now();
  r = await agent(NEW, "run");
  check("new agent's first run exits 0", r.code === 0, `${((Date.now() - t0) / 1000).toFixed(1)}s · ${last(r.out).replace(/ · log .*$/, "")}`);
  const firstRun = q<{ stale: number; v: string | null }>("SELECT (SELECT COUNT(*) FROM import_files WHERE stale = 1) stale, (SELECT value FROM meta WHERE key='profile_version') v");
  const perRun = Number(r.out.match(/imported (\d+)/)?.[1] ?? 0);
  const spread = upgrade && n > REPROFILE_PER_RUN;
  if (!upgrade) check("a no-op upgrade re-reads nothing and marks nothing stale", perRun === 0 && firstRun.stale === 0 && Number(firstRun.v) === PROFILE_VERSION, `imported ${perRun} · ${firstRun.stale} stale · profile_version = ${firstRun.v}`);
  else check(spread ? `first run re-read at most ${REPROFILE_PER_RUN} of ${n}, left the rest stale, and did not settle the version yet` : `first run re-read all ${n} (under the per-run cap) and settled the version`,
    spread ? perRun <= REPROFILE_PER_RUN && firstRun.stale > 0 && firstRun.v === null : firstRun.stale === 0 && firstRun.v != null, `imported ${perRun} · ${firstRun.stale} stale · profile_version = ${firstRun.v}`);
  let runs = 1;
  while (q<{ s: number }>("SELECT COUNT(*) s FROM import_files WHERE stale = 1").s > 0 && runs < 200) { r = await agent(NEW, "run"); runs += 1; if (r.code !== 0) break; }
  check(`the re-read finished over ${runs} run(s)`, r.code === 0 && q<{ s: number }>("SELECT COUNT(*) s FROM import_files WHERE stale = 1").s === 0, `${((Date.now() - t0) / 1000).toFixed(1)}s in all`);
  const a = q<{ cols: number; v: string | null; n: number; withUsage: number; profiled: number; missed: number; avs: number; av: string | null; pvs: number; pv: number | null; stamps: number }>(`SELECT
    (SELECT COUNT(*) FROM pragma_table_info('sessions') WHERE name IN ('thinking_json','agent_version','profile_version')) cols,
    (SELECT value FROM meta WHERE key='profile_version') v,
    (SELECT COUNT(*) FROM sessions WHERE source='claude-code-local') n,
    (SELECT COUNT(*) FROM sessions WHERE source='claude-code-local' AND api_requests > 0) withUsage,
    (SELECT COUNT(*) FROM sessions WHERE source='claude-code-local' AND thinking_json IS NOT NULL) profiled,
    (SELECT COUNT(*) FROM sessions WHERE source='claude-code-local' AND api_requests > 0 AND thinking_json IS NULL) missed,
    (SELECT COUNT(DISTINCT COALESCE(agent_version, '?')) FROM sessions WHERE source='claude-code-local') avs,
    (SELECT agent_version FROM sessions WHERE source='claude-code-local' LIMIT 1) av,
    (SELECT COUNT(DISTINCT COALESCE(profile_version, -1)) FROM sessions WHERE source='claude-code-local') pvs,
    (SELECT profile_version FROM sessions WHERE source='claude-code-local' LIMIT 1) pv,
    (SELECT COUNT(*) FROM import_files) stamps`);
  const newVersion = (await agent(NEW, "--version")).out.trim();
  check("profile columns added and profile_version stamped", a.cols === 3 && a.v != null && Number(a.v) >= 1, `meta profile_version = ${a.v}`);
  check("no session lost", a.n === n, `${a.n}`);
  check("every session with API usage profiled; sessions without stay null", a.missed === 0 && a.profiled === a.withUsage, `${a.profiled}/${a.withUsage} with usage · ${a.n - a.withUsage} without`);
  if (upgrade) check("every row stamped with this agent's version and the profile version", a.avs === 1 && a.av === newVersion && a.pvs === 1 && a.pv === Number(a.v), `${a.av} / v${a.pv}`);
  else check("rows keep the old agent's stamp: nothing was re-derived", a.avs === 1 && a.av === oldVersion && a.pv === PROFILE_VERSION, `${a.av} / v${a.pv}`);
  check("file stamps re-recorded", a.stamps >= stampsBefore, `${stampsBefore} → ${a.stamps}`);
  // Only the rows the old agent labeled: the new agent's run may label more (the stub answers canned labels), which is new work, not a lost label.
  const oldIds = JSON.stringify((JSON.parse(labelsBefore) as string[]).map((x) => x.split("|")[0]));
  const labelsAfter = q<{ j: string }>("SELECT json_group_array(session_id || '|' || COALESCE(intent,'') || '|' || COALESCE(label,'') || '|' || COALESCE(classified_at,'')) j FROM (SELECT * FROM sessions WHERE source='claude-code-local' AND session_id IN (SELECT value FROM json_each(?)) ORDER BY session_id)", [oldIds]).j;
  const newlyLabeled = q<{ n: number }>("SELECT COUNT(*) n FROM sessions WHERE source='claude-code-local' AND classified_at IS NOT NULL AND session_id NOT IN (SELECT value FROM json_each(?))", [oldIds]).n;
  check("the old agent's labels survived the re-read byte for byte", labelsAfter === labelsBefore, `${JSON.parse(labelsBefore).length} rows it labeled · ${newlyLabeled} labeled fresh by the new agent's run`);
  const identAfter = q<{ j: string }>("SELECT json_group_array(session_id || '|' || COALESCE(user_email,'')) j FROM (SELECT * FROM sessions WHERE source='claude-code-local' ORDER BY session_id)").j;
  check("identity survived the re-read", identAfter === identBefore);
  const up = stub.received.sessions.filter((s) => s.source === "claude-code-local") as unknown as Record<string, unknown>[];
  if (upgrade) {
    check("every re-derived row synced up again", up.length === n, `${up.length}/${n}`);
    check("uploaded rows carry thinking and both versions", up.length > 0 && up.every((s) => "thinking" in s && s.agent_version === newVersion && s.profile_version === Number(a.v)));
    if (PROFILE_VERSION >= 3) check("uploaded rows carry outcome kinds and a timeline (profile v3)", up.every((s) => "outcomes" in s && "timeline" in s) && up.some((s) => (s as unknown as { timeline: unknown }).timeline != null), `${up.filter((s) => (s as unknown as { timeline: unknown }).timeline != null).length}/${up.length} with a timeline`);
    check("uploaded profiles are numbers only", !/[a-z]{12,}/i.test(JSON.stringify(up.map((s) => s.thinking))));
    const measured = up.filter((s) => { const t = s.thinking as { regimes?: Record<string, unknown> } | null; return t && Object.keys(t.regimes ?? {}).length; }).length;
    check("at least one session has thinking regimes", measured > 0, `${measured}`);
  } else {
    // The old agent's stamps predate the @version suffix, so this agent re-sends once; the endpoint's content hash makes that a no-op write.
    check("a no-op upgrade re-sends each row at most once (unsuffixed stamps), with the same content", up.length <= n && up.every((s) => s.profile_version === PROFILE_VERSION), `${up.length}/${n} re-sent`);
  }

  // ---- 3 · steady state
  stub.received.sessions.length = 0;
  r = await agent(NEW, "run");
  const live = stub.received.sessions.map((s) => s.session_id);
  const liveOk = live.every((id) => Date.now() - Date.parse(q<{ e: string }>("SELECT ended_at e FROM sessions WHERE session_id = ?", [id]).e) < 30 * 60_000);
  check("one more run re-derives nothing (only sessions that grew on disk may re-import)", r.code === 0 && liveOk, `${live.length} re-imported`);

  // ---- 4 · downgrade
  r = await agent(OLD, "status");
  check("old agent still opens the migrated store", r.code === 0, r.out.split("\n").find((l) => /session/.test(l))?.trim() ?? last(r.out));
} catch (e) {
  // A thrown assertion setup (a column the "new" agent never created, a store it could not open) is a failed chain, not a crashed script.
  check("the chain ran to the end", false, (e as Error).message.split("\n")[0].slice(0, 160));
} finally {
  stub.stop();
  rmSync(ROOT, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} assertion(s) failed` : "\nupgrade chain: every assertion passed");
process.exit(failed ? 1 : 0);
