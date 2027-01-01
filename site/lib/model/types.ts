/**
 * Model backends: the contract.
 *
 * The model behind the classify endpoint is a URL, a mode, and a secret. Every backend takes the
 * same call (system prompt, user prompt, JSON schema, token cap) and returns the model's raw JSON
 * plus usage. Nothing here logs, stores, or re-throws prompt text: a `ModelError` carries a fixed
 * phrase and at most an HTTP status.
 */

export interface ModelCall {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  maxTokens: number;
}

export interface ModelResult {
  raw: unknown;
  model: string;
  usage: { input: number; output: number; cache_read: number };
}

export interface ModelBackend {
  readonly name: string;
  /** The configured model identifier, when the backend knows it before the first call (used for metering and eval rows). */
  readonly model?: string;
  classify(c: ModelCall): Promise<ModelResult>;
}

/** The subset of `fetch` a backend needs — matches the SDK's `Fetch` type and is easy to inject in tests. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ModelErrorKind =
  | "config"     // missing URL / key / model name
  | "transport"  // network, timeout, abort
  | "status"     // non-2xx from the provider (status attached)
  | "refusal"    // the model declined
  | "parse";     // reply was not the JSON we asked for

/**
 * The only error backends throw. Its message is `<backend>: <kind> [status]` — never a response
 * body, never a request body. The provider's own error object is kept on `cause` for debuggers
 * who attach a breakpoint; nothing in this codebase logs `cause`.
 */
export class ModelError extends Error {
  readonly backend: string;
  readonly kind: ModelErrorKind;
  readonly status: number | undefined;

  constructor(backend: string, kind: ModelErrorKind, status?: number, cause?: unknown) {
    super(`${backend}: ${kind}${status != null ? ` ${status}` : ""}`, cause === undefined ? undefined : { cause });
    this.name = "ModelError";
    this.backend = backend;
    this.kind = kind;
    this.status = status;
  }

  /** True when a second attempt has a reasonable chance: transport failures and 408/429/5xx. */
  get retryable(): boolean {
    if (this.kind === "transport") return true;
    if (this.kind === "status") return this.status === undefined || this.status === 408 || this.status === 429 || this.status >= 500;
    return false;
  }
}
