/**
 * Pure-function tests for normalizeExtraction (+ isValidExtraction) in
 * lib/chat-engine.ts (no network / no API key).
 * Run: npx tsx scripts/test-chat-normalize.ts
 */
import { normalizeExtraction, isValidExtraction } from "../lib/chat-engine";
import type { FieldValueKind } from "../lib/landlord-field";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ok  - ${name}`);
  } else {
    failed++;
    console.error(`  FAIL - ${name}${detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
  }
}

/** Normalize then assert the value both equals `expected` and passes validation. */
function expectValid(
  name: string,
  value: string,
  kind: FieldValueKind,
  expected: string,
  options?: string[],
) {
  const out = normalizeExtraction(value, kind, options);
  check(`${name} → "${expected}"`, out === expected, { got: out });
  check(`${name} valid`, isValidExtraction(out, kind, options), { got: out });
}

/** Normalize then assert the result is STILL rejected by validation. */
function expectInvalid(name: string, value: string, kind: FieldValueKind, options?: string[]) {
  const out = normalizeExtraction(value, kind, options);
  check(`${name} stays invalid`, !isValidExtraction(out, kind, options), { got: out });
}

// ── number: currency / commas / suffixes ──
expectValid("plain number", "3500", "number", "3500");
expectValid("currency + comma", "$3,500", "number", "3500");
expectValid("euro symbol", "€1200", "number", "1200");
expectValid("pound + comma", "£2,000", "number", "2000");
expectValid("per-month suffix", "$3,500/mo", "number", "3500");
expectValid("per month words", "3500 per month", "number", "3500");
expectValid("monthly suffix", "$2500 monthly", "number", "2500");

// ── number: k-suffix ──
expectValid("k suffix", "3k", "number", "3000");
expectValid("uppercase K", "3K", "number", "3000");
expectValid("decimal k", "3.5k", "number", "3500");
expectValid("currency + k", "$4k", "number", "4000");

// ── number: don't transform garbage ──
expectInvalid("three grand", "three grand", "number");
expectInvalid("empty-ish word", "lots", "number");

// ── boolean synonyms ──
expectValid("yes", "yes", "boolean", "true");
expectValid("yeah caps", "Yeah", "boolean", "true");
expectValid("yep", "yep", "boolean", "true");
expectValid("y", "y", "boolean", "true");
expectValid("sure", "sure", "boolean", "true");
expectValid("of course", "Of course", "boolean", "true");
expectValid("no", "no", "boolean", "false");
expectValid("nope", "NOPE", "boolean", "false");
expectValid("never", "never", "boolean", "false");
expectValid("already true", "true", "boolean", "true");
expectInvalid("maybe stays invalid", "maybe", "boolean");

// ── enum canonicalization ──
const petOpts = ["Dog", "Cat", "No Pets"];
expectValid("enum exact ci", "dog", "enum", "Dog", petOpts);
expectValid("enum punctuation/space", "no-pets", "enum", "No Pets", petOpts);
expectValid("enum spacing", "NO PETS", "enum", "No Pets", petOpts);
expectInvalid("enum unknown", "hamster", "enum", petOpts);

// ── text: trim only ──
expectValid("text trimmed", "  Jane Doe  ", "text", "Jane Doe");

// ── date: left as-is (route normalizes parseable dates separately) ──
check("date untouched", normalizeExtraction("2026-01-15", "date") === "2026-01-15");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
