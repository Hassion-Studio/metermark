/**
 * Work attribution: is a session company business, or not?
 *
 * The classifier used to decide this from prompt text alone, which gets it backwards: "personal"
 * came out whenever nothing in the prompts *said* work, and the model had no idea what the
 * company's work is. Most of the answer is deterministic and already on the record — the repo's
 * remote org, the working directory, the login's domain — so that is resolved first, at import,
 * and the model is only asked about what is left. Every verdict carries a `work_basis` saying
 * where it came from, so "$42k work" on the dashboard can say "by repo", not "by vibes".
 *
 * Precedence (first hit wins): correction › project rule › remote org › work root ›
 * personal root › login domain › model. `personal` needs positive evidence; the default for a
 * session nothing can place is `unattributed`, not `personal`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import type { Database } from "bun:sqlite";
import type { SessionRecord, WorkRelatedness } from "./schema.ts";
import type { Mapping } from "./collectors/types.ts";
import { normalizeCwd } from "./collectors/claude-local.ts";

export interface WorkVerdict { work_relatedness: WorkRelatedness; work_confidence: number; work_basis: string }

const remoteCache = new Map<string, string | null>();

/** `host/org/repo` from the git remote of a working directory, or null. Worktrees resolve through their `.git` file. */
/**
 * macOS asks the user before an app reads Documents, Desktop, Downloads, iCloud Drive or external
 * volumes (TCC). Looking up a repo's remote is not worth a permission prompt during onboarding, so
 * sessions whose working directory lives there keep `git_remote` null; work attribution then falls
 * back to the project mapping and the classifier.
 */
export function tccProtected(cwd: string, platform: NodeJS.Platform = process.platform, home: string = homedir()): boolean {
  if (platform !== "darwin") return false;
  const p = cwd.endsWith("/") ? cwd : cwd + "/";
  const roots = [join(home, "Documents"), join(home, "Desktop"), join(home, "Downloads"), join(home, "Library", "Mobile Documents"), "/Volumes", "/Network"];
  return roots.some((r) => p === r + "/" || p.startsWith(r + "/"));
}

export function gitRemote(cwd: string | null): string | null {
  if (!cwd) return null;
  if (remoteCache.has(cwd)) return remoteCache.get(cwd)!;
  if (tccProtected(cwd)) { remoteCache.set(cwd, null); return null; }
  let out: string | null = null;
  try {
    let dir = cwd;
    let cfg: string | null = null;
    for (let i = 0; i < 6 && dir && dir !== dirname(dir); i++, dir = dirname(dir)) {
      const g = join(dir, ".git");
      if (!existsSync(g)) continue;
      // a worktree's .git is a file pointing at the real dir; a checkout's .git is the dir itself
      const gitdir = statSync(g).isFile() ? readFileSync(g, "utf8").trimEnd().replace(/^gitdir:\s*/, "") : g;
      const common = existsSync(join(gitdir, "commondir")) ? join(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim()) : gitdir;
      const c = join(common, "config");
      if (existsSync(c)) { cfg = readFileSync(c, "utf8"); break; }
    }
    const url = cfg?.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/)?.[1] ?? cfg?.match(/\burl\s*=\s*(\S+)/)?.[1];
    if (url) {
      const m = url.match(/^(?:https?:\/\/|ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/]+(.+?)(?:\.git)?\/?$/);
      if (m) out = `${m[1]}/${m[2]}`;
    }
  } catch { /* unreadable repo: no remote */ }
  remoteCache.set(cwd, out);
  return out;
}

const matches = (pattern: string, value: string): boolean =>
  pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2 ? new RegExp(pattern.slice(1, -1), "i").test(value) : value.toLowerCase().includes(pattern.toLowerCase());

/** Deterministic attribution from the record + config. Null when nothing places the session (the model's turn). */
export function attributeWork(r: Pick<SessionRecord, "cwd" | "project" | "user_email" | "git_remote">, mapping: Mapping | null): WorkVerdict | null {
  if (!mapping) return null;
  const cwd = normalizeCwd(r.cwd) ?? "";
  for (const rule of mapping.projects ?? []) {
    if (rule.work === undefined) continue;
    const m = rule.match;
    const hit = m.startsWith("/") && m.endsWith("/") && m.length > 2 ? new RegExp(m.slice(1, -1)).test(cwd) : m.endsWith("$") ? cwd === m.slice(0, -1) : cwd.includes(m);
    if (hit) return { work_relatedness: rule.work ? "work" : "personal", work_confidence: 1, work_basis: `rule:${rule.project}` };
  }
  const w = mapping.work ?? {}; const p = mapping.personal ?? {};
  if (r.git_remote) for (const org of w.orgs ?? []) if (matches(org, r.git_remote)) return { work_relatedness: "work", work_confidence: 1, work_basis: `org:${org}` };
  for (const root of w.roots ?? []) if (cwd && matches(root, cwd)) return { work_relatedness: "work", work_confidence: 1, work_basis: `root:${root}` };
  for (const root of p.roots ?? []) if (cwd && matches(root, cwd)) return { work_relatedness: "personal", work_confidence: 0.9, work_basis: `personal-root:${root}` };
  const domain = r.user_email?.split("@")[1]?.toLowerCase();
  if (domain) for (const d of w.domains ?? []) if (d.toLowerCase() === domain) return { work_relatedness: "work", work_confidence: 0.7, work_basis: `domain:${d}` };
  return null;
}

/** Apply to a record at import: fills git_remote and, when deterministic, the work columns. */
export function applyWorkAttribution(r: SessionRecord, mapping: Mapping | null): void {
  r.git_remote ??= gitRemote(r.cwd);
  const v = attributeWork(r, mapping);
  if (v) { r.work_relatedness = v.work_relatedness; r.work_confidence = v.work_confidence; r.work_basis = v.work_basis; }
}

/**
 * Store-wide pass after import: re-resolves every session that is not held by a correction, so
 * rows imported before a rule existed pick it up and a removed rule hands the session back to the
 * model (work columns cleared, basis null → `classify --all` will fill them).
 */
export function applyWorkAttributionPass(db: Database, mapping: Mapping | null): number {
  const rows = db.query("SELECT session_id, cwd, project, user_email, git_remote, work_relatedness, work_confidence, work_basis FROM sessions WHERE work_basis IS NULL OR work_basis != 'correction'").all() as
    (Pick<SessionRecord, "session_id" | "cwd" | "project" | "user_email" | "git_remote" | "work_relatedness" | "work_confidence" | "work_basis">)[];
  const set = db.query("UPDATE sessions SET git_remote = ?, work_relatedness = ?, work_confidence = ?, work_basis = ? WHERE session_id = ?");
  let changed = 0;
  for (const row of rows) {
    const remote = row.git_remote ?? gitRemote(row.cwd);
    const v = attributeWork({ ...row, git_remote: remote }, mapping);
    const next = v ?? (row.work_basis === "model" ? { work_relatedness: row.work_relatedness!, work_confidence: row.work_confidence!, work_basis: "model" } : { work_relatedness: null, work_confidence: null, work_basis: null });
    if (remote !== row.git_remote || next.work_relatedness !== row.work_relatedness || next.work_basis !== row.work_basis || next.work_confidence !== row.work_confidence) {
      set.run(remote, next.work_relatedness, next.work_confidence, next.work_basis, row.session_id); changed += 1;
    }
  }
  return changed;
}
