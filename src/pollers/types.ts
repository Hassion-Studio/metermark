import type { Database } from "bun:sqlite";
import type { IdentityConfig } from "../identity.ts";

/**
 * Pollers are the org tier: vendor admin APIs that see the whole team, not just
 * this machine. They land in `usage_days` (one row per user per day per source),
 * never in `sessions` — the two tables overlap for anyone whose machine also
 * feeds a local collector, so they are compared, not summed.
 */
export interface PollWindow { from: string; to: string } // YYYY-MM-DD, inclusive
export interface PollResult { rows: number; users: number; days: number; note?: string }

export interface Poller {
  id: string; // usage_days.source
  label: string;
  vendor: string;
  harness: string;
  tap: string; // for the coverage map
  envKey: string; // credential env var
  configured(): boolean;
  /** Fetch the window and upsert usage_days rows. fixturePath bypasses the network (same JSON shapes as the API). */
  poll(db: Database, win: PollWindow, identity: IdentityConfig | null, fixturePath?: string): Promise<PollResult>;
}

export function dayOf(ts: string | number): string {
  const d = typeof ts === "number" ? new Date(ts) : new Date(/^\d+$/.test(ts) ? Number(ts) : ts);
  return d.toISOString().slice(0, 10);
}
