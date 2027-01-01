/**
 * Shared helpers for the /api/v1 routes: error shape (§5), bounded JSON body reads, and
 * fire-after-response work. Nothing here ever includes a request body or an input value in an
 * error — messages are fixed phrases, validation issues are paths and codes only.
 */
import { ZodError } from "zod";
import type { ApiError, ApiErrorCode, Quota } from "@metermark/core/wire";
import { AuthError } from "@/lib/auth/request";
import { ModelError } from "@/lib/model/types";
import { RateLimitedError } from "@/lib/ops/ratelimit";
import { ClassifyPausedError, QuotaExceededError } from "@/lib/quota";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** One validation problem, with no echoed value. `path` is dotted (`sessions.3.record.session_id`). */
export interface ValidationIssue { path: string; code: string }

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function jsonError(code: ApiErrorCode, status: number, message: string, extra?: Record<string, unknown>, headers?: Record<string, string>): Response {
  const body: ApiError & Record<string, unknown> = { error: code, message, ...(extra ?? {}) };
  return Response.json(body, { status, headers });
}

export function jsonOk(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

/**
 * Read and parse a JSON body, refusing anything over MAX_BODY_BYTES (checked on Content-Length
 * first, then while streaming, so a lying header cannot get a larger body through).
 */
export async function readJson(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new HttpError(413, "invalid_request", "request body too large");
  if (!req.body) throw new HttpError(422, "invalid_request", "request body is empty");

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "invalid_request", "request body too large");
    }
    chunks.push(value);
  }
  if (total === 0) throw new HttpError(422, "invalid_request", "request body is empty");

  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new HttpError(422, "invalid_request", "request body is not valid JSON");
  }
}

export function issuesOf(err: ZodError): ValidationIssue[] {
  return err.issues.slice(0, 50).map((i) => ({ path: i.path.map(String).join("."), code: i.code }));
}

/**
 * Map any thrown value to the §5 error response. Logs only an error class name and status, never a message that could carry input.
 */
export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) return jsonError(err.code, err.status, err.message, err.extra);
  if (err instanceof AuthError) return jsonError(err.status === 403 ? "forbidden" : "unauthenticated", err.status, err.message);
  if (err instanceof QuotaExceededError) return jsonError("quota_exceeded", 402, err.message, { quota: err.quota satisfies Quota });
  if (err instanceof RateLimitedError) return jsonError("rate_limited", 429, `too many requests; retry in ${err.retryAfter}s`, { retry_after: err.retryAfter }, { "retry-after": String(err.retryAfter) });
  if (err instanceof ClassifyPausedError) {
    console.warn("[api/v1] classify_paused", { reason: err.reason });
    return jsonError("classify_paused", 503, err.message, { retry_after: err.retryAfterSeconds }, { "retry-after": String(err.retryAfterSeconds) });
  }
  if (err instanceof ZodError) return jsonError("invalid_request", 422, "request failed validation", { issues: issuesOf(err) });
  if (err instanceof ModelError) {
    console.error("[api/v1] model_unavailable", { backend: err.backend, kind: err.kind, status: err.status ?? null });
    return jsonError("model_unavailable", 502, "the classification model is unavailable; retry later");
  }
  const name = err instanceof Error ? err.name : typeof err;
  console.error("[api/v1] internal", { error: name });
  return jsonError("internal", 500, "internal error");
}

// ---------- after-response work ----------

export { deferWork, drainDeferred } from "@/lib/defer";
