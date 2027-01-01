/**
 * Agent-side classifier: loads the taxonomy from disk and runs sessions through a backend.
 * The prompt, schema, and clamping live in @metermark/core/classify so the server builds
 * the exact same call. Content in, labels out; the prompts are discarded after the call.
 *
 * `classifySession` labels one session (the OTel live path). `classifySessions` labels many: batched
 * through the endpoint when the backend is `managed`, per-session with a concurrency cap otherwise.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateDimensions, type Dimension } from "@metermark/core/dimensions";
import { orgTaxonomyPath } from "../config.ts";
import { callJson, DEFAULT_CLASSIFIER_MODEL, mapLimit, pickBackend, type Backend } from "./backends.ts";
import { classifyBatch, classifyMeta, chunk, QuotaExceededError, type ClassifyBatchOptions, type ClassifyItem } from "./managed.ts";
import {
  DEFAULT_TAXONOMY, buildSystemPrompt, buildUserPrompt, classificationSchema, clampClassification,
  type Classification, type Taxonomy, type TaxonomyExample,
} from "@metermark/core/classify";
import { CLASSIFY_MAX_SESSIONS, type Quota } from "@metermark/core/wire";
import type { SessionRecord } from "@metermark/core/schema";

export {
  DEFAULT_TAXONOMY, MAX_PROMPTS, MAX_PROMPT_CHARS, MAX_TOTAL_CHARS, samplePrompts, classificationSchema,
  buildSystemPrompt, buildUserPrompt, parsePractice, clampClassification,
} from "@metermark/core/classify";
export type { Taxonomy, Classification } from "@metermark/core/classify";

/**
 * config/taxonomy.json when present (the agent's override), else the core default — plus, when this
 * machine syncs to an org that has published its own label dimensions, those dimensions and that
 * version (cached by the daily plan check, src/agent.ts), so a local model labels what the org asked for.
 * The managed backend ignores all of this: the endpoint applies the org's schema itself.
 */
export function loadTaxonomy(root: string, orgPath = orgTaxonomyPath()): Taxonomy {
  const p = join(root, "config", "taxonomy.json");
  const base = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Taxonomy) : DEFAULT_TAXONOMY;
  const org = readOrgTaxonomy(orgPath);
  return org && org.dimensions.length ? { ...base, version: org.version, dimensions: org.dimensions } : base;
}

export interface OrgTaxonomy { version: number; dimensions: Dimension[] }
/** The cached org schema, re-validated on read so a hand-edited or truncated file cannot reach a prompt. */
export function readOrgTaxonomy(path = orgTaxonomyPath()): OrgTaxonomy | null {
  if (!existsSync(path)) return null;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; dimensions?: unknown };
    return typeof j.version === "number" ? { version: j.version, dimensions: validateDimensions(j.dimensions ?? []) } : null;
  } catch { return null; }
}
export function writeOrgTaxonomy(t: OrgTaxonomy, path = orgTaxonomyPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ version: t.version, dimensions: validateDimensions(t.dimensions) }, null, 2) + "\n", { mode: 0o600 });
}

export interface ClassifyOptions {
  /** Local backends only; the endpoint picks its own model. */
  model?: string;
  backend?: Backend;
  /** Local backends only; the endpoint applies the org's corrections from its own store. */
  corrections?: TaxonomyExample[];
  managed?: ClassifyBatchOptions;
}

export async function classifySession(r: SessionRecord, prompts: string[], tax: Taxonomy, opts: ClassifyOptions = {}): Promise<Classification> {
  const backend = opts.backend ?? pickBackend();
  if (backend === "managed") {
    const got = await classifyBatch([{ record: classifyMeta(r), prompts }], { ...opts.managed, taxonomyVersion: tax.version });
    const c = got.get(r.session_id);
    if (!c) throw new Error("the endpoint returned no label for this session");
    return c;
  }
  const model = opts.model ?? DEFAULT_CLASSIFIER_MODEL;
  const raw = await callJson({
    system: buildSystemPrompt(tax, opts.corrections ?? []),
    user: buildUserPrompt(r, prompts),
    schema: classificationSchema(tax),
    model,
    maxTokens: 800,
  }, backend);
  return clampClassification(raw, tax, model, prompts.length, r);
}

/** Prompts per session: a map by session_id, or a reader called per record (so content is read chunk by chunk, not all up front). */
export type PromptSource = Map<string, string[]> | ((r: SessionRecord) => string[] | Promise<string[]>);

export interface ClassifySessionsOptions extends ClassifyOptions {
  /** Managed: chunks in flight (default 2). Local: sessions in flight (default 4). */
  concurrency?: number;
  onResult?: (r: SessionRecord, c: Classification) => void;
  onError?: (r: SessionRecord, e: Error) => void;
}

export interface ClassifySessionsResult {
  backend: Backend;
  results: Map<string, Classification>;
  errors: Map<string, Error>;
  /** Last quota the endpoint reported (managed only). */
  quota: Quota | null;
  /** Set when the endpoint said 402: sessions not in `results` or `errors` were never attempted. */
  stopped: QuotaExceededError | null;
}

export async function classifySessions(records: SessionRecord[], prompts: PromptSource, tax: Taxonomy, opts: ClassifySessionsOptions = {}): Promise<ClassifySessionsResult> {
  const backend = opts.backend ?? pickBackend();
  const res: ClassifySessionsResult = { backend, results: new Map(), errors: new Map(), quota: null, stopped: null };
  const read = async (r: SessionRecord): Promise<string[]> => {
    if (typeof prompts === "function") return prompts(r);
    const p = prompts.get(r.session_id);
    if (!p) throw new Error("no prompts for this session");
    return p;
  };
  const done = (r: SessionRecord, c: Classification) => { res.results.set(r.session_id, c); opts.onResult?.(r, c); };
  const fail = (r: SessionRecord, e: unknown) => { const err = e instanceof Error ? e : new Error(String(e)); res.errors.set(r.session_id, err); opts.onError?.(r, err); };

  if (backend !== "managed") {
    await mapLimit(records, opts.concurrency ?? 4, async (r) => {
      try { done(r, await classifySession(r, await read(r), tax, { model: opts.model, backend, corrections: opts.corrections })); }
      catch (e) { fail(r, e); }
    });
    return res;
  }

  // Managed: one request per chunk of ≤ CLASSIFY_MAX_SESSIONS, a few in flight. Prompts are read per
  // chunk, so at most `concurrency` chunks' worth of content is in memory at once, and dropped after.
  await mapLimit(chunk(records, CLASSIFY_MAX_SESSIONS), Math.max(1, opts.concurrency ?? 2), async (rs) => {
    if (res.stopped) return;
    const byId = new Map(rs.map((r) => [r.session_id, r]));
    const items: ClassifyItem[] = [];
    for (const r of rs) {
      try { items.push({ record: classifyMeta(r), prompts: await read(r) }); }
      catch (e) { fail(r, e); }
    }
    if (!items.length || res.stopped) return;
    try {
      const got = await classifyBatch(items, { ...opts.managed, taxonomyVersion: tax.version, concurrency: 1, onChunk: (_r, q) => { res.quota = q; } });
      for (const it of items) {
        const r = byId.get(it.record.session_id)!;
        const c = got.get(r.session_id);
        if (c) done(r, c); else fail(r, new Error("the endpoint returned no label for this session"));
      }
    } catch (e) {
      if (e instanceof QuotaExceededError) { res.stopped ??= e; res.quota = e.quota; return; }
      for (const it of items) fail(byId.get(it.record.session_id)!, e);
    }
  });
  return res;
}
