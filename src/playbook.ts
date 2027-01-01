/**
 * Playbook: the benchmark differential, written up as instructions people can follow.
 *
 * Input is numbers only — the per-cohort top-quartile-vs-rest table, practice means, and the
 * exemplar sessions' 8-word labels. No prompt text, no session content, no names. That is what
 * makes it safe to share with a team: the model turns
 * "top quartile on fix-bug: 3.8 turns per commit, 79% verified, 82% premium" into "on a bug fix,
 * restate the failing behavior, then verify before you accept — and reach for the premium model,
 * the top quartile does". Every claim in the text traces to a number in the table it was given.
 *
 * Output is markdown in ~/.metermark/playbooks/<date>.md (+ latest.md), served at /api/playbook.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { benchmarks, exemplars, type Cohort, type Metrics } from "./server/benchmarks.ts";
import { callText, DEFAULT_NLQ_MODEL, type Backend } from "./classify/backends.ts";
import { PRACTICE_KEYS } from "./schema.ts";
import { envVar, homeDir } from "./env.ts";

export function playbookDir(): string { return envVar("PLAYBOOKS") ?? join(homeDir(), "playbooks"); }

const pct = (v: number | null | undefined) => v == null ? "—" : `${Math.round(v * 100)}%`;
const usd = (v: number | null | undefined) => v == null ? "—" : `$${v.toFixed(v < 10 ? 2 : 0)}`;
const num = (v: number | null | undefined, d = 1) => v == null ? "—" : v.toFixed(d);

function metricLines(m: Metrics | null): string {
  if (!m) return "  (not enough sessions)";
  const p = m.practice;
  return [
    `  sessions ${m.n} · spend ${usd(m.cost)} · outcomes ${m.outcomes} · $/outcome ${usd(m.cost_per_outcome)} · turns/outcome ${num(m.turns_per_outcome)}`,
    `  premium-model share ${pct(m.premium_share)} · cache share ${pct(m.cache_share)} · subagent share ${pct(m.subagent_share)}`,
    p ? `  practice (n=${m.practice_n}): ${PRACTICE_KEYS.map((k) => `${k} ${pct(p[k])}`).join(" · ")}` : "  practice: not scored",
  ].join("\n");
}

/** The numbers-only brief the model writes from. Also what `--dry-run` prints, so a reader can check every claim. */
export function differentialBrief(db: Database, opts: { from?: string | null; to?: string | null; team?: string | null }): { brief: string; cohorts: Cohort[]; sessions: number } {
  const b = benchmarks(db, opts);
  const ex = exemplars(db, { ...opts, limit: 3 });
  const lines: string[] = [
    `Period: ${opts.from ?? "all history"} → ${opts.to ?? "now"}${opts.team ? ` · team ${opts.team}` : ""}`,
    `Labeled human sessions: ${b.sessions}. Cohorts with ≥ ${b.min_n} sessions are compared; smaller ones are listed as too small.`,
    `Ranking inside a cohort: outcomes (commits + PRs) per dollar, ties to fewer turns per outcome. "Top" is the top quartile of sessions; "rest" is everyone else in the cohort.`,
    `Practice scores are 0–100% means from a rubric the classifier applies per session: specified_upfront, scoped_small, used_tests, verified_result, iterated_blind (a flaw — lower is better).`,
    "",
  ];
  for (const c of b.cohorts) {
    lines.push(`## cohort: ${c.intent} (${c.n} sessions)${c.enough ? "" : " — too small, do not draw conclusions"}`);
    if (c.enough) {
      lines.push("top quartile:", metricLines(c.top), "rest:", metricLines(c.rest));
      if (c.rest && c.rest.outcomes === 0) lines.push("note: every session with an outcome is in the top quartile, so here 'top vs rest' is 'shipped vs did not ship' — read the practice gap as what shipping sessions look like, not as a ranking among shippers.");
    }
    else lines.push("all:", metricLines(c.all));
    const e = ex.find((x) => x.intent === c.intent);
    if (e?.exemplars.length) lines.push(`exemplar sessions (8-word labels only): ${e.exemplars.map((x) => `"${x.label}" (${x.turns} turns, ${x.outcomes} outcomes, ${usd(x.cost)})`).join("; ")}`);
    lines.push("");
  }
  return { brief: lines.join("\n"), cohorts: b.cohorts, sessions: b.sessions };
}

const SYSTEM = `You write short internal playbooks for engineers who use AI coding assistants (Claude Code, Codex, Cursor).
You are given a numbers-only brief: per intent cohort, what the top quartile of sessions (by outcomes per dollar) looks like versus the rest, plus practice-rubric means and a few 8-word session labels. You never see prompts or code.

Write the playbook in markdown:
- Open with 3–5 sentences on what separates the best sessions overall, citing the numbers.
- Then one section per cohort that has enough data, titled by intent. In each: 2–4 concrete practices, written as instructions in the imperative ("Before accepting a fix, run it and read the output."), each followed by the number that justifies it in parentheses. Prefer practices where top and rest actually differ; say when a habit does not separate them.
- A short "Where the data is thin" section naming cohorts that were too small.
- Close with one sentence on how to read the numbers (top quartile of sessions, outcomes are commits + PRs, one machine or one team — whatever the brief says).

Rules: every claim traces to a number in the brief; never invent a practice the numbers do not support; never name people; do not quote or reconstruct prompt text — the labels are titles, not content. Keep it under 700 words. No preamble.`;

export async function writePlaybook(db: Database, opts: { from?: string | null; to?: string | null; team?: string | null; model?: string; backend?: Backend; dryRun?: boolean }): Promise<{ path: string | null; markdown: string; brief: string }> {
  const { brief, sessions } = differentialBrief(db, opts);
  if (opts.dryRun) return { path: null, markdown: "", brief };
  if (!sessions) throw new Error("no labeled sessions to write from — run `metermark classify` first");
  const model = opts.model ?? DEFAULT_NLQ_MODEL;
  const md = await callText({ system: SYSTEM, user: brief + "\n\nWrite the playbook.", model, maxTokens: 3000 }, opts.backend);
  const dir = playbookDir(); mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const header = `<!-- generated by metermark playbook · ${new Date().toISOString()} · model ${model} · from numbers only, no session content -->\n\n`;
  const path = join(dir, `${stamp}${opts.team ? "-" + opts.team : ""}.md`);
  writeFileSync(path, header + md + "\n");
  writeFileSync(join(dir, "latest.md"), header + md + "\n");
  writeFileSync(join(dir, `${stamp}${opts.team ? "-" + opts.team : ""}.brief.txt`), brief);
  return { path, markdown: md, brief };
}

export function latestPlaybook(): { markdown: string; generated_at: string | null; path: string; history: string[] } | null {
  const dir = playbookDir(); const p = join(dir, "latest.md");
  if (!existsSync(p)) return null;
  const md = readFileSync(p, "utf8");
  const at = md.match(/generated by metermark playbook · ([^ ]+)/)?.[1] ?? null;
  const history = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "latest.md").sort().reverse();
  return { markdown: md.replace(/^<!--[\s\S]*?-->\n*/, ""), generated_at: at, path: p, history };
}
