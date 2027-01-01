/**
 * Delivered thinking end to end on the server: the read layer over the demo org (no database),
 * then upload → Postgres → `GET /api/v1/thinking` and the `get_thinking` MCP tool. The database half
 * needs Postgres and skips cleanly without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { addInvocation, addTurn, emptyThinking, type ThinkingProfile } from "@metermark/core/thinking";
import { POST as mcp } from "@/app/api/mcp/route";
import { GET as thinking } from "@/app/api/v1/thinking/route";
import { GET as session } from "@/app/api/v1/sessions/[id]/route";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { generateDemo } from "@/lib/dashboard/demo-data";
import { makePeriod } from "@/lib/dashboard/stats";
import { contextFor, thinkingOf } from "@/lib/query/service";
import { dropOrg, post, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

function profile(key: string, turns: number[][], unmeasured = 0): ThinkingProfile {
  const p = emptyThinking();
  p.unmeasured = unmeasured;
  for (const t of turns) { for (const n of t) addInvocation(p, key, n); addTurn(p, key, t); }
  return p;
}

describe("thinkingOf over the demo org", () => {
  const now = new Date(2026, 8, 8, 12, 0, 0);
  const ctx = contextFor(generateDemo(now), makePeriod("90d", now));

  test("regimes, drift, and a daily series, in plain JSON", () => {
    const r = thinkingOf(ctx);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(r.coverage.measured).toBeGreaterThan(1000);
    expect(r.regimes.length).toBeGreaterThan(3);
    for (const g of r.regimes) {
      expect(g.regime).toBe(`${g.model}|${g.effort}`);
      expect(g.p50!).toBeLessThanOrEqual(g.p90!);
      expect(g.p90!).toBeLessThanOrEqual(g.max);
      const thought = g.invocation_buckets.reduce((a, b) => a + b.count, 0); // zero sits beside the buckets, not in them
      expect(Math.abs(thought - g.invocations * (1 - g.zero_share!))).toBeLessThan(1 + g.invocations * 1e-4); // zero_share is rounded to 4 dp
    }
    expect(r.drift!.later.p50!).toBeLessThan(r.drift!.earlier.p50!); // the demo org's thinking sags across its history
    expect(r.series.length).toBeGreaterThan(30);
    expect(r.drift_by.map((d) => d.weighting)).toEqual(["turn", "day", "session", "project", "invocation"]);
    for (const d of r.drift_by) expect(d.change!).toBeLessThan(0); // the sag is in the thinking, not the workload mix
    const scaling = r.input_scaling.filter((x) => x.turns >= 50);
    expect(scaling.length).toBeGreaterThan(5);
    expect(scaling[scaling.length - 1].p50!).toBeGreaterThan(scaling[0].p50!); // more text, more thinking …
    expect(scaling[scaling.length - 1].per_1k!).toBeLessThan(scaling[0].per_1k! / 4); // … but far less of it per token received
    expect(r.trend.length).toBeGreaterThan(80);
    expect(r.trend.every((t, i, a) => i === 0 || t.day > a[i - 1].day)).toBe(true);
    expect(ctx.stats.thinking.coverage.measured).toBe(r.coverage.measured);
  });

  test("model and effort narrow it", () => {
    const all = thinkingOf(ctx), one = all.regimes[0];
    const r = thinkingOf(ctx, { model: one.model, effort: one.effort.toUpperCase() });
    expect(r.regimes.map((g) => g.regime)).toEqual([one.regime]);
    expect(r.overall.invocations).toBe(one.invocations);
    expect(thinkingOf(ctx, { model: "no-such-model" }).regimes).toEqual([]);
  });
});

type Handler = (req: Request, ctx?: { params: Promise<any> }) => Promise<Response>;
async function get(h: Handler, path: string, headers: Record<string, string> | null, params: Record<string, string> = {}) {
  const res = await h(new NextRequest(`http://localhost${path}`, { headers: headers ?? {} }), { params: Promise.resolve(params) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

describe.skipIf(!dbUp)("GET /api/v1/thinking", () => {
  let t: TestOrg;
  const KEY = "claude-fable-5|xhigh";
  beforeAll(async () => {
    t = await seedOrg();
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    const r = await post(upload, "/api/v1/sessions", { sessions: [
      sessionRecord("think-1", { started_at: at(30), ended_at: at(29), thinking: profile(KEY, [[1200, 0, 300], [0]], 2) }),
      sessionRecord("think-2", { started_at: at(5), ended_at: at(4), thinking: profile(KEY, [[64]]) }),
      sessionRecord("think-none", { started_at: at(3), ended_at: at(2) }),
    ] }, t.headers);
    expect(r.status).toBe(200);
  });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("401 without a principal", async () => {
    expect((await get(thinking, "/api/v1/thinking", null)).status).toBe(401);
  });

  test("what was uploaded comes back merged", async () => {
    const r = await get(thinking, "/api/v1/thinking?period=7d", t.headers);
    expect(r.status).toBe(200);
    expect(r.json.period.from).toMatch(/^\d{4}-\d{2}-\d{2}/);
    expect(r.json.coverage).toEqual({ measured: 5, unmeasured: 2, sessions: 3, sessions_measured: 2 });
    const g = r.json.regimes[0];
    expect([g.regime, g.model, g.effort, g.invocations, g.zero_share, g.max, g.turns, g.turn_max]).toEqual([KEY, "claude-fable-5", "xhigh", 5, 0.4, 1200, 3, 1500]);
    expect(g.fragmentation.find((f: { turn_below: number }) => f.turn_below === 2048)).toMatchObject({ turns: 1, largest_share: 0.8, mean_invocations: 3 });
    expect(r.json.series).toHaveLength(2);
    expect((await get(thinking, "/api/v1/thinking?effort=low", t.headers)).json.regimes).toEqual([]);
  });

  test("the session itself carries its profile; one without stays null", async () => {
    expect((await get(session, "/api/v1/sessions/think-2", t.headers, { id: "think-2" })).json.thinking.regimes[KEY].max).toBe(64);
    expect((await get(session, "/api/v1/sessions/think-none", t.headers, { id: "think-none" })).json.thinking).toBeNull();
  });

  test("a profile that is not counts-by-bucket is refused", async () => {
    const bad = (thinking: unknown) => post(upload, "/api/v1/sessions", { sessions: [{ ...sessionRecord("think-bad"), thinking }] }, t.headers);
    expect((await bad({ unmeasured: 0, regimes: { [KEY]: { ...profile(KEY, [[10]]).regimes[KEY], hist: { "what the model thought": 1 } } } })).status).toBe(422);
    expect((await bad({ unmeasured: 0, regimes: { [KEY]: { invocations: "many" } } })).status).toBe(422);
    expect((await bad(null)).status).toBe(200);
  });

  test("the MCP tool returns the same answer", async () => {
    const res = await mcp(new NextRequest("http://localhost/api/mcp", {
      method: "POST", headers: { ...t.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_thinking", arguments: { period: "7d", model: "claude-fable-5" } } }),
    }));
    const text = await res.text();
    const payload = JSON.parse(text.includes("data: ") ? text.split("data: ")[1].split("\n")[0] : text);
    const answer = JSON.parse(payload.result.content[0].text);
    expect(answer.regimes[0].regime).toBe(KEY);
    expect(answer.coverage.measured).toBe(5);
  });
});
