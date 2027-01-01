#!/usr/bin/env bun
import { envVar } from "../src/env.ts";
/**
 * bun run smoke <base-url> [--key mm_…] [--classify] [--json]
 *
 * Says whether a server is wired end to end. Every check is a plain HTTP request. Exit code 1 when any fails.
 *
 * Always: the sign-in page, the demo, the dashboard redirecting and the read API and MCP refusing without
 * a key, the install script and release manifest, and /api/health.
 * With --key: the org, overview, people, benchmarks, taxonomy, and MCP tools/list + one tool call.
 * With --classify (and --key): one tiny classify batch, which makes one call to the model provider.
 */
const argv = process.argv.slice(2);
const base = (argv.find((a) => !a.startsWith("--")) ?? "").replace(/\/+$/, "");
const opt = (name: string): string | null => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null; };
const key = opt("--key") ?? process.env.SMOKE_API_KEY ?? envVar("API_KEY") ?? null;
const wantClassify = argv.includes("--classify");
const asJson = argv.includes("--json");
const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base);

export {};

if (!base || argv.includes("--help") || argv.includes("-h")) {
  console.log("usage: bun run smoke <base-url> [--key mm_…] [--classify] [--json]");
  process.exit(base ? 0 : 2);
}

interface Check { name: string; ok: boolean; note: string; ms: number }
const results: Check[] = [];

function headers(extra: Record<string, string> = {}): Record<string, string> {
  return { accept: "application/json, text/event-stream", ...extra };
}

async function req(path: string, init: RequestInit & { auth?: boolean } = {}): Promise<{ status: number; headers: Headers; text: string; json: any }> {
  const h = headers((init.headers as Record<string, string>) ?? {});
  if (init.auth && key) h.authorization = `Bearer ${key}`;
  const res = await fetch(`${base}${path}`, { ...init, headers: h, redirect: "manual", signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, json };
}

async function check(name: string, fn: () => Promise<string | { ok: boolean; note: string }>): Promise<void> {
  const t0 = Date.now();
  try {
    const r = await fn();
    const ok = typeof r === "string" ? true : r.ok;
    const note = typeof r === "string" ? r : r.note;
    results.push({ name, ok, note, ms: Date.now() - t0 });
  } catch (err) {
    results.push({ name, ok: false, note: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 });
  }
}

const expectStatus = (got: number, want: number | number[], note = ""): { ok: boolean; note: string } => {
  const wants = Array.isArray(want) ? want : [want];
  return { ok: wants.includes(got), note: `${got}${note ? " · " + note : ""}` };
};

const rpc = (body: unknown) => req("/api/mcp", { method: "POST", auth: true, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ---------- signed-out ----------
// A local stack usually runs with the dev sign-in (AUTH_DEV_BYPASS / the picker cookie), which makes
// every "signed-out" expectation moot: detect it once and report those checks as skipped.
const devSignIn = isLocal && (await req("/api/v1/me")).status === 200;
if (devSignIn) results.push({ name: "signed-out checks", ok: true, note: "skipped · dev sign-in is active on this local stack", ms: 0 });
const signedOut = (name: string, fn: () => Promise<string | { ok: boolean; note: string }>) => (devSignIn ? Promise.resolve() : check(name, fn));

await check("sign-in page", async () => { const r = await req("/auth/login", { headers: { accept: "text/html" } }); return expectStatus(r.status, [200, 303, 307]); });
await check("public demo /demo", async () => { const r = await req("/demo", { headers: { accept: "text/html" } }); return expectStatus(r.status, 200); });
await signedOut("dashboard redirects signed-out", async () => { const r = await req("/dashboard", { headers: { accept: "text/html" } }); return expectStatus(r.status, [302, 303, 307, 308], r.headers.get("location") ?? ""); });
await signedOut("read API refuses without a key", async () => { const r = await req("/api/v1/me"); const err = typeof r.json?.error === "string" ? r.json.error : JSON.stringify(r.json?.error ?? r.text.slice(0, 60)); return { ok: r.status === 401 && err === "unauthenticated", note: `${r.status} ${err}` }; });
await signedOut("MCP refuses without a key", async () => {
  const r = await req("/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  return expectStatus(r.status, 401);
});
await check("install script + release manifest", async () => {
  // The manifest comes from GitHub: 200 with a published release, 503 without one. Reported, not failed.
  const s = await req("/install");
  const m = await req("/download/manifest.json");
  const scriptOk = s.status === 200 && s.text.includes("curl -fsSL") && s.text.includes("/download/manifest.json");
  if (m.status === 200) return { ok: scriptOk, note: `install ${s.status} · manifest 200 · release ${m.json?.version ?? "?"} · ${Object.keys(m.json?.assets ?? {}).length} builds` };
  if (m.status === 503) return { ok: scriptOk, note: `install ${s.status} · manifest 503 · no agent release published yet` };
  return { ok: false, note: `install ${s.status} · manifest ${m.status}` };
});

await check("GET /api/health", async () => {
  // lib/ops/health.ts: 200 when every required check passes, 503 otherwise. The note names each check so a
  // failing run says which one without opening the JSON.
  const r = await req("/api/health");
  const checks = (r.json?.checks ?? {}) as Record<string, { ok: boolean; required: boolean; note: string }>;
  const parts = Object.entries(checks).map(([k, c]) => `${k} ${c.ok ? "ok" : c.required ? "FAIL" : "off"}`);
  if (r.json?.classify?.paused) parts.push(`classify PAUSED (${r.json.classify.reason})`);
  const failing = Object.entries(checks).filter(([, c]) => c.required && !c.ok).map(([k, c]) => `${k}: ${c.note}`);
  return { ok: r.status === 200 && failing.length === 0, note: `${r.status} · ${parts.join(" · ") || "no checks"}${failing.length ? " · " + failing.join("; ") : ""}` };
});

// ---------- with a key ----------
if (key) {
  let orgSlug = "?";
  await check("GET /api/v1/me with key", async () => { const r = await req("/api/v1/me", { auth: true }); orgSlug = r.json?.org?.slug ?? "?"; return { ok: r.status === 200, note: `${r.status} · org ${orgSlug} · quota ${r.json?.quota?.used}/${r.json?.quota?.limit ?? "∞"}` }; });
  await check("GET /api/v1/overview", async () => { const r = await req("/api/v1/overview?period=90d", { auth: true }); return { ok: r.status === 200 && typeof r.json?.totals?.sessions === "number", note: `${r.status} · ${r.json?.totals?.sessions ?? "?"} sessions · $${r.json?.totals?.spend ?? "?"}` }; });
  await check("GET /api/v1/people", async () => { const r = await req("/api/v1/people?period=90d", { auth: true }); return { ok: r.status === 200 && Array.isArray(r.json), note: `${r.status} · ${Array.isArray(r.json) ? r.json.length : "?"} people` }; });
  await check("GET /api/v1/benchmarks", async () => { const r = await req("/api/v1/benchmarks?period=90d", { auth: true }); return { ok: r.status === 200, note: `${r.status} · ${r.json?.cohorts?.length ?? "?"} cohorts` }; });
  await check("GET /api/v1/thinking", async () => { const r = await req("/api/v1/thinking?period=90d", { auth: true }); return { ok: r.status === 200 && Array.isArray(r.json?.regimes), note: `${r.status} · ${r.json?.regimes?.length ?? "?"} regimes · ${r.json?.coverage?.measured ?? "?"} invocations measured` }; });
  await check("GET /api/v1/taxonomy", async () => { const r = await req("/api/v1/taxonomy", { auth: true }); return { ok: r.status === 200, note: `${r.status} · ${r.json?.intents?.length ?? "?"} intents` }; });
  await check("MCP tools/list", async () => { const r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }); const n = r.json?.result?.tools?.length; return { ok: r.status === 200 && n >= 8, note: `${r.status} · ${n ?? "?"} tools` }; });
  await check("MCP tools/call get_overview", async () => { const r = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_overview", arguments: { period: "30d" } } }); const sc = r.json?.result?.structuredContent; return { ok: r.status === 200 && !r.json?.result?.isError && !!sc, note: `${r.status} · ${sc?.totals?.sessions ?? "?"} sessions in 30d` }; });
  if (wantClassify) {
    await check("POST /api/v1/classify (1 session)", async () => {
      const record = { session_id: `smoke-${Date.now()}`, repo: "smoke", project: "Smoke", cwd: null, git_branch: "main", duration_s: 60, human_turns: 1, assistant_turns: 1, tools: {}, files_edited: 0, lines_added: 0, lines_removed: 0, commits: 0, languages: {} };
      const r = await req("/api/v1/classify", { method: "POST", auth: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ sessions: [{ record, prompts: ["smoke test: is the classify endpoint wired?"] }] }) });
      return { ok: r.status === 200 && r.json?.results?.length === 1, note: `${r.status} · model ${r.json?.model ?? r.json?.error} · intent ${r.json?.results?.[0]?.classification?.intent ?? "?"} · quota ${r.json?.quota?.used ?? "?"}/${r.json?.quota?.limit ?? "∞"}` };
    });
  }
} else {
  results.push({ name: "keyed checks", ok: true, note: "skipped (no --key)", ms: 0 });
}

// ---------- report ----------
const failed = results.filter((r) => !r.ok);
if (asJson) {
  console.log(JSON.stringify({ base, ok: failed.length === 0, results }, null, 2));
} else {
  console.log(`smoke ${base}${key ? " (with key)" : ""}`);
  for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.name.padEnd(38)} ${r.note}${r.ms ? `  (${r.ms} ms)` : ""}`);
  console.log(failed.length ? `\n${failed.length} check(s) failed` : "\nall checks passed");
}
process.exit(failed.length ? 1 : 0);
