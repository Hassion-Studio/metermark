/**
 * List-price table, USD per million tokens.
 * Sources (verified 2026-09-02):
 *   Anthropic — platform.claude.com/docs/en/about-claude/pricing
 *   OpenAI    — developers.openai.com/api/docs/pricing (standard tier)
 * Anthropic cache read is 0.1× base input except Fable 5.1 / Mythos 5.1 (0.025×).
 * OpenAI has no cache-write premium; cached input is 0.1× (0.25–0.5× on 4.x/o-series).
 * Subscription users are not billed per token; we still price at list so spend is
 * comparable across vendors — the record carries cost_basis: "list".
 */
export interface Price {
  input: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
  output: number;
}

const P = (input: number, output: number, cacheRead?: number): Price => ({
  input,
  cache_write_5m: input * 1.25,
  cache_write_1h: input * 2,
  cache_read: cacheRead ?? input * 0.1,
  output,
});

/** OpenAI shape: no cache-write premium, explicit cached-input price. */
const O = (input: number, cached: number, output: number): Price => ({ input, cache_write_5m: input, cache_write_1h: input, cache_read: cached, output });

export const PRICES: Record<string, Price> = {
  // OpenAI
  "gpt-5.6-sol": O(4, 0.4, 20),
  "gpt-5.6-terra": O(2, 0.2, 12),
  "gpt-5.6-luna": O(0.2, 0.02, 1.2),
  "gpt-5.5": O(5, 0.5, 30),
  "gpt-5.4": O(2.5, 0.25, 15),
  "gpt-5.4-mini": O(0.75, 0.075, 4.5),
  "gpt-5.4-nano": O(0.2, 0.02, 1.25),
  "gpt-5.3-codex": O(1.75, 0.175, 14),
  "gpt-5.2": O(1.75, 0.175, 14),
  "gpt-5.1": O(1.25, 0.125, 10),
  "gpt-5": O(1.25, 0.125, 10),
  "gpt-5-codex": O(1.25, 0.125, 10),
  "gpt-5-mini": O(0.25, 0.025, 2),
  "gpt-5-nano": O(0.05, 0.005, 0.4),
  "gpt-4.1": O(2, 0.5, 8),
  "gpt-4o": O(2.5, 1.25, 10),
  "gpt-4o-mini": O(0.15, 0.075, 0.6),
  "o3": O(2, 0.5, 8),
  "o4-mini": O(1.1, 0.275, 4.4),
  // Anthropic
  "claude-fable-5-1": P(10, 50, 0.25),
  "claude-mythos-5-1": P(10, 50, 0.25),
  "claude-fable-5": P(10, 50),
  "claude-mythos-5": P(10, 50),
  "claude-opus-5": P(5, 25),
  "claude-opus-4-8": P(5, 25),
  "claude-opus-4-7": P(5, 25),
  "claude-opus-4-6": P(5, 25),
  "claude-opus-4-5": P(5, 25),
  "claude-opus-4-1": P(15, 75),
  "claude-opus-4": P(15, 75),
  "claude-sonnet-5": P(2, 10),
  "claude-sonnet-4-6": P(3, 15),
  "claude-sonnet-4-5": P(3, 15),
  "claude-sonnet-4": P(3, 15),
  "claude-haiku-4-5": P(1, 5),
  "claude-haiku-3-5": P(0.8, 4),
};

const FAST_MODE: Record<string, Price> = {
  "claude-opus-5": P(10, 50),
  "claude-opus-4-8": P(10, 50),
};

/** Cursor's model picker names → vendor model ids. Cursor-native models (composer-*, default, auto) stay unpriced. */
const CURSOR_ALIASES: Record<string, string> = {
  "claude-4.6-opus-high-thinking": "claude-opus-4-6", "claude-4.6-opus": "claude-opus-4-6", "claude-4.6-sonnet": "claude-sonnet-4-6",
  "claude-4.5-opus-high-thinking": "claude-opus-4-5", "claude-4.5-opus": "claude-opus-4-5", "claude-4.5-sonnet": "claude-sonnet-4-5",
  "claude-4.5-haiku": "claude-haiku-4-5", "claude-4-sonnet": "claude-sonnet-4", "claude-4-opus": "claude-opus-4",
  "gpt-5-high": "gpt-5", "gpt-5-codex": "gpt-5-codex", "gpt-5.1-high": "gpt-5.1",
};

/** Normalize dated / provider-prefixed ids to the pricing key. */
export function canonicalModel(model: string | null | undefined): string | null {
  if (!model) return null;
  let m = model.toLowerCase();
  if (m === "<synthetic>" || m === "default" || m === "auto") return m === "<synthetic>" ? null : m;
  if (CURSOR_ALIASES[m]) return CURSOR_ALIASES[m];
  m = m.replace(/-(high|medium|low|max)(-thinking)?$/, "").replace(/-thinking$/, "");
  m = m.replace(/^(anthropic\.|us\.|eu\.|apac\.|global\.)/, ""); // bedrock prefixes
  m = m.replace(/@\d{8}$/, ""); // vertex snapshot suffix
  m = m.replace(/-\d{8}$/, ""); // dated snapshot suffix
  m = m.replace(/-v\d+:\d+$/, ""); // bedrock version suffix
  m = m.replace(/\[1m\]$/, "");
  return m;
}

export interface TokenCounts {
  input: number;
  output: number;
  cache_write_5m: number;
  cache_write_1h: number;
  cache_read: number;
}

export function costUSD(model: string | null, t: TokenCounts, speed?: string | null): number {
  const key = canonicalModel(model);
  if (!key) return 0;
  const price = (speed === "fast" && FAST_MODE[key]) || PRICES[key];
  if (!price) return 0;
  return (
    (t.input * price.input +
      t.output * price.output +
      t.cache_write_5m * price.cache_write_5m +
      t.cache_write_1h * price.cache_write_1h +
      t.cache_read * price.cache_read) /
    1_000_000
  );
}

export function knownModel(model: string | null): boolean {
  const key = canonicalModel(model);
  return !!key && !!PRICES[key];
}

export function vendorOf(model: string | null): string | null {
  const key = canonicalModel(model);
  if (!key) return null;
  if (key.startsWith("claude")) return "anthropic";
  if (/^(gpt|o\d|chatgpt|codex)/.test(key)) return "openai";
  if (key.startsWith("gemini")) return "google";
  if (key.startsWith("composer") || key === "default" || key === "auto") return "cursor";
  return null;
}
