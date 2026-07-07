/**
 * USD pricing per 1M tokens. Cache write = 1.25x input. Cache read = 0.10x input.
 * Update here when models change or Anthropic adjusts list prices.
 */
export const ANTHROPIC_PRICING: Record<string, { input: number; cacheWrite: number; cacheRead: number; output: number }> = {
  "claude-opus-4-8": { input: 15.0, cacheWrite: 18.75, cacheRead: 1.5, output: 75.0 },
  "claude-opus-4-7": { input: 15.0, cacheWrite: 18.75, cacheRead: 1.5, output: 75.0 },
  "claude-sonnet-5": { input: 3.0, cacheWrite: 3.75, cacheRead: 0.3, output: 15.0 },
  "claude-haiku-4-5-20251001": { input: 1.0, cacheWrite: 1.25, cacheRead: 0.1, output: 5.0 },
};

/** OpenAI Whisper-1: USD per minute. */
export const WHISPER_USD_PER_MINUTE = 0.006;

export type AnthropicUsage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
};

export function computeAnthropicCost(model: string, usage: AnthropicUsage): number {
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

export function computeWhisperCost(audioSeconds: number): number {
  if (!isFinite(audioSeconds) || audioSeconds <= 0) return 0;
  return (audioSeconds / 60) * WHISPER_USD_PER_MINUTE;
}
