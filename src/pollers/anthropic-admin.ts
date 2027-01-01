/**
 * Poller: Anthropic Claude Code Analytics API — per-user-per-day sessions, lines of code,
 * commits/PRs, tool accept/reject, and per-model tokens with vendor-estimated cost.
 *
 *   GET /v1/organizations/usage_report/claude_code?starting_at=…&ending_at=…
 *
 * Auth: an org Admin API key (sk-ant-admin…), header x-api-key. Covers Claude Code on
 * Anthropic-direct auth only — Bedrock/Vertex/Foundry usage never appears here; client
 * OTel is the only per-user tap there (that gap is the pitch).
 * Fixture shape: the API response object ({ data, has_more, next_page }).
 */
import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { emptyUsageDay, type UsageDay, type ModelUsage } from "../schema.ts";
import { upsertUsageDay } from "../db.ts";
import { canonicalModel } from "../pricing.ts";
import { canonicalEmail, personOf, type IdentityConfig } from "../identity.ts";
import type { Poller, PollResult, PollWindow } from "./types.ts";

const API = "https://api.anthropic.com";
const key = () => process.env.ANTHROPIC_ADMIN_KEY ?? null;

async function fetchAll(win: PollWindow): Promise<any[]> {
  const out: any[] = [];
  let page: string | null = null;
  for (let i = 0; i < 40; i++) {
    const url = new URL(API + "/v1/organizations/usage_report/claude_code");
    url.searchParams.set("starting_at", win.from);
    url.searchParams.set("ending_at", win.to);
    url.searchParams.set("limit", "100");
    if (page) url.searchParams.set("page", page);
    const res = await fetch(url, { headers: { "x-api-key": key()!, "anthropic-version": "2023-06-01" } });
    if (!res.ok) throw new Error(`usage_report/claude_code → ${res.status} ${(await res.text()).slice(0, 160)}`);
    const r: any = await res.json();
    out.push(...(r.data ?? []));
    if (!r.has_more || !r.next_page) break;
    page = r.next_page;
  }
  return out;
}

export const anthropicAnalyticsPoller: Poller = {
  id: "claude-code-analytics",
  label: "Claude Code · Analytics API (org)",
  vendor: "anthropic",
  harness: "claude-code",
  tap: "GET api.anthropic.com/v1/organizations/usage_report/claude_code — per-user daily metrics + est. cost",
  envKey: "ANTHROPIC_ADMIN_KEY",
  configured: () => !!key(),

  async poll(db: Database, win: PollWindow, identity: IdentityConfig | null, fixturePath?: string): Promise<PollResult> {
    const records = fixturePath ? (JSON.parse(readFileSync(fixturePath, "utf8")).data ?? []) : await fetchAll(win);
    const users = new Set<string>(), days = new Set<string>();
    let rows = 0;
    for (const rec of records) {
      const day = String(rec.date ?? "").slice(0, 10);
      const rawEmail = rec.actor?.email_address ?? rec.actor_email ?? "unknown";
      if (!day) continue;
      const email = canonicalEmail(rawEmail, identity) ?? rawEmail;
      const r: UsageDay = emptyUsageDay("claude-code-analytics", "anthropic", "claude-code", email, day);
      r.team = personOf(email, identity)?.team ?? null;
      const core = rec.core_metrics ?? rec;
      r.sessions = core.num_sessions ?? 0;
      r.lines_added = core.lines_of_code?.added ?? 0;
      r.lines_removed = core.lines_of_code?.removed ?? 0;
      r.commits = core.commits_by_claude_code ?? 0;
      r.prs = core.pull_requests_by_claude_code ?? 0;
      for (const t of Object.values(rec.tool_actions ?? {}) as any[]) {
        r.tool_accepts += t?.accepted ?? 0;
        r.tool_rejects += t?.rejected ?? 0;
      }
      for (const m of rec.model_breakdown ?? []) {
        const model = canonicalModel(m.model) ?? m.model ?? "unknown";
        const tk = m.tokens ?? {};
        const mu: ModelUsage = r.models[model] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
        mu.input += tk.input ?? 0;
        mu.output += tk.output ?? 0;
        mu.cache_read += tk.cache_read ?? 0;
        mu.cache_write_5m += tk.cache_creation ?? 0;
        mu.cost_usd += (m.estimated_cost?.amount ?? 0) / 100; // cents
        r.models[model] = mu;
        r.input_tokens += tk.input ?? 0;
        r.output_tokens += tk.output ?? 0;
        r.cache_read_tokens += tk.cache_read ?? 0;
        r.cache_write_tokens += tk.cache_creation ?? 0;
        r.cost_usd += (m.estimated_cost?.amount ?? 0) / 100;
      }
      if (rec.terminal_type) r.custom["claude.terminal_type"] = String(rec.terminal_type);
      r.cost_basis = r.cost_usd > 0 ? "actual" : "unpriced";
      upsertUsageDay(db, r);
      rows += 1;
      users.add(email);
      days.add(day);
    }
    return { rows, users: users.size, days: days.size, note: fixturePath ? "fixture" : "excludes Bedrock/Vertex (OTel is the tap there)" };
  },
};
