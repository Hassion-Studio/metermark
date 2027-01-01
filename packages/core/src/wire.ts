/**
 * Wire contract between the agent and your server (site/app/api/v1/*). The agent's `managed` backend and the
 * routes both import these, so a change here is a change on both sides in one commit.
 */
import type { SessionRecord, UsageDay } from "./schema";
import type { Classification, ClassifyRecordMeta } from "./classify";

export const API_VERSION = "v1";
export const CLASSIFY_MAX_SESSIONS = 25;
export const UPLOAD_MAX_ROWS = 500;

/** Fields the sessions upload rejects outright (422) — content must never be shaped into a row. */
export const FORBIDDEN_UPLOAD_FIELDS = ["prompts", "prompt", "content", "transcript", "messages", "text"] as const;

export interface Quota { used: number; limit: number | null; resets_at: string }

export interface ClassifyRequest {
  taxonomy_version?: number;
  sessions: { record: ClassifyRecordMeta; prompts: string[] }[];
}
export interface ClassifyResponse {
  results: { session_id: string; classification: Classification }[];
  model: string;
  quota: Quota;
  /** The org taxonomy these labels were written against (see TaxonomyState). Absent from older endpoints. */
  taxonomy?: TaxonomyState;
}

/**
 * Where the org's label schema stands, for the agent: the published version, and how far back a
 * publish asked sessions to be re-labelled. A session labelled against an older version, started on or
 * after `backfill_from`, and still readable on disk is labelled again — a capped number per run.
 */
export interface TaxonomyState { version: number; published_at: string | null; backfill_from: string | null; dimensions: number }

export interface SessionsUploadRequest { sessions?: SessionRecord[]; usage_days?: UsageDay[] }
/**
 * `profile_version`: the newest PROFILE_VERSION this endpoint's validator keeps every field of. A row whose own
 * profile_version is newer landed with its newest fields dropped, and the agent sends it again once the site
 * catches up. Absent from endpoints older than this field; the agent treats that as 0.
 */
export interface SessionsUploadResponse {
  /** Rows received. `unchanged` of them said exactly what was already stored and were not rewritten. */
  sessions: number; unchanged?: number; usage_days: number; profile_version?: number;
}

export interface MeResponse {
  user: { id: string; email: string; name: string | null } | null;
  org: { id: string; slug: string; name: string; plan: Plan; kind: OrgKind };
  role: Role | null;
  quota: Quota;
  /** Present when a key authenticated the call: which one, by name, and what it may do (`ingest` = an enrollment key). */
  key?: { id: string; name: string; scope: KeyScope };
  /** See SessionsUploadResponse.profile_version. */
  profile_version?: number;
  /** See TaxonomyState. Absent from older endpoints. */
  taxonomy?: TaxonomyState;
}

/** `full`: an API key, acting with its creator's role. `ingest`: an enrollment key (`mm_enroll_…`), upload and classify only. */
export type KeyScope = "full" | "ingest";

/** `label:<dimension>` corrects one org dimension; its value is a value key of that dimension, or `unassigned`. */
export type CorrectionField = "intent" | "work_relatedness" | `label:${string}`;
export interface CorrectionRequest { session_id: string; field: CorrectionField; value: string; note?: string | null }

export interface ApiKeySummary {
  id: string; name: string; prefix: string; scope: KeyScope;
  /** The email of the person who created it; null for keys seeded before that was recorded. */
  created_by: string | null;
  created_at: string; last_used_at: string | null;
}
export interface ApiKeyCreated extends ApiKeySummary { key: string }

/** Kept on the wire for older agents; nothing is gated on it. */
export type Plan = "free" | "team" | "enterprise";
export type OrgKind = "personal" | "company";
export type Role = "owner" | "admin" | "member";

export type ApiErrorCode =
  | "unauthenticated" | "forbidden" | "quota_exceeded" | "too_many_sessions" | "invalid_request" | "model_unavailable" | "not_found" | "internal"
  | "rate_limited" | "classify_paused";
/**
 * `quota_exceeded` (402) also carries the month's quota.
 * `rate_limited` (429) and `classify_paused` (503) carry `retry_after` in seconds; the same value is in the Retry-After header.
 */
export interface ApiError { error: ApiErrorCode; message: string; quota?: Quota; retry_after?: number }
