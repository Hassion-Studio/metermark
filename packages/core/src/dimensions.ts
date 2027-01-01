/**
 * Org-defined label dimensions — initiatives, customers, cost centres — on top of the built-in intent and
 * work-relatedness labels. A dimension is a set of values; each value is assigned one of two ways:
 *
 *   rule       a match on session metadata (repo, project, branch, working directory, git remote). Needs no
 *              prompt text, so the server applies rules to every stored session — history included —
 *              the moment a schema is published, and to every row as it is uploaded.
 *   described  a plain-language description the classifier matches against the prompts, in memory, at
 *              classification time. Below MIN_LABEL_CONFIDENCE a session is left unassigned, not guessed.
 *
 * Rules always win over descriptions, and a human correction wins over both. Stored per session as
 * `labels`: dimension key → { v: value key or null, m: how it was assigned, c: confidence }.
 */

export type LabelMethod = "rule" | "described" | "correction" | "fallback";
export interface LabelValue { v: string | null; m: LabelMethod; c: number | null }
export type Labels = Record<string, LabelValue>;

export type RuleField = "repo" | "project" | "branch" | "cwd" | "remote";
export type RuleOp = "equals" | "prefix" | "contains" | "glob";
export interface DimensionRule { field: RuleField; op: RuleOp; value: string }
export interface DimensionValue {
  key: string;
  name: string;
  /** What the value means, in plain words. For a described value this is what the classifier matches. */
  description: string;
  /** Present for a rule value: any one matching assigns it. */
  rules?: DimensionRule[];
}
export interface Dimension { key: string; name: string; description: string; values: DimensionValue[] }

export const MIN_LABEL_CONFIDENCE = 0.6;
export const MAX_DIMENSIONS = 8;
export const MAX_VALUES = 24;
export const MAX_RULES = 12;
export const DIMENSION_KEY = /^[a-z][a-z0-9_]{0,31}$/;
export const RULE_FIELDS: RuleField[] = ["repo", "project", "branch", "cwd", "remote"];
export const RULE_OPS: RuleOp[] = ["equals", "prefix", "contains", "glob"];

export const slug = (s: string, max = 32): string => {
  const k = String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, max);
  return /^[a-z]/.test(k) ? k : k ? `v_${k}`.slice(0, max) : "value";
};

export const isRuleValue = (v: DimensionValue): boolean => !!v.rules?.length;
export const describedValues = (d: Dimension): DimensionValue[] => d.values.filter((v) => !isRuleValue(v));

/** The metadata a rule can read. All of it is already on the session record; none of it is prompt text. */
export interface RuleMeta { repo?: string | null; project?: string | null; git_branch?: string | null; cwd?: string | null; git_remote?: string | null }

const fieldOf = (m: RuleMeta, f: RuleField): string | null => (f === "repo" ? m.repo : f === "project" ? m.project : f === "branch" ? m.git_branch : f === "cwd" ? m.cwd : m.git_remote) ?? null;
const globRe = (g: string) => new RegExp("^" + g.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i");

export function ruleMatches(rule: DimensionRule, meta: RuleMeta): boolean {
  const have = fieldOf(meta, rule.field);
  if (!have || !rule.value) return false;
  const a = have.toLowerCase(), b = rule.value.toLowerCase();
  switch (rule.op) {
    case "equals": return a === b;
    case "prefix": return a.startsWith(b);
    case "contains": return a.includes(b);
    case "glob": try { return globRe(rule.value).test(have); } catch { return false; }
  }
}

/** Every dimension a rule can place for this session; dimensions no rule matched are absent, not null. */
export function applyRules(dims: Dimension[] | undefined, meta: RuleMeta): Labels {
  const out: Labels = {};
  for (const d of dims ?? []) {
    const hit = d.values.find((v) => v.rules?.some((r) => ruleMatches(r, meta)));
    if (hit) out[d.key] = { v: hit.key, m: "rule", c: 1 };
  }
  return out;
}

/**
 * The final labels for a session: a correction beats a rule, a rule beats a description, and a
 * dimension with nothing confident enough is an explicit unassigned (`fallback`). Values that are no
 * longer in the schema are dropped rather than carried forward. `described` may be a whole earlier
 * `labels` object: only its described entries are read, so a rule-only pass keeps what a classifier found.
 */
export function mergeLabels(dims: Dimension[] | undefined, parts: { rules?: Labels; described?: Labels; previous?: Labels }): Labels {
  const out: Labels = {};
  for (const d of dims ?? []) {
    const known = new Set(d.values.map((v) => v.key));
    const ok = (l: LabelValue | undefined) => !!l && (l.v === null || known.has(l.v));
    const prev = parts.previous?.[d.key];
    if (prev?.m === "correction" && ok(prev)) { out[d.key] = prev; continue; }
    const rule = parts.rules?.[d.key];
    if (rule && ok(rule)) { out[d.key] = rule; continue; }
    const desc = parts.described?.[d.key]?.m === "described" ? parts.described[d.key] : undefined;
    if (desc && ok(desc) && desc.v !== null && (desc.c ?? 0) >= MIN_LABEL_CONFIDENCE) { out[d.key] = { v: desc.v, m: "described", c: desc.c }; continue; }
    out[d.key] = { v: null, m: "fallback", c: desc?.c ?? null };
  }
  return out;
}

// ---------- the classifier's part ----------

/** JSON-schema properties the classifier answers for described dimensions; null when there are none. */
export function dimensionSchema(dims: Dimension[] | undefined): Record<string, unknown> | null {
  const ds = (dims ?? []).filter((d) => describedValues(d).length);
  if (!ds.length) return null;
  return {
    type: "object", additionalProperties: false, required: ds.map((d) => d.key),
    properties: Object.fromEntries(ds.map((d) => [d.key, {
      type: "object", additionalProperties: false, required: ["value", "confidence"],
      properties: { value: { type: "string", enum: [...describedValues(d).map((v) => v.key), "unassigned"] }, confidence: { type: "number", minimum: 0, maximum: 1 } },
    }])),
    description: "One value per org dimension, or 'unassigned' when the session does not clearly match any.",
  };
}

export function dimensionPrompt(dims: Dimension[] | undefined): string[] {
  const ds = (dims ?? []).filter((d) => describedValues(d).length);
  if (!ds.length) return [];
  const lines = ["", "Org dimensions — for each, pick the one value the session clearly matches, or 'unassigned'. Never guess; a confidence below 0.6 counts as unassigned:"];
  for (const d of ds) {
    lines.push(`- ${d.key} (${d.name}): ${d.description}`);
    for (const v of describedValues(d)) lines.push(`    - ${v.key}: ${v.description}`);
  }
  return lines;
}

/** The classifier's dimension answers, clamped to the schema. Absent or malformed answers become unassigned. */
export function clampDimensions(raw: unknown, dims: Dimension[] | undefined): Labels {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, { value?: unknown; confidence?: unknown }>;
  const out: Labels = {};
  for (const d of (dims ?? []).filter((x) => describedValues(x).length)) {
    const a = r[d.key];
    const keys = new Set(describedValues(d).map((v) => v.key));
    const c = typeof a?.confidence === "number" && Number.isFinite(a.confidence) ? Math.max(0, Math.min(1, a.confidence)) : null;
    const v = typeof a?.value === "string" && keys.has(a.value) ? a.value : null;
    out[d.key] = v && (c ?? 0) >= MIN_LABEL_CONFIDENCE ? { v, m: "described", c } : { v: null, m: "fallback", c };
  }
  return out;
}

// ---------- drafting without a model ----------

/**
 * Offline fallback for drafting a dimension from plain words, when no model is reachable (and on the demo):
 * find the clause that reads like a list — "Acme, Globex or Initech", "the self-serve launch, the Postgres
 * migration, or the mobile rewrite" — and make each item a described value. Never fewer than two values.
 */
export function draftFromWords(description: string): Dimension {
  const text = description.trim();
  const strip = (s: string) => s.replace(/[()'"“”]/g, "").replace(/^\s*(the|a|an|either|our|their)\s+/i, "").trim();
  let best: string[] = [], bestScore = 0;
  for (const seg of text.split(/[—–:;.()]|\s-\s/)) {
    const items = seg.split(/,|\bor\b|\band\b|\//).map(strip).filter((x) => x && x.split(/\s+/).length <= 4 && !/^(from|keep|in|on|with|by|for|to)\b/i.test(x));
    if (items.length < 2) continue;
    const score = items.length + 2 * items.filter((x) => /^[A-Z0-9]/.test(x)).length;
    if (score > bestScore) { best = items; bestScore = score; }
  }
  const names = [...new Set(best.map((n) => n.charAt(0).toUpperCase() + n.slice(1)))].slice(0, 8);
  if (/\binternal\b/i.test(text) && !names.some((n) => /internal/i.test(n))) names.push("Internal");
  const noun = text.match(/\b(customer|client|initiative|product area|product|cost cent(?:re|er)|team|epic|project|squad|account|workstream)s?\b/i)?.[1] ?? "category";
  return {
    key: slug(noun), name: noun.charAt(0).toUpperCase() + noun.slice(1),
    description: text.slice(0, 300),
    values: (names.length >= 2 ? names : ["First value", "Second value"]).map((n) => ({ key: slug(n), name: n, description: /internal/i.test(n) ? "Our own work, not for any of the others." : `Work on or for ${n}.` })),
  };
}

// ---------- validation (the server and the agent's cached copy both go through it) ----------

export class DimensionError extends Error { constructor(public path: string, message: string) { super(message); this.name = "DimensionError"; } }

/** Normalize and check a list of dimensions. Throws DimensionError with a dotted path on the first problem. */
export function validateDimensions(input: unknown): Dimension[] {
  if (!Array.isArray(input)) throw new DimensionError("dimensions", "dimensions must be a list");
  if (input.length > MAX_DIMENSIONS) throw new DimensionError("dimensions", `at most ${MAX_DIMENSIONS} dimensions`);
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const d = (raw ?? {}) as Partial<Dimension>;
    const at = `dimensions.${i}`;
    const name = String(d.name ?? "").trim().slice(0, 60);
    if (!name) throw new DimensionError(`${at}.name`, "every dimension needs a name");
    const key = d.key ? String(d.key) : slug(name);
    if (!DIMENSION_KEY.test(key)) throw new DimensionError(`${at}.key`, "keys are lowercase letters, digits and underscores, starting with a letter");
    if (["intent", "work", "work_relatedness", "topics", "project"].includes(key) || seen.has(key)) throw new DimensionError(`${at}.key`, `the key ${key} is taken`);
    seen.add(key);
    if (!Array.isArray(d.values) || !d.values.length) throw new DimensionError(`${at}.values`, "a dimension needs at least one value");
    if (d.values.length > MAX_VALUES) throw new DimensionError(`${at}.values`, `at most ${MAX_VALUES} values`);
    const vseen = new Set<string>();
    const values = d.values.map((rv, j) => {
      const v = (rv ?? {}) as Partial<DimensionValue>;
      const vat = `${at}.values.${j}`;
      const vname = String(v.name ?? "").trim().slice(0, 60);
      if (!vname) throw new DimensionError(`${vat}.name`, "every value needs a name");
      const vkey = v.key ? String(v.key) : slug(vname);
      if (!DIMENSION_KEY.test(vkey) || vkey === "unassigned" || vseen.has(vkey)) throw new DimensionError(`${vat}.key`, `value key ${vkey} is invalid or repeated`);
      vseen.add(vkey);
      const description = String(v.description ?? "").trim().slice(0, 300);
      const rules = Array.isArray(v.rules) ? v.rules.slice(0, MAX_RULES + 1) : [];
      if (rules.length > MAX_RULES) throw new DimensionError(`${vat}.rules`, `at most ${MAX_RULES} rules a value`);
      const clean = rules.map((rr, k) => {
        const r = (rr ?? {}) as Partial<DimensionRule>;
        if (!RULE_FIELDS.includes(r.field as RuleField) || !RULE_OPS.includes(r.op as RuleOp)) throw new DimensionError(`${vat}.rules.${k}`, `a rule reads ${RULE_FIELDS.join(", ")} with ${RULE_OPS.join(", ")}`);
        const value = String(r.value ?? "").trim().slice(0, 200);
        if (!value) throw new DimensionError(`${vat}.rules.${k}.value`, "a rule needs something to match");
        return { field: r.field as RuleField, op: r.op as RuleOp, value };
      });
      if (!clean.length && !description) throw new DimensionError(`${vat}`, "a value needs a rule or a description");
      return { key: vkey, name: vname, description, ...(clean.length ? { rules: clean } : {}) };
    });
    return { key, name, description: String(d.description ?? "").trim().slice(0, 300), values };
  });
}
