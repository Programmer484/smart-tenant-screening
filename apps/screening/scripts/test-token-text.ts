// Run: npx tsx scripts/test-token-text.ts
import assert from "node:assert/strict";
import { toDisplay, toStored } from "../lib/token-text";
import type { LandlordField } from "../lib/landlord-field";
import type { PropertyVariable } from "../lib/property";

const fields = [
  { id: "monthly_income", label: "Monthly income", value_kind: "number" },
  { id: "occupants", label: "Occupants", value_kind: "number" },
] as LandlordField[];
const vars = [
  { id: "min_ratio", label: "Min ratio", value_kind: "number", value: "3" },
  { id: "avail", label: "Available from", value_kind: "date", value: "2026-01-01" },
] as PropertyVariable[];

const cases: [string, string, boolean][] = [
  ["monthly_income / 3 >= {{min_ratio}}", "[Monthly income] / 3 >= {Min ratio}", true],
  ["occupants + 1", "[Occupants] + 1", true],
  ["Move in by {{avail + 15}}?", "Move in by {Available from + 15}?", false],
  ["Do you have occupants?", "Do you have occupants?", false], // question text: field ids are just words
  ["{{min_ratio}}", "{Min ratio}", true],
];
for (const [stored, display, withFields] of cases) {
  assert.equal(toDisplay(stored, fields, vars, withFields), display, `toDisplay(${stored})`);
  const back = toStored(display, fields, vars);
  assert.deepEqual(back.problems, [], `problems for ${display}`);
  assert.equal(back.stored.replace(/\s+/g, " "), stored.replace(/\s+/g, " "), `round-trip ${stored}`);
}

// Case-insensitive label match and id fallback
assert.equal(toStored("[monthly INCOME] * 2", fields, vars).stored, "monthly_income * 2");
assert.equal(toStored("[occupants]", fields, vars).stored, "occupants");

// Unknown names are kept verbatim and reported
const bad = toStored("[Nope] > {Ghost}", fields, vars);
assert.equal(bad.stored, "[Nope] > {Ghost}");
assert.deepEqual(bad.problems.map((p) => p.kind), ["field", "variable"]);

console.log("token-text: all checks passed");
