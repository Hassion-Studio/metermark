/**
 * Metermark session record — the fixed spine + extensible leaves.
 *
 * Spine (never changes): identity, time, tokens, cost, outcomes.
 * Leaves (customer-extensible): project mapping, intent labels, custom fields.
 *
 * Principle: no transcripts stored, ever. Prompt content is read at the edge
 * (the customer's own machine / bucket), classified, and discarded. Only labels
 * land in this record. Target size: ~2 KB per session.
 */
import type { Labels } from "./dimensions";
import type { Outcomes, Timeline } from "./outcomes";
import type { ThinkingProfile } from "./thinking";

export type Source = "claude-code-local" | "claude-code-otel" | "codex-local" | "cursor-local" | "cursor-cli-local";
export type Vendor = "anthropic" | "openai" | "cursor" | "google" | "github" | "unknown";
/** list: every token priced at list · partial: some tokens on an unpriced model · unpriced: no price for this tool/model · actual: vendor-reported dollars (admin APIs) */
export type CostBasis = "list" | "partial" | "unpriced" | "actual";
export type AuthMode = "oauth" | "api-key" | "bedrock" | "vertex" | "foundry" | "unknown";
/** work: company business · personal: positive evidence of not-work · unattributed: nothing placed it (the honest default) */
export type WorkRelatedness = "work" | "personal" | "unattributed";
export type SemanticCoverage = "full" | "metadata" | "none";

export interface ModelUsage {
  requests: number;
  input: number;
  output: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  cost_usd: number;
}

export interface IntentShare {
  label: string;
  share: number; // 0..1
}

/**
 * How the person worked the session, scored 0–1 by the classifier from the same prompt sample.
 * This is the "why" behind a per-person number: not what they built, but the practice that got
 * them there. Each key is a habit worth copying; null when the sample was too thin to judge.
 */
export interface Practice {
  specified_upfront: number; // stated the goal, constraints, or acceptance criteria before asking for work
  scoped_small: number; // asked for bounded steps rather than one giant "do everything"
  used_tests: number; // asked for or ran tests / checks as part of the work
  verified_result: number; // checked the outcome (ran it, read the diff, asked for proof) instead of accepting it
  iterated_blind: number; // (inverse) kept re-prompting the same ask without new information — a sign of flailing
}
export const PRACTICE_KEYS: (keyof Practice)[] = ["specified_upfront", "scoped_small", "used_tests", "verified_result", "iterated_blind"];

export interface SessionRecord {
  // identity
  session_id: string;
  source: Source;
  vendor: Vendor; // who bills for this usage (the harness vendor; per-model vendor lives in `models`)
  source_path: string | null; // where the raw data lives (customer-owned); re-read for reclassification, never copied

  // who
  user_email: string | null;
  user_id: string | null;
  org_id: string | null;
  team: string | null;

  // when
  started_at: string; // ISO
  ended_at: string; // ISO
  duration_s: number; // wall clock, first→last event
  active_ms: number; // sum of assistant turn durations (agent working time)
  human_turns: number; // prompts typed by a person
  assistant_turns: number; // API responses (main thread)

  // where
  harness: string; // claude-code
  surface: string; // cli | vscode | sdk-ts | ...
  auth_mode: AuthMode;
  app_version: string | null; // the AI tool's version
  /** The Metermark agent that produced this row, and what its collectors derived (src/db.ts PROFILE_VERSION). Null: an agent from before either was recorded. */
  agent_version: string | null;
  profile_version: number | null;

  // what
  models: Record<string, ModelUsage>;
  primary_model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  cost_usd: number; // list-price equivalent, see cost_basis
  cost_basis: CostBasis;
  api_requests: number;
  tool_calls: number;
  tools: Record<string, number>;
  subagent_count: number;
  subagent_cost_usd: number;
  /** Delivered thinking per model × effort: token counts only, see ./thinking.ts. Null when the tap reports none. */
  thinking: ThinkingProfile | null;
  /** When the session's prompts and busiest tools fired, in seconds from started_at; timing only, see ./outcomes.ts. Null when not recorded. */
  timeline: Timeline | null;

  // automation — a cron/SDK job, not a person at a keyboard (see src/automation.ts)
  automated: boolean;
  automation_basis: string | null; // rule:<project> | entrypoint:<surface> | cadence::<minute> × <n>

  // context
  project: string | null; // mapped via config/mapping.json
  repo: string | null; // basename of the working directory (worktree-normalized)
  cwd: string | null;
  git_branch: string | null;
  git_remote: string | null; // host/org/repo from the working directory's origin, read at import
  languages: Record<string, number>; // file extension → edits

  // derived — edge-computed, content discarded
  intent: string | null;
  intents: IntentShare[];
  topics: string[];
  work_relatedness: WorkRelatedness | null;
  work_confidence: number | null;
  work_basis: string | null; // correction | rule:<project> | org:<org> | root:<path> | personal-root:<path> | domain:<d> | model — see src/attribution.ts
  label: string | null; // ≤ 8 words, written by the classifier, no content quoted
  practice: Practice | null; // see Practice
  classifier_model: string | null;
  classifier_confidence: number | null; // the model's own overall confidence in its labels
  classifier_raw: string | null; // the exact JSON the classifier returned — labels only, never content — kept for audit and relabel diffs
  classified_at: string | null;
  semantic_coverage: SemanticCoverage;
  /** Org-defined dimensions: key → { value, how it was assigned, confidence } (./dimensions.ts). Empty without any. */
  labels: Labels;
  /** The org taxonomy version `labels` (and the built-in labels) were last written against; null when never. */
  taxonomy_version: number | null;

  // outcome
  commits: number;
  pushes: number;
  prs: number;
  files_edited: number;
  lines_added: number;
  lines_removed: number;
  /** Non-git outputs by kind (docs, analyses, reviews, tickets, decisions, designs) — counts only, see ./outcomes.ts. */
  outcomes: Outcomes;

  // custom — namespaced, typed, size-capped
  custom: Record<string, string | number | boolean>;

  imported_at: string;
}

export const CUSTOM_MAX_BYTES = 512;

/**
 * Org-tier rollup — one row per user per day per admin-API source. This is what the
 * vendor admin APIs can see (tier B: no sessions, no content); local collectors and
 * OTel land in `sessions` instead. The two overlap for anyone whose machine also
 * feeds a local tap, so they are compared, never summed.
 */
export interface UsageDay {
  source: string; // e.g. cursor-admin, claude-code-analytics
  vendor: Vendor;
  harness: string;
  user_email: string; // canonicalized via config/identity.json
  team: string | null;
  day: string; // YYYY-MM-DD
  sessions: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  cost_usd: number;
  cost_basis: CostBasis;
  models: Record<string, ModelUsage>;
  lines_added: number;
  lines_removed: number;
  commits: number;
  prs: number;
  tool_accepts: number;
  tool_rejects: number;
  tabs_shown: number;
  tabs_accepted: number;
  custom: Record<string, string | number | boolean>;
  imported_at: string;
}

export function emptyUsageDay(source: string, vendor: Vendor, harness: string, user_email: string, day: string): UsageDay {
  return {
    source, vendor, harness, user_email, day,
    team: null,
    sessions: 0, requests: 0,
    input_tokens: 0, output_tokens: 0, cache_write_tokens: 0, cache_read_tokens: 0,
    cost_usd: 0, cost_basis: "unpriced",
    models: {},
    lines_added: 0, lines_removed: 0, commits: 0, prs: 0,
    tool_accepts: 0, tool_rejects: 0, tabs_shown: 0, tabs_accepted: 0,
    custom: {},
    imported_at: new Date().toISOString(),
  };
}

export function emptyRecord(session_id: string, source: Source, vendor: Vendor = "anthropic", harness = "claude-code"): SessionRecord {
  const now = new Date().toISOString();
  return {
    session_id,
    source,
    vendor,
    source_path: null,
    user_email: null,
    user_id: null,
    org_id: null,
    team: null,
    started_at: now,
    ended_at: now,
    duration_s: 0,
    active_ms: 0,
    human_turns: 0,
    assistant_turns: 0,
    harness,
    surface: "cli",
    auth_mode: "unknown",
    app_version: null,
    agent_version: null,
    profile_version: null,
    models: {},
    primary_model: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_write_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: 0,
    cost_basis: "list",
    api_requests: 0,
    tool_calls: 0,
    tools: {},
    subagent_count: 0,
    subagent_cost_usd: 0,
    thinking: null,
    timeline: null,
    automated: false,
    automation_basis: null,
    project: null,
    repo: null,
    cwd: null,
    git_branch: null,
    git_remote: null,
    languages: {},
    intent: null,
    intents: [],
    topics: [],
    work_relatedness: null,
    work_confidence: null,
    work_basis: null,
    label: null,
    practice: null,
    classifier_model: null,
    classifier_confidence: null,
    classifier_raw: null,
    classified_at: null,
    semantic_coverage: "none",
    labels: {},
    taxonomy_version: null,
    commits: 0,
    pushes: 0,
    prs: 0,
    files_edited: 0,
    lines_added: 0,
    lines_removed: 0,
    outcomes: {},
    custom: {},
    imported_at: now,
  };
}
