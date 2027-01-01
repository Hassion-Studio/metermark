/**
 * Price sessions that were imported before their model had a list price. A new model counts as $0 until
 * `pricing.ts` knows it, and an unchanged (or since deleted) transcript is never read again, so the cost
 * is worked out from the token counts already stored. Only models still at $0 are touched: a cost that
 * was known at import, fast mode included, keeps its value. `subagent_cost_usd` stays as imported, since
 * the stored counts do not say which tokens a subagent used.
 */
import type { Database } from "bun:sqlite";
import { costUSD, knownModel, type TokenCounts } from "./pricing.ts";

interface Row { session_id: string; source: string; models_json: string }
type Usage = TokenCounts & { cost_usd: number };

export function repriceSessions(db: Database, now = new Date()): number {
  const rows = db.query("SELECT session_id, source, models_json FROM sessions WHERE cost_basis IN ('unpriced', 'partial')").all() as Row[];
  // imported_at moves so the next sync sends the row again
  const update = db.query("UPDATE sessions SET models_json = ?, primary_model = ?, cost_usd = ?, cost_basis = ?, imported_at = ? WHERE session_id = ?");
  let repriced = 0;
  db.transaction(() => {
    for (const row of rows) {
      const models = JSON.parse(row.models_json) as Record<string, Usage>;
      let changed = false;
      for (const [model, u] of Object.entries(models)) {
        if (u.cost_usd) continue;
        const cost = costUSD(model, u);
        if (cost > 0) { u.cost_usd = cost; changed = true; }
      }
      if (!changed) continue;
      const entries = Object.entries(models).sort((a, b) => b[1].cost_usd - a[1].cost_usd);
      // Cursor reports only part of its token use, so its sessions are never more than partly priced
      const basis = entries.every(([m]) => knownModel(m)) && !row.source.startsWith("cursor") ? "list" : "partial";
      update.run(JSON.stringify(models), entries[0]![0], entries.reduce((s, [, u]) => s + u.cost_usd, 0), basis, now.toISOString(), row.session_id);
      repriced++;
    }
  })();
  return repriced;
}
