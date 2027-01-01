/**
 * OpenAI-compatible backend: vLLM, Ollama, LM Studio, or anything else that speaks the chat completions API.
 *
 * Plain `fetch` to `${MODEL_BASE_URL}/chat/completions`. vLLM speaks this natively: guided JSON via
 * `response_format.json_schema` (xgrammar), and with `--enable-lora` the `model` field names an
 * adapter, so a per-tenant adapter is just a different MODEL_NAME. No SDK, no client state.
 *
 * Error bodies are never read into an error: a 4xx validation message from a provider can echo the
 * request, and the request contains prompt text. We keep the status code only.
 */
import { asCount, parseModelJson } from "./json";
import { ModelError, type FetchLike, type ModelBackend, type ModelCall, type ModelResult } from "./types";

export interface OpenAIBackendOptions {
  /** e.g. https://gpu.example/v1 — defaults to MODEL_BASE_URL at call time. */
  baseUrl?: string;
  /** Bearer token; defaults to MODEL_API_KEY. Omitted from the request when neither is set (vLLM often runs keyless behind a VPN). */
  apiKey?: string;
  /** Model or adapter name; defaults to MODEL_NAME. */
  model?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Backend name as it appears in classify_events.backend. Default "openai". */
  name?: string;
  /**
   * Send the system prompt as a text content part marked `cache_control: ephemeral` (the Anthropic
   * convention OpenRouter forwards), so the taxonomy + corrections prefix is cached across a batch.
   * Off by default: vLLM caches prefixes on its own and does not know the field.
   */
  promptCache?: boolean;
  /** Extra request headers (OpenRouter's attribution headers, for instance). */
  extraHeaders?: Record<string, string>;
  /** Extra top-level body fields (OpenRouter's `provider` and `usage` options). Never overrides the core fields. */
  extraBody?: Record<string, unknown>;
}

interface ChatCompletion {
  model?: unknown;
  choices?: { finish_reason?: unknown; message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
}

export function openaiBackend(opts: OpenAIBackendOptions = {}): ModelBackend {
  const name = opts.name ?? "openai";
  const configuredModel = opts.model || process.env.MODEL_NAME || undefined;

  return {
    name,
    model: configuredModel,
    async classify(c: ModelCall): Promise<ModelResult> {
      const base = (opts.baseUrl || process.env.MODEL_BASE_URL || "").replace(/\/+$/, "");
      const model = opts.model || process.env.MODEL_NAME;
      if (!base || !model) throw new ModelError(name, "config");
      const apiKey = opts.apiKey ?? process.env.MODEL_API_KEY;

      const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}), "content-type": "application/json", accept: "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;

      const system = opts.promptCache
        ? [{ type: "text", text: c.system, cache_control: { type: "ephemeral" } }]
        : c.system;
      const body = JSON.stringify({
        ...(opts.extraBody ?? {}),
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: c.user },
        ],
        response_format: { type: "json_schema", json_schema: { name: "classification", schema: c.schema, strict: true } },
        max_tokens: c.maxTokens,
        temperature: 0,
      });

      let res: Response;
      try {
        res = await (opts.fetch ?? fetch)(`${base}/chat/completions`, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        });
      } catch (err) {
        throw new ModelError(name, "transport", undefined, err);
      }
      if (!res.ok) {
        // Drain without reading: the body may quote the request.
        await res.body?.cancel().catch(() => {});
        throw new ModelError(name, "status", res.status);
      }

      let json: ChatCompletion;
      try { json = (await res.json()) as ChatCompletion; } catch (err) { throw new ModelError(name, "parse", undefined, err); }

      const choice = json.choices?.[0];
      if (!choice) throw new ModelError(name, "parse");
      if (choice.finish_reason === "content_filter") throw new ModelError(name, "refusal");
      const content = choice.message?.content;
      const text = typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join("")
          : "";

      return {
        raw: parseModelJson(text, name),
        model: typeof json.model === "string" && json.model ? json.model : model,
        usage: {
          input: asCount(json.usage?.prompt_tokens),
          output: asCount(json.usage?.completion_tokens),
          cache_read: asCount(json.usage?.prompt_tokens_details?.cached_tokens),
        },
      };
    },
  };
}
