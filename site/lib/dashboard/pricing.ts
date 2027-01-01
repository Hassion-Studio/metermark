/**
 * List prices, USD per million tokens — the subset of `src/pricing.ts` the dashboard needs
 * (cache economics, model tiers). Mirror by hand; the site cannot import the CLI.
 */
export interface Price { input: number; cache_write_5m: number; cache_write_1h: number; cache_read: number; output: number }

const P = (input: number, output: number, cacheRead?: number): Price => ({ input, cache_write_5m: input * 1.25, cache_write_1h: input * 2, cache_read: cacheRead ?? input * 0.1, output });
const O = (input: number, cached: number, output: number): Price => ({ input, cache_write_5m: input, cache_write_1h: input, cache_read: cached, output });

/** GPT-6 shape: cache writes cost 1.25× input for 30 minutes and 2.5× for 12 hours. */
const G = (input: number, output: number, cached: number): Price => ({ ...P(input, output, cached), cache_write_1h: input * 2.5 });

export const PRICES: Record<string, Price> = {
  "gpt-6.3-astra": G(8, 40, 0.4),
  "gpt-6.2-astra": G(8, 40, 0.4),
  "gpt-6-astra": G(10, 50, 1),
  "gpt-6.2-sol": G(2, 10, 0.1),
  "gpt-6.1-sol": G(2, 10, 0.1),
  "gpt-6-sol": G(2, 10, 0.2),
  "gpt-6.1-terra": G(1, 5, 0.05),
  "gpt-6-luna": G(0.1, 0.5, 0.01),
  "claude-fable-5-2": P(8, 40, 0.2),
  "claude-mythos-5-2": P(8, 40, 0.2),
  "claude-opus-5-6": P(4, 20, 0.2),
  "claude-opus-5-5": P(4, 20, 0.2),
  "claude-sonnet-5-6": P(2, 10, 0.1),
  "claude-sonnet-5-5": P(2, 10, 0.1),
  "claude-haiku-5-5": P(0.1, 0.5, 0.01),
  "gpt-5.6-sol": O(4, 0.4, 20),
  "gpt-5.6-terra": O(2, 0.2, 12),
  "gpt-5.6-luna": O(0.2, 0.02, 1.2),
  "gpt-5.5": O(5, 0.5, 30),
  "gpt-5.4": O(2.5, 0.25, 15),
  "gpt-5.4-mini": O(0.75, 0.075, 4.5),
  "gpt-5.3-codex": O(1.75, 0.175, 14),
  "claude-fable-5-1": P(10, 50, 0.25),
  "claude-fable-5": P(10, 50),
  "claude-opus-5": P(5, 25),
  "claude-opus-4-8": P(5, 25),
  "claude-opus-4-6": P(5, 25),
  "claude-sonnet-5": P(2, 10),
  "claude-sonnet-4-6": P(3, 15),
  "claude-haiku-4-5": P(1, 5),
};

export interface TokenCounts { input: number; output: number; cache_write_5m: number; cache_write_1h: number; cache_read: number }

export function costUSD(model: string | null, t: TokenCounts): number {
  const price = model ? PRICES[model] : undefined;
  if (!price) return 0;
  return (t.input * price.input + t.output * price.output + t.cache_write_5m * price.cache_write_5m + t.cache_write_1h * price.cache_write_1h + t.cache_read * price.cache_read) / 1_000_000;
}

export type ModelTier = "frontier" | "mid" | "small" | "unpriced";

/** Tier is derived from the list input price, so a new model lands in the right bucket the day it is priced. */
export function tierOf(model: string | null): ModelTier {
  const p = model ? PRICES[model] : undefined;
  if (!p) return "unpriced";
  if (p.input >= 4) return "frontier";
  if (p.input >= 1.5) return "mid";
  return "small";
}

export const TIER_NAME: Record<ModelTier, string> = { frontier: "Frontier", mid: "Mid", small: "Small", unpriced: "Unpriced" };

export function vendorOf(model: string | null): string | null {
  if (!model) return null;
  if (model.startsWith("claude")) return "anthropic";
  if (/^(gpt|o\d|codex)/.test(model)) return "openai";
  if (model.startsWith("gemini")) return "google";
  if (model.startsWith("composer") || model === "default" || model === "auto") return "cursor";
  return null;
}

export function shortModel(m: string | null | undefined): string {
  if (!m) return "—";
  return m.replace(/^claude-/, "").replace(/-(\d)-(\d)$/, "-$1.$2").replace(/-5$/, "-5");
}
