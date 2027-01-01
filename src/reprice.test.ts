import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { costUSD } from "./pricing.ts";
import { repriceSessions } from "./reprice.ts";

const usage = (cost_usd = 0) => ({ requests: 1, input: 1_000_000, output: 1_000_000, cache_write_5m: 1_000_000, cache_write_1h: 1_000_000, cache_read: 1_000_000, cost_usd });
function store(rows: [id: string, source: string, models: Record<string, unknown>, basis: string][]) {
  const db = new Database(":memory:");
  db.run("CREATE TABLE sessions (session_id TEXT, source TEXT, models_json TEXT, primary_model TEXT, cost_usd REAL, cost_basis TEXT, imported_at TEXT)");
  for (const [id, source, models, basis] of rows) {
    const cost = Object.values(models).reduce((s: number, m) => s + (m as { cost_usd: number }).cost_usd, 0);
    db.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,'old')", [id, source, JSON.stringify(models), Object.keys(models)[0] ?? null, cost, basis]);
  }
  return { db, get: (id: string) => db.query("SELECT * FROM sessions WHERE session_id = ?").get(id) as Record<string, any> };
}

test("list prices match the published cache rates", () => {
  const t = usage();
  expect(costUSD("claude-opus-5-6", t)).toBeCloseTo(4 + 20 + 5 + 8 + 0.2);
  expect(costUSD("claude-fable-5-2", t)).toBeCloseTo(8 + 40 + 10 + 16 + 0.2);
  expect(costUSD("claude-opus-5-5", t, "fast")).toBeCloseTo(2 * (4 + 20 + 5 + 8 + 0.2));
  expect(costUSD("gpt-6.3-astra", t)).toBeCloseTo(8 + 40 + 10 + 20 + 0.4);
});

test("a stored session gets its cost once the model is priced, and only once", () => {
  const { db, get } = store([["a", "claude-code-local", { "claude-opus-5-5": usage() }, "unpriced"]]);
  expect(repriceSessions(db)).toBe(1);
  expect(get("a")).toMatchObject({ cost_basis: "list", primary_model: "claude-opus-5-5" });
  expect(get("a").cost_usd).toBeCloseTo(37.2);
  expect(get("a").imported_at).not.toBe("old");
  expect(repriceSessions(db)).toBe(0);
});

test("a known cost is kept, and an unknown model keeps the session partly priced", () => {
  const { db, get } = store([["b", "codex-local", { "claude-opus-5": usage(99), "gpt-6-astra": usage(), "mystery-1": usage() }, "partial"]]);
  expect(repriceSessions(db)).toBe(1);
  expect(get("b").cost_basis).toBe("partial");
  expect(get("b").cost_usd).toBeCloseTo(99 + 10 + 50 + 12.5 + 25 + 1);
  expect(get("b").primary_model).toBe("claude-opus-5");
});

test("sessions that cannot be priced, or already are, are left alone", () => {
  const { db, get } = store([["c", "codex-local", { "gpt-reserve": usage() }, "unpriced"], ["d", "claude-code-local", { "claude-opus-5-6": usage() }, "list"], ["e", "cursor-local", { "claude-opus-5": usage(7) }, "partial"]]);
  expect(repriceSessions(db)).toBe(0);
  for (const id of ["c", "d", "e"]) expect(get(id).imported_at).toBe("old");
});
