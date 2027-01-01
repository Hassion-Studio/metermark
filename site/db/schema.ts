/**
 * Server schema (Postgres via Drizzle).
 *
 * Every tenant-owned table carries `org_id` (our tenant). NO TABLE STORES PROMPT TEXT — the
 * classify endpoint processes samples in memory and writes counts only.
 *
 * Naming: `sessions.vendor_org_id` is the SessionRecord's `org_id` (the AI vendor's org id, e.g.
 * an Anthropic organization); `sessions.org_id` is the Metermark tenant.
 */
import type { Labels } from "@metermark/core/dimensions";
import type { Outcomes, Timeline } from "@metermark/core/outcomes";
import type { ThinkingProfile } from "@metermark/core/thinking";
import { relations, sql } from "drizzle-orm";
import {
  bigint, bigserial, boolean, doublePrecision, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

export const planEnum = pgEnum("plan", ["free", "team", "enterprise"]);
export const orgKindEnum = pgEnum("org_kind", ["personal", "company"]);
export const roleEnum = pgEnum("role", ["owner", "admin", "member"]);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const now = () => sql`now()`;

// ---------- tenancy ----------

export const orgs = pgTable("orgs", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  kind: orgKindEnum("kind").notNull().default("company"),
  plan: planEnum("plan").notNull().default("free"),
  seatCount: integer("seat_count").notNull().default(1),
  /** This org's own classify sessions/month, over the server's CLASSIFY_MONTHLY_LIMIT. */
  quotaOverride: integer("quota_override"),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().default(now()),
});

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** scrypt (lib/auth/password.ts). Null: the account cannot sign in until `bun run set-password`. */
  passwordHash: text("password_hash"),
  email: text("email").notNull().unique(),
  name: text("name"),
  createdAt: ts("created_at").notNull().default(now()),
});

export const memberships = pgTable("memberships", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: roleEnum("role").notNull().default("member"),
  createdAt: ts("created_at").notNull().default(now()),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId] })]);

/**
 * Pending and settled invitations to a company org. The link carries a random token; only its
 * sha256 is stored (like api_keys.hash), so a database read cannot mint an accept URL. An invitation
 * is bound to an email: the person accepting must be signed in with it.
 */
export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: roleEnum("role").notNull().default("member"),
  tokenHash: text("token_hash").notNull().unique(),
  invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
  expiresAt: ts("expires_at").notNull(),
  acceptedAt: ts("accepted_at"),
  acceptedBy: uuid("accepted_by").references(() => users.id, { onDelete: "set null" }),
  revokedAt: ts("revoked_at"),
  createdAt: ts("created_at").notNull().default(now()),
}, (t) => [index("invitations_org").on(t.orgId), index("invitations_org_email").on(t.orgId, t.email)]);

export const apiKeys = pgTable("api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  /** First 12 chars of the key, for display (`mm_live_abcd`). */
  prefix: text("prefix").notNull(),
  /** sha256 hex of the full key. The plaintext is shown once and never stored. */
  hash: text("hash").notNull().unique(),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  lastUsedAt: ts("last_used_at"),
  revokedAt: ts("revoked_at"),
  createdAt: ts("created_at").notNull().default(now()),
}, (t) => [index("api_keys_org").on(t.orgId)]);

// ---------- the ledger (labels and numbers only) ----------

export const sessions = pgTable("sessions", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  source: text("source").notNull(),
  vendor: text("vendor").notNull().default("anthropic"),
  sourcePath: text("source_path"),
  userEmail: text("user_email"),
  userId: text("user_id"),
  vendorOrgId: text("vendor_org_id"),
  team: text("team"),
  startedAt: ts("started_at").notNull(),
  endedAt: ts("ended_at").notNull(),
  durationS: integer("duration_s").notNull().default(0),
  activeMs: integer("active_ms").notNull().default(0),
  humanTurns: integer("human_turns").notNull().default(0),
  assistantTurns: integer("assistant_turns").notNull().default(0),
  harness: text("harness").notNull(),
  surface: text("surface").notNull(),
  authMode: text("auth_mode").notNull(),
  appVersion: text("app_version"),
  /** The Metermark agent that produced the row, and what its collectors derived; null from agents that predate them. */
  agentVersion: text("agent_version"),
  profileVersion: integer("profile_version"),
  models: jsonb("models").$type<Record<string, unknown>>().notNull().default({}),
  primaryModel: text("primary_model"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  costBasis: text("cost_basis").notNull().default("list"),
  apiRequests: integer("api_requests").notNull().default(0),
  toolCalls: integer("tool_calls").notNull().default(0),
  tools: jsonb("tools").$type<Record<string, number>>().notNull().default({}),
  subagentCount: integer("subagent_count").notNull().default(0),
  subagentCostUsd: doublePrecision("subagent_cost_usd").notNull().default(0),
  /** Delivered thinking per model × effort — token counts in histograms, never text (@metermark/core/thinking). */
  thinking: jsonb("thinking").$type<ThinkingProfile | null>(),
  /** When prompts and the busiest tools fired, in seconds from started_at — offsets only (@metermark/core/outcomes). */
  timeline: jsonb("timeline").$type<Timeline | null>(),
  automated: boolean("automated").notNull().default(false),
  automationBasis: text("automation_basis"),
  project: text("project"),
  repo: text("repo"),
  cwd: text("cwd"),
  gitBranch: text("git_branch"),
  gitRemote: text("git_remote"),
  languages: jsonb("languages").$type<Record<string, number>>().notNull().default({}),
  intent: text("intent"),
  intents: jsonb("intents").$type<{ label: string; share: number }[]>().notNull().default([]),
  topics: jsonb("topics").$type<string[]>().notNull().default([]),
  workRelatedness: text("work_relatedness"),
  workConfidence: doublePrecision("work_confidence"),
  workBasis: text("work_basis"),
  label: text("label"),
  practice: jsonb("practice").$type<Record<string, number> | null>(),
  classifierModel: text("classifier_model"),
  classifierConfidence: doublePrecision("classifier_confidence"),
  /** The classifier's verbatim JSON reply — labels only — for audit and relabel diffs. */
  classifierRaw: text("classifier_raw"),
  classifiedAt: ts("classified_at"),
  /** Org-defined dimensions: key → { v, m, c } (@metermark/core/dimensions). A `correction` entry survives every re-upload. */
  labels: jsonb("labels").$type<Labels>().notNull().default({}),
  taxonomyVersion: integer("taxonomy_version"),
  semanticCoverage: text("semantic_coverage").notNull().default("none"),
  commits: integer("commits").notNull().default(0),
  pushes: integer("pushes").notNull().default(0),
  prs: integer("prs").notNull().default(0),
  filesEdited: integer("files_edited").notNull().default(0),
  linesAdded: integer("lines_added").notNull().default(0),
  linesRemoved: integer("lines_removed").notNull().default(0),
  /** Non-git outputs by kind — counts only (@metermark/core/outcomes). */
  outcomes: jsonb("outcomes").$type<Outcomes>().notNull().default({}),
  custom: jsonb("custom").$type<Record<string, string | number | boolean>>().notNull().default({}),
  recordBytes: integer("record_bytes").notNull().default(0),
  /** sha256 of the record without imported_at: an upload whose content matches skips the write (lib/sessions/service.ts). */
  contentHash: text("content_hash"),
  importedAt: ts("imported_at").notNull(),
  syncedAt: ts("synced_at").notNull().default(now()),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.sessionId] }),
  index("sessions_org_started").on(t.orgId, t.startedAt),
  index("sessions_org_user").on(t.orgId, t.userEmail),
  index("sessions_org_intent").on(t.orgId, t.intent),
]);

export const usageDays = pgTable("usage_days", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  vendor: text("vendor").notNull(),
  harness: text("harness").notNull(),
  userEmail: text("user_email").notNull(),
  team: text("team"),
  day: text("day").notNull(), // YYYY-MM-DD
  sessions: integer("sessions").notNull().default(0),
  requests: integer("requests").notNull().default(0),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull().default(0),
  costBasis: text("cost_basis").notNull().default("unpriced"),
  models: jsonb("models").$type<Record<string, unknown>>().notNull().default({}),
  linesAdded: integer("lines_added").notNull().default(0),
  linesRemoved: integer("lines_removed").notNull().default(0),
  commits: integer("commits").notNull().default(0),
  prs: integer("prs").notNull().default(0),
  toolAccepts: integer("tool_accepts").notNull().default(0),
  toolRejects: integer("tool_rejects").notNull().default(0),
  tabsShown: integer("tabs_shown").notNull().default(0),
  tabsAccepted: integer("tabs_accepted").notNull().default(0),
  custom: jsonb("custom").$type<Record<string, string | number | boolean>>().notNull().default({}),
  importedAt: ts("imported_at").notNull(),
  syncedAt: ts("synced_at").notNull().default(now()),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.source, t.userEmail, t.day] }),
  index("usage_days_org_day").on(t.orgId, t.day),
]);

/** Identity: one human across every table (the server's version of config/identity.json). */
export const people = pgTable("people", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  name: text("name").notNull(),
  team: text("team"),
  role: text("role"), // eng | pm | design | data | growth
  createdAt: ts("created_at").notNull().default(now()),
}, (t) => [primaryKey({ columns: [t.orgId, t.email] })]);

/** What the org pays its AI vendors per seat (the server's version of config/seats.json). */
export const seatPlans = pgTable("seat_plans", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  harness: text("harness").notNull(),
  plan: text("plan").notNull(),
  perSeatMonth: doublePrecision("per_seat_month").notNull(),
  seats: integer("seats").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.harness, t.plan] })]);

export const corrections = pgTable("corrections", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  field: text("field").notNull(), // intent | work_relatedness | label:<dimension key>
  oldValue: text("old_value"),
  newValue: text("new_value").notNull(),
  note: text("note"),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: ts("created_at").notNull().default(now()),
}, (t) => [index("corrections_org").on(t.orgId, t.createdAt)]);

/** Per-org taxonomy + company context. Absent → @metermark/core DEFAULT_TAXONOMY. */
export const taxonomies = pgTable("taxonomies", {
  orgId: uuid("org_id").primaryKey().references(() => orgs.id, { onDelete: "cascade" }),
  version: integer("version").notNull().default(1),
  taxonomy: jsonb("taxonomy").$type<Record<string, unknown>>().notNull(),
  updatedAt: ts("updated_at").notNull().default(now()),
  /** Label dimensions being edited and not yet published (@metermark/core/dimensions). Null when nothing is pending. */
  draft: jsonb("draft").$type<Record<string, unknown>[] | null>(),
  draftUpdatedAt: ts("draft_updated_at"),
  /** The last publish: when, by whom, and how far back it asked agents to re-label (null = new sessions only). */
  publishedAt: ts("published_at"),
  publishedBy: uuid("published_by").references(() => users.id, { onDelete: "set null" }),
  backfillFrom: ts("backfill_from"),
});

/**
 * Dashboard views a person saved from the Ledger builder: a title, a line of context, and card refs
 * from the card library (site/lib/ledger/cards.ts) — never numbers, so a view re-reads the live data
 * each time it opens. `scope` decides who can open it: `me` (the owner), `team` (org members whose
 * `people.team` equals `team`, stamped from the owner's roster row at save time), or `org`.
 */
export const views = pgTable("views", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  sub: text("sub").notNull().default(""),
  cards: jsonb("cards").$type<{ id: string; span?: number }[]>().notNull(),
  scope: text("scope").notNull().default("me"),
  team: text("team"),
  createdAt: ts("created_at").notNull().default(now()),
  updatedAt: ts("updated_at").notNull().default(now()),
}, (t) => [index("views_org").on(t.orgId)]);

// ---------- metering (counts only — never a body) ----------

export const classifyEvents = pgTable("classify_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  apiKeyId: uuid("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  at: ts("at").notNull().default(now()),
  sessions: integer("sessions").notNull(),
  backend: text("backend").notNull(),
  model: text("model").notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  latencyMs: integer("latency_ms").notNull().default(0),
  shadowModel: text("shadow_model"),
}, (t) => [index("classify_events_org_at").on(t.orgId, t.at)]);

export const quotaUsage = pgTable("quota_usage", {
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  month: text("month").notNull(), // YYYY-MM (UTC)
  sessionsClassified: integer("sessions_classified").notNull().default(0),
  /** When the "you hit your cap" email went out this month; null until the first 402. Claimed atomically (lib/ops/quota-email.ts). */
  exceededNotifiedAt: ts("exceeded_notified_at"),
}, (t) => [primaryKey({ columns: [t.orgId, t.month] })]);

/** Shadow-backend comparisons. Both columns are the classifier's JSON labels, never content. */
export const evalRuns = pgTable("eval_runs", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  primaryModel: text("primary_model").notNull(),
  shadowModel: text("shadow_model").notNull(),
  primaryRaw: jsonb("primary_raw"),
  shadowRaw: jsonb("shadow_raw"),
  at: ts("at").notNull().default(now()),
}, (t) => [index("eval_runs_org_at").on(t.orgId, t.at)]);

// ---------- audit (who read whose person-level rows; never what they saw) ----------

/**
 * One row per person-level read by someone who is not that person: an owner or admin (or a key with
 * no creator on record) opening a person, listing or opening their sessions, centring benchmarks on
 * them, asking a question whose answer named them, or exporting the org. Members reading themselves
 * are not logged. The row names the actor, the subject and the channel — never the answer, never
 * a question's text. Written fire-and-forget by lib/audit.ts.
 */
export const auditLog = pgTable("audit_log", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  orgId: uuid("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  actorApiKeyId: uuid("actor_api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
  action: text("action").notNull(), // get_person | list_sessions | get_session | benchmarks | ask | export
  subjectEmail: text("subject_email"),
  subjectSessionId: text("subject_session_id"),
  via: text("via").notNull(), // api | mcp | dashboard
  requestId: text("request_id"),
  at: ts("at").notNull().default(now()),
}, (t) => [index("audit_log_org_at").on(t.orgId, t.at)]);

// ---------- relations (for the query builder) ----------

export const orgsRelations = relations(orgs, ({ many }) => ({
  memberships: many(memberships), apiKeys: many(apiKeys), sessions: many(sessions), invitations: many(invitations),
}));
export const invitationsRelations = relations(invitations, ({ one }) => ({
  org: one(orgs, { fields: [invitations.orgId], references: [orgs.id] }),
  inviter: one(users, { fields: [invitations.invitedBy], references: [users.id] }),
}));
export const usersRelations = relations(users, ({ many }) => ({ memberships: many(memberships) }));
export const membershipsRelations = relations(memberships, ({ one }) => ({
  org: one(orgs, { fields: [memberships.orgId], references: [orgs.id] }),
  user: one(users, { fields: [memberships.userId], references: [users.id] }),
}));
export const auditLogRelations = relations(auditLog, ({ one }) => ({
  actor: one(users, { fields: [auditLog.actorUserId], references: [users.id] }),
  apiKey: one(apiKeys, { fields: [auditLog.actorApiKeyId], references: [apiKeys.id] }),
}));

export type Org = typeof orgs.$inferSelect;
export type User = typeof users.$inferSelect;
export type Membership = typeof memberships.$inferSelect;
export type Invitation = typeof invitations.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type UsageDayRow = typeof usageDays.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type ViewRow = typeof views.$inferSelect;

// ---------- guardrails (lib/quota.ts global cap, lib/ops/*) ----------

/** Sessions classified across every org per calendar month, against CLASSIFY_GLOBAL_MONTHLY_CAP. Same conditional upsert as quota_usage. */
export const globalUsage = pgTable("global_usage", {
  month: text("month").primaryKey(), // YYYY-MM (UTC)
  sessionsClassified: integer("sessions_classified").notNull().default(0),
});

/** Fixed-window counters for lib/ops/ratelimit.ts: one row per (key, window). Rows older than a day are swept opportunistically. */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").notNull(),
  windowStart: bigint("window_start", { mode: "number" }).notNull(), // unix seconds, floored to the window
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.key, t.windowStart] })]);

/** One row per reported error (lib/ops/errors.ts). Sanitised message and frames only; never request bodies, prompts, or emails. */
export const opsErrors = pgTable("ops_errors", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: ts("at").notNull().default(now()),
  scope: text("scope").notNull(),
  fingerprint: text("fingerprint").notNull(),
  name: text("name").notNull(),
  message: text("message").notNull(),
  stack: text("stack"),
  ctx: jsonb("ctx").$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  release: text("release"),
  env: text("env"),
}, (t) => [index("ops_errors_fingerprint_at").on(t.fingerprint, t.at), index("ops_errors_at").on(t.at)]);

// ---------- email program (lib/email/*) ----------

/**
 * One row per email the product decided to send: the claim that dedupes it (`dedupe_key` is unique,
 * so two workers racing on the same recap or nudge send one), and the outcome. The recipient is kept
 * as a hash of the address plus the user id when there is one, never the address itself.
 */
export const emailSends = pgTable("email_sends", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  kind: text("kind").notNull(),
  dedupeKey: text("dedupe_key").notNull().unique(),
  orgId: uuid("org_id").references(() => orgs.id, { onDelete: "set null" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  toHash: text("to_hash").notNull(),
  subject: text("subject").notNull(),
  /** queued → sent | failed | skipped (preferences, no key). A failed row is re-claimable. */
  status: text("status").notNull().default("queued"),
  resendId: text("resend_id"),
  error: text("error"),
  createdAt: ts("created_at").notNull().default(now()),
  sentAt: ts("sent_at"),
}, (t) => [index("email_sends_org_kind").on(t.orgId, t.kind), index("email_sends_user").on(t.userId), index("email_sends_created").on(t.createdAt)]);

/** Per-person switches for the optional emails. No row means everything is on; transactional mail ignores this table. */
export const emailPreferences = pgTable("email_preferences", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  recap: boolean("recap").notNull().default(true),
  nudges: boolean("nudges").notNull().default(true),
  updatedAt: ts("updated_at").notNull().default(now()),
});
