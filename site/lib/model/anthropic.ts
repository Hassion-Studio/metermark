/**
 * Anthropic backend (day one: Haiku, pinned by MODEL_NAME).
 *
 * - The system prompt (taxonomy + company context + correction examples — identical for every
 *   session in a tenant's batch) is sent as one text block with `cache_control: ephemeral`, so the
 *   second and later calls of a batch read it from the prompt cache. Verify with
 *   `classify_events.cache_read_tokens`; note the cache has a model-dependent minimum prefix
 *   length, and a short default taxonomy can fall under it.
 * - Structured output via `output_config.format = { type: "json_schema", schema }`.
 * - The client is created on first use, never at import, so a build without ANTHROPIC_API_KEY
 *   still succeeds.
 */
import Anthropic from "@anthropic-ai/sdk";
import { parseModelJson } from "./json";
import { ModelError, type FetchLike, type ModelBackend, type ModelCall, type ModelResult } from "./types";

export const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5";

export interface AnthropicBackendOptions {
  /** Model id. Defaults to MODEL_NAME, then `claude-haiku-4-5`. */
  model?: string;
  /** Defaults to the SDK's own resolution (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, `ant auth` profile). */
  apiKey?: string;
  baseURL?: string;
  /** Per-request timeout in milliseconds (the SDK's unit). Default 60 s. */
  timeoutMs?: number;
  /** Injected for tests; the SDK uses global fetch otherwise. */
  fetch?: FetchLike;
  /** Backend name as it appears in classify_events.backend. Default "anthropic". */
  name?: string;
}

export function anthropicBackend(opts: AnthropicBackendOptions = {}): ModelBackend {
  const name = opts.name ?? "anthropic";
  const model = opts.model || process.env.MODEL_NAME || DEFAULT_ANTHROPIC_MODEL;
  let client: Anthropic | null = null;

  function getClient(): Anthropic {
    if (client) return client;
    try {
      client = new Anthropic({
        apiKey: opts.apiKey,
        baseURL: opts.baseURL,
        timeout: opts.timeoutMs ?? 60_000,
        maxRetries: 2,
        fetch: opts.fetch,
      });
    } catch (err) {
      // No credentials anywhere the SDK looks.
      throw new ModelError(name, "config", undefined, err);
    }
    return client;
  }

  return {
    name,
    model,
    async classify(c: ModelCall): Promise<ModelResult> {
      const anthropic = getClient();
      let res: Anthropic.Message;
      try {
        res = await anthropic.messages.create({
          model,
          max_tokens: c.maxTokens,
          system: [{ type: "text", text: c.system, cache_control: { type: "ephemeral" } }],
          messages: [{ role: "user", content: c.user }],
          output_config: { format: { type: "json_schema", schema: c.schema } },
        });
      } catch (err) {
        if (err instanceof Anthropic.APIConnectionError) throw new ModelError(name, "transport", undefined, err);
        if (err instanceof Anthropic.APIError) throw new ModelError(name, "status", err.status, err);
        throw new ModelError(name, "transport", undefined, err);
      }
      if (res.stop_reason === "refusal") throw new ModelError(name, "refusal");
      const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      return {
        raw: parseModelJson(text, name),
        model: res.model || model,
        usage: {
          input: res.usage.input_tokens,
          output: res.usage.output_tokens,
          cache_read: res.usage.cache_read_input_tokens ?? 0,
        },
      };
    },
  };
}
