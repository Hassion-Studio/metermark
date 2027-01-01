/**
 * Poller: Cursor Admin API — the team's real usage and real dollars, not just this machine.
 *
 *   POST /teams/daily-usage-data       per-user-per-day lines, tabs, accepts, per-surface request counts (no dollars)
 *   POST /teams/filtered-usage-events  per-event model + tokens + billed cents → the actual bill
 *
 * Auth: basic, API key as username (Cursor dashboard → Settings → Admin API). Cursor serves at most
 * ~30 days per query and is pull-only — poll on a schedule or the history is gone.
 * Fixture shape: { "daily": <daily-usage-data response>, "events": <filtered-usage-events response> }.
 */
import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { emptyUsageDay, type UsageDay, type ModelUsage } from "../schema.ts";
import { upsertUsageDay } from "../db.ts";
import { canonicalModel } from "../pricing.ts";
import { canonicalEmail, personOf, type IdentityConfig } from "../identity.ts";
import { dayOf, type Poller, type PollResult, type PollWindow } from "./types.ts";

const API = "https://api.cursor.com";
const key = () => process.env.CURSOR_ADMIN_KEY ?? null;

async function post(path: string, body: unknown): Promise<any> {
  const res = await fetch(API + path, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(key() + ":"), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} → ${res.status} ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

async function fetchEvents(startDate: number, endDate: number): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 40; page++) {
    const r = await post("/teams/filtered-usage-events", { startDate, endDate, page, pageSize: 500 });
    const events = r.usageEvents ?? r.events ?? [];
    out.push(...events);
    const pages = r.pagination?.numPages ?? (events.length < 500 ? page : page + 1);
    if (page >= pages || events.length === 0) break;
  }
  return out;
}

export const cursorAdminPoller: Poller = {
  id: "cursor-admin",
  label: "Cursor · Admin API (org)",
  vendor: "cursor",
  harness: "cursor",
  tap: "POST api.cursor.com/teams/{daily-usage-data, filtered-usage-events} — per-user metadata + billed cents",
  envKey: "CURSOR_ADMIN_KEY",
  configured: () => !!key(),

  async poll(db: Database, win: PollWindow, identity: IdentityConfig | null, fixturePath?: string): Promise<PollResult> {
    const startDate = Date.parse(win.from + "T00:00:00Z");
    const endDate = Date.parse(win.to + "T23:59:59Z");
    let daily: any[], events: any[];
    if (fixturePath) {
      const fx = JSON.parse(readFileSync(fixturePath, "utf8"));
      daily = fx.daily?.data ?? [];
      events = fx.events?.usageEvents ?? [];
    } else {
      daily = (await post("/teams/daily-usage-data", { startDate, endDate })).data ?? [];
      events = await fetchEvents(startDate, endDate);
    }

    const rows = new Map<string, UsageDay>();
    const rowFor = (rawEmail: string, day: string): UsageDay => {
      const email = canonicalEmail(rawEmail, identity) ?? rawEmail;
      const k = `${email}|${day}`;
      let r = rows.get(k);
      if (!r) {
        r = emptyUsageDay("cursor-admin", "cursor", "cursor", email, day);
        r.team = personOf(email, identity)?.team ?? null;
        rows.set(k, r);
      }
      return r;
    };

    // Events carry the bill: tokens + cents per request, attributed to a user and a model.
    for (const e of events) {
      const email = e.userEmail ?? e.email;
      if (!email || !e.timestamp) continue;
      const r = rowFor(email, dayOf(e.timestamp));
      const tu = e.tokenUsage ?? {};
      const model = canonicalModel(e.model) ?? e.model ?? "unknown";
      const mu: ModelUsage = r.models[model] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
      mu.requests += 1;
      mu.input += tu.inputTokens ?? 0;
      mu.output += tu.outputTokens ?? 0;
      mu.cache_read += tu.cacheReadTokens ?? 0;
      mu.cache_write_5m += tu.cacheWriteTokens ?? 0;
      mu.cost_usd += (tu.totalCents ?? 0) / 100;
      r.models[model] = mu;
      r.requests += 1;
      r.input_tokens += tu.inputTokens ?? 0;
      r.output_tokens += tu.outputTokens ?? 0;
      r.cache_read_tokens += tu.cacheReadTokens ?? 0;
      r.cache_write_tokens += tu.cacheWriteTokens ?? 0;
      r.cost_usd += (tu.totalCents ?? 0) / 100;
    }

    // Daily rows carry the workflow metadata the events lack.
    for (const d of daily) {
      const email = d.email;
      if (!email || d.date == null) continue;
      const r = rowFor(email, dayOf(d.date));
      r.lines_added += d.totalLinesAdded ?? 0;
      r.lines_removed += d.totalLinesDeleted ?? 0;
      r.tool_accepts += d.totalAccepts ?? 0;
      r.tool_rejects += d.totalRejects ?? 0;
      r.tabs_shown += d.totalTabsShown ?? 0;
      r.tabs_accepted += d.totalTabsAccepted ?? 0;
      if (!r.requests) r.requests = (d.composerRequests ?? 0) + (d.chatRequests ?? 0) + (d.agentRequests ?? 0);
      if (d.mostUsedModel) r.custom["cursor.most_used_model"] = String(d.mostUsedModel);
      if (d.clientVersion) r.custom["cursor.client_version"] = String(d.clientVersion);
    }

    const users = new Set<string>(), days = new Set<string>();
    for (const r of rows.values()) {
      r.cost_basis = r.cost_usd > 0 ? "actual" : "unpriced";
      upsertUsageDay(db, r);
      users.add(r.user_email);
      days.add(r.day);
    }
    return { rows: rows.size, users: users.size, days: days.size, note: fixturePath ? "fixture" : `${events.length} billed events` };
  },
};
