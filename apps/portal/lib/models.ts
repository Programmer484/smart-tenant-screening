// Assistant models an owner can choose per property, with list prices in USD per 1M tokens.
// ponytail: prices as published 2026-11-17 (third-party sources agree; confirm on OpenAI's
// pricing page). Costs are stored per call, so editing these only affects future calls.
export const MODELS = {
  "gpt-6.2-sol": { label: "GPT-6.2 Sol", blurb: "Faster and cheaper. Good for most issues.", input: 2, cachedInput: 0.1, output: 10 },
  "gpt-6.2-astra": { label: "GPT-6.2 Astra", blurb: "Bigger model, about 4× the price and slower.", input: 8, cachedInput: 0.4, output: 40 },
} as const;
export type ModelId = keyof typeof MODELS;
export const DEFAULT_MODEL: ModelId = "gpt-6.2-astra";
export const isModel = (m: unknown): m is ModelId => typeof m === "string" && m in MODELS;

export type Usage = { input_tokens: number; cached_input_tokens: number; output_tokens: number };

/** Cached input tokens are billed at the cached rate; the rest of the input at the full rate. */
export function costUsd(model: ModelId, u: Usage) {
  const p = MODELS[model];
  return ((u.input_tokens - u.cached_input_tokens) * p.input + u.cached_input_tokens * p.cachedInput + u.output_tokens * p.output) / 1e6;
}

export const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
