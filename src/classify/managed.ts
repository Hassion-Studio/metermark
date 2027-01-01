/**
 * The managed backend: classification by your Metermark server.
 *
 * Sessions go up in batches of ≤ CLASSIFY_MAX_SESSIONS as `POST /api/v1/classify`; labels come back
 * keyed by session_id. The prompt sample transits in memory and is never written or logged on either
 * side — the request body is built, sent, and dropped. On the wire this is the *same* sample the old
 * local backends built (`samplePrompts`), so the endpoint sees no more than the local model did.
 *
 *   401  the key was revoked: final
 *   402  QuotaExceededError carrying the quota — the CLI prints when it resets
 *   413  split the chunk in half and send both
 *   5xx / network  retry at most twice with backoff, then throw
 */
import { CLASSIFY_MAX_SESSIONS, type ClassifyRequest, type ClassifyResponse, type Quota } from "@metermark/core/wire";
import { samplePrompts, type Classification, type ClassifyRecordMeta } from "@metermark/core/classify";
import type { SessionRecord } from "@metermark/core/schema";
import { apiFetch, errorFromResponse, withRetry, QuotaExceededError, type ApiClientOptions } from "../api.ts";
import { endpointUrl } from "../auth.ts";
import { mapLimit } from "./backends.ts";

export { QuotaExceededError, ApiRequestError, NotSignedInError, quotaMessage } from "../api.ts";

export interface ClassifyItem { record: ClassifyRecordMeta; prompts: string[] }

export interface ClassifyBatchOptions extends ApiClientOptions {
  taxonomyVersion?: number;
  /** Chunks in flight at once (default 2). */
  concurrency?: number;
  /** Called as each chunk's labels arrive, so a caller can store them before a later chunk fails. */
  onChunk?: (results: Map<string, Classification>, quota: Quota) => void;
}

/** The metadata the endpoint accepts — the classifier's view of a record, nothing more. */
export function classifyMeta(r: SessionRecord): ClassifyRecordMeta {
  return {
    session_id: r.session_id, repo: r.repo, project: r.project, cwd: r.cwd, git_branch: r.git_branch,
    duration_s: r.duration_s, human_turns: r.human_turns, assistant_turns: r.assistant_turns,
    tools: r.tools, files_edited: r.files_edited, lines_added: r.lines_added, lines_removed: r.lines_removed,
    commits: r.commits, languages: r.languages,
  };
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Classify many sessions. Returns labels by session_id. Chunks that fail after retries make the whole
 * call throw once every chunk has been attempted (a 402 stops the remaining chunks first); labels from
 * the chunks that did succeed were already delivered through `onChunk`.
 */
export async function classifyBatch(items: ClassifyItem[], opts: ClassifyBatchOptions = {}): Promise<Map<string, Classification>> {
  const out = new Map<string, Classification>();
  if (!items.length) return out;
  let quotaStop: QuotaExceededError | null = null;
  const failures: unknown[] = [];
  await mapLimit(chunk(items, CLASSIFY_MAX_SESSIONS), Math.max(1, opts.concurrency ?? 2), async (c) => {
    if (quotaStop) return;
    try {
      const r = await sendChunk(c, opts);
      for (const [k, v] of r.results) out.set(k, v);
      opts.onChunk?.(r.results, r.quota);
    } catch (e) {
      if (e instanceof QuotaExceededError) quotaStop ??= e;
      else failures.push(e);
    }
  });
  if (quotaStop) throw quotaStop;
  if (failures.length) throw failures[0];
  return out;
}

async function sendChunk(items: ClassifyItem[], opts: ClassifyBatchOptions): Promise<{ results: Map<string, Classification>; quota: Quota }> {
  const endpoint = opts.endpoint ?? endpointUrl();
  const body: ClassifyRequest = {
    taxonomy_version: opts.taxonomyVersion,
    sessions: items.map((i) => ({ record: i.record, prompts: samplePrompts(i.prompts) })),
  };
  const res = await withRetry(async () => {
    const r = await apiFetch("/api/v1/classify", { method: "POST", body: JSON.stringify(body) }, opts);
    if (r.status >= 500) throw await errorFromResponse(r, endpoint);
    return r;
  }, opts);
  if (res.status === 413 && items.length > 1) {
    await res.body?.cancel().catch(() => {});
    const mid = Math.ceil(items.length / 2);
    const [a, b] = await Promise.all([sendChunk(items.slice(0, mid), opts), sendChunk(items.slice(mid), opts)]);
    return { results: new Map([...a.results, ...b.results]), quota: b.quota };
  }
  if (!res.ok) throw await errorFromResponse(res, endpoint);
  const data = (await res.json()) as ClassifyResponse;
  const results = new Map<string, Classification>();
  for (const r of data.results ?? []) if (r && typeof r.session_id === "string" && r.classification) results.set(r.session_id, r.classification);
  return { results, quota: data.quota };
}
