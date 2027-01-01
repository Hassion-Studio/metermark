/**
 * Distill: turn the best sessions into rules the harness reads on every session.
 *
 * This is the lever that scales. You do not coach two hundred engineers; you change one file —
 * a repo's CLAUDE.md / AGENTS.md / Cursor rules — and every session on that repo inherits the
 * habit. The rules come from the exemplar sessions of a cohort: their human prompts are read on
 * the customer's plane (the content store if a tier is on, else the transcript on disk — never
 * from Metermark), redacted, and sent with the cohort's differential to the model, which returns
 * generic working rules and an opening-prompt skeleton. Nothing project-specific, no names, no
 * quoted prompts. Output lands in ~/.metermark/distilled/<intent>.md; `--apply <repo>` writes it
 * into the repo under a marked section that a later run replaces. Committing is the human's call.
 *
 * The loop closes with the same numbers that opened it: the cohort's $/outcome and practice means
 * before and after the file landed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { exemplars } from "./server/benchmarks.ts";
import { benchmarks } from "./server/benchmarks.ts";
import { readPromptsFor } from "./collectors/index.ts";
import { contentTier, contentDbPath, openContentDb, readStoredPrompts, redact } from "./content.ts";
import { samplePrompts } from "./classify/classifier.ts";
import { callText, DEFAULT_NLQ_MODEL, type Backend } from "./classify/backends.ts";
import { PRACTICE_KEYS } from "./schema.ts";
import { envVar, homeDir } from "./env.ts";

export function distillDir(): string { return envVar("DISTILLED") ?? join(homeDir(), "distilled"); }

export type Target = "claude" | "agents" | "cursor";
const TARGET_FILE: Record<Target, string> = { claude: "CLAUDE.md", agents: "AGENTS.md", cursor: join(".cursor", "rules", "metermark.md") };

const SYSTEM = `You distill how the most effective AI-coding sessions were driven into rules a coding agent reads at the start of every session (a CLAUDE.md / AGENTS.md block).
You are given, for one kind of work (the intent), the cohort numbers that separate the best sessions from the rest, and the human prompts from a few exemplar sessions — the ones with the best outcomes per dollar. Learn from how those prompts open, scope, check, and close the work.

Return markdown with exactly two sections:

## Working rules — <intent>
5 to 10 rules, imperative, one line each, each ending with the habit it encodes in brackets — one of [specified_upfront] [scoped_small] [used_tests] [verified_result] [iterated_blind] (the last meaning: this rule prevents blind re-prompting). Rules must be generic: about how to work, not about any project, file, tool name, person, or system. Prefer rules the exemplars actually demonstrate and the numbers support.

## Opening prompt
A short skeleton (5–10 lines) for starting this kind of session well, with <placeholders> for the specifics. Structure only — no content from the examples.

Hard rules: never quote or paraphrase a specific prompt; never include names, emails, hostnames, paths, URLs, secrets, product or repository names; never mention that examples were provided. Under 350 words. No preamble.`;

export interface DistillResult { intent: string; path: string | null; markdown: string; exemplars: number; prompts: number; source: "content-store" | "transcripts" | "mixed" }

function promptsFor(db: Database, sessionId: string, source: string, sourcePath: string | null, cdb: ReturnType<typeof openContentDb> | null): { prompts: string[]; from: "content-store" | "transcripts" } | null {
  if (cdb) { const p = readStoredPrompts(cdb, sessionId); if (p?.length) return { prompts: p, from: "content-store" }; }
  if (sourcePath) { try { const p = readPromptsFor(source, sourcePath); if (p.length) return { prompts: p, from: "transcripts" }; } catch { /* gone from disk */ } }
  return null;
}

export async function distill(db: Database, opts: { intent: string; limit?: number; from?: string | null; to?: string | null; model?: string; backend?: Backend; dryRun?: boolean }): Promise<DistillResult & { brief: string }> {
  const ex = exemplars(db, { from: opts.from, to: opts.to, limit: opts.limit ?? 5 }).find((c) => c.intent === opts.intent);
  if (!ex) throw new Error(`no exemplars for intent "${opts.intent}" — needs a cohort of ≥ 8 labeled sessions with outcomes and practice scores`);
  const cohort = benchmarks(db, { from: opts.from, to: opts.to }).cohorts.find((c) => c.intent === opts.intent)!;
  const cdb = contentTier() !== "labels" && existsSync(contentDbPath()) ? openContentDb() : null;
  const rows = db.query("SELECT session_id, source, source_path FROM sessions WHERE session_id IN (" + ex.exemplars.map(() => "?").join(",") + ")").all(...(ex.exemplars.map((e) => e.session_id) as never[])) as { session_id: string; source: string; source_path: string | null }[];
  const froms = new Set<string>(); const blocks: string[] = []; let nPrompts = 0;
  for (const e of ex.exemplars) {
    const r = rows.find((x) => x.session_id === e.session_id); if (!r) continue;
    const got = promptsFor(db, e.session_id, r.source, r.source_path, cdb); if (!got) continue;
    froms.add(got.from);
    const sample = samplePrompts(got.prompts).map(redact); nPrompts += sample.length;
    blocks.push(`### exemplar (${e.turns} prompts, ${e.outcomes} outcomes, $${e.cost.toFixed(2)}, practice: ${PRACTICE_KEYS.map((k) => `${k} ${Math.round((e.practice?.[k] ?? 0) * 100)}%`).join(", ")})\n` + sample.map((p, i) => `[${i + 1}] ${p.replace(/\s+/g, " ")}`).join("\n"));
  }
  if (!blocks.length) throw new Error("exemplar sessions have no readable prompts — transcripts gone from disk and no content tier on");
  const t = cohort.top, r = cohort.rest;
  const pct = (v: number | null | undefined) => v == null ? "—" : `${Math.round(v * 100)}%`;
  const brief = [
    `Intent: ${opts.intent}. Cohort of ${cohort.n} sessions.`,
    t && r ? `Top quartile vs rest: $/outcome ${t.cost_per_outcome?.toFixed(1) ?? "—"} vs ${r.cost_per_outcome?.toFixed(1) ?? "—"}; turns/outcome ${t.turns_per_outcome?.toFixed(1) ?? "—"} vs ${r.turns_per_outcome?.toFixed(1) ?? "—"}; premium-model share ${pct(t.premium_share)} vs ${pct(r.premium_share)}; subagent share ${pct(t.subagent_share)} vs ${pct(r.subagent_share)}.` : "",
    t?.practice && r?.practice ? `Practice, top vs rest: ${PRACTICE_KEYS.map((k) => `${k} ${pct(t.practice![k])} vs ${pct(r.practice![k])}`).join("; ")}.` : "",
    "", "Exemplar sessions' human prompts (sampled, redacted):", "", ...blocks,
  ].filter((x) => x !== undefined).join("\n");
  const source = froms.size === 2 ? "mixed" : (froms.values().next().value as "content-store" | "transcripts");
  if (opts.dryRun) return { intent: opts.intent, path: null, markdown: "", exemplars: blocks.length, prompts: nPrompts, source, brief };
  const model = opts.model ?? DEFAULT_NLQ_MODEL;
  const md = await callText({ system: SYSTEM, user: brief + "\n\nWrite the two sections.", model, maxTokens: 2000 }, opts.backend);
  const dir = distillDir(); mkdirSync(dir, { recursive: true });
  const path = join(dir, `${opts.intent}.md`);
  writeFileSync(path, `<!-- generated by metermark distill · ${new Date().toISOString()} · intent ${opts.intent} · ${blocks.length} exemplars, ${nPrompts} prompts read on this machine (${source}) · model ${model} -->\n\n${md}\n`);
  return { intent: opts.intent, path, markdown: md, exemplars: blocks.length, prompts: nPrompts, source, brief };
}

const MARK = (intent: string) => [`<!-- metermark:distilled:${intent} -->`, `<!-- /metermark:distilled:${intent} -->`] as const;

/** Write (or replace) the distilled block in a repo's harness file. Does not commit — that is the human's call. */
export function applyToRepo(repo: string, intent: string, markdown: string, target: Target = "claude"): { file: string; replaced: boolean } {
  const file = join(repo, TARGET_FILE[target]);
  const [open, close] = MARK(intent);
  const block = `${open}\n${markdown.trim()}\n${close}\n`;
  let text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const re = new RegExp(`${open.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${close.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`);
  const replaced = re.test(text);
  text = replaced ? text.replace(re, block) : (text.trimEnd() + (text.trim() ? "\n\n" : "") + block);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return { file, replaced };
}

export function listDistilled(): { intent: string; markdown: string; generated_at: string | null; exemplars: number | null }[] {
  const dir = distillDir(); if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const md = readFileSync(join(dir, f), "utf8");
    return { intent: f.replace(/\.md$/, ""), markdown: md.replace(/^<!--[\s\S]*?-->\n*/, ""), generated_at: md.match(/distill · ([^ ]+)/)?.[1] ?? null, exemplars: Number(md.match(/· (\d+) exemplars/)?.[1] ?? NaN) || null };
  });
}
