/**
 * Backend unit tests — no database, no network. Provider HTTP is replaced by an injected fetch so
 * the request shape (cache_control, json_schema, bearer) is asserted, not assumed.
 */
import { describe, expect, test } from "bun:test";
import { buildSystemPrompt, buildUserPrompt, classificationSchema, DEFAULT_TAXONOMY } from "@metermark/core/classify";
import { anthropicBackend } from "@/lib/model/anthropic";
import { fnv1a, metadataFromUserPrompt, mockBackend } from "@/lib/model/mock";
import { openaiBackend } from "@/lib/model/openai";
import { OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_MODEL, openrouterBackend } from "@/lib/model/openrouter";
import { shadow } from "@/lib/model/shadow";
import { backendFromEnv, backendNameFromEnv, resetBackendCache, shadowFromEnv } from "@/lib/model";
import { ModelError, type FetchLike, type ModelBackend, type ModelCall } from "@/lib/model/types";

const schema = classificationSchema(DEFAULT_TAXONOMY);
const system = buildSystemPrompt(DEFAULT_TAXONOMY);
const LABELS = new Set(DEFAULT_TAXONOMY.intents.map((i) => i.label));

function call(prompts: string[], overrides: Partial<Parameters<typeof buildUserPrompt>[0]> = {}): ModelCall {
  const record = {
    session_id: "s", repo: "metermark", project: "Metermark", cwd: "/w/metermark", git_branch: "main",
    duration_s: 900, human_turns: prompts.length, assistant_turns: prompts.length, tools: { Edit: 3 },
    files_edited: 2, lines_added: 10, lines_removed: 2, commits: 0, languages: { ts: 2 }, ...overrides,
  };
  return { system, user: buildUserPrompt(record, prompts), schema, maxTokens: 512 };
}

const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

describe("mock backend", () => {
  test("reads only the metadata block; prompt text never influences or appears in the output", async () => {
    const m = mockBackend();
    const a = await m.classify(call(["MM_CANARY_abc please fix the thing", "again MM_CANARY_abc"]));
    const b = await m.classify(call(["completely different prompt", "and another"]));
    expect(JSON.stringify(a.raw)).not.toContain("MM_CANARY");
    expect(a.raw).toEqual(b.raw); // same metadata → same labels regardless of prompts
    expect(a.model).toBe("mock");
  });

  test("labels come from the schema's intent enum; label built from project + file type", async () => {
    const r = (await mockBackend().classify(call(["x"]))).raw as Record<string, unknown>;
    expect(LABELS.has(r.intent as string)).toBe(true);
    expect(r.label).toMatch(/^[A-Z][a-z ]+ Metermark typescript changes$/);
    expect(r.topics).toEqual(["typescript"]);
    expect(r.work_relatedness).toBe("work");
    expect(Object.keys(r.practice as object).sort()).toEqual(["iterated_blind", "scoped_small", "specified_upfront", "used_tests", "verified_result"]);
  });

  test("unknown repo and project → unattributed, generic subject", async () => {
    const r = (await mockBackend().classify(call(["x"], { repo: null, project: null, languages: {} }))).raw as Record<string, unknown>;
    expect(r.work_relatedness).toBe("unattributed");
    expect(r.label).toMatch(/ session changes$/);
    expect(r.topics).toEqual(["general"]);
  });

  test("metadata parser stops at the first blank line", () => {
    const meta = metadataFromUserPrompt(call(["repo: sneaky", "project: sneaky"]).user);
    expect(meta.repo).toBe("metermark");
    expect(Object.keys(meta)).toEqual(["repo", "project", "working directory", "branch", "duration", "tools used", "files edited", "file types edited"]);
    expect(fnv1a("a")).not.toBe(fnv1a("b"));
  });
});

describe("openai-compatible backend", () => {
  test("posts the vLLM shape and parses choices[0].message.content", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl: FetchLike =async (url, init) => {
      seen = { url: String(url), init: init! };
      return okJson({
        model: "metermark-lora-v3",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ intent: "fix-bug", label: "Fix it" }) } }],
        usage: { prompt_tokens: 321, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 300 } },
      });
    };
    const b = openaiBackend({ baseUrl: "https://gpu.example/v1/", apiKey: "sk-test", model: "metermark-base", fetch: fetchImpl });
    const r = await b.classify(call(["x"]));

    expect(seen!.url).toBe("https://gpu.example/v1/chat/completions");
    const headers = seen!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-test");
    const body = JSON.parse(seen!.init.body as string);
    expect(body.model).toBe("metermark-base");
    expect(body.response_format).toEqual({ type: "json_schema", json_schema: { name: "classification", schema, strict: true } });
    expect(body.messages.map((m: { role: string }) => m.role)).toEqual(["system", "user"]);
    expect(body.max_tokens).toBe(512);

    expect(r.raw).toEqual({ intent: "fix-bug", label: "Fix it" });
    expect(r.model).toBe("metermark-lora-v3");
    expect(r.usage).toEqual({ input: 321, output: 45, cache_read: 300 });
  });

  test("no bearer header when there is no key; fenced JSON is tolerated", async () => {
    const fetchImpl: FetchLike =async (_url, init) => {
      expect((init!.headers as Record<string, string>).authorization).toBeUndefined();
      return okJson({ choices: [{ message: { content: "```json\n{\"intent\":\"other\"}\n```" } }], usage: {} });
    };
    const r = await openaiBackend({ baseUrl: "http://vllm:8000/v1", model: "m", apiKey: "", fetch: fetchImpl }).classify(call(["x"]));
    expect(r.raw).toEqual({ intent: "other" });
    expect(r.model).toBe("m");
    expect(r.usage).toEqual({ input: 0, output: 0, cache_read: 0 });
  });

  test("errors carry the status only — never the provider's body", async () => {
    const fetchImpl: FetchLike =async () => new Response("bad request: your prompt said MM_CANARY_zzz", { status: 400 });
    const err = await openaiBackend({ baseUrl: "http://x/v1", model: "m", fetch: fetchImpl }).classify(call(["x"])).catch((e) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(err.kind).toBe("status");
    expect(err.status).toBe(400);
    expect(err.message).toBe("openai: status 400");
    expect(err.retryable).toBe(false);

    const net = await openaiBackend({ baseUrl: "http://x/v1", model: "m", fetch: async () => { throw new TypeError("ECONNREFUSED"); } }).classify(call(["x"])).catch((e) => e);
    expect(net.kind).toBe("transport");
    expect(net.retryable).toBe(true);

    const cfg = await openaiBackend({ baseUrl: "", model: "", fetch: fetchImpl }).classify(call(["x"])).catch((e) => e);
    expect(cfg.kind).toBe("config");
  });
});

describe("openrouter backend", () => {
  test("OpenRouter shape: default base, key from OPENROUTER_API_KEY, cached system part, provider + usage options, attribution headers", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const fetchImpl: FetchLike = async (url, init) => {
      seen = { url: String(url), init: init! };
      return okJson({
        model: "anthropic/claude-haiku-4.5",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ intent: "research", label: "Read docs" }) } }],
        usage: { prompt_tokens: 900, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 850 }, cost: 0.0004 },
      });
    };
    const b = openrouterBackend({ fetch: fetchImpl }, { OPENROUTER_API_KEY: "sk-or-test" });
    expect(b.name).toBe("openrouter");
    expect(b.model).toBe(OPENROUTER_DEFAULT_MODEL);
    const r = await b.classify(call(["x"]));

    expect(seen!.url).toBe(`${OPENROUTER_BASE_URL}/chat/completions`);
    const headers = seen!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sk-or-test");
    expect(headers["HTTP-Referer"]).toBe("https://github.com/Hassion-Studio/metermark");
    expect(headers["X-Title"]).toBe("Metermark");
    const body = JSON.parse(seen!.init.body as string);
    expect(body.model).toBe(OPENROUTER_DEFAULT_MODEL);
    expect(body.messages[0]).toEqual({ role: "system", content: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] });
    expect(typeof body.messages[1].content).toBe("string");
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.usage).toEqual({ include: true });
    expect(body.response_format.type).toBe("json_schema");
    expect(body.temperature).toBe(0);

    expect(r.raw).toEqual({ intent: "research", label: "Read docs" });
    expect(r.model).toBe("anthropic/claude-haiku-4.5");
    expect(r.usage).toEqual({ input: 900, output: 40, cache_read: 850 });
  });

  test("MODEL_NAME / MODEL_BASE_URL / MODEL_API_KEY override; cache and require_parameters can be switched off", async () => {
    let body: any = null;
    let url = "";
    const fetchImpl: FetchLike = async (u, init) => { url = String(u); body = JSON.parse(init!.body as string); return okJson({ choices: [{ message: { content: "{\"intent\":\"other\"}" } }], usage: {} }); };
    const env = { MODEL_NAME: "openai/gpt-5-mini", MODEL_BASE_URL: "https://proxy.example/v1", MODEL_API_KEY: "generic", MODEL_PROMPT_CACHE: "0", OPENROUTER_REQUIRE_PARAMETERS: "false" };
    const b = openrouterBackend({ fetch: fetchImpl }, env);
    await b.classify(call(["x"]));
    expect(url).toBe("https://proxy.example/v1/chat/completions");
    expect(body.model).toBe("openai/gpt-5-mini");
    expect(body.messages[0].content).toBe(system);
    expect(body.provider).toBeUndefined();
    expect(body.usage).toEqual({ include: true });
  });

  test("a provider error is a status-only ModelError named openrouter", async () => {
    const fetchImpl: FetchLike = async () => new Response("no provider supports json_schema for prompt MM_CANARY_qq", { status: 404 });
    const err = await openrouterBackend({ fetch: fetchImpl }, { OPENROUTER_API_KEY: "k" }).classify(call(["x"])).catch((e) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(err.message).toBe("openrouter: status 404");
  });
});

describe("anthropic backend", () => {
  test("system as a cached content block, json_schema output, usage incl. cache_read", async () => {
    let body: Record<string, unknown> | null = null;
    const fetchImpl: FetchLike =async (_url, init) => {
      body = JSON.parse(init!.body as string);
      return okJson({
        id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-4-5",
        content: [{ type: "text", text: JSON.stringify({ intent: "refactor" }) }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 40, output_tokens: 12, cache_read_input_tokens: 700, cache_creation_input_tokens: 0 },
      });
    };
    const b = anthropicBackend({ apiKey: "test-key", model: "claude-haiku-4-5", fetch: fetchImpl });
    const r = await b.classify(call(["x"]));

    expect(body!.model).toBe("claude-haiku-4-5");
    expect(body!.max_tokens).toBe(512);
    expect(body!.system).toEqual([{ type: "text", text: system, cache_control: { type: "ephemeral" } }]);
    expect(body!.output_config).toEqual({ format: { type: "json_schema", schema } });
    expect(r.raw).toEqual({ intent: "refactor" });
    expect(r.model).toBe("claude-haiku-4-5");
    expect(r.usage).toEqual({ input: 40, output: 12, cache_read: 700 });
  });

  test("a refusal and a 5xx surface as ModelError with no body", async () => {
    const refusing = anthropicBackend({
      apiKey: "k", fetch: async () => okJson({ id: "m", type: "message", role: "assistant", model: "claude-haiku-4-5", content: [], stop_reason: "refusal", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } }),
    });
    const e1 = await refusing.classify(call(["x"])).catch((e) => e);
    expect(e1).toBeInstanceOf(ModelError);
    expect(e1.kind).toBe("refusal");

    let calls = 0;
    const failing = anthropicBackend({ apiKey: "k", fetch: async () => { calls++; return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "MM_CANARY_body" } }), { status: 500, headers: { "content-type": "application/json" } }); } });
    const e2 = await failing.classify(call(["x"])).catch((e) => e);
    expect(e2.kind).toBe("status");
    expect(e2.status).toBe(500);
    expect(e2.message).not.toContain("MM_CANARY");
    expect(calls).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

describe("shadow", () => {
  const primary: ModelBackend = { name: "p", model: "p-1", classify: async () => ({ raw: { intent: "fix-bug" }, model: "p-1", usage: { input: 1, output: 1, cache_read: 0 } }) };

  test("returns the primary result, reports both raws once the secondary lands", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const secondary: ModelBackend = { name: "s", model: "s-1", classify: async () => { await gate; return { raw: { intent: "refactor" }, model: "s-1", usage: { input: 1, output: 1, cache_read: 0 } }; } };
    const events: unknown[] = [];
    const sh = shadow(primary, secondary, (ev, c) => { events.push({ ...ev, user: c.user.length }); });

    const c = call(["x"]);
    const r = await sh.classify(c);
    expect(r.raw).toEqual({ intent: "fix-bug" });
    expect(events).toHaveLength(0); // secondary has not answered; the response did not wait
    release();
    await sh.settled();
    expect(events).toEqual([{ primaryRaw: { intent: "fix-bug" }, shadowRaw: { intent: "refactor" }, primaryModel: "p-1", shadowModel: "s-1", failed: false, user: c.user.length }]);
    expect(sh.name).toBe("p");
  });

  test("a failing secondary is reported, never thrown", async () => {
    const secondary: ModelBackend = { name: "s", model: "s-1", classify: async () => { throw new ModelError("s", "status", 503); } };
    const events: unknown[] = [];
    const sh = shadow(primary, secondary, (ev) => { events.push(ev); });
    await sh.classify(call(["x"]));
    await sh.settled();
    expect(events).toEqual([{ primaryRaw: { intent: "fix-bug" }, shadowRaw: null, primaryModel: "p-1", shadowModel: "s-1", failed: true }]);
  });
});

describe("env selection", () => {
  test("defaults: mock locally, openrouter on Vercel; explicit wins; garbage is a config error", () => {
    expect(backendNameFromEnv({})).toBe("mock");
    expect(backendNameFromEnv({ VERCEL: "1" })).toBe("openrouter");
    expect(backendNameFromEnv({ VERCEL: "1", MODEL_BACKEND: "anthropic" })).toBe("anthropic");
    expect(backendNameFromEnv({ VERCEL: "1", MODEL_BACKEND: "openai" })).toBe("openai");
    expect(() => backendNameFromEnv({ MODEL_BACKEND: "gpt" })).toThrow(ModelError);
  });

  test("instances are memoised per env tuple; shadow is null unless configured", () => {
    resetBackendCache();
    const a = backendFromEnv({ MODEL_BACKEND: "mock", MODEL_NAME: "m1" });
    const b = backendFromEnv({ MODEL_BACKEND: "mock", MODEL_NAME: "m1" });
    const c = backendFromEnv({ MODEL_BACKEND: "mock", MODEL_NAME: "m2" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(c.model).toBe("m2");
    expect(shadowFromEnv({})).toBeNull();
    const s = shadowFromEnv({ MODEL_SHADOW_BACKEND: "openai", MODEL_SHADOW_NAME: "adapter-1", MODEL_BASE_URL: "http://vllm/v1" });
    expect(s?.name).toBe("openai");
    expect(s?.model).toBe("adapter-1");
    const anth = backendFromEnv({ MODEL_BACKEND: "anthropic" });
    expect(anth.name).toBe("anthropic"); // constructing never needs a key
    const or = backendFromEnv({ MODEL_BACKEND: "openrouter", MODEL_NAME: "google/gemini-2.5-flash" });
    expect(or.name).toBe("openrouter");
    expect(or.model).toBe("google/gemini-2.5-flash");
    // a shadow on OpenRouter is how two models get compared on the same batch (eval_runs)
    const sh = shadowFromEnv({ MODEL_SHADOW_BACKEND: "openrouter", MODEL_SHADOW_NAME: "openai/gpt-5-mini" });
    expect(sh?.name).toBe("openrouter");
    expect(sh?.model).toBe("openai/gpt-5-mini");
    resetBackendCache();
  });
});
