"use client";
import type { Dataset } from "@/lib/dashboard/types";
import { LedgerApp } from "@/components/ledger/LedgerApp";

/**
 * The dashboard over one `Dataset` — the synthetic org on /demo, an org's Postgres rows on /dashboard.
 * Rendering is client-only after mount: every timestamp is local and the stats are anchored to the
 * dataset's `generated_at`. The UI is the Ledger (components/ledger): a rail of questions, one answer
 * at a time, every view built from the card library in lib/ledger/cards.ts.
 */
export interface DashboardAccount { email: string; name?: string | null; orgName?: string | null }

export function DashboardApp({ dataset, account }: { dataset: Dataset; account?: DashboardAccount }) {
  return <LedgerApp dataset={dataset} account={account} />;
}
