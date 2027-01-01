/**
 * The MCP server at POST /api/mcp: auth, initialize, the tool list, tool calls with structured
 * content, and tool errors that carry the API's fixed messages. Stateless streamable HTTP with
 * JSON responses, so every request is one JSON-RPC message in, one JSON body out.
 * Needs Postgres; skips cleanly without one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST as mcp } from "@/app/api/mcp/route";
import { POST as upload } from "@/app/api/v1/sessions/route";
import { MCP_SERVER_NAME, MCP_TOOLS } from "@/lib/mcp/server";
import { dropOrg, post, seedOrg, sessionRecord, type TestOrg } from "./classify-helpers";
import { canReachDb } from "./helpers/db";

const dbUp = await canReachDb();

async function rpc(body: unknown, headers: Record<string, string> | null) {
  const res = await mcp(new NextRequest("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(headers ?? {}) },
    body: JSON.stringify(body),
  }));
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, contentType: res.headers.get("content-type") ?? "" };
}

const call = (name: string, args: Record<string, unknown>, headers: Record<string, string>) =>
  rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } }, headers);

describe.skipIf(!dbUp)("POST /api/mcp", () => {
  let t: TestOrg;
  beforeAll(async () => {
    t = await seedOrg();
    const now = Date.now();
    const rows = Array.from({ length: 12 }, (_, i) => sessionRecord(`mcp-${i}`, {
      user_email: i % 2 ? "ada@mcp.example" : "bo@mcp.example",
      started_at: new Date(now - (i + 1) * 3_600_000).toISOString(),
      ended_at: new Date(now - (i + 1) * 3_600_000 + 300_000).toISOString(),
      cost_usd: 0.5 + i * 0.1, commits: i % 2,
      cwd: "/Users/private/path", source_path: "/Users/private/log.jsonl",
    }));
    expect((await post(upload, "/api/v1/sessions", { sessions: rows }, t.headers)).status).toBe(200);
  });
  afterAll(async () => { await dropOrg(t.org.id); });

  test("no principal → the API's 401, before any MCP handling", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }, null);
    expect(r.status).toBe(401);
    expect(r.json.error).toBe("unauthenticated");
  });

  test("initialize names the server and carries instructions for the org", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }, t.headers);
    expect(r.status).toBe(200);
    expect(r.contentType).toContain("application/json");
    expect(r.json.result.serverInfo.name).toBe(MCP_SERVER_NAME);
    expect(r.json.result.instructions).toContain(t.org.name);
    expect(r.json.result.capabilities.tools).toBeDefined();
  });

  test("tools/list is exactly the read API, every tool read-only", async () => {
    const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, t.headers);
    expect(r.status).toBe(200);
    const tools = r.json.result.tools as { name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: unknown }[];
    expect(tools.map((x) => x.name)).toEqual([...MCP_TOOLS]);
    expect(tools.every((x) => x.annotations?.readOnlyHint === true)).toBe(true);
  });

  test("tools/call returns structured content computed from the org's ledger", async () => {
    const o = await call("get_overview", { period: "30d" }, t.headers);
    expect(o.status).toBe(200);
    expect(o.json.result.isError).toBeUndefined();
    expect(o.json.result.structuredContent.totals.sessions).toBe(12);
    expect(JSON.parse(o.json.result.content[0].text).totals.sessions).toBe(12);

    const s = await call("list_sessions", { limit: 2, email: "ada@mcp.example" }, t.headers);
    expect(s.json.result.structuredContent.sessions.length).toBe(2);
    expect(s.json.result.structuredContent.total).toBe(6);
    expect(JSON.stringify(s.json)).not.toContain("/Users/private");

    const p = await call("list_people", {}, t.headers);
    expect(p.json.result.structuredContent.people.map((x: any) => x.person.email).sort()).toEqual(["ada@mcp.example", "bo@mcp.example"]);

    const b = await call("query_benchmarks", { period: "7d" }, t.headers);
    expect(b.json.result.structuredContent.cohorts[0].intent).toBe("build-feature");
    expect(b.json.result.structuredContent.cohorts[0].enough).toBe(true);

    const a = await call("ask", { question: "Which project cost the most this period?" }, t.headers);
    expect(a.json.result.structuredContent.matched).toBe(true);

    const tx = await call("get_taxonomy", {}, t.headers);
    expect(tx.json.result.structuredContent.intents.length).toBeGreaterThan(5);
  });

  test("tool errors are isError with the fixed API message; bad arguments are a JSON-RPC error", async () => {
    const missing = await call("get_person", { email: "nobody@mcp.example" }, t.headers);
    expect(missing.status).toBe(200);
    expect(missing.json.result.isError).toBe(true);
    expect(missing.json.result.content[0].text).toBe("no such person in this organization");

    const badPeriod = await call("get_overview", { period: "1y" }, t.headers);
    expect(badPeriod.json.error ?? badPeriod.json.result?.isError).toBeTruthy();
    expect(JSON.stringify(badPeriod.json)).not.toContain("stack");
  });
});
