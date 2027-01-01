/**
 * Dashboard data contract. The record shapes come from `@metermark/core` — the same module the
 * agent writes with and the server validates against — so there is no hand-mirrored copy to
 * drift. Only the dashboard-specific shapes (people, seats, corrections, coverage, the Dataset
 * envelope) live here.
 */
export type {
  AuthMode, CostBasis, IntentShare, ModelUsage, Practice, SemanticCoverage, SessionRecord, Source, UsageDay, Vendor, WorkRelatedness,
} from "@metermark/core/schema";
import type { SessionRecord, UsageDay, Vendor } from "@metermark/core/schema";
import type { Dimension } from "@metermark/core/dimensions";

export type Role = "eng" | "pm" | "design" | "data" | "growth";

/** One human across every table (config/identity.json locally; the `people` table on the server). */
export interface Person {
  email: string;
  name: string;
  team: string;
  role: Role;
}

export interface SeatPlan { harness: string; plan: string; per_seat_month: number; seats: number }
/** What the org pays per seat. `seat_plans` is the server's table; `config/seats.json` the local file; `demo` the synthetic org. */
export interface SeatConfig { source: "config/seats.json" | "seat_plans" | "demo"; plans: SeatPlan[] }

export interface Correction {
  id: number;
  session_id: string;
  field: "intent" | "work_relatedness" | `label:${string}`;
  old_value: string | null;
  new_value: string;
  note: string | null;
  created_at: string;
}

export type Depth = "content" | "metadata" | "aggregate" | "none";
export type Tier = "local" | "org" | "discovery";

export interface CoverageTap {
  id: string;
  label: string;
  vendor: Vendor;
  harness: string;
  tier: Tier;
  tap: string;
  depth: Depth;
  present: boolean;
  note: string;
  /** which table this tap writes to */
  writes: "sessions" | "usage_days" | null;
  fixture?: boolean;
}

/**
 * Who the dataset was shaped for. `org`: every person's rows. `self`: a member of a company org —
 * aggregates stay org-wide, but person-keyed detail (directory, person pages, rankings, the
 * session ledger) is limited to `email`, and everyone else's rows carry a pseudonym instead of an
 * identity (lib/dashboard/access.ts). Absent means `org` (the synthetic demo, tests).
 */
export interface DatasetViewer { scope: "org" | "self"; email: string | null }

export interface Dataset {
  org: { name: string; people: number; tools: string[] };
  viewer?: DatasetViewer;
  people: Person[];
  sessions: SessionRecord[];
  usageDays: UsageDay[];
  seats: SeatConfig | null;
  corrections: Correction[];
  coverage: CoverageTap[];
  cannotSee: string[];
  classifier: { model: string; last_classified_at: string | null };
  /** The org's published label dimensions (@metermark/core/dimensions); absent or empty when it has none. */
  taxonomy?: { version: number; dimensions: Dimension[]; published_at: string | null; backfill_from: string | null };
  last_import: string | null;
  generated_at: string;
  /** true for the synthetic public demo (`generateDemo`); false when loaded from Postgres. */
  demo: boolean;
}
