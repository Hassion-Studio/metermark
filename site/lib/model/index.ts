/**
 * Backend selection from the environment.
 *
 *   MODEL_BACKEND            openrouter | anthropic | openai | mock — default `openrouter` in production, `mock` otherwise
 *   MODEL_NAME               OpenRouter `vendor/model` id, Anthropic model id, or a vLLM model/adapter name
 *   MODEL_BASE_URL/API_KEY   openai (required) and openrouter (optional override); OPENROUTER_API_KEY for openrouter;
 *                            ANTHROPIC_API_KEY for anthropic
 *   MODEL_SHADOW_*           optional second backend; results go to eval_runs only
 *
 * Instances are memoised per distinct env tuple so a warm Fluid instance reuses one SDK client
 * (and its connection pool) across requests, while tests that flip env vars get a fresh backend.
 */
import { anthropicBackend } from "./anthropic";
import { mockBackend } from "./mock";
import { openaiBackend } from "./openai";
import { openrouterBackend } from "./openrouter";
import { ModelError, type ModelBackend } from "./types";

export type BackendName = "openrouter" | "anthropic" | "openai" | "mock";

type Env = Record<string, string | undefined>;

function parseName(v: string | undefined, fallback: BackendName): BackendName {
  const t = v?.trim().toLowerCase();
  if (!t) return fallback;
  if (t === "openrouter" || t === "anthropic" || t === "openai" || t === "mock") return t;
  throw new ModelError(t.slice(0, 32), "config");
}

export function backendNameFromEnv(env: Env = process.env): BackendName {
  return parseName(env.MODEL_BACKEND, env.NODE_ENV === "production" || env.VERCEL ? "openrouter" : "mock");
}

function build(kind: BackendName, cfg: { model?: string; apiKey?: string; baseUrl?: string }, env: Env): ModelBackend {
  switch (kind) {
    case "openrouter": return openrouterBackend({ model: cfg.model, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl }, env);
    case "anthropic": return anthropicBackend({ model: cfg.model, apiKey: cfg.apiKey });
    case "openai": return openaiBackend({ model: cfg.model, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
    case "mock": return mockBackend({ model: cfg.model });
  }
}

/** The secret each backend reads: Anthropic's own key, OpenRouter's own key (falling back to the generic one), else the generic one. */
function keyFor(kind: BackendName, env: Env, generic: string | undefined): string | undefined {
  if (kind === "anthropic") return env.ANTHROPIC_API_KEY || undefined;
  if (kind === "openrouter") return env.OPENROUTER_API_KEY || generic || undefined;
  return generic || undefined;
}

let primaryCache: { key: string; backend: ModelBackend } | null = null;
let shadowCache: { key: string; backend: ModelBackend | null } | null = null;

export function backendFromEnv(env: Env = process.env): ModelBackend {
  const kind = backendNameFromEnv(env);
  const cfg = {
    model: env.MODEL_NAME || undefined,
    apiKey: keyFor(kind, env, env.MODEL_API_KEY),
    baseUrl: env.MODEL_BASE_URL || undefined,
  };
  const key = JSON.stringify([kind, cfg.model, cfg.apiKey, cfg.baseUrl, env.MODEL_PROMPT_CACHE, env.OPENROUTER_REQUIRE_PARAMETERS]);
  if (primaryCache?.key !== key) primaryCache = { key, backend: build(kind, cfg, env) };
  return primaryCache.backend;
}

/** Null unless MODEL_SHADOW_BACKEND is set. Shadow URL/key fall back to the primary's so "same vLLM, different adapter" needs only two vars. */
export function shadowFromEnv(env: Env = process.env): ModelBackend | null {
  const raw = env.MODEL_SHADOW_BACKEND?.trim();
  if (!raw) return null;
  const kind = parseName(raw, "mock");
  const cfg = {
    model: env.MODEL_SHADOW_NAME || undefined,
    apiKey: keyFor(kind, env, env.MODEL_SHADOW_API_KEY || env.MODEL_API_KEY),
    baseUrl: (env.MODEL_SHADOW_BASE_URL || env.MODEL_BASE_URL) || undefined,
  };
  const key = JSON.stringify([kind, cfg.model, cfg.apiKey, cfg.baseUrl, env.MODEL_PROMPT_CACHE, env.OPENROUTER_REQUIRE_PARAMETERS]);
  if (shadowCache?.key !== key) shadowCache = { key, backend: build(kind, cfg, env) };
  return shadowCache.backend;
}

/** Tests only: forget memoised instances. */
export function resetBackendCache(): void {
  primaryCache = null;
  shadowCache = null;
}

export { anthropicBackend, mockBackend, openaiBackend };
export { openrouterBackend, OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_MODEL } from "./openrouter";
export { shadow } from "./shadow";
export type { ShadowEvent, ShadowedBackend } from "./shadow";
export { ModelError } from "./types";
export type { ModelBackend, ModelCall, ModelResult } from "./types";
