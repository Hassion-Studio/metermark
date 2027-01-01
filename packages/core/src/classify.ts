/**
 * Classifier core — runtime-neutral. No I/O, no Bun, no Node built-ins.
 *
 * Human prompts of one session → intent / topic / work labels. The prompt text is truncated,
 * sent to a model once, and discarded. The returned `label` is constrained to ≤ 8 words with no
 * quoted content, names, or secrets, so the stored record stays a label, not a transcript.
 *
 * Used by the agent (src/classify/classifier.ts) and by the server
 * (site/app/api/v1/classify). Both build the same prompt and clamp the same reply.
 */
import { PRACTICE_KEYS, type Practice, type SessionRecord } from "./schema";
import DEFAULT_TAXONOMY_JSON from "../taxonomy.json";
import { applyRules, clampDimensions, dimensionPrompt, dimensionSchema, mergeLabels, type Dimension, type Labels, type RuleMeta } from "./dimensions";

export interface Taxonomy {
  version: number;
  intents: { label: string; description: string }[];
  /** Who the work is for. Rendered into the system prompt so "work" means *this* company's work. */
  company?: { name?: string; description?: string; products?: string[]; signals?: string[] };
  work_definition: string;
  examples?: TaxonomyExample[];
  /** Org-defined label dimensions (./dimensions.ts). Absent on the default taxonomy. */
  dimensions?: Dimension[];
}

export interface TaxonomyExample { context: string; intent: string; work_relatedness: string; note?: string | null; labels?: Record<string, string> }

export const DEFAULT_TAXONOMY: Taxonomy = DEFAULT_TAXONOMY_JSON as Taxonomy;

/** Labels only: the model's JSON reply after clamping. `raw` is the verbatim reply (still labels only). */
export interface Classification {
  intent: string;
  intents: { label: string; share: number }[];
  topics: string[];
  work_relatedness: string;
  work_confidence: number;
  label: string;
  classifier_model: string;
  confidence: number;
  raw: string;
  practice: Practice | null;
  /** Org dimensions: rules applied, described values clamped, merged (./dimensions.ts). Absent when the taxonomy has none. */
  labels?: Labels;
  /** The taxonomy version these labels were written against. */
  taxonomy_version?: number;
}

export const MAX_PROMPTS = 40;
export const MAX_PROMPT_CHARS = 400;
export const MAX_TOTAL_CHARS = 9000;

/** Pick a representative, size-capped sample of prompts (first / middle / last). Idempotent. */
export function samplePrompts(prompts: string[]): string[] {
  let picked = prompts;
  if (prompts.length > MAX_PROMPTS) {
    const head = prompts.slice(0, 15), tail = prompts.slice(-15);
    const midStart = Math.floor((prompts.length - 10) / 2);
    picked = [...head, ...prompts.slice(midStart, midStart + 10), ...tail];
  }
  const out: string[] = [];
  let total = 0;
  for (const p of picked) {
    const t = p.length > MAX_PROMPT_CHARS ? p.slice(0, MAX_PROMPT_CHARS) + "…" : p;
    if (total + t.length > MAX_TOTAL_CHARS) break;
    out.push(t); total += t.length;
  }
  return out;
}

export function classificationSchema(tax: Taxonomy) {
  const labels = tax.intents.map((i) => i.label);
  const dims = dimensionSchema(tax.dimensions);
  return {
    type: "object",
    additionalProperties: false,
    required: ["intent", "intents", "topics", "work_relatedness", "work_confidence", "label", "confidence", "practice", ...(dims ? ["labels"] : [])],
    properties: {
      intent: { type: "string", enum: labels, description: "Primary intent of the session." },
      intents: {
        type: "array", maxItems: 4,
        items: { type: "object", additionalProperties: false, required: ["label", "share"], properties: { label: { type: "string", enum: labels }, share: { type: "number", minimum: 0, maximum: 1 } } },
        description: "Intent mix; shares sum to about 1.",
      },
      topics: { type: "array", maxItems: 6, items: { type: "string", maxLength: 32 }, description: "2-6 short lowercase topic tags (technologies, domains). No names, secrets, or quoted text." },
      work_relatedness: { type: "string", enum: ["work", "personal", "unattributed"], description: "work = this company's business; personal = positive evidence it is not; unattributed = nothing in the prompts places it." },
      work_confidence: { type: "number", minimum: 0, maximum: 1 },
      label: { type: "string", maxLength: 72, description: "At most 8 words describing the work, e.g. 'Fix checkout webhook retries'. Never quote prompt text; never include people's names, emails, keys, or URLs." },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      practice: {
        type: "object",
        additionalProperties: false,
        required: PRACTICE_KEYS,
        properties: Object.fromEntries(PRACTICE_KEYS.map((k) => [k, { type: "number", minimum: 0, maximum: 1 }])),
        description: "How the person worked the session, each 0–1.",
      },
      ...(dims ? { labels: dims } : {}),
    },
  };
}

export function buildSystemPrompt(tax: Taxonomy, corrections: TaxonomyExample[] = []): string {
  const co = tax.company ?? {};
  const company = [
    co.name || co.description ? `The company: ${[co.name, co.description].filter(Boolean).join(" — ")}` : "",
    co.products?.length ? `Its products and projects: ${co.products.join(", ")}.` : "",
    co.signals?.length ? `Things that mark a session as this company's work: ${co.signals.join("; ")}.` : "",
  ].filter(Boolean);
  const lines = [
    "You are an edge classifier for AI usage telemetry. You read the prompts a person typed into an AI coding assistant during one session and output labels only.",
    "The labels are the only thing that will be stored; the prompts are discarded after this call. Do not reproduce prompt text. Do not include people's names, email addresses, secrets, or URLs in any field.",
    "",
    "Intent taxonomy (choose from these labels only):",
    ...tax.intents.map((i) => `- ${i.label}: ${i.description}`),
    "",
    ...(company.length ? [...company, ""] : []),
    "Work-relatedness: " + tax.work_definition,
    ...dimensionPrompt(tax.dimensions),
    "",
    "Rules:",
    "- `intent` is the single dominant purpose; `intents` is the mix with shares summing to about 1.",
    "- `topics` are 2-6 short lowercase tags such as 'supabase', 'stripe webhooks', 'video editing'.",
    "- `label` is at most 8 words, written in the imperative, describing the work — never quoting the prompt.",
    "- `work_relatedness` is 'work' only when the session matches the company above (its products, repos, customers, or stated signals). 'personal' needs positive evidence — hobbies, family, personal finances, unrelated side projects. When the prompts do not place it either way, answer 'unattributed'; never infer 'personal' from the absence of work signals.",
    "- `confidence` is your overall confidence in these labels; `work_confidence` is your confidence in the work verdict alone.",
    "",
    "Practice rubric — score how the person worked, each 0 (absent) to 1 (clearly present), judged from the prompts only:",
    "- specified_upfront: the first prompts state the goal, constraints, or acceptance criteria before asking for work.",
    "- scoped_small: asks are bounded steps, not one giant do-everything request.",
    "- used_tests: the person asked for tests or checks, or ran them, as part of the work.",
    "- verified_result: the person checked outcomes — ran it, read the diff, asked for proof — rather than accepting output.",
    "- iterated_blind: the person re-sent the same ask repeatedly without adding information (this one is a flaw; high = flailing).",
    "Score what you can see; sessions with fewer than 3 prompts are not scored downstream, so do not strain to judge them.",
  ];
  const ex = [...(tax.examples ?? []), ...corrections];
  if (ex.length) {
    lines.push("", "Examples of correct labels from prior reviews (org-specific guidance):");
    for (const e of ex.slice(0, 20)) lines.push(`- ${e.context} → intent=${e.intent}, work_relatedness=${e.work_relatedness}${Object.entries(e.labels ?? {}).map(([k, v]) => `, ${k}=${v}`).join("")}${e.note ? ` (${e.note})` : ""}`);
  }
  return lines.join("\n");
}

/** The metadata the classifier reads. This is the whole record the server accepts — nothing more. */
export type ClassifyRecordMeta = Pick<SessionRecord,
  "session_id" | "repo" | "project" | "cwd" | "git_branch" | "duration_s" | "human_turns" | "assistant_turns" |
  "tools" | "files_edited" | "lines_added" | "lines_removed" | "commits" | "languages">;

export function buildUserPrompt(r: ClassifyRecordMeta, prompts: string[]): string {
  const meta = [
    `repo: ${r.repo ?? "unknown"}`,
    `project: ${r.project ?? "unknown"}`,
    `working directory: ${r.cwd ?? "unknown"}`,
    `branch: ${r.git_branch ?? "unknown"}`,
    `duration: ${Math.round(r.duration_s / 60)} min, ${r.human_turns} human turns, ${r.assistant_turns} assistant turns`,
    `tools used: ${Object.entries(r.tools ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}×${v}`).join(", ") || "none"}`,
    `files edited: ${r.files_edited}, lines +${r.lines_added}/−${r.lines_removed}, commits: ${r.commits}`,
    `file types edited: ${Object.entries(r.languages ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k]) => k).join(", ") || "none"}`,
  ];
  const sample = samplePrompts(prompts);
  return [
    "Session metadata:", ...meta, "",
    `Human prompts (${prompts.length} total, ${sample.length} shown, each truncated):`,
    ...sample.map((p, i) => `[${i + 1}] ${p.replace(/\s+/g, " ")}`),
    "", "Return the classification JSON.",
  ].join("\n");
}

/** Clamp each rubric score; null unless every key is a number and the session had enough prompts to judge. */
export function parsePractice(p: unknown, promptCount: number): Practice | null {
  if (!p || typeof p !== "object" || promptCount < 3) return null;
  const out: Partial<Practice> = {};
  for (const k of PRACTICE_KEYS) { const v = (p as Record<string, unknown>)[k]; if (typeof v !== "number" || Number.isNaN(v)) return null; out[k] = Math.max(0, Math.min(1, v)); }
  return out as Practice;
}

/**
 * Turn whatever the model returned into a Classification the store accepts. Never throws on shape. With
 * `meta`, org dimensions get their rules applied too (rules win over the model's described answers).
 */
export function clampClassification(raw: unknown, tax: Taxonomy, model: string, promptCount: number, meta?: RuleMeta): Classification {
  const r = (raw ?? {}) as Record<string, any>;
  const labels = new Set(tax.intents.map((i) => i.label));
  const intent = labels.has(r.intent) ? String(r.intent) : "other";
  const intents = Array.isArray(r.intents)
    ? r.intents.filter((x: any) => labels.has(x?.label) && typeof x.share === "number").map((x: any) => ({ label: String(x.label), share: Math.max(0, Math.min(1, x.share)) })).slice(0, 4)
    : [{ label: intent, share: 1 }];
  const topics = Array.isArray(r.topics) ? r.topics.filter((t: any) => typeof t === "string").map((t: string) => t.toLowerCase().slice(0, 32)).slice(0, 6) : [];
  const wr = ["work", "personal", "unattributed"].includes(r.work_relatedness) ? String(r.work_relatedness) : "unattributed";
  const label = String(r.label ?? "").split(/\s+/).slice(0, 8).join(" ").slice(0, 72) || intent;
  return {
    intent, intents, topics,
    work_relatedness: wr,
    work_confidence: typeof r.work_confidence === "number" ? Math.max(0, Math.min(1, r.work_confidence)) : 0.5,
    label,
    classifier_model: model,
    confidence: typeof r.confidence === "number" ? Math.max(0, Math.min(1, r.confidence)) : 0.5,
    raw: JSON.stringify(raw ?? null),
    practice: parsePractice(r.practice, promptCount),
    ...(tax.dimensions?.length ? { labels: mergeLabels(tax.dimensions, { rules: meta ? applyRules(tax.dimensions, meta) : {}, described: clampDimensions(r.labels, tax.dimensions) }) } : {}),
    taxonomy_version: tax.version,
  };
}
