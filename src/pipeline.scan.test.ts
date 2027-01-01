import { describe, expect, test } from "bun:test";
import { emptyRecord } from "@metermark/core/schema";
import { openDb, markFile, staleFiles, upsertSession } from "./db.ts";
import { scanOptions } from "./pipeline.ts";

describe("incremental scan", () => {
  test("unchangedAll is false until the files are marked, then true, counted once per session, never when forced", () => {
    const db = openDb(":memory:");
    const files = [{ path: "cursor:composer:abc", size: 10, mtimeMs: 1000 }, { path: "cursor:composer:abc#end", size: 3, mtimeMs: 1000 }];
    let skips = 0;
    const scan = scanOptions(db, false, () => { skips += 1; });
    expect(scan.unchangedAll!(files)).toBe(false);
    for (const f of files) markFile(db, f.path, "s1", f.size, f.mtimeMs);
    expect(scan.unchangedAll!(files)).toBe(true);
    expect(skips).toBe(1);
    expect(scan.unchangedAll!([{ ...files[0], size: 11 }])).toBe(false);
    expect(scan.unchangedAll!([])).toBe(false);
    expect(scanOptions(db, true, () => { skips += 100; }).unchangedAll!(files)).toBe(false);
    expect(skips).toBe(1);
    db.close();
  });

  test("after a profile bump, stale sessions are re-read at most `cap` per run; grown files always; the rest stay stale for the next run", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 5; i++) { upsertSession(db, emptyRecord(`s${i}`, "claude-code-local")); markFile(db, `/t/s${i}.jsonl`, `s${i}`, 10, 1000); }
    db.query("UPDATE import_files SET stale = 1").run(); // what reprofileIfStale does on a bump
    const file = (i: number, size = 10) => [{ path: `/t/s${i}.jsonl`, size, mtimeMs: 1000 }];
    let skips = 0;
    const scan = scanOptions(db, false, () => { skips += 1; }, 2);
    expect(scan.unchangedAll!(file(0))).toBe(false); // 1st stale: read
    expect(scan.unchangedAll!(file(1))).toBe(false); // 2nd stale: read
    expect(scan.unchangedAll!(file(2))).toBe(true); // cap reached: skipped, still stale
    expect(scan.unchangedAll!(file(3, 99))).toBe(false); // grew on disk: read regardless of the cap
    expect(scan.unchangedAll!(file(4))).toBe(true);
    expect(skips).toBe(2);
    expect(staleFiles(db)).toBe(5); // nothing cleared until the import records the stamp
    markFile(db, "/t/s0.jsonl", "s0", 10, 1000); markFile(db, "/t/s1.jsonl", "s1", 10, 1000);
    expect(staleFiles(db)).toBe(3);
    const next = scanOptions(db, false, () => {}, 2); // the next run picks up where this one stopped
    expect(next.unchangedAll!(file(0))).toBe(true);
    expect(next.unchangedAll!(file(2))).toBe(false);
    expect(scanOptions(db, true, () => {}, 0).unchangedAll!(file(4))).toBe(false); // --force ignores the cap
  });
});
