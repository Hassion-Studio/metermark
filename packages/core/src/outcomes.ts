/**
 * What a session left behind besides git, and when its events happened — both derived on the machine
 * from things the collectors already see (the paths a tool wrote, the shell commands it ran, the MCP
 * tools it called, each event's timestamp) and uploaded as counts and offsets only. No path, command,
 * argument or text leaves the machine: a written `docs/adr/0042-queue.md` becomes `decisions: 1`.
 *
 * Kinds are counted per session: files by distinct path, commands and tool calls by occurrence. Commits
 * and pull requests stay where they always were (`commits`, `prs`); `outcomes` holds everything else.
 */

export type OutcomeKind = "docs" | "analyses" | "reviews" | "tickets" | "decisions" | "designs";
export type Outcomes = Partial<Record<OutcomeKind, number>>;

export const OUTCOME_KINDS: { key: OutcomeKind; name: string; where: string }[] = [
  { key: "docs", name: "Documents & specs", where: "specs, READMEs, runbooks and wiki pages written or revised" },
  { key: "analyses", name: "Analyses & queries", where: "notebooks, saved SQL, analysis scripts" },
  { key: "reviews", name: "Reviews & replies", where: "code reviews, PR and issue comments, drafted replies" },
  { key: "tickets", name: "Tickets & plans", where: "issues created or updated in a tracker" },
  { key: "decisions", name: "Decisions recorded", where: "ADRs, decision logs, meeting notes" },
  { key: "designs", name: "Designs & prototypes", where: "design files and prototype directories" },
];

const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
/** Paths that are tooling, not output: dependencies, build output, and the agents' own instruction files. */
const IGNORED = /(^|\/)(node_modules|\.git|dist|build|\.next|vendor|\.venv|venv|__pycache__|target|coverage)\/|(^|\/)\.(claude|cursor|codex|github|vscode|idea)\/|(^|\/)(claude|agents|gemini)\.md$|(^|\/)\.cursorrules$/;
const DOC_EXT = /\.(md|mdx|markdown|rst|adoc|asciidoc|org|docx|odt|rtf)$/;
const DECISION = /(^|\/)(adrs?|decisions?|decision-log|decision-records?|meeting-?notes|minutes|retros?)\/|(^|\/)(adr|decision)[-_ ]?\d*[-_. ]|(^|\/)\d{4}-\d{2}-\d{2}[-_ ](meeting|sync|retro|standup|decision)/;
const ANALYSIS_EXT = /\.(ipynb|rmd|qmd|sql|dax|pbix|twb|twbx)$/;
const ANALYSIS_DIR = /(^|\/)(analys[ie]s|analytics|notebooks?|queries|reports?|explorations?)\//;
const MIGRATION = /(^|\/)(migrations?|migrate|schema|seeds?|fixtures?|db\/)(\/|$)|\.(up|down)\.sql$/;
const DESIGN_EXT = /\.(fig|sketch|xd|pen|penpot|excalidraw|drawio|tldr)$/;
const DESIGN_DIR = /(^|\/)(designs?|prototypes?|mockups?|wireframes?)\//;

/** The kind of output a written file is, or null when it is code, config or tooling. */
export function kindOfPath(path: string): OutcomeKind | null {
  const p = norm(path);
  if (!p || IGNORED.test(p)) return null;
  if (DECISION.test(p) && (DOC_EXT.test(p) || /\.(txt|html)$/.test(p))) return "decisions";
  if (DESIGN_EXT.test(p)) return "designs";
  if (ANALYSIS_EXT.test(p) && !MIGRATION.test(p)) return "analyses";
  if (ANALYSIS_DIR.test(p) && /\.(py|r|jl|csv|parquet|html)$/.test(p)) return "analyses";
  if (DESIGN_DIR.test(p) && /\.(html|css|tsx|jsx|vue|svelte|png|svg)$/.test(p)) return "designs";
  if (DOC_EXT.test(p) && !/(^|\/)changelog\.md$/.test(p)) return "docs";
  return null;
}

/**
 * Kinds a shell command produced. Matches the command line only, never its output, and reports each
 * kind once per command even when a pipeline chains several.
 */
export function kindsOfCommand(command: string): OutcomeKind[] {
  const c = command.toLowerCase();
  const out = new Set<OutcomeKind>();
  if (/\bgh\s+pr\s+(review|comment)\b|\bgh\s+issue\s+comment\b|\bglab\s+mr\s+(note|approve|comment)\b|\bgh\s+api\b[^|;&]*\/(reviews|comments)\b[^|;&]*(-x\s*post|--method\s+post|-f\s|--field|-F\s)/.test(c)) out.add("reviews");
  if (/\bgh\s+issue\s+(create|edit|close|reopen)\b|\bglab\s+issue\s+(create|update|close)\b|\b(linear|jira|acli\s+jira)\s+(issue\s+)?(create|update|new|edit|transition)\b/.test(c)) out.add("tickets");
  if (/\b(bq\s+query|psql\b[^|;&]*\s-c\b|snowsql\b|duckdb\b[^|;&]*\s-c\b|databricks\s+sql|dbt\s+(run|build|test))\b/.test(c)) out.add("analyses");
  return [...out];
}

/**
 * Kinds an MCP or connector tool call produced, from the tool's own name (`mcp__linear__create_issue`,
 * `mcp__github__create_pull_request_review`, `mcp__notion__update_page`). Read-only tools count as nothing.
 */
export function kindOfTool(name: string): OutcomeKind | null {
  const n = name.toLowerCase();
  if (!n.startsWith("mcp__") && !n.includes("__")) return null;
  const tool = n.split("__").slice(-1)[0] ?? n;
  const server = n.split("__").slice(-2, -1)[0] ?? "";
  const writes = /(^|_)(create|add|update|edit|post|send|reply|submit|write|append|comment|approve|publish|transition|close)(_|$)/.test(tool);
  if (!writes) return null;
  if (/review|comment|reply|approve|message|post_message|send/.test(tool)) return "reviews";
  if (/issue|ticket|task|story|epic|bug|card/.test(tool) || /linear|jira|asana|trello|clickup|shortcut|monday/.test(server)) return "tickets";
  if (/decision|adr/.test(tool)) return "decisions";
  if (/page|doc|document|wiki|note|block|article/.test(tool) || /notion|confluence|coda|gdocs|google_docs/.test(server)) return "docs";
  if (/figma|frame|design|prototype|component/.test(tool + server)) return "designs";
  if (/query|notebook|dashboard|chart|report/.test(tool)) return "analyses";
  return null;
}

/** Accumulates one session's outcome kinds as the collector walks it. */
export class OutcomeTally {
  private files = new Map<OutcomeKind, Set<string>>();
  private events: Outcomes = {};
  /** A file the session wrote (Write, Edit, apply_patch, …). */
  file(path: string): void {
    const k = kindOfPath(path); if (!k) return;
    const s = this.files.get(k) ?? new Set<string>(); s.add(norm(path)); this.files.set(k, s);
  }
  command(command: string): void { for (const k of kindsOfCommand(command)) this.events[k] = (this.events[k] ?? 0) + 1; }
  tool(name: string): void { const k = kindOfTool(name); if (k) this.events[k] = (this.events[k] ?? 0) + 1; }
  result(): Outcomes {
    const out: Outcomes = {};
    for (const { key } of OUTCOME_KINDS) { const n = (this.files.get(key)?.size ?? 0) + (this.events[key] ?? 0); if (n > 0) out[key] = n; }
    return out;
  }
}

export const outcomeTotal = (o: Outcomes | null | undefined): number => Object.values(o ?? {}).reduce((a, n) => a + (n ?? 0), 0);

// ---------- the session timeline ----------

/**
 * When a session's events happened, in whole seconds from its start: every prompt, and the tool calls of
 * its busiest tools (the rest folded into `other`). Timing only — no content, no arguments. Capped so a
 * marathon session stays small: past the caps, events are thinned evenly and `tool_calls` still holds
 * the true counts.
 */
export interface Timeline { prompts: number[]; tools: Record<string, number[]> }
export const TIMELINE_MAX_PROMPTS = 120;
export const TIMELINE_MAX_TOOLS = 5;
export const TIMELINE_MAX_PER_TOOL = 80;

const thin = (xs: number[], max: number): number[] => {
  if (xs.length <= max) return xs;
  const out: number[] = [];
  for (let i = 0; i < max; i++) out.push(xs[Math.floor((i * (xs.length - 1)) / (max - 1))]);
  return out;
};

export class TimelineBuilder {
  private prompts: string[] = [];
  private tools = new Map<string, string[]>();
  prompt(ts: string | null | undefined): void { if (ts) this.prompts.push(ts); }
  tool(name: string, ts: string | null | undefined): void { if (!ts) return; const a = this.tools.get(name) ?? []; a.push(ts); this.tools.set(name, a); }
  /** Offsets from `start`, sorted, capped. Null when nothing was timed. */
  build(start: string): Timeline | null {
    const t0 = Date.parse(start);
    if (!Number.isFinite(t0)) return null;
    const off = (xs: string[]) => xs.map((x) => Math.max(0, Math.round((Date.parse(x) - t0) / 1000))).filter(Number.isFinite).sort((a, b) => a - b);
    const ranked = [...this.tools.entries()].sort((a, b) => b[1].length - a[1].length);
    const tools: Record<string, number[]> = {};
    for (const [name, ts] of ranked.slice(0, TIMELINE_MAX_TOOLS)) tools[name.slice(0, 64)] = thin(off(ts), TIMELINE_MAX_PER_TOOL);
    const rest = ranked.slice(TIMELINE_MAX_TOOLS).flatMap(([, ts]) => ts);
    if (rest.length) tools.other = thin(off(rest), TIMELINE_MAX_PER_TOOL);
    const prompts = thin(off(this.prompts), TIMELINE_MAX_PROMPTS);
    return prompts.length || Object.keys(tools).length ? { prompts, tools } : null;
  }
}
