import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { emptyRecord } from "@metermark/core/schema";
import { listSessions, openDb, saveClassification, upsertSession } from "../db.ts";
import { cannedLabel } from "../test/stub-endpoint.ts";

/**
 * `classify` labels the newest sessions first, so the first 50 labels a free org gets are this
 * week's, not last month's backlog. The selection is `listSessions(db, where)`, which orders by
 * started_at descending — this pins that, with the same WHERE the command uses.
 */
describe("classify picks the most recent unlabeled sessions first", () => {
  let dir: string;
  let db: Database;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "metermark-order-"));
    db = openDb(join(dir, "store.sqlite"));
    const days = ["2026-09-01", "2026-09-08", "2026-09-03", "2026-09-10", "2026-09-05"];
    for (const d of days) {
      upsertSession(db, { ...emptyRecord(`s-${d}`, "claude-code-local"), started_at: `${d}T10:00:00.000Z`, ended_at: `${d}T10:30:00.000Z`, source_path: `/tmp/${d}.jsonl`, human_turns: 3, automated: false });
    }
    saveClassification(db, "s-2026-09-10", cannedLabel("s-2026-09-10")); // already labeled: skipped
  });
  afterAll(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

  test("newest first, labeled ones excluded, --limit takes the head", () => {
    const where = "source_path IS NOT NULL AND human_turns > 0 AND classified_at IS NULL AND automated = 0";
    const picked = listSessions(db, where).map((s) => s.started_at.slice(0, 10));
    expect(picked).toEqual(["2026-09-08", "2026-09-05", "2026-09-03", "2026-09-01"]);
    expect(picked.slice(0, 2)).toEqual(["2026-09-08", "2026-09-05"]); // what `--limit 2` would send
  });
});
