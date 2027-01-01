/**
 * Automated-session detection. A cron or SDK job that drives a coding agent shows up in the
 * local history exactly like a person does, and on any per-person number it swamps the person:
 * one hourly job is ~700 sessions a month. Every session carries `automated` + `automation_basis`
 * so the dashboard and the team rollups can leave those out by default while still counting
 * their spend.
 *
 * Three signals, cheapest first; the first that fires is the basis:
 *   rule      — a mapping rule with `automated: true` matched the working directory
 *   entrypoint— the harness said so: Claude Code `-p` / SDK sessions (surface `sdk-cli`, `sdk-*`) with
 *               at most 2 prompts. An SDK session with a real back-and-forth is a person behind a
 *               custom front end, not a job.
 *   cadence   — a post-import pass: ≥ CADENCE_MIN sessions in one project, each with ≤ 1 prompt,
 *               that start at the same minute of the hour on distinct hours. People do not do that.
 */
import type { Database } from "bun:sqlite";
import type { SessionRecord } from "./schema.ts";
import type { Mapping } from "./collectors/types.ts";

export const CADENCE_MIN = 6;

/** Per-record signals (rule, entrypoint). Returns the basis string or null. */
export function detectAutomation(r: SessionRecord, mapping: Mapping | null): string | null {
  const cwd = r.cwd ?? "";
  for (const rule of mapping?.projects ?? []) {
    if (!rule.automated) continue;
    const m = rule.match;
    const hit = m.startsWith("/") && m.endsWith("/") && m.length > 2 ? new RegExp(m.slice(1, -1)).test(cwd) : m.endsWith("$") ? cwd === m.slice(0, -1) : cwd.includes(m);
    if (hit) return `rule:${rule.project}`;
  }
  if (r.harness === "claude-code" && /^sdk/.test(r.surface) && r.human_turns <= 2) return `entrypoint:${r.surface}`;
  return null;
}

export function applyAutomation(r: SessionRecord, mapping: Mapping | null): void {
  const basis = detectAutomation(r, mapping);
  r.automated = basis !== null; r.automation_basis = basis;
}

/**
 * Store-wide pass after every import. Recomputes every basis from what is already stored
 * (surface, cwd, start times), so rows imported before a rule existed — or skipped as unchanged —
 * still pick it up, and flags are cleared when the reason goes away (a retired job, a removed rule).
 * Order of precedence matches detectAutomation: rule, then entrypoint, then cadence.
 */
export function applyAutomationPass(db: Database, mapping: Mapping | null): number {
  let changed = 0;
  const rows = db.query("SELECT session_id, harness, surface, cwd, human_turns, automated, automation_basis FROM sessions").all() as
    { session_id: string; harness: string; surface: string; cwd: string | null; human_turns: number; automated: number; automation_basis: string | null }[];
  const set = db.query("UPDATE sessions SET automated = ?, automation_basis = ? WHERE session_id = ?");
  for (const row of rows) {
    const basis = detectAutomation({ cwd: row.cwd, harness: row.harness, surface: row.surface, human_turns: row.human_turns } as SessionRecord, mapping);
    const wasCadence = row.automation_basis?.startsWith("cadence:");
    if (basis) { if (row.automation_basis !== basis) { set.run(1, basis, row.session_id); changed += 1; } }
    else if (row.automated && !wasCadence) { set.run(0, null, row.session_id); changed += 1; }
  }
  return changed + applyCadence(db);
}

/**
 * Cadence pass over the whole store. Only ever adds `cadence:` flags on rows no other basis has
 * claimed, and clears cadence flags whose group has since fallen under the threshold (a re-import
 * after a job was retired). Returns how many rows changed.
 */
export function applyCadence(db: Database): number {
  const groups = db.query(`
    SELECT source, COALESCE(project, repo, cwd, '') p, strftime('%M', started_at) minute, COUNT(*) n, COUNT(DISTINCT strftime('%Y-%m-%d %H', started_at)) hours
    FROM sessions WHERE human_turns <= 1 GROUP BY 1, 2, 3 HAVING n >= ? AND hours >= ?`).all(CADENCE_MIN, CADENCE_MIN) as { source: string; p: string; minute: string; n: number }[];
  let changed = 0;
  const clear = db.query(`UPDATE sessions SET automated = 0, automation_basis = NULL WHERE automation_basis LIKE 'cadence:%'`);
  changed += clear.run().changes;
  const mark = db.query(`UPDATE sessions SET automated = 1, automation_basis = ?
    WHERE source = ? AND COALESCE(project, repo, cwd, '') = ? AND strftime('%M', started_at) = ? AND human_turns <= 1 AND automation_basis IS NULL`);
  for (const g of groups) changed += mark.run(`cadence::${g.minute} × ${g.n}`, g.source, g.p, g.minute).changes;
  return changed;
}
