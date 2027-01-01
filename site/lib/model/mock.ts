/**
 * Mock backend — deterministic labels from the session *metadata*, zero network.
 *
 * Default locally and in tests. It reads only the "Session metadata:" block of the user prompt
 * (the lines `buildUserPrompt` emits before the blank line that precedes the prompt sample) and
 * never touches a prompt line, so its output cannot echo prompt text — the privacy canary test
 * relies on that. Everything else (intent, topics, practice scores, confidence) is derived from an
 * FNV-1a hash of those metadata lines, so the same session always gets the same labels.
 */
import { PRACTICE_KEYS } from "@metermark/core/schema";
import type { ModelBackend, ModelCall, ModelResult } from "./types";

export interface MockBackendOptions {
  /** Reported as `ModelResult.model` (and thus `classifier_model`). Default "mock". */
  model?: string;
  name?: string;
}

const VERBS: Record<string, string> = {
  "build-feature": "Build", "fix-bug": "Fix", refactor: "Refactor", "test-qa": "Test", "infra-devops": "Deploy",
  "data-analysis": "Analyze", research: "Research", "writing-docs": "Document", "product-planning": "Plan",
  design: "Design", "ops-admin": "Configure", learning: "Explore", other: "Work on",
};

const EXT_TOPICS: Record<string, string> = {
  ts: "typescript", tsx: "react", js: "javascript", jsx: "react", mjs: "javascript", py: "python", go: "go", rs: "rust",
  java: "java", kt: "kotlin", rb: "ruby", php: "php", cs: "csharp", swift: "swift", sql: "sql", md: "docs", mdx: "docs",
  json: "config", yaml: "config", yml: "config", toml: "config", css: "css", scss: "css", html: "html", sh: "shell",
  dockerfile: "docker", tf: "terraform", prisma: "database", graphql: "graphql", proto: "grpc", ipynb: "notebooks",
  csv: "data", svg: "graphics", png: "graphics",
};

/** 32-bit FNV-1a. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * The `key: value` lines between "Session metadata:" and the first blank line. Prompt lines are
 * whitespace-collapsed by `buildUserPrompt`, so they can never contain a newline and can never
 * appear inside this block.
 */
export function metadataFromUserPrompt(user: string): Record<string, string> {
  const lines = user.split("\n");
  const start = lines.indexOf("Session metadata:");
  const meta: Record<string, string> = {};
  if (start < 0) return meta;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") break;
    const sep = line.indexOf(": ");
    if (sep < 0) continue;
    meta[line.slice(0, sep)] = line.slice(sep + 2);
  }
  return meta;
}

function intentLabels(schema: Record<string, unknown>): string[] {
  const props = (schema as { properties?: { intent?: { enum?: unknown } } }).properties;
  const e = props?.intent?.enum;
  return Array.isArray(e) && e.length && e.every((x) => typeof x === "string") ? (e as string[]) : ["other"];
}

function dimensionAnswers(schema: Record<string, unknown>, h: number): { labels?: Record<string, { value: string; confidence: number }> } {
  const dims = (schema as { properties?: { labels?: { properties?: Record<string, { properties?: { value?: { enum?: unknown } } }> } } }).properties?.labels?.properties;
  if (!dims) return {};
  const labels: Record<string, { value: string; confidence: number }> = {};
  let i = 0;
  for (const [k, d] of Object.entries(dims)) {
    const e = d.properties?.value?.enum;
    const opts = Array.isArray(e) ? (e as string[]) : ["unassigned"];
    labels[k] = { value: opts[(h >>> (i++ * 3)) % opts.length], confidence: 0.8 };
  }
  return { labels };
}

export function mockBackend(opts: MockBackendOptions = {}): ModelBackend {
  const model = opts.model ?? "mock";
  return {
    name: opts.name ?? "mock",
    model,
    classify(c: ModelCall): Promise<ModelResult> {
      const meta = metadataFromUserPrompt(c.user);
      const h = fnv1a(Object.entries(meta).map(([k, v]) => `${k}=${v}`).join("|"));
      const h2 = fnv1a(String(h));

      const labels = intentLabels(c.schema);
      const intent = labels[h % labels.length];
      const second = labels[(h >>> 8) % labels.length];
      const intents = second !== intent ? [{ label: intent, share: 0.7 }, { label: second, share: 0.3 }] : [{ label: intent, share: 1 }];

      const types = (meta["file types edited"] ?? "none").trim();
      const exts = types === "none" ? [] : types.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      const topics = [...new Set(exts.map((e) => EXT_TOPICS[e] ?? e))].slice(0, 6);
      if (!topics.length) topics.push("general");

      const repo = meta.repo ?? "unknown";
      const project = meta.project ?? "unknown";
      const repoKnown = repo !== "unknown", projectKnown = project !== "unknown";
      const work_relatedness = repoKnown || projectKnown ? "work" : "unattributed";
      const subject = projectKnown ? project : repoKnown ? repo : "session";
      const thing = topics[0] === "general" ? "changes" : `${topics[0]} changes`;

      const practice = Object.fromEntries(PRACTICE_KEYS.map((k, i) => [k, Math.round((((h2 >>> (i * 5)) & 31) / 31) * 100) / 100]));

      const raw = {
        intent,
        intents,
        topics,
        work_relatedness,
        work_confidence: work_relatedness === "work" ? 0.85 : 0.5,
        label: `${VERBS[intent] ?? "Work on"} ${subject} ${thing}`,
        confidence: Math.round((0.6 + ((h >>> 3) % 35) / 100) * 100) / 100,
        practice,
        // org dimensions, when the schema asks: a value picked from the metadata hash, confident enough to land
        ...dimensionAnswers(c.schema, h2),
      };

      return Promise.resolve({
        raw,
        model,
        usage: { input: Math.ceil((c.system.length + c.user.length) / 4), output: 160, cache_read: 0 },
      });
    },
  };
}
