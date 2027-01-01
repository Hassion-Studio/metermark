/**
 * OpenRouter backend — any model behind one config change.
 *
 * OpenRouter speaks the OpenAI chat-completions protocol, so this is the `openai` backend with the
 * pieces OpenRouter needs to be a good classifier host:
 *
 * - base URL https://openrouter.ai/api/v1 and the key from OPENROUTER_API_KEY (or MODEL_API_KEY);
 * - the system prompt as a `cache_control: ephemeral` text part, which OpenRouter forwards to
 *   Anthropic/Google models so the taxonomy prefix is cached across a batch (other vendors cache
 *   automatically and ignore the mark); `MODEL_PROMPT_CACHE=0` turns it off;
 * - `provider.require_parameters` so a request is only routed to a provider that honours
 *   `response_format: json_schema` — a model that cannot produce the schema fails fast with a
 *   status instead of returning prose (`OPENROUTER_REQUIRE_PARAMETERS=0` relaxes it);
 * - `usage.include` so the reply carries normalised token counts (cache reads land in
 *   `prompt_tokens_details.cached_tokens`, which the parser already reads);
 * - OpenRouter's attribution headers.
 *
 * Model ids are OpenRouter's `vendor/model` form, e.g. `anthropic/claude-haiku-4.5`,
 * `openai/gpt-5-mini`, `google/gemini-2.5-flash`. Changing the model is changing MODEL_NAME.
 * Nothing here logs or stores prompt text; error handling is the `openai` backend's (status only).
 */
import { REPO_URL } from "@/lib/repo";
import { openaiBackend, type OpenAIBackendOptions } from "./openai";
import type { ModelBackend } from "./types";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENROUTER_DEFAULT_MODEL = "anthropic/claude-haiku-4.5";

export interface OpenRouterBackendOptions extends Pick<OpenAIBackendOptions, "model" | "apiKey" | "baseUrl" | "timeoutMs" | "fetch"> {
  /** Default: on unless MODEL_PROMPT_CACHE=0. */
  promptCache?: boolean;
  /** Default: on unless OPENROUTER_REQUIRE_PARAMETERS=0. */
  requireParameters?: boolean;
  /** Attribution headers; default the project's repository / Metermark. */
  referer?: string;
  title?: string;
}

const off = (v: string | undefined): boolean => v?.trim() === "0" || v?.trim().toLowerCase() === "false";

type Env = Record<string, string | undefined>;

export function openrouterBackend(opts: OpenRouterBackendOptions = {}, env: Env = process.env): ModelBackend {
  const promptCache = opts.promptCache ?? !off(env.MODEL_PROMPT_CACHE);
  const requireParameters = opts.requireParameters ?? !off(env.OPENROUTER_REQUIRE_PARAMETERS);
  return openaiBackend({
    name: "openrouter",
    baseUrl: opts.baseUrl || env.MODEL_BASE_URL || OPENROUTER_BASE_URL,
    apiKey: opts.apiKey ?? (env.OPENROUTER_API_KEY || env.MODEL_API_KEY || undefined),
    model: opts.model || env.MODEL_NAME || OPENROUTER_DEFAULT_MODEL,
    timeoutMs: opts.timeoutMs,
    fetch: opts.fetch,
    promptCache,
    extraHeaders: { "HTTP-Referer": opts.referer ?? REPO_URL, "X-Title": opts.title ?? "Metermark" },
    extraBody: { ...(requireParameters ? { provider: { require_parameters: true } } : {}), usage: { include: true } },
  });
}
