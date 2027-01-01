import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { emptyRecord, emptyUsageDay } from "@metermark/core/schema";
import { FORBIDDEN_UPLOAD_FIELDS } from "@metermark/core/wire";
import { getMeta, openDb, saveClassification, upsertSession, upsertUsageDay } from "./db.ts";
import { LAST_SYNC_KEY, pendingSync, syncUp } from "./sync.ts";
import { PROFILE_VERSION } from "@metermark/core/thinking";
import { ApiRequestError } from "./api.ts";
import { cannedLabel, keyAuth, noSleep, startStub, type Stub } from "./test/stub-endpoint.ts";

let dir: string;
let db: Database;
let stub: Stub;
const savedDb = process.env.METERMARK_DB;
const at = (i: number) => new Date(Date.UTC(2026, 8, 1, 0, 0, i)).toISOString();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "metermark-sync-"));
  process.env.METERMARK_DB = join(dir, "metermark.db");
  db = openDb(process.env.METERMARK_DB);
  stub = startStub();
  db.exec("BEGIN");
  for (let i = 0; i < 1200; i += 1) {
    const r = emptyRecord(`s${String(i).padStart(4, "0")}`, "claude-code-local");
    r.imported_at = at(i); r.human_turns = 3; r.project = "acme"; r.cost_usd = 0.5;
    upsertSession(db, r);
  }
  db.exec("COMMIT");
});
afterAll(() => {
  stub.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
  if (savedDb === undefined) delete process.env.METERMARK_DB; else process.env.METERMARK_DB = savedDb;
});

const opts = () => ({ endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep, log: () => {} });
const uploads = () => stub.requests.filter((q) => q.path === "/api/v1/sessions");

describe("syncUp", () => {
  test("first run uploads every row in pages of 500 and records last_sync", async () => {
    expect(getMeta(db, LAST_SYNC_KEY)).toBeNull();
    const before = Date.now();
    const r = await syncUp(db, opts());
    expect(r.since).toBeNull();
    expect(r.sessions).toBe(1200);
    expect(r.usage_days).toBe(0);
    expect(r.pages).toBe(3);
    expect(uploads().map((q) => q.count)).toEqual([500, 500, 200]);
    expect(stub.received.sessions.length).toBe(1200);
    expect(r.last_sync).not.toBeNull();
    expect(Date.parse(r.last_sync!)).toBeGreaterThanOrEqual(before);
    expect(getMeta(db, LAST_SYNC_KEY)).toBe(r.last_sync);
    // what went up is the record shape — never anything content-shaped, never store internals
    const one = stub.received.sessions.find((s) => s.session_id === "s0042")!;
    expect(one.project).toBe("acme");
    expect(one.models).toEqual({});
    expect(one.automated).toBe(false);
    expect(one.imported_at).toBe(at(42));
    for (const f of FORBIDDEN_UPLOAD_FIELDS) expect(f in one).toBe(false);
    for (const f of ["_rowid", "_stamp", "synced_stamp", "models_json", "record_bytes"]) expect(f in one).toBe(false);
  });

  test("a second run with nothing changed uploads nothing", async () => {
    const before = stub.requests.length;
    const r = await syncUp(db, opts());
    expect(r.sessions).toBe(0);
    expect(r.usage_days).toBe(0);
    expect(r.pages).toBe(0);
    expect(stub.requests.length).toBe(before);
    expect(r.since).not.toBeNull();
    expect(getMeta(db, LAST_SYNC_KEY)! >= r.since!).toBe(true);
  });

  test("a fresh classification goes up alone, even in the same millisecond as the last sync", async () => {
    saveClassification(db, "s0005", cannedLabel("s0005"));
    const received = stub.received.sessions.length;
    const r = await syncUp(db, opts());
    expect(r.sessions).toBe(1);
    expect(r.pages).toBe(1);
    const up = stub.received.sessions.slice(received);
    expect(up.map((s) => s.session_id)).toEqual(["s0005"]);
    expect(up[0].intent).toBe("fix-bug");
    expect(up[0].label).toBe("stub label s0005");
    expect(up[0].classified_at).not.toBeNull();
  });

  test("a re-import of an already-synced row goes up again; an untouched one does not", async () => {
    const r0 = { ...emptyRecord("s0100", "claude-code-local"), imported_at: new Date().toISOString(), project: "acme-renamed", human_turns: 3 };
    upsertSession(db, r0, { preserveLabels: true });
    const received = stub.received.sessions.length;
    const r = await syncUp(db, opts());
    expect(r.sessions).toBe(1);
    expect(stub.received.sessions.slice(received).map((s) => [s.session_id, s.project])).toEqual([["s0100", "acme-renamed"]]);
  });

  test("usage_days ride along the same way — and only what is due", async () => {
    for (const email of ["a@example.com", "b@example.com"]) {
      const d = emptyUsageDay("cursor-admin", "cursor", "cursor", email, "2026-09-04");
      d.sessions = 3; d.cost_usd = 1.25; d.models = { "gpt-5": { requests: 1, input: 10, output: 5, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 1.25 } };
      upsertUsageDay(db, d);
    }
    const r = await syncUp(db, opts());
    expect(r.sessions).toBe(0);
    expect(r.usage_days).toBe(2);
    expect(r.pages).toBe(1);
    expect(stub.received.usage_days.map((u) => u.user_email).sort()).toEqual(["a@example.com", "b@example.com"]);
    expect(stub.received.usage_days[0].models["gpt-5"].cost_usd).toBe(1.25);
    for (const f of ["models_json", "synced_stamp", "_stamp"]) expect(f in stub.received.usage_days[0]).toBe(false);
    // a re-poll that lands the same day again (new imported_at) is due; the other row is not
    const again = emptyUsageDay("cursor-admin", "cursor", "cursor", "a@example.com", "2026-09-04");
    again.sessions = 4; again.imported_at = new Date(Date.now() + 1).toISOString();
    upsertUsageDay(db, again);
    const r2 = await syncUp(db, opts());
    expect(r2.usage_days).toBe(1);
    expect(stub.received.usage_days.at(-1)?.sessions).toBe(4);
  });

  test("--dry-run counts without uploading or touching last_sync", async () => {
    upsertSession(db, { ...emptyRecord("s-new", "codex-local"), imported_at: new Date().toISOString() });
    const before = { reqs: stub.requests.length, last: getMeta(db, LAST_SYNC_KEY) };
    const lines: string[] = [];
    const r = await syncUp(db, { ...opts(), dryRun: true, log: (l) => lines.push(l) });
    expect(r.dry_run).toBe(true);
    expect(r.sessions).toBe(1);
    expect(r.usage_days).toBe(0);
    expect(r.pages).toBe(1);
    expect(r.last_sync).toBeNull();
    expect(stub.requests.length).toBe(before.reqs);
    expect(getMeta(db, LAST_SYNC_KEY)).toBe(before.last);
    expect(lines[0]).toContain("dry run");
    expect(lines[0]).toContain("1 session(s)");
  });

  test("a failed page leaves last_sync and the row's stamp alone, and the next run re-sends", async () => {
    const before = getMeta(db, LAST_SYNC_KEY);
    stub.failNext(500, 3);
    let err: unknown;
    try { await syncUp(db, opts()); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ApiRequestError);
    expect(getMeta(db, LAST_SYNC_KEY)).toBe(before);
    const r = await syncUp(db, opts());
    expect(r.sessions).toBe(1);
    expect(stub.received.sessions.at(-1)?.session_id).toBe("s-new");
    expect(getMeta(db, LAST_SYNC_KEY)! > before!).toBe(true);
  });

  test("--full re-uploads everything, in the page size asked for", async () => {
    const received = stub.received.sessions.length;
    const r = await syncUp(db, { ...opts(), full: true, pageSize: 499 });
    expect(r.sessions).toBe(1201);
    expect(r.usage_days).toBe(2);
    expect(r.pages).toBe(3 + 1); // 499 + 499 + 203 sessions, then 2 usage_days
    expect(stub.received.sessions.length - received).toBe(1201);
    // and afterwards nothing is due
    const r2 = await syncUp(db, opts());
    expect(r2.pages).toBe(0);
  });

  test("a row acked by a site behind its profile version is due again, until a newer site acks it", async () => {
    // a store whose rows carry the current profile version, synced to an endpoint from before the field (acks as 0)
    const old = startStub({ tokens: ["mm_test_key"], profileVersion: null });
    const db2 = openDb(join(mkdtempSync(join(tmpdir(), "mm-sync-pv-")), "t.db"));
    upsertSession(db2, { ...emptyRecord("pv-1", "claude-code-local"), imported_at: "2026-09-01T00:00:00.000Z", profile_version: PROFILE_VERSION, agent_version: "t" });
    upsertSession(db2, { ...emptyRecord("pv-old", "codex-local", "openai", "codex"), imported_at: "2026-09-01T00:00:00.000Z" }); // no profile version: never held back
    const o2 = { endpoint: old.url, auth: keyAuth("mm_test_key"), sleep: noSleep, log: () => {} };
    expect((await syncUp(db2, o2)).sessions).toBe(2);
    expect(pendingSync(db2).sessions).toBe(1); // pv-1 landed with its newest fields dropped; still due
    expect((await syncUp(db2, o2)).sessions).toBe(1); // re-sent, still acked as 0
    old.setProfileVersion(PROFILE_VERSION - 1);
    expect((await syncUp(db2, o2)).sessions).toBe(1); // a site one version behind: still due
    old.setProfileVersion(PROFILE_VERSION);
    expect((await syncUp(db2, o2)).sessions).toBe(1); // the site caught up: this ack settles it
    expect(pendingSync(db2).sessions).toBe(0);
    expect((await syncUp(db2, o2)).pages).toBe(0);
    // and an ordinary change still makes it due, exactly once
    upsertSession(db2, { ...emptyRecord("pv-1", "claude-code-local"), imported_at: "2026-09-02T00:00:00.000Z", profile_version: PROFILE_VERSION, agent_version: "t" });
    expect((await syncUp(db2, o2)).sessions).toBe(1);
    expect((await syncUp(db2, o2)).pages).toBe(0);
    db2.close(); old.stop();
  });

  test("stamps written before the version suffix existed read as acked by version 0", async () => {
    const db2 = openDb(join(mkdtempSync(join(tmpdir(), "mm-sync-legacy-")), "t.db"));
    upsertSession(db2, { ...emptyRecord("lg-1", "claude-code-local"), imported_at: "2026-09-01T00:00:00.000Z", profile_version: PROFILE_VERSION });
    upsertSession(db2, { ...emptyRecord("lg-2", "claude-code-local"), imported_at: "2026-09-01T00:00:00.000Z" }); // an unprofiled row: a legacy stamp settles it
    db2.query("UPDATE sessions SET synced_stamp = MAX(imported_at, COALESCE(classified_at, ''))").run(); // as the previous agent wrote them
    expect(pendingSync(db2).sessions).toBe(1);
    db2.close();
  });

  test("an agent from before the version suffix (a downgrade) re-sends every row once, then settles", async () => {
    const db2 = openDb(join(mkdtempSync(join(tmpdir(), "mm-sync-down-")), "t.db"));
    upsertSession(db2, { ...emptyRecord("dn-1", "claude-code-local"), imported_at: "2026-09-01T00:00:00.000Z", profile_version: PROFILE_VERSION });
    expect((await syncUp(db2, opts())).sessions).toBe(1); // this agent: stamp "<imported>@<v>"
    // the previous agent compared the whole stamp to MAX(imported_at, classified_at): a suffixed stamp never matches, so it is due …
    const legacyDue = (db2.query("SELECT COUNT(*) n FROM sessions WHERE synced_stamp IS NULL OR synced_stamp != MAX(imported_at, COALESCE(classified_at, ''))").get() as { n: number }).n;
    expect(legacyDue).toBe(1);
    // … and once it re-sends and writes its own unsuffixed stamp, it is settled for that agent, and reads as acked-by-0 here (due again, once, on the next upgrade)
    db2.query("UPDATE sessions SET synced_stamp = MAX(imported_at, COALESCE(classified_at, ''))").run();
    expect((db2.query("SELECT COUNT(*) n FROM sessions WHERE synced_stamp IS NULL OR synced_stamp != MAX(imported_at, COALESCE(classified_at, ''))").get() as { n: number }).n).toBe(0);
    expect(pendingSync(db2).sessions).toBe(1);
    db2.close();
  });
});
