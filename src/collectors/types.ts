import type { SessionRecord, Vendor } from "../schema.ts";

export type Depth = "content" | "metadata" | "aggregate" | "none";

export interface Identity {
  email: string | null;
  userId: string | null;
  orgId: string | null;
  authMode: SessionRecord["auth_mode"];
  plan?: string | null;
}

export interface Discovery {
  present: boolean; // the tool has left state on this machine
  locations: string[]; // where we looked / what we found
  identities: Identity[];
  sessions_on_disk: number;
  depth: Depth; // what this tap can see locally
  note: string; // honest one-liner for the coverage map
  first_seen?: string | null;
  last_seen?: string | null;
}

export interface ParsedSession {
  record: SessionRecord;
  /** Human-typed prompts, in order. In-memory only — never persisted. */
  prompts: string[];
  /** Files whose size+mtime gate incremental re-import. */
  files: { path: string; size: number; mtimeMs: number }[];
}

export interface Collector {
  id: string; // matches SessionRecord.source for session-producing collectors
  label: string;
  vendor: Vendor;
  harness: string;
  tap: string; // how the data is obtained, for the coverage map
  /** Look around without parsing anything expensive. */
  discover(): Discovery;
  /**
   * Parse every session (or null for discovery-only taps). `opts.unchangedAll` answers "did the store
   * already import exactly these files?" so a collector can skip the expensive parse of a session
   * whose on-disk fingerprint has not moved; the pipeline counts each true answer as one skip.
   */
  sessions?(mapping: Mapping | null, opts?: SessionScanOptions): ParsedSession[];
  /** Re-read the human prompts of one session from its source_path (for classify / reclassify). */
  readPrompts?(sourcePath: string): string[];
  /** The full turn list — prompts, replies, tool calls, tool results — for the audit trace store (src/content.ts). In memory only unless a content tier is set. */
  readTurns?(sourcePath: string): Turn[];
}

export interface FileStamp { path: string; size: number; mtimeMs: number }
export interface SessionScanOptions {
  /** True when every stamp matches what was imported last time; collectors skip parsing such sessions. */
  unchangedAll?: (files: FileStamp[]) => boolean;
  /** Record stamps that produced no session (or a whole-store stamp) so the next run can skip them too. */
  remember?: (files: FileStamp[]) => void;
}

export interface Turn { ts: string | null; role: "human" | "assistant" | "tool_call" | "tool_result"; text: string; tool_name?: string | null }

export interface MappingRule { match: string; project: string; team?: string | null; automated?: boolean; work?: boolean }
export interface Mapping {
  projects: MappingRule[];
  /** What counts as company business, resolved before any model call (see src/attribution.ts). Patterns are substrings or /regex/. */
  work?: { orgs?: string[]; roots?: string[]; domains?: string[] };
  personal?: { roots?: string[] };
}

/** Active time proxy for tools without turn durations: sum of gaps between consecutive events, each capped. */
export function activeMsFromTimestamps(ts: string[], capMs = 30 * 60 * 1000): number {
  const t = ts.map((x) => Date.parse(x)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  let total = 0;
  for (let i = 1; i < t.length; i++) total += Math.min(capMs, Math.max(0, t[i] - t[i - 1]));
  return total;
}
