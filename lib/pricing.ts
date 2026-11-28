/**
 * USD list pricing per 1M tokens (Anthropic API, as of 2026-11). Cache write = 1.25x input (5-minute TTL).
 * Update here when models change or Anthropic adjusts list prices.
 */
export const ANTHROPIC_PRICING: Record<string, { input: number; cacheWrite: number; cacheRead: number; output: number }> = {
  "claude-opus-5-5": { input: 4.0, cacheWrite: 5.0, cacheRead: 0.2, output: 20.0 },
  "claude-sonnet-5-5": { input: 2.0, cacheWrite: 2.5, cacheRead: 0.1, output: 10.0 },
  // ponytail: prompts over 100K tokens cost $0.50/$2.50 on Haiku 5.5; split by input size if prompts ever get that big. Cache read assumed 0.1x.
  "claude-haiku-5-5": { input: 0.1, cacheWrite: 0.125, cacheRead: 0.01, output: 0.5 },
};

/** OpenAI Whisper-1: USD per minute. */
export const WHISPER_USD_PER_MINUTE = 0.006;

export type AnthropicUsage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  /**
   * Present when refusal fallbacks are on: one entry per model that ran this call
   * (model null = the requested model). Each is billed at its own model's rate.
   */
  iterations?: (Omit<AnthropicUsage, "iterations"> & { model?: string | null })[];
};

/** One Claude call's usage tagged with the model that served it. */
export type ModelUsage = AnthropicUsage & { model: string };

export function computeAnthropicCost(model: string, usage: AnthropicUsage): number {
  if (usage.iterations?.length) {
    // ponytail: a fallback model missing from the table is priced at the requested model's rate.
    return usage.iterations.reduce((sum, it) => {
      const m = it.model && ANTHROPIC_PRICING[it.model] ? it.model : model;
      return sum + computeAnthropicCost(m, { ...it, iterations: undefined });
    }, 0);
  }
  const p = ANTHROPIC_PRICING[model];
  if (!p) return 0;
  return (
    ((usage.input_tokens ?? 0) * p.input +
      (usage.cache_creation_input_tokens ?? 0) * p.cacheWrite +
      (usage.cache_read_input_tokens ?? 0) * p.cacheRead +
      (usage.output_tokens ?? 0) * p.output) /
    1_000_000
  );
}

/** Run: npx tsx lib/pricing.ts */
function demo() {
  const assert = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };
  const u = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
  assert(computeAnthropicCost("claude-opus-5-5", u) === 24, "opus list price");
  const fallback = { ...u, iterations: [{ ...u, model: null }, { ...u, model: "claude-haiku-5-5" }] };
  assert(Math.abs(computeAnthropicCost("claude-opus-5-5", fallback) - 24.6) < 1e-9, "per-iteration pricing");
  console.log("pricing ok");
}
if (typeof process !== "undefined" && process.argv[1]?.endsWith("pricing.ts")) demo();

export function computeWhisperCost(audioSeconds: number): number {
  if (!isFinite(audioSeconds) || audioSeconds <= 0) return 0;
  return (audioSeconds / 60) * WHISPER_USD_PER_MINUTE;
}
