/**
 * Synthetic org for the public demo. Deterministic (seeded) so every load and screenshot agrees.
 * Everything here is shaped exactly like what `metermark import` + `poll` write to the store —
 * one record per session, one usage_days row per person-day-source — so the UI is written
 * against the real contract and the authenticated build swaps this module for an API call.
 * No prompt text exists anywhere in this file: labels are the ≤8-word classifier output.
 */
import { addInvocation, addTurn, emptyThinking, regimeKey, type ThinkingProfile } from "@metermark/core/thinking";
import type { OutcomeKind, Outcomes, Timeline } from "@metermark/core/outcomes";
import { applyRules, mergeLabels, type Dimension, type Labels } from "@metermark/core/dimensions";
import { Rng } from "./rng";
import { costUSD, PRICES } from "./pricing";
import { CANNOT_SEE, coverageFor } from "./coverage";
import type { Correction, Dataset, ModelUsage, Person, Practice, Role, SessionRecord, UsageDay, WorkRelatedness } from "./types";

interface PersonSpec extends Person {
  rate: number; // sessions per workday
  harness: Record<string, number>;
  claudeModel: string;
  codexModel: string;
  cursorModel: string;
  peak: number; // hour of day
  spread: number;
  weekend: number;
  personal: number;
  activeFromDaysAgo: number; // first day with sessions
  quietSinceDaysAgo: number; // last day with sessions (0 = still active)
  otelOnly?: boolean; // machine feeds the OTel tap without prompts → metadata only
  oldAgent?: boolean; // laptop still on an agent from before delivered thinking: rows without it, shown as behind
  cursorCli?: boolean;
  acceptRate: number;
  seniority: number; // 0..1, scales outcomes per dollar
}

const D = 186; // days of history: a quarter plus its prior quarter

/** The demo org's own label schema: one dimension, three initiatives placed by rule and one by description. */
export const DEMO_DIMENSIONS: Dimension[] = [{
  key: "initiative", name: "Initiative", description: "The company initiative a session moved forward.",
  values: [
    { key: "self_serve", name: "Q4 self-serve launch", description: "Billing, auth and the marketing site for the self-serve plan.", rules: [{ field: "project", op: "equals", value: "Billing" }, { field: "project", op: "equals", value: "Auth" }, { field: "project", op: "equals", value: "Marketing site" }] },
    { key: "pg16", name: "Postgres 16 migration", description: "Moving the warehouse and API gateway onto Postgres 16.", rules: [{ field: "project", op: "equals", value: "Warehouse" }, { field: "project", op: "equals", value: "API gateway" }] },
    { key: "mobile_v3", name: "Mobile v3", description: "The mobile app rewrite.", rules: [{ field: "repo", op: "prefix", value: "mobile" }] },
    { key: "escalations", name: "Customer escalations", description: "Work done to resolve a named customer's escalated issue." },
  ],
}];
export const DEMO_TAXONOMY_VERSION = 2;

const TEAM_PROJECTS: Record<string, string[]> = {
  Platform: ["Billing", "API gateway", "Auth"],
  Product: ["Specs", "Customer research", "Roadmap"],
  Design: ["Design system", "Marketing site"],
  Data: ["Warehouse", "Experiments"],
  Growth: ["Growth web", "Marketing site"],
  Mobile: ["Mobile app"],
};

const TEAM_TOPICS: Record<string, [string, number, number][]> = {
  // topic, base weight, trend (-1 fading … +1 gaining across the history)
  Platform: [["billing", 5, 0.2], ["api-v2", 4, 1], ["auth", 3, -0.6], ["migration", 3, -1], ["webhooks", 2, 0.4], ["rate-limits", 2, 0.6], ["observability", 2, 0], ["postgres", 2, -0.3]],
  Product: [["pricing", 4, 0.8], ["onboarding", 4, 0.2], ["roadmap", 3, 0], ["customer-interviews", 3, 0.5], ["competitors", 2, -0.5], ["metrics", 3, 0.3], ["positioning", 2, 0.7]],
  Design: [["design-system", 4, 0.2], ["onboarding", 3, 0.6], ["landing-page", 3, -0.4], ["icons", 2, -0.8], ["dark-mode", 2, 1], ["accessibility", 2, 0.5]],
  Data: [["warehouse", 4, 0], ["experiments", 4, 0.6], ["dbt", 3, 0.3], ["attribution", 2, 0.9], ["dashboards", 3, -0.2], ["churn-model", 2, 0.4]],
  Growth: [["seo", 4, 0.5], ["email", 3, -0.3], ["landing-page", 3, 0.2], ["attribution", 2, 0.8], ["ab-tests", 3, 0.4]],
  Mobile: [["ios", 4, 0], ["android", 3, 0.2], ["push-notifications", 2, 0.9], ["offline-sync", 3, -0.7], ["app-store", 2, 0.1]],
};

const ROLE_INTENTS: Record<Role, Record<string, number>> = {
  eng: { "build-feature": 38, "fix-bug": 22, refactor: 8, "test-qa": 7, "infra-devops": 8, research: 6, learning: 4, "writing-docs": 3, other: 2, "ops-admin": 2 },
  pm: { "product-planning": 30, research: 22, "writing-docs": 18, "data-analysis": 15, learning: 6, design: 4, other: 3, "ops-admin": 2 },
  design: { design: 35, research: 18, "writing-docs": 15, "product-planning": 12, learning: 8, "build-feature": 6, other: 4, "ops-admin": 2 },
  data: { "data-analysis": 40, research: 14, "build-feature": 15, "fix-bug": 10, "writing-docs": 10, learning: 6, "infra-devops": 3, other: 2 },
  growth: { "build-feature": 24, "writing-docs": 20, "data-analysis": 18, research: 14, "fix-bug": 10, "product-planning": 8, learning: 4, other: 2 },
};
const PERSONAL_INTENTS: Record<string, number> = { learning: 30, research: 25, "writing-docs": 20, other: 15, "data-analysis": 10 };

const INTENT_MEDIAN_MIN: Record<string, number> = {
  "build-feature": 60, "fix-bug": 40, refactor: 44, "test-qa": 26, "infra-devops": 38, research: 18, "writing-docs": 20,
  "product-planning": 26, "data-analysis": 36, design: 22, learning: 12, "ops-admin": 9, other: 12,
};
const INTENT_COMMITS: Record<string, number> = { "build-feature": 1.3, "fix-bug": 1.1, refactor: 0.9, "test-qa": 0.7, "infra-devops": 0.6, "data-analysis": 0.25, design: 0.1, "writing-docs": 0.15, research: 0.02, "product-planning": 0.02, learning: 0.01, "ops-admin": 0.05, other: 0.05 };

const LABELS: Record<string, string[]> = {
  "build-feature": ["Add {t} export endpoint", "Wire {t} settings screen", "Implement {t} retry queue", "Build {t} admin table", "Ship {t} feature flag"],
  "fix-bug": ["Fix flaky {t} test", "Resolve {t} timeout on retry", "Fix {t} pagination off-by-one", "Debug {t} race condition", "Patch {t} null handling"],
  refactor: ["Extract {t} client module", "Simplify {t} config loading", "Split {t} handler into services"],
  "test-qa": ["Add {t} integration tests", "Verify {t} rollout end to end", "Cover {t} edge cases"],
  "infra-devops": ["Tune {t} CI pipeline", "Rotate {t} secrets safely", "Add {t} alerting rules", "Provision {t} staging env"],
  research: ["Compare options for {t}", "Survey {t} approaches", "Evaluate vendors for {t}", "Read up on {t} tradeoffs"],
  "writing-docs": ["Draft {t} launch notes", "Write {t} runbook", "Rewrite {t} README", "Draft {t} customer email"],
  "product-planning": ["Scope {t} for next quarter", "Prioritize {t} backlog", "Draft {t} PRD outline", "Model {t} pricing impact"],
  "data-analysis": ["Analyze {t} funnel drop-off", "Query {t} weekly cohorts", "Build {t} metrics query", "Explore {t} anomalies"],
  design: ["Mock up {t} flow", "Refine {t} component states", "Explore {t} layout options"],
  learning: ["Understand how {t} works", "Walk through {t} codebase", "Explain {t} concepts"],
  "ops-admin": ["Set up {t} tooling", "Clean up {t} workspace config"],
  other: ["Misc {t} housekeeping", "Quick {t} question"],
};

const TOOLS_ENG: Record<string, number> = { Read: 30, Edit: 22, Bash: 18, Grep: 12, Write: 6, Glob: 6, WebFetch: 3, Agent: 3 };
const TOOLS_OTHER: Record<string, number> = { Read: 32, WebFetch: 18, WebSearch: 14, Write: 12, Edit: 10, Bash: 8, Grep: 6 };

function person(name: string, team: string, role: Role, o: Partial<PersonSpec> = {}): PersonSpec {
  const [first, last] = name.split(" ");
  const email = `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, "") + "@northwind.example";
  const base: PersonSpec = {
    email, name, team, role,
    rate: 1.6,
    harness: role === "eng" ? { "claude-code": 55, cursor: 30, codex: 15 } : role === "design" ? { cursor: 50, "claude-code": 50 } : role === "pm" ? { "claude-code": 70, cursor: 20, codex: 10 } : { "claude-code": 60, codex: 20, cursor: 20 },
    claudeModel: "claude-opus-5", codexModel: "gpt-5.5", cursorModel: "claude-opus-4-6",
    peak: 10.5, spread: 3.2, weekend: 0.04, personal: 0.02,
    activeFromDaysAgo: D, quietSinceDaysAgo: 0, acceptRate: 0.9, seniority: 0.6,
  };
  return { ...base, ...o };
}

const PEOPLE: PersonSpec[] = [
  // Platform
  person("Maya Okafor", "Platform", "eng", { rate: 3.1, claudeModel: "claude-fable-5", peak: 9.5, spread: 3, seniority: 0.95, acceptRate: 0.94 }),
  person("Jonas Lindqvist", "Platform", "eng", { rate: 2.2, claudeModel: "claude-sonnet-5", peak: 14, spread: 3, seniority: 0.8 }),
  person("Priya Raman", "Platform", "eng", { rate: 2.4, claudeModel: "claude-sonnet-5", peak: 10, seniority: 0.7, acceptRate: 0.88 }),
  person("Tomás Herrera", "Platform", "eng", { rate: 1.9, claudeModel: "claude-sonnet-5", cursorModel: "claude-sonnet-4-6", peak: 15.5, spread: 2.8, weekend: 0.12, seniority: 0.75 }),
  person("Aiko Tanaka", "Platform", "eng", { rate: 1.8, harness: { "claude-code": 30, codex: 55, cursor: 15 }, peak: 9, seniority: 0.7 }),
  person("Ben Carver", "Platform", "eng", { rate: 1.4, quietSinceDaysAgo: 23, claudeModel: "claude-sonnet-5", seniority: 0.5 }),
  person("Leila Haddad", "Platform", "eng", { rate: 1.3, otelOnly: true, peak: 11, seniority: 0.65 }),
  person("Sam Whitfield", "Platform", "eng", { rate: 1.5, peak: 20.5, spread: 2.2, weekend: 0.2, personal: 0.05, seniority: 0.55 }),
  // Product
  person("Dana Reyes", "Product", "pm", { rate: 3.9, peak: 9, spread: 3.5, harness: { "claude-code": 60, cursor: 22, codex: 18 }, seniority: 0.9 }),
  person("Chris Nakamura", "Product", "pm", { rate: 1.6, claudeModel: "claude-sonnet-5", peak: 13, seniority: 0.6 }),
  person("Fatima Al-Sayed", "Product", "pm", { rate: 1.3, claudeModel: "claude-sonnet-5", peak: 10, seniority: 0.6 }),
  person("Owen Brooks", "Product", "pm", { rate: 0.9, claudeModel: "claude-sonnet-5", cursorModel: "claude-sonnet-4-6", peak: 16, seniority: 0.45 }),
  person("Nia Mensah", "Product", "pm", { rate: 1.5, peak: 11, spread: 2.5, personal: 0.04, seniority: 0.65 }),
  // Design
  person("Theo Marchetti", "Design", "design", { rate: 1.7, claudeModel: "claude-sonnet-5", peak: 11, seniority: 0.7 }),
  person("Ines Duarte", "Design", "design", { rate: 1.2, cursorModel: "composer-2", peak: 14, seniority: 0.55 }),
  person("Kai Johansson", "Design", "design", { rate: 1.4, personal: 0.09, peak: 15, weekend: 0.15, seniority: 0.5 }),
  person("Rosa Villanueva", "Design", "design", { rate: 1.0, claudeModel: "claude-sonnet-5", peak: 10, seniority: 0.5 }),
  // Data
  person("Arjun Patel", "Data", "data", { rate: 2.3, peak: 10, seniority: 0.85 }),
  person("Mei Chen", "Data", "data", { rate: 1.8, codexModel: "gpt-5.4", peak: 13.5, seniority: 0.7 }),
  person("Lucas Moreau", "Data", "data", { rate: 1.3, otelOnly: true, claudeModel: "claude-sonnet-5", codexModel: "gpt-5.4", peak: 9.5, seniority: 0.6 }),
  person("Hana Kowalski", "Data", "data", { rate: 1.6, activeFromDaysAgo: 16, claudeModel: "claude-sonnet-5", peak: 11, seniority: 0.55 }),
  // Growth
  person("Elena Petrova", "Growth", "growth", { rate: 1.6, peak: 10, seniority: 0.75 }),
  person("Marcus Reid", "Growth", "growth", { rate: 1.4, claudeModel: "claude-sonnet-5", personal: 0.07, peak: 16.5, seniority: 0.5 }),
  person("Yuki Sato", "Growth", "growth", { rate: 1.5, activeFromDaysAgo: 11, peak: 9.5, seniority: 0.6 }),
  person("Grace O'Neill", "Growth", "growth", { rate: 1.1, quietSinceDaysAgo: 31, seniority: 0.45 }),
  // Mobile
  person("Diego Alvarez", "Mobile", "eng", { rate: 2.1, cursorModel: "gpt-5.5", harness: { cursor: 55, "claude-code": 35, codex: 10 }, peak: 10.5, seniority: 0.8 }),
  person("Sofia Rossi", "Mobile", "eng", { rate: 1.8, cursorCli: true, oldAgent: true, cursorModel: "claude-sonnet-4-6", codexModel: "gpt-5.4", peak: 14, seniority: 0.65 }),
  person("Noah Kim", "Mobile", "eng", { rate: 1.2, quietSinceDaysAgo: 19, claudeModel: "claude-sonnet-5", seniority: 0.5 }),
];

const HARNESS_VENDOR: Record<string, SessionRecord["vendor"]> = { "claude-code": "anthropic", codex: "openai", cursor: "cursor" };

function usage(requests: number, input: number, output: number, cw5: number, cw1: number, cr: number, model: string): ModelUsage {
  const u = { requests, input, output, cache_write_5m: cw5, cache_write_1h: cw1, cache_read: cr, cost_usd: 0 };
  u.cost_usd = costUSD(model, u);
  return u;
}

/**
 * Delivered thinking for one Claude Code transcript session. Median thinking per invocation rises with
 * the effort setting and sags across the history while the zero-thinking share climbs, so the panel has
 * a drift to show. Its own generator, seeded per session, so the rest of the demo org's numbers stay put.
 */
const EFFORT_MEDIAN = { medium: 140, high: 260, xhigh: 420, max: 560 } as const;
function demoThinking(seed: number, model: string, requests: number, prompts: number, progress: number): ThinkingProfile {
  const rng = new Rng(0x7e11 + seed * 2654435761);
  const effort = rng.weighted({ medium: 0.2, high: 0.45, xhigh: 0.28, max: 0.07 });
  const key = regimeKey(model, effort);
  const t = emptyThinking();
  const turns = Math.max(1, Math.min(prompts, 40)), perTurn = Math.max(1, Math.round(Math.min(requests, 600) / turns));
  for (let i = 0; i < turns; i++) {
    const n = Math.max(1, Math.round(perTurn * (0.4 + rng.next() * 1.2)));
    // what arrived during the turn grows with the work in it; thinking follows it only weakly (dilution)
    const incoming = Math.round(rng.lognormal(900 * n, 0.9)), dilution = (incoming / 4000) ** 0.3;
    const turn: number[] = [];
    for (let j = 0; j < n; j++) {
      const thought = rng.chance(0.3 + 0.18 * progress) ? 0 : Math.round(rng.lognormal(EFFORT_MEDIAN[effort] * dilution * (1.2 - 0.45 * progress) * (j === 0 ? 2.5 : 1), 1.25));
      addInvocation(t, key, thought); turn.push(thought);
    }
    addTurn(t, key, turn, i === 0 ? null : incoming); // a session's first turn carries the system prompt: size unknown
  }
  return t;
}

/** What a session left besides git, by what it was for: specs from planning, analyses from data work, reviews alongside code. */
function demoOutcomes(r: Rng, intent: string, role: string, commits: number): Outcomes {
  const o: Outcomes = {};
  const add = (k: OutcomeKind, n: number) => { if (n > 0) o[k] = (o[k] ?? 0) + n; };
  if (intent === "writing-docs") add("docs", r.int(1, 3));
  if (intent === "product-planning") { add("docs", r.int(0, 2)); add("tickets", r.int(0, 4)); if (r.chance(0.35)) add("decisions", 1); }
  if (intent === "research") { if (r.chance(0.45)) add("docs", 1); if (r.chance(0.25)) add("decisions", 1); }
  if (intent === "data-analysis") add("analyses", r.int(1, 3));
  if (intent === "design") add("designs", r.int(1, 2));
  if (intent === "infra-devops" && r.chance(0.3)) add("docs", 1); // runbooks
  if (commits && r.chance(role === "eng" ? 0.35 : 0.15)) add("reviews", r.int(1, 3));
  if ((intent === "fix-bug" || intent === "build-feature") && r.chance(0.2)) add("tickets", 1);
  if (role === "pm" && r.chance(0.3)) add("reviews", 1);
  return o;
}

/** When the session's prompts and busiest tools fired: prompts spread across the session, tool calls clustered after each. */
function demoTimeline(r: Rng, duration_s: number, prompts: number, tools: Record<string, number>): Timeline | null {
  if (!prompts) return null;
  const at = (x: number) => Math.max(0, Math.min(duration_s, Math.round(x)));
  const p = Array.from({ length: Math.min(prompts, 120) }, (_, i) => at((i / Math.max(1, prompts)) * duration_s * 0.95 + r.next() * (duration_s / Math.max(1, prompts)) * 0.5)).sort((a, b) => a - b);
  const out: Timeline = { prompts: p, tools: {} };
  for (const [name, n] of Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    out.tools[name] = Array.from({ length: Math.min(n, 80) }, () => { const k = r.int(0, p.length - 1); const next = p[k + 1] ?? duration_s; return at(p[k] + 2 + r.next() * Math.max(4, next - p[k] - 4)); }).sort((a, b) => a - b);
  }
  return out;
}

export function generateDemo(now: Date): Dataset {
  const rng = new Rng(20260903);
  const sessions: SessionRecord[] = [];
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const nowIso = now.toISOString();
  let counter = 0;
  // a practice score: a base set by seniority, jittered, clamped to 0..1, two decimals
  const score = (base: number) => Math.min(1, Math.max(0, +(base + rng.normal(0, 0.12)).toFixed(2)));

  for (let daysAgo = D; daysAgo >= 0; daysAgo--) {
    const day = new Date(dayStart); day.setDate(day.getDate() - daysAgo);
    const dow = day.getDay();
    const isWeekend = dow === 0 || dow === 6;
    const progress = 1 - daysAgo / D; // 0 → 1 across the history
    for (const p of PEOPLE) {
      if (daysAgo > p.activeFromDaysAgo || daysAgo < p.quietSinceDaysAgo) continue;
      const n = isWeekend ? (rng.chance(p.weekend) ? 1 : 0) : rng.poisson(p.rate * (0.85 + 0.3 * progress));
      for (let i = 0; i < n; i++) {
        // ---- when
        let hour = rng.normal(p.peak, p.spread);
        if (isWeekend) hour = rng.normal(13, 4);
        hour = Math.min(23.5, Math.max(6, hour));
        const start = new Date(day); start.setHours(Math.floor(hour), Math.floor((hour % 1) * 60), rng.int(0, 59));
        if (daysAgo === 0 && start > now) start.setTime(now.getTime() - rng.int(20, 200) * 60_000);
        // ---- who / what
        const harness = rng.weighted(p.harness);
        const personal = rng.chance(p.personal);
        const work: WorkRelatedness = personal ? "personal" : rng.chance(0.07) ? "unattributed" : "work";
        const intent = personal ? rng.weighted(PERSONAL_INTENTS) : rng.weighted(ROLE_INTENTS[p.role]);
        const coding = ["build-feature", "fix-bug", "refactor", "test-qa", "infra-devops"].includes(intent) || (intent === "data-analysis" && p.role === "data");
        const durationMin = rng.chance(0.12) ? rng.int(1, 4) + rng.next() : Math.min(360, Math.max(2, rng.lognormal(INTENT_MEDIAN_MIN[intent] * (0.8 + 0.4 * p.seniority), 0.75)));
        const duration_s = Math.round(durationMin * 60);
        const end = new Date(start.getTime() + duration_s * 1000);
        const agentic = harness !== "cursor";
        // a slice of sessions are quick questions: one prompt, one or two requests, cache written then never re-read
        const quick = durationMin < 5;
        const human_turns = quick ? 1 : Math.max(1, rng.poisson(durationMin / (agentic ? (p.role === "eng" ? 12 : 8) : 4)));
        const assistant_turns = quick ? rng.int(1, 2) : human_turns * rng.int(agentic ? 3 : 1, agentic ? 8 : 3);
        const active_ms = Math.round(duration_s * 1000 * (agentic ? 0.35 + 0.45 * rng.next() : 0.15 + 0.3 * rng.next()));
        // agent loops make an API request every 15–30 s of active time; Cursor is a request per turn
        const api_requests = quick ? assistant_turns : agentic ? Math.max(assistant_turns, Math.round((active_ms / 6e4) * (2.4 + rng.next() * 2))) : Math.round(assistant_turns * (1.2 + rng.next() * 0.4));
        const tool_calls = quick ? rng.int(0, 2) : coding || agentic ? Math.round(api_requests * (0.5 + 0.35 * progress + rng.next() * 0.9)) : Math.round(api_requests * 0.3 * rng.next());
        const toolW = p.role === "eng" || p.role === "data" ? TOOLS_ENG : TOOLS_OTHER;
        const tools: Record<string, number> = {};
        for (let k = 0; k < tool_calls; k++) { const t = rng.weighted(toolW); tools[t] = (tools[t] ?? 0) + 1; }
        // ---- subagents: the delegation share climbs across the history
        const delegating = harness === "claude-code" && !quick && rng.chance(0.07 + 0.3 * progress);
        const subagent_count = delegating ? rng.int(1, 6) : 0;
        // ---- tokens & models
        const models: Record<string, ModelUsage> = {};
        let cost_basis: SessionRecord["cost_basis"] = "list";
        let primary_model: string;
        if (harness === "claude-code") {
          primary_model = daysAgo <= 5 && p.name === "Maya Okafor" ? "claude-fable-5-1" : (quick || ["ops-admin", "learning", "other"].includes(intent)) && rng.chance(0.35) ? "claude-haiku-4-5" : p.claudeModel;
          const req = api_requests;
          const oneHour = rng.chance(0.15);
          const cw = Math.round(req * rng.lognormal(quick ? 9000 : 4500, 0.7));
          models[primary_model] = usage(req, Math.round(req * rng.lognormal(3200, 0.6)), Math.round(req * rng.lognormal(1300, 0.6)), oneHour ? 0 : cw, oneHour ? cw : 0, Math.round(req * rng.lognormal(quick ? 12000 : 130000, 0.4)), primary_model);
          if (subagent_count) {
            const sm = rng.chance(0.5) ? "claude-haiku-4-5" : "claude-sonnet-5";
            const sreq = subagent_count * rng.int(40, 120);
            models[sm] = usage(sreq, Math.round(sreq * rng.lognormal(3000, 0.5)), Math.round(sreq * rng.lognormal(500, 0.5)), Math.round(sreq * 1500), 0, Math.round(sreq * rng.lognormal(30000, 0.5)), sm);
          }
        } else if (harness === "codex") {
          primary_model = p.codexModel;
          const req = api_requests;
          models[primary_model] = usage(req, Math.round(req * rng.lognormal(3800, 0.6)), Math.round(req * rng.lognormal(900, 0.6)), 0, 0, Math.round(req * rng.lognormal(55000, 0.5)), primary_model);
        } else {
          primary_model = p.cursorModel;
          const req = api_requests;
          if (!PRICES[primary_model]) { cost_basis = "unpriced"; models[primary_model] = usage(req, 0, 0, 0, 0, 0, primary_model); }
          else { cost_basis = "partial"; models[primary_model] = usage(req, Math.round(req * rng.lognormal(1800, 0.6)), Math.round(req * rng.lognormal(350, 0.6)), 0, 0, Math.round(req * rng.lognormal(6000, 0.6)), primary_model); }
        }
        const sum = (k: keyof ModelUsage) => Object.values(models).reduce((a, m) => a + (m[k] as number), 0);
        const cost_usd = sum("cost_usd");
        const subagent_cost_usd = subagent_count ? Object.entries(models).filter(([m]) => m !== primary_model).reduce((a, [, m]) => a + m.cost_usd, 0) + cost_usd * 0.15 : 0;
        // ---- outcomes
        const commits = coding ? rng.poisson(INTENT_COMMITS[intent] * (0.6 + p.seniority) * Math.min(2.5, durationMin / 30)) : rng.chance(0.05) ? 1 : 0;
        const prs = commits ? rng.poisson(commits * 0.3) : 0;
        const files_edited = coding ? rng.int(1, 3 + Math.round(durationMin / 8)) : intent === "writing-docs" || intent === "product-planning" ? rng.int(0, 3) : 0;
        const lines_added = files_edited ? Math.round(files_edited * rng.lognormal(45, 0.8)) : 0;
        const lines_removed = files_edited ? Math.round(lines_added * (0.15 + rng.next() * 0.5)) : 0;
        // ---- context & semantics
        const projects = TEAM_PROJECTS[p.team];
        const project = personal ? null : rng.pick(projects);
        const topicPool = TEAM_TOPICS[p.team].map(([t, w, tr]) => [t, w * (1 + 0.7 * tr * (progress - 0.5))] as [string, number]);
        const topics: string[] = [];
        const nTopics = rng.int(1, 3);
        while (topics.length < nTopics) { const t = rng.weighted(Object.fromEntries(topicPool)); if (!topics.includes(t)) topics.push(t); }
        const source: SessionRecord["source"] = harness === "claude-code" ? (p.otelOnly ? "claude-code-otel" : "claude-code-local") : harness === "codex" ? "codex-local" : p.cursorCli && rng.chance(0.35) ? "cursor-cli-local" : "cursor-local";
        const semantic: SessionRecord["semantic_coverage"] = source === "claude-code-otel" ? "metadata" : source === "cursor-cli-local" ? "none" : "full";
        const labeled = semantic === "full";
        const label = labeled ? rng.pick(LABELS[intent]).replace("{t}", topics[0]) : null;
        const mixShare = 0.55 + rng.next() * 0.4;
        const second = rng.weighted(ROLE_INTENTS[p.role]);
        const intents = labeled ? (second !== intent && mixShare < 0.85 ? [{ label: intent, share: mixShare }, { label: second, share: +(1 - mixShare).toFixed(2) }] : [{ label: intent, share: 1 }]) : [];
        counter++;
        const session_id = `${(rng.next() * 0xffffffff >>> 0).toString(16).padStart(8, "0")}-${counter.toString(16).padStart(4, "0")}-4${(rng.int(0, 0xfff)).toString(16).padStart(3, "0")}`;
        const first = p.email.split(/[.@]/)[0];
        const repo = project ? project.toLowerCase().replace(/ /g, "-") : null;
        const work_confidence = labeled ? +(0.62 + rng.next() * 0.36).toFixed(2) : null;
        // the habits behind the number: seniors specify, scope, test and verify more; juniors flail more
        const practice: Practice | null = labeled ? {
          specified_upfront: score(0.35 + 0.5 * p.seniority), scoped_small: score(0.4 + 0.4 * p.seniority),
          used_tests: score(coding ? 0.25 + 0.5 * p.seniority : 0.05 + 0.15 * p.seniority),
          verified_result: score(0.4 + 0.45 * p.seniority), iterated_blind: score(0.45 - 0.4 * p.seniority),
        } : null;
        const classifier_confidence = labeled ? +(0.7 + rng.next() * 0.28).toFixed(2) : null;
        // outputs beyond git and the session's timing, from their own stream so the rest of the org stays as it was
        const transcript = source !== "claude-code-otel" && !p.oldAgent;
        const outcomes = transcript ? demoOutcomes(new Rng(0x0c0de + counter), intent, p.role, commits) : {};
        const timeline = transcript && source !== "cursor-cli-local" ? demoTimeline(new Rng(0x71e + counter), duration_s, human_turns, tools) : null;
        // org labels: rules for everything with a project; the described value only where a classifier read the prompts
        const described: Labels = labeled && (intent === "fix-bug" || intent === "research") && new Rng(0xe5c + counter).chance(0.28) ? { initiative: { v: "escalations", m: "described", c: 0.82 } } : {};
        const labels = mergeLabels(DEMO_DIMENSIONS, { rules: applyRules(DEMO_DIMENSIONS, { project, repo: project ? project.toLowerCase().replace(/ /g, "-") : null }), described });
        const rec: SessionRecord = {
          session_id, source, vendor: HARNESS_VENDOR[harness], source_path: null,
          user_email: p.email, user_id: null, org_id: "org_northwind", team: p.team,
          started_at: start.toISOString(), ended_at: end.toISOString(), duration_s, active_ms, human_turns, assistant_turns,
          harness, surface: harness === "cursor" ? (source === "cursor-cli-local" ? "cli" : "vscode") : rng.chance(0.2) ? "vscode" : "cli",
          auth_mode: harness === "cursor" ? "unknown" : "oauth", app_version: harness === "claude-code" ? "2.1.26" : harness === "codex" ? "0.52.0" : "1.7.2",
          agent_version: p.oldAgent ? "0.1.8" : "0.2.0", profile_version: p.oldAgent ? null : 3,
          models, primary_model, input_tokens: sum("input"), output_tokens: sum("output"), cache_write_tokens: sum("cache_write_5m") + sum("cache_write_1h"), cache_read_tokens: sum("cache_read"),
          cost_usd, cost_basis, api_requests, tool_calls, tools, subagent_count, subagent_cost_usd: Math.min(subagent_cost_usd, cost_usd),
          thinking: source === "claude-code-local" && primary_model && !p.oldAgent ? demoThinking(counter, primary_model, api_requests, human_turns, progress) : null,
          timeline,
          automated: false, automation_basis: null,
          project, repo, cwd: repo ? `/home/${first}/work/${repo}` : null, git_branch: coding && rng.chance(0.8) ? `${first}/${topics[0]}` : null, git_remote: repo ? `github.com/northwind/${repo}` : null,
          languages: coding ? { ts: rng.int(1, 12), tsx: rng.int(0, 6), sql: rng.int(0, 3) } : {},
          intent: labeled ? intent : null, intents, topics: labeled ? topics : [],
          work_relatedness: labeled ? work : null, work_confidence,
          work_basis: labeled ? (work === "work" ? (rng.chance(0.6) ? "org:northwind" : "root:/work/") : "model") : null,
          label, practice, classifier_model: labeled ? "claude-haiku-4-5" : null, classifier_confidence,
          classifier_raw: labeled ? JSON.stringify({ intent, intents, topics, work_relatedness: work, work_confidence, label, confidence: classifier_confidence, practice }) : null,
          classified_at: labeled ? new Date(end.getTime() + 3600_000).toISOString() : null,
          semantic_coverage: semantic, labels, taxonomy_version: labeled ? DEMO_TAXONOMY_VERSION : null,
          commits, pushes: prs ? prs + rng.int(0, 1) : commits ? rng.int(0, commits) : 0, prs, files_edited, lines_added, lines_removed, outcomes,
          custom: {}, imported_at: nowIso,
        };
        sessions.push(rec);
      }
    }
  }

  // A marathon migration session nine days ago — the anomaly the weekly digest should catch.
  const maya = PEOPLE[0];
  const mday = new Date(dayStart); mday.setDate(mday.getDate() - 9); mday.setHours(13, 12, 0);
  const mreq = 1600;
  const mm: Record<string, ModelUsage> = { "claude-fable-5": usage(mreq, mreq * 2600, mreq * 1200, mreq * 4000, 0, mreq * 130000, "claude-fable-5"), "claude-haiku-4-5": usage(180, 180 * 3000, 180 * 500, 180 * 1500, 0, 180 * 22000, "claude-haiku-4-5") };
  const mcost = mm["claude-fable-5"].cost_usd + mm["claude-haiku-4-5"].cost_usd;
  sessions.push({
    session_id: "a11ce000-0001-4000", source: "claude-code-local", vendor: "anthropic", source_path: null, user_email: maya.email, user_id: null, org_id: "org_northwind", team: "Platform",
    started_at: mday.toISOString(), ended_at: new Date(mday.getTime() + 5.6 * 3600_000).toISOString(), duration_s: Math.round(5.6 * 3600), active_ms: Math.round(4.1 * 3600_000), human_turns: 31, assistant_turns: 214,
    harness: "claude-code", surface: "cli", auth_mode: "oauth", app_version: "2.1.26", agent_version: "0.2.0", profile_version: 3, models: mm, primary_model: "claude-fable-5",
    input_tokens: mreq * 2600 + 180 * 3000, output_tokens: mreq * 1200 + 180 * 500, cache_write_tokens: mreq * 4000 + 180 * 1500, cache_read_tokens: mreq * 130000 + 180 * 22000,
    cost_usd: mcost, cost_basis: "list", api_requests: mreq + 180, tool_calls: 1180, tools: { Read: 380, Edit: 290, Bash: 310, Grep: 120, Agent: 6, Write: 74 }, subagent_count: 6, subagent_cost_usd: mm["claude-haiku-4-5"].cost_usd + mcost * 0.1,
    thinking: demoThinking(0xa11ce, "claude-fable-5", mreq, 31, 1 - 9 / D),
    timeline: demoTimeline(new Rng(0xa11ce), Math.round(5.6 * 3600), 31, { Read: 380, Edit: 290, Bash: 310, Grep: 120, Agent: 6, Write: 74 }),
    automated: false, automation_basis: null,
    project: "Billing", repo: "billing", cwd: "/home/maya/work/billing", git_branch: "maya/migration", git_remote: "github.com/northwind/billing", languages: { ts: 41, sql: 12 },
    intent: "infra-devops", intents: [{ label: "infra-devops", share: 0.7 }, { label: "refactor", share: 0.3 }], topics: ["migration", "postgres", "billing"],
    work_relatedness: "work", work_confidence: 0.97, work_basis: "org:northwind", label: "Migrate billing ledger to partitioned tables",
    practice: { specified_upfront: 0.9, scoped_small: 0.35, used_tests: 0.8, verified_result: 0.9, iterated_blind: 0.1 },
    classifier_model: "claude-haiku-4-5", classifier_confidence: 0.96, classifier_raw: null, classified_at: new Date(mday.getTime() + 6 * 3600_000).toISOString(), semantic_coverage: "full",
    labels: { initiative: { v: "self_serve", m: "rule", c: 1 } }, taxonomy_version: DEMO_TAXONOMY_VERSION,
    commits: 9, pushes: 4, prs: 2, files_edited: 38, lines_added: 2140, lines_removed: 1660, outcomes: { docs: 2, decisions: 1, reviews: 3 }, custom: {}, imported_at: nowIso,
  });

  sessions.sort((a, b) => (a.started_at < b.started_at ? 1 : -1));

  // ---- org tier: what the vendor admin APIs would report for the same people and days.
  // Claude Code Analytics estimates cost server-side (a few % above local list); Cursor bills per request and
  // the local tap only samples tokens, so its "actual" dollars run well above the partial local estimate.
  // Codex has no admin poller yet, so nothing lands in usage_days for it — the dashboard says so.
  const byKey = new Map<string, SessionRecord[]>();
  for (const s of sessions) {
    if (s.harness !== "claude-code" && s.harness !== "cursor") continue;
    const day = new Date(s.started_at); const key = `${s.user_email}|${s.harness}|${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
    const arr = byKey.get(key) ?? []; arr.push(s); byKey.set(key, arr);
  }
  const usageDays: UsageDay[] = [];
  const specByEmail = new Map(PEOPLE.map((p) => [p.email, p]));
  for (const [key, ss] of byKey) {
    const [email, harness, day] = key.split("|");
    const p = specByEmail.get(email)!;
    const sum = (f: (s: SessionRecord) => number) => ss.reduce((a, s) => a + f(s), 0);
    const localCost = sum((s) => s.cost_usd);
    const models: Record<string, ModelUsage> = {};
    for (const s of ss) for (const [m, u] of Object.entries(s.models)) {
      const t = models[m] ?? { requests: 0, input: 0, output: 0, cache_write_5m: 0, cache_write_1h: 0, cache_read: 0, cost_usd: 0 };
      for (const k of Object.keys(t) as (keyof ModelUsage)[]) t[k] += u[k];
      models[m] = t;
    }
    const accepts = Math.round(sum((s) => s.tool_calls) * 0.45);
    if (harness === "claude-code") {
      const drift = 1 + rng.normal(0.045, 0.04);
      usageDays.push({
        source: "claude-code-analytics", vendor: "anthropic", harness, user_email: email, team: p.team, day,
        sessions: ss.length, requests: sum((s) => s.api_requests), input_tokens: sum((s) => s.input_tokens), output_tokens: sum((s) => s.output_tokens),
        cache_write_tokens: sum((s) => s.cache_write_tokens), cache_read_tokens: sum((s) => s.cache_read_tokens),
        cost_usd: +(localCost * drift).toFixed(2), cost_basis: "actual", models,
        lines_added: sum((s) => s.lines_added), lines_removed: sum((s) => s.lines_removed), commits: sum((s) => s.commits), prs: sum((s) => s.prs),
        tool_accepts: accepts, tool_rejects: Math.round(accepts * (1 - p.acceptRate) / p.acceptRate), tabs_shown: 0, tabs_accepted: 0,
        custom: { terminal_type: "iTerm.app" }, imported_at: nowIso,
      });
    } else {
      const requests = sum((s) => s.api_requests);
      const tabs = rng.int(40, 400);
      usageDays.push({
        source: "cursor-admin", vendor: "cursor", harness, user_email: email, team: p.team, day,
        sessions: ss.length, requests, input_tokens: sum((s) => s.input_tokens), output_tokens: sum((s) => s.output_tokens),
        cache_write_tokens: 0, cache_read_tokens: sum((s) => s.cache_read_tokens),
        cost_usd: +(requests * 0.04 * (0.8 + rng.next() * 0.5)).toFixed(2), cost_basis: "actual", models,
        lines_added: sum((s) => s.lines_added), lines_removed: sum((s) => s.lines_removed), commits: 0, prs: 0,
        tool_accepts: accepts, tool_rejects: Math.round(accepts * (1 - p.acceptRate) / p.acceptRate), tabs_shown: tabs, tabs_accepted: Math.round(tabs * (0.3 + rng.next() * 0.3)),
        custom: { client_version: "1.7.2" }, imported_at: nowIso,
      });
    }
  }

  // ---- corrections made in the dashboard, fed back to the classifier as examples
  const labeledIds = sessions.filter((s) => s.intent).slice(40, 400);
  const corrections: Correction[] = [
    ["work_relatedness", "personal", "work", "Skunkworks prototype, not personal"], ["intent", "research", "product-planning", "This was scoping, not reading"],
    ["intent", "other", "ops-admin", null], ["intent", "build-feature", "refactor", "No behavior change"], ["work_relatedness", "unattributed", "work", null],
    ["intent", "learning", "fix-bug", "Was debugging while learning the module"], ["intent", "writing-docs", "product-planning", "PRD draft"],
    ["work_relatedness", "unattributed", "work", "Contractor laptop, company repo"], ["intent", "research", "data-analysis", "Ran the queries"], ["intent", "design", "build-feature", "Shipped the component"],
    ["intent", "other", "learning", null], ["intent", "test-qa", "fix-bug", "The test found the bug"], ["work_relatedness", "work", "personal", "Side project on the work laptop"], ["intent", "fix-bug", "infra-devops", "CI config, not code"],
  ].map(([field, o, n, note], i) => ({
    id: i + 1, session_id: labeledIds[i * 23 % labeledIds.length].session_id, field: field as Correction["field"], old_value: o as string, new_value: n as string, note: note as string | null,
    created_at: new Date(now.getTime() - (i + 1) * 2.7 * 86400_000).toISOString(),
  }));

  // the shared tap catalog, coloured with this org's story: two OTel-only machines, synthetic admin rows, three apps discovered
  const coverage = coverageFor({
    sources: [...sessions.map((s) => s.source), ...usageDays.map((u) => u.source)],
    discovered: ["copilot", "claude-desktop", "chatgpt-desktop"],
    fixture: ["claude-code-analytics", "cursor-admin"],
    notes: {
      "claude-code-otel": "Two machines forward events without OTEL_LOG_USER_PROMPTS, so their sessions are priced but not labeled. Works identically on Bedrock and Vertex.",
      "claude-code-analytics": "Per-user daily sessions, lines, commits, PRs, tool accept/reject and vendor-estimated cost. Excludes Bedrock/Vertex. Demo rows are synthetic (fixture).",
      "cursor-admin": "Per-user daily requests, tabs, accepts and billed cents. Content-blind by design. Serves ~30 days; poll on a schedule. Demo rows are synthetic (fixture).",
      copilot: "Extension present on 11 machines. Org-level per-user daily metrics come from the Metrics API; no content path exists on any surface.",
      "gemini-cli": "Not present on any covered machine. When it is, its OpenTelemetry emits gen_ai.* events; a file-exporter tap is the plan.",
    },
  });
  const cannotSee = CANNOT_SEE;

  const lastClassified = sessions.map((s) => s.classified_at).filter(Boolean).sort().pop() ?? null;
  const people: Person[] = PEOPLE.map(({ email, name, team, role }) => ({ email, name, team, role }));

  return {
    org: { name: "Northwind Labs", people: PEOPLE.length, tools: ["claude-code", "cursor", "codex"] },
    people, sessions, usageDays,
    seats: {
      source: "demo",
      plans: [
        { harness: "claude-code", plan: "Claude Team (Max 5×)", per_seat_month: 100, seats: 22 },
        { harness: "cursor", plan: "Cursor Business", per_seat_month: 40, seats: 18 },
        { harness: "codex", plan: "ChatGPT Business", per_seat_month: 30, seats: 10 },
      ],
    },
    corrections, coverage, cannotSee,
    classifier: { model: "claude-haiku-4-5", last_classified_at: lastClassified },
    taxonomy: { version: DEMO_TAXONOMY_VERSION, dimensions: DEMO_DIMENSIONS, published_at: new Date(now.getTime() - 20 * 86400_000).toISOString(), backfill_from: new Date(now.getTime() - 110 * 86400_000).toISOString() },
    last_import: new Date(now.getTime() - 11 * 60_000).toISOString(),
    generated_at: nowIso,
    demo: true,
  };
}
