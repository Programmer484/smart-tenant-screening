// Cost math check. Run: node --experimental-strip-types tests/costs.ts
import assert from "node:assert/strict";
import { costUsd } from "../lib/models.ts";

// 1M input (half cached) + 1M output on Sol: 0.5M*$2 + 0.5M*$0.10 + 1M*$10 = $11.05
assert.equal(costUsd("gpt-6.2-sol", { input_tokens: 1e6, cached_input_tokens: 5e5, output_tokens: 1e6 }).toFixed(4), "11.0500");
// Astra is 4x Sol at every rate.
assert.equal(costUsd("gpt-6.2-astra", { input_tokens: 1e6, cached_input_tokens: 5e5, output_tokens: 1e6 }).toFixed(4), "44.2000");
assert.equal(costUsd("gpt-6.2-sol", { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }), 0);
console.log("cost math ok");
