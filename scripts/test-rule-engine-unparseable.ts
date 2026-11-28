// Run: npx tsx scripts/test-rule-engine-unparseable.ts
// Unparseable answers must never make a rule match (a Reject must not fire on "ASAP").
import assert from "node:assert/strict";
import { evalBranchCondition } from "../lib/rule-engine";
import type { LandlordField } from "../lib/landlord-field";

const fields = [
  { id: "move_in", label: "Move in", value_kind: "date" },
  { id: "income", label: "Income", value_kind: "number" },
] as LandlordField[];

for (const op of ["==", "!=", ">", ">=", "<", "<="]) {
  assert.equal(evalBranchCondition({ fieldId: "move_in", operator: op, value: "2026-08-01" }, fields, { move_in: "ASAP" }), false, `date ${op}`);
  assert.equal(evalBranchCondition({ fieldId: "income", operator: op, value: "5000" }, fields, { income: "about five grand" }), false, `number ${op}`);
}
// Parseable answers still work
assert.equal(evalBranchCondition({ fieldId: "move_in", operator: ">", value: "2026-08-01" }, fields, { move_in: "2026-09-01" }), true);
assert.equal(evalBranchCondition({ fieldId: "income", operator: "<", value: "5000" }, fields, { income: "4000" }), true);
console.log("rule-engine unparseable: all checks passed");
