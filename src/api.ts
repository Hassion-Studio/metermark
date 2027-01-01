/**
 * The agent's HTTP client for your Metermark server.
 *
 * One place for: the bearer, error shapes (`ApiError` on the wire → `ApiRequestError` here, `402` → `QuotaExceededError`), and the
 * bounded retry with backoff used for 5xx and network failures. Request bodies are never logged and
 * never quoted in an error message.
 */
import type { ApiError, ApiErrorCode, MeResponse, Quota } from "@metermark/core/wire";
import { LoginError, endpointUrl, getAuthHeader, type FetchLike } from "./auth.ts";

/** The `Authorization` value for a request to `endpoint`, or null when signed out. */
export type AuthProvider = (endpoint: string) => string | null;

export interface ApiClientOptions {
  endpoint?: string;
  fetch?: FetchLike;
  auth?: AuthProvider;
  /** Injected in tests so backoff does not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Extra attempts after the first for 5xx/network failures (default 2). */
  retries?: number;
  timeoutMs?: number;
}

export class NotSignedInError extends Error {
  constructor(endpoint = endpointUrl()) {
    super(`Not signed in to ${endpoint}. Run \`metermark login\` or set METERMARK_API_KEY.`);
  }
}

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ApiErrorCode | null,
    message: string,
    public readonly quota: Quota | null = null,
  ) { super(message); }
  /** 5xx is worth another attempt; everything 4xx is the caller's to handle. */
  get retryable(): boolean { return this.status >= 500; }
}

export class QuotaExceededError extends ApiRequestError {
  constructor(public readonly endpoint: string, quota: Quota, message = "quota exceeded") {
    super(402, "quota_exceeded", message, quota);
  }
  declare readonly quota: Quota;
}

const fmtDate = (iso: string) => { const t = Date.parse(iso); return Number.isNaN(t) ? iso : new Date(t).toISOString().slice(0, 10); };

export function fmtQuota(q: Quota): string {
  return `${q.used} / ${q.limit ?? "unlimited"} sessions this month · resets ${fmtDate(q.resets_at)}`;
}

/**
 * The line the CLI prints when the server says 402: where the month stands and when it resets.
 * Imported sessions stay in the ledger unlabeled and still sync; only labeling waits.
 */
export function quotaMessage(e: QuotaExceededError): string {
  const q = e.quota;
  const cap = q.limit == null ? `${q.used} sessions` : `${q.used} of ${q.limit} sessions`;
  return `The server's monthly limit is reached: ${cap} classified, resets ${fmtDate(q.resets_at)}. Classification pauses until then; the rest still syncs unlabeled. Whoever runs the server can raise CLASSIFY_MONTHLY_LIMIT.`;
}

/** Turn a non-2xx response into an error. Reads the body once, safely; never echoes a request. */
export async function errorFromResponse(res: Response, endpoint: string): Promise<ApiRequestError> {
  let body: Partial<ApiError> = {};
  try { body = (await res.json()) as Partial<ApiError>; } catch { /* not JSON — fine */ }
  const code = (body.error ?? null) as ApiErrorCode | null;
  const detail = typeof body.message === "string" && body.message ? body.message.slice(0, 200) : res.statusText || "request failed";
  if (res.status === 402 && body.quota) return new QuotaExceededError(endpoint, body.quota, detail);
  if (res.status === 401) return new ApiRequestError(401, code ?? "unauthenticated", `Not authorized by ${endpoint} (${detail}). Run \`metermark login\` or check METERMARK_API_KEY.`);
  if (res.status === 503 && code === "classify_paused") return new ApiRequestError(503, code, `Classification is paused at ${endpoint} (${detail}). Sessions still sync unlabeled; retry later.`, body.quota ?? null);
  return new ApiRequestError(res.status, code, `${endpoint} responded ${res.status}${code ? ` ${code}` : ""}: ${detail}`, body.quota ?? null);
}

/** Network-level failures (refused, reset, DNS, timeout) — anything that is not a shaped API error. */
export function isRetryable(e: unknown): boolean {
  if (e instanceof ApiRequestError) return e.retryable;
  if (e instanceof NotSignedInError || e instanceof LoginError) return false; // the account is the problem, not the network
  if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) return true;
  return e instanceof Error; // fetch's TypeError / ECONNREFUSED / socket errors
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run `fn`, retrying on retryable errors up to `retries` more times with 500 ms · 2^n backoff. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: { retries?: number; sleep?: (ms: number) => Promise<void>; baseMs?: number } = {}): Promise<T> {
  const retries = o.retries ?? 2;
  const sleep = o.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt += 1) {
    try { return await fn(attempt); }
    catch (e) {
      if (attempt >= retries || !isRetryable(e)) throw e;
      await sleep((o.baseMs ?? 500) * 2 ** attempt);
    }
  }
}

/**
 * Authenticated fetch against the endpoint. Adds the bearer and JSON headers.
 * Returns the Response; status handling is the caller's.
 */
export async function apiFetch(path: string, init: RequestInit = {}, o: ApiClientOptions = {}): Promise<Response> {
  const endpoint = o.endpoint ?? endpointUrl();
  const f = o.fetch ?? fetch;
  const bearer = (o.auth ?? getAuthHeader)(endpoint);
  if (!bearer) throw new NotSignedInError(endpoint);
  const headers = new Headers(init.headers);
  headers.set("authorization", bearer);
  headers.set("accept", "application/json");
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const signal = init.signal ?? (o.timeoutMs ? AbortSignal.timeout(o.timeoutMs) : undefined);
  return f(`${endpoint}${path.startsWith("/") ? path : "/" + path}`, { ...init, headers, signal });
}

/** `apiFetch` + parse: 2xx → JSON body; anything else → `ApiRequestError` (or `QuotaExceededError`). */
export async function apiJson<T>(path: string, init: RequestInit = {}, o: ApiClientOptions = {}): Promise<T> {
  const endpoint = o.endpoint ?? endpointUrl();
  const res = await apiFetch(path, init, o);
  if (!res.ok) throw await errorFromResponse(res, endpoint);
  return (await res.json()) as T;
}

/** `GET /api/v1/me` — who the bearer is, which org, and this month's quota. */
export async function me(o: ApiClientOptions = {}): Promise<MeResponse> {
  return apiJson<MeResponse>("/api/v1/me", { method: "GET" }, o);
}
