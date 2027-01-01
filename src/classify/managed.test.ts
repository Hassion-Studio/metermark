import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyRecord, type SessionRecord } from "@metermark/core/schema";
import { classifyBatch, classifyMeta, QuotaExceededError, quotaMessage, type ClassifyItem } from "./managed.ts";
import { classifySession, classifySessions, DEFAULT_TAXONOMY } from "./classifier.ts";
import { ApiRequestError } from "../api.ts";
import { keyAuth, noSleep, startStub, type Stub } from "../test/stub-endpoint.ts";

const items = (n: number): ClassifyItem[] => Array.from({ length: n }, (_, i) => {
  const id = `s${String(i).padStart(3, "0")}`;
  return { record: classifyMeta(emptyRecord(id, "claude-code-local")), prompts: [`prompt one for ${id}`, "prompt two", "prompt three"] };
});
const records = (n: number): SessionRecord[] => Array.from({ length: n }, (_, i) => emptyRecord(`r${String(i).padStart(3, "0")}`, "claude-code-local"));

let dir: string;
const savedKey = process.env.METERMARK_API_KEY;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "metermark-managed-")); delete process.env.METERMARK_API_KEY; process.env.METERMARK_CONFIG = join(dir, "config.json"); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); if (savedKey !== undefined) process.env.METERMARK_API_KEY = savedKey; });

describe("classifyBatch", () => {
  let stub: Stub;
  afterEach(() => stub?.stop());

  test("chunks 60 sessions into 3 requests of ≤ 25 and maps every label back by session_id", async () => {
    stub = startStub();
    const got = await classifyBatch(items(60), { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep });
    expect(got.size).toBe(60);
    expect(got.get("s042")?.label).toBe("stub label s042");
    const reqs = stub.classifyRequests();
    expect(reqs.length).toBe(3);
    expect(reqs.map((r) => r.count).sort((a, b) => b - a)).toEqual([25, 25, 10]);
    expect(reqs.every((r) => r.auth === "Bearer mm_test_key")).toBe(true);
  });

  test("sends the sampled prompts and the metadata only — no other record fields", async () => {
    stub = startStub();
    const one = items(1);
    await classifyBatch(one, { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep });
    // the record on the wire is exactly ClassifyRecordMeta
    expect(Object.keys(one[0].record).sort()).toEqual([
      "assistant_turns", "commits", "cwd", "duration_s", "files_edited", "git_branch", "human_turns", "languages",
      "lines_added", "lines_removed", "project", "repo", "session_id", "tools",
    ]);
  });

  test("splits a chunk on 413 until the endpoint accepts it", async () => {
    stub = startStub({ maxSessions: 10 });
    const got = await classifyBatch(items(25), { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep });
    expect(got.size).toBe(25);
    const reqs = stub.classifyRequests();
    expect(reqs.filter((r) => r.status === 413).length).toBeGreaterThan(0);
    expect(reqs.filter((r) => r.status === 200).every((r) => r.count <= 10)).toBe(true);
    expect(reqs.filter((r) => r.status === 200).reduce((n, r) => n + r.count, 0)).toBe(25);
  });

  test("402 surfaces QuotaExceededError with the quota, after delivering the chunks that did land", async () => {
    stub = startStub({ quotaLimit: 30 });
    const landed = new Map<string, unknown>();
    let err: unknown;
    try {
      await classifyBatch(items(60), { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep, concurrency: 1, onChunk: (r) => { for (const [k, v] of r) landed.set(k, v); } });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(QuotaExceededError);
    const q = (err as QuotaExceededError).quota;
    expect(q.used).toBe(50);
    expect(q.limit).toBe(30);
    expect(landed.size).toBe(50);
    expect(quotaMessage(err as QuotaExceededError)).toContain("monthly limit is reached: 50 of 30 sessions classified, resets 2026-10-01.");
    expect(stub.classifyRequests().length).toBe(3); // no fourth attempt once the quota is gone
  });

  test("retries 5xx twice with backoff, then succeeds", async () => {
    stub = startStub();
    stub.failNext(503, 2);
    const got = await classifyBatch(items(3), { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep });
    expect(got.size).toBe(3);
    expect(stub.classifyRequests().map((r) => r.status)).toEqual([503, 503, 200]);
  });

  test("gives up after the second retry", async () => {
    stub = startStub();
    stub.failNext(500, 5);
    let err: unknown;
    try { await classifyBatch(items(3), { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(500);
    expect(stub.classifyRequests().length).toBe(3);
  });

  test("a rejected key is final: no retry on 401", async () => {
    stub = startStub();
    let err: unknown;
    try { await classifyBatch(items(1), { endpoint: stub.url, auth: keyAuth("mm_test_wrong"), sleep: noSleep }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(401);
    expect(stub.classifyRequests().length).toBe(1);
  });
});

describe("classifier over the managed backend", () => {
  let stub: Stub;
  afterEach(() => stub?.stop());

  test("classifySession (the live OTel path) is a one-item batch", async () => {
    stub = startStub();
    const r = emptyRecord("live-1", "claude-code-otel");
    const c = await classifySession(r, ["a", "b", "c"], DEFAULT_TAXONOMY, { backend: "managed", managed: { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep } });
    expect(c.label).toBe("stub label live-1");
    expect(stub.classifyRequests().map((r) => r.count)).toEqual([1]);
  });

  test("classifySessions batches, stores per result, and stops cleanly at the quota", async () => {
    stub = startStub({ quotaLimit: 30 });
    const rs = records(60);
    const seen: string[] = [];
    const res = await classifySessions(rs, (r) => (r.session_id === "r007" ? (() => { throw new Error("transcript gone"); })() : ["p1", "p2", "p3"]), DEFAULT_TAXONOMY, {
      backend: "managed", concurrency: 1,
      managed: { endpoint: stub.url, auth: keyAuth("mm_test_key"), sleep: noSleep },
      onResult: (r) => seen.push(r.session_id),
    });
    expect(res.backend).toBe("managed");
    expect(res.errors.get("r007")?.message).toBe("transcript gone");
    expect(res.results.size).toBe(49); // two chunks landed: 24 + 25 (r007 never went up)
    expect(seen.length).toBe(49);
    expect(res.stopped).toBeInstanceOf(QuotaExceededError);
    expect(res.quota?.used).toBe(49);
    expect(rs.length - res.results.size - res.errors.size).toBe(10); // the third chunk was never attempted
  });
});
