/**
 * The tap catalog: every collector Metermark knows about, what it can see, and which table it
 * writes. Shared by the synthetic demo (`demo-data.ts`) and the Postgres loader (`lib/data`), so
 * the coverage map reads the same whichever fed it. `present` and `fixture` are decided per
 * dataset from the sources actually seen.
 */
import type { CoverageTap } from "./types";

export type TapSpec = Omit<CoverageTap, "present" | "fixture">;

export const TAPS: TapSpec[] = [
  { id: "claude-code-local", label: "Claude Code · local transcripts", vendor: "anthropic", harness: "claude-code", tier: "local", tap: "~/.claude*/projects/**.jsonl incl. subagents", depth: "content", writes: "sessions", note: "Full token accounting per API request; prompts read at the edge for classification and discarded. Identity from each config directory's login." },
  { id: "claude-code-otel", label: "Claude Code · OpenTelemetry", vendor: "anthropic", harness: "claude-code", tier: "local", tap: "OTLP/HTTP receiver on :4318", depth: "metadata", writes: "sessions", note: "Machines that forward events without OTEL_LOG_USER_PROMPTS have their sessions priced but not labeled. Works identically on Bedrock and Vertex." },
  { id: "codex-local", label: "Codex CLI · local rollouts", vendor: "openai", harness: "codex", tier: "local", tap: "~/.codex/sessions/**/rollout-*.jsonl", depth: "content", writes: "sessions", note: "Cumulative token counts per rollout, priced at OpenAI standard tier. Identity from the cached ID token." },
  { id: "cursor-local", label: "Cursor IDE · state.vscdb", vendor: "cursor", harness: "cursor", tier: "local", tap: "composers + bubbles in the IDE's SQLite", depth: "content", writes: "sessions", note: "Per-message token samples only, so cost basis is partial. Cursor-native models (composer-*, default) stay unpriced; the Admin API carries the real dollars." },
  { id: "cursor-cli-local", label: "Cursor CLI · transcripts", vendor: "cursor", harness: "cursor-cli", tier: "local", tap: "~/.cursor/projects/*/agent-transcripts", depth: "metadata", writes: "sessions", note: "Timing and tool calls without usage data: counted, unpriced, unlabeled." },
  { id: "claude-code-analytics", label: "Claude Code Analytics API", vendor: "anthropic", harness: "claude-code", tier: "org", tap: "GET /v1/organizations/usage_report/claude_code", depth: "metadata", writes: "usage_days", note: "Per-user daily sessions, lines, commits, PRs, tool accept/reject and vendor-estimated cost. Excludes Bedrock/Vertex." },
  { id: "cursor-admin", label: "Cursor Admin API", vendor: "cursor", harness: "cursor", tier: "org", tap: "POST /teams/daily-usage-data · /teams/filtered-usage-events", depth: "metadata", writes: "usage_days", note: "Per-user daily requests, tabs, accepts and billed cents. Content-blind by design. Serves ~30 days; poll on a schedule." },
  { id: "copilot", label: "GitHub Copilot", vendor: "github", harness: "copilot", tier: "discovery", tap: "Copilot Metrics API (next poller)", depth: "none", writes: null, note: "Org-level per-user daily metrics come from the Metrics API; no content path exists on any surface." },
  { id: "claude-desktop", label: "Claude · desktop app", vendor: "anthropic", harness: "claude-desktop", tier: "discovery", tap: "App presence only", depth: "none", writes: null, note: "Chat content and usage live server-side; Enterprise plans expose them through the Compliance API." },
  { id: "chatgpt-desktop", label: "ChatGPT · desktop app", vendor: "openai", harness: "chatgpt", tier: "discovery", tap: "App presence only", depth: "none", writes: null, note: "Nothing usable locally. Per-user usage needs ChatGPT Enterprise's Compliance Logs Platform; personal accounts are dark." },
  { id: "gemini-cli", label: "Gemini CLI", vendor: "google", harness: "gemini-cli", tier: "discovery", tap: "~/.gemini session logs", depth: "none", writes: null, note: "When present, its OpenTelemetry emits gen_ai.* events; a file-exporter tap is the plan." },
  { id: "windsurf", label: "Windsurf", vendor: "unknown", harness: "windsurf", tier: "discovery", tap: "App presence only", depth: "none", writes: null, note: "Local state is not in a stable documented format; the enterprise analytics API is the supported tap." },
];

export const CANNOT_SEE: string[] = [
  "BYOAI: personal accounts on personal devices, and anything on machines outside management.",
  "Bedrock, Vertex, and Foundry traffic from clients that do not forward OpenTelemetry.",
  "Claude.ai and ChatGPT web usage on plans without a Compliance API (Team, Pro, Free).",
  "GitHub Copilot content, on any surface — no content path exists; the Metrics API is activity only.",
  "What Cursor's Admin API withholds by design: prompts, files, and per-model tokens per session.",
  "Codex at the org level until a Codex admin poller exists (local rollouts only, today).",
  "Anything that happened before the taps were connected — vendors keep 30 days or less.",
];

export interface CoverageOptions {
  /** Sources that actually wrote rows (`sessions.source` ∪ `usage_days.source`). */
  sources: Iterable<string>;
  /** Discovery-only taps (no `writes`) seen on a covered machine. Default: none. */
  discovered?: Iterable<string>;
  /** Org-tier taps whose rows are synthetic rather than polled; shown with a `fixture` badge. */
  fixture?: Iterable<string>;
  /** Per-tap note overrides (the demo adds its own colour). */
  notes?: Record<string, string>;
}

/** Build the coverage map for one dataset from the tap catalog and what was actually seen. */
export function coverageFor(opts: CoverageOptions): CoverageTap[] {
  const present = new Set(opts.sources);
  const discovered = new Set(opts.discovered ?? []);
  const fixture = new Set(opts.fixture ?? []);
  return TAPS.map((t) => ({
    ...t,
    note: opts.notes?.[t.id] ?? t.note,
    present: t.writes ? present.has(t.id) : discovered.has(t.id),
    ...(fixture.has(t.id) ? { fixture: true } : {}),
  }));
}
