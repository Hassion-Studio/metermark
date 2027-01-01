/**
 * The Read API (`GET /api/v1/{overview,people,people/:email,sessions,sessions/:id,benchmarks,taxonomy}`,
 * `GET|POST /api/v1/query`) against a seeded org: auth, org isolation, period and filter validation,
 * and that answers agree with what was uploaded. Needs Postgres; skips cleanly without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { PRACTICE_KEYS, type SessionRecord } from "@metermark/core/schema";
import { GET as benchmarks } from "@/app/api/v1/benchmarks/route";
import { GET as overview } from "@/app/api/v1/overview/route";
import { GET as person } from "@/app/api/v1/people/[email]/route";
import { GET as people } from "@/app/api/v1/people/route";
import { GET as queryGet, POST as queryPost } from "@/app/api/v1/query/route";
import { GET as session } from "@/app/api/v1/sessions/[id]/route";
import { GET as sessions, POST as upload } from "@/app/api/v1/sessions/route";
import { GET as taxonomy } from "@/app/api/v1/taxonomy/route";
import { dropOrg, post, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

// Route handlers type their params precisely; the helper only ever hands them the params it is given.
type Handler = (req: Request, ctx?: { params: Promise<any> }) => Promise<Response>;
async function get(h: Handler, path: string, headers: Record<string, string> | null, params: Record<string, string> = {}) {
  const res = await h(new NextRequest(`http://localhost${path}`, { headers: headers ?? {} }), { params: Promise.resolve(params) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, headers: res.headers };
}

const PEOPLE = ["ada@read.example", "bo@read.example", "cy@read.example"];
const N = 30;

function seedSessions(): SessionRecord[] {
  const now = Date.now();
  return Array.from({ length: N }, (_, i) => {
    const cost = 0.2 + i * 0.05;
    const started = new Date(now - (i + 1) * 5 * 3_600_000);
    return sessionRecord(`read-${i}`, {
      user_email: PEOPLE[i % 3],
      intent: i % 2 ? "fix-bug" : "build-feature",
      intents: [{ label: i % 2 ? "fix-bug" : "build-feature", share: 1 }],
      started_at: started.toISOString(),
      ended_at: new Date(started.getTime() + 600_000).toISOString(),
      cost_usd: cost,
      models: { "claude-opus-5": { requests: 3, input: 4_000, output: 600, cache_write_5m: 0, cache_write_1h: 0, cache_read: 2_000, cost_usd: cost } },
      primary_model: "claude-opus-5",
      commits: i % 3, prs: i % 5 === 0 ? 1 : 0, human_turns: 4 + (i % 4),
      practice: { specified_upfront: 0.4 + (i % 5) * 0.1, scoped_small: 0.5, used_tests: i % 2 ? 0.9 : 0.3, verified_result: 0.6, iterated_blind: 0.2 },
      project: i % 4 ? "Metermark" : "Storefront",
      cwd: "/Users/someone/dev/private",
      source_path: "/Users/someone/.claude/projects/x.jsonl",
      classifier_raw: "{\"audit\":true}",
    });
  });
}

describe.skipIf(!dbUp)("Read API", () => {
  let t: TestOrg;
  let other: TestOrg;
  beforeAll(async () => {
    t = await seedOrg();
    other = await seedOrg();
    const r = await post(upload, "/api/v1/sessions", { sessions: seedSessions() }, t.headers);
    expect(r.status).toBe(200);
  });
  afterAll(async () => { await dropOrg(t.org.id); await dropOrg(other.org.id); });

  test("every read route is 401 without a principal", async () => {
    for (const [h, path] of [[overview, "/api/v1/overview"], [people, "/api/v1/people"], [sessions, "/api/v1/sessions"], [benchmarks, "/api/v1/benchmarks"], [taxonomy, "/api/v1/taxonomy"], [queryGet, "/api/v1/query?q=x"]] as const) {
      const r = await get(h, path, null);
      expect(r.status).toBe(401);
      expect(r.json?.error).toBe("unauthenticated");
    }
  });

  test("overview: the uploaded ledger, no-store, ISO period", async () => {
    const r = await get(overview, "/api/v1/overview?period=30d", t.headers);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.json.totals.sessions).toBe(N);
    expect(r.json.totals.spend).toBeCloseTo(seedSessions().reduce((a, s) => a + s.cost_usd, 0), 1);
    expect(r.json.period.key).toBe("30d");
    expect(r.json.spend_by.intent.map((s: any) => s.key).sort()).toEqual(["build-feature", "fix-bug"]);
    expect(r.json.concentration.ranked.length).toBe(3);
  });

  test("period validation: presets, explicit ranges, and 422s with no echo", async () => {
    expect((await get(overview, "/api/v1/overview?period=7d", t.headers)).json.period.days).toBe(7);
    const range = await get(overview, "/api/v1/overview?from=2026-01-01&to=2026-01-31", t.headers);
    expect(range.status).toBe(200);
    expect(range.json.period.days).toBe(31);
    for (const bad of ["period=1y", "from=2026-13-01", "to=2026-01-01", "from=2026-02-01&to=2026-01-01"]) {
      const r = await get(overview, `/api/v1/overview?${bad}`, t.headers);
      expect(r.status).toBe(422);
      expect(r.json.error).toBe("invalid_request");
      expect(JSON.stringify(r.json)).not.toContain("2026-13");
    }
  });

  test("people and one person; unknown person is 404", async () => {
    const r = await get(people, "/api/v1/people", t.headers);
    expect(r.status).toBe(200);
    expect(r.json.map((p: any) => p.person.email).sort()).toEqual([...PEOPLE].sort());
    const top = r.json[0];
    const p = await get(person, `/api/v1/people/${encodeURIComponent(top.person.email.toUpperCase())}`, t.headers, { email: encodeURIComponent(top.person.email.toUpperCase()) });
    expect(p.status).toBe(200);
    expect(p.json.rank).toBe(1);
    expect(p.json.spend).toBeCloseTo(top.spend, 2);
    expect(p.json.practice.n).toBeGreaterThan(0);
    expect(Object.keys(p.json.practice.scores).sort()).toEqual([...PRACTICE_KEYS].sort());
    const missing = await get(person, "/api/v1/people/nobody%40read.example", t.headers, { email: "nobody%40read.example" });
    expect(missing.status).toBe(404);
    expect(missing.json.error).toBe("not_found");
  });

  test("sessions: paged, filtered, laptop paths dropped; one session by id; isolation across orgs", async () => {
    const all = await get(sessions, "/api/v1/sessions?limit=500", t.headers);
    expect(all.status).toBe(200);
    expect(all.json.total).toBe(N);
    expect(all.json.sessions.length).toBe(N);
    const first = all.json.sessions[0];
    expect(first).not.toHaveProperty("source_path");
    expect(first).not.toHaveProperty("cwd");
    expect(first).not.toHaveProperty("classifier_raw");
    expect(JSON.stringify(all.json)).not.toContain("/Users/someone");

    const page = await get(sessions, "/api/v1/sessions?limit=5&offset=5", t.headers);
    expect(page.json.sessions.map((s: any) => s.session_id)).toEqual(all.json.sessions.slice(5, 10).map((s: any) => s.session_id));

    const mine = await get(sessions, `/api/v1/sessions?email=${encodeURIComponent(PEOPLE[1])}&intent=fix-bug`, t.headers);
    expect(mine.json.total).toBeGreaterThan(0);
    expect(mine.json.sessions.every((s: any) => s.user_email === PEOPLE[1] && s.intent === "fix-bug")).toBe(true);

    expect((await get(sessions, "/api/v1/sessions?limit=0", t.headers)).status).toBe(422);
    expect((await get(sessions, "/api/v1/sessions?work=maybe", t.headers)).status).toBe(422);

    const one = await get(session, `/api/v1/sessions/${first.session_id}`, t.headers, { id: first.session_id });
    expect(one.status).toBe(200);
    expect(one.json.session_id).toBe(first.session_id);
    expect(one.json).not.toHaveProperty("cwd");

    const foreign = await get(session, `/api/v1/sessions/${first.session_id}`, other.headers, { id: first.session_id });
    expect(foreign.status).toBe(404);
    expect((await get(overview, "/api/v1/overview", other.headers)).json.totals.sessions).toBe(0);
  });

  test("benchmarks: per-intent cohorts with a top quartile once a cohort is big enough", async () => {
    const r = await get(benchmarks, "/api/v1/benchmarks?period=30d", t.headers);
    expect(r.status).toBe(200);
    expect(r.json.sessions).toBe(N);
    const fix = r.json.cohorts.find((c: any) => c.intent === "fix-bug");
    expect(fix.n).toBe(N / 2);
    expect(fix.enough).toBe(true);
    expect(fix.top.n).toBe(Math.floor(fix.n / 4));
    expect(fix.differential.practice).not.toBeNull();
    expect(PRACTICE_KEYS).toContain(fix.differential.biggest_gap);
    const centred = await get(benchmarks, `/api/v1/benchmarks?email=${encodeURIComponent(PEOPLE[0])}`, t.headers);
    expect(centred.json.person.email).toBe(PEOPLE[0]);
    expect(Object.keys(centred.json.person.slips).length).toBe(PRACTICE_KEYS.length);
  });

  test("query: GET ?q= and POST { question } answer with the query and rows; empty or oversized is 422", async () => {
    const g = await get(queryGet, "/api/v1/query?q=" + encodeURIComponent("Which project cost the most this period?"), t.headers);
    expect(g.status).toBe(200);
    expect(g.json.matched).toBe(true);
    expect(g.json.columns).toContain("project");
    expect(g.json.rows.length).toBeGreaterThan(0);
    const p = await post(queryPost, "/api/v1/query", { question: "Spend by intent for work sessions only", period: "7d" }, t.headers);
    expect(p.status).toBe(200);
    const pj = await p.json();
    expect(pj.period.key).toBe("7d");
    expect(pj.matched).toBe(true);
    expect((await get(queryGet, "/api/v1/query", t.headers)).status).toBe(422);
    const long = await post(queryPost, "/api/v1/query", { question: "x".repeat(501) }, t.headers);
    expect(long.status).toBe(422);
    expect((await post(queryPost, "/api/v1/query", {}, t.headers)).status).toBe(422);
  });

  test("taxonomy: the default labels for an org without a custom one", async () => {
    const r = await get(taxonomy, "/api/v1/taxonomy", t.headers);
    expect(r.status).toBe(200);
    expect(r.json.intents.some((i: any) => i.label === "fix-bug" && i.name === "Fix bugs")).toBe(true);
    expect(r.json.practice.map((p: any) => p.key)).toEqual([...PRACTICE_KEYS]);
  });
});
