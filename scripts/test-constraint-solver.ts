/**
 * Pure tests for lib/testing/constraint-solver.ts (no network / no API key).
 * Run: npx tsx scripts/test-constraint-solver.ts
 */
import assert from "node:assert/strict";
import type { LandlordField } from "../lib/landlord-field";
import { evalBranchCondition } from "../lib/rule-engine";
import { solveConstraints, type Constraint } from "../lib/testing/constraint-solver";

const fields: LandlordField[] = [
  { id: "income", label: "Income", value_kind: "number" },
  { id: "income_1", label: "Income 1", value_kind: "number" },
  { id: "income_2", label: "Income 2", value_kind: "number" },
  { id: "has_pets", label: "Has Pets", value_kind: "boolean" },
  { id: "pet_type", label: "Pet Type", value_kind: "enum", options: ["Dog", "Cat"] },
  { id: "employer", label: "Employer", value_kind: "text" },
  { id: "move_in", label: "Move-in", value_kind: "date" },
];

type Cond = [fieldId: string, operator: string, value: string];
const step = (
  questionId: string,
  requiredFieldIds: string[],
  opts: { avoid?: Cond[]; satisfy?: Cond; target?: boolean } = {},
): Constraint => ({
  questionId,
  questionText: questionId,
  requiredFieldIds,
  avoid: (opts.avoid ?? []).map(([fieldId, operator, value], i) => ({
    branchId: `${questionId}_a${i}`, fieldId, operator, value, outcome: "reject",
  })),
  satisfy: opts.satisfy && {
    branchId: `${questionId}_s`, fieldId: opts.satisfy[0], operator: opts.satisfy[1], value: opts.satisfy[2],
  },
  isTarget: !!opts.target,
  targetTakesBranch: !!opts.target && !!opts.satisfy,
});

const cases: Array<{
  name: string;
  constraints: Constraint[];
  expect?: Record<string, string>;
  unsat?: { fieldId: string; mentions: string[] };
  check?: (answers: Record<string, string>) => void;
}> = [
  {
    name: "same field constrained at two steps → interval intersection",
    constraints: [
      step("q1", ["income"], { avoid: [["income", "<", "3000"]] }),
      step("q2", [], { satisfy: ["income", "<", "5000"] }),
      step("q3", ["employer"], { target: true }),
    ],
    expect: { income: "3000" },
  },
  {
    name: "open bounds pick bound ± 1; narrow gaps pick the midpoint",
    constraints: [
      step("q1", ["income"], { avoid: [["income", "<=", "3000"]] }),
      step("q2", ["income_1"], { satisfy: ["income_1", ">", "10"], avoid: [["income_1", ">=", "10.5"]] }),
      step("q3", [], { target: true }),
    ],
    expect: { income: "3001", income_1: "10.25" },
  },
  {
    name: "missing answer falsifies avoid, even `!=` → leave unrequired field unset",
    constraints: [
      step("q1", ["employer"], { avoid: [["has_pets", "!=", "false"], ["employer", "!=", "Acme"]] }),
      step("q2", ["has_pets"], { target: true }),
    ],
    expect: { employer: "Acme" },
  },
  {
    name: "enum avoid is case-insensitive; date open bound steps one day",
    constraints: [
      step("q1", ["pet_type", "move_in"], { avoid: [["pet_type", "==", "dog"], ["move_in", "<=", "2026-01-01"]] }),
      step("q2", ["employer"], { target: true }),
    ],
    expect: { pet_type: "Cat", move_in: "2026-01-02" },
  },
  {
    name: "unsatisfiable interval reports both sides",
    constraints: [
      step("q1", ["income"], { avoid: [["income", "<", "3000"]] }),
      step("q2", [], { satisfy: ["income", "<", "2000"], target: true }),
    ],
    unsat: { fieldId: "income", mentions: ["< 3000", "< 2000", "impossible"] },
  },
  {
    name: "field required earlier but must stay unset at the pause target",
    constraints: [step("q1", ["income"]), step("q2", ["income"], { target: true })],
    unsat: { fieldId: "income", mentions: ['move past "q1"', 'pauses at "q2"'] },
  },
  {
    name: "math LHS: missing counts as 0, so avoid `sum < 3000` forces a value",
    constraints: [
      step("q1", ["employer"], { avoid: [["income_1 + income_2", "<", "3000"]] }),
      step("q2", [], { target: true }),
    ],
    check: (a) => {
      assert.equal(a.employer, "Test value");
      const cond = { fieldId: "income_1 + income_2", operator: "<", value: "3000" };
      assert.equal(evalBranchCondition(cond, fields, a), false);
    },
  },
  {
    name: "math LHS already false at 0 → nothing set",
    constraints: [
      step("q1", [], { avoid: [["income_1 + income_2", ">", "5000"]] }),
      step("q2", [], { target: true }),
    ],
    expect: {},
  },
];

let failed = 0;
for (const c of cases) {
  try {
    const { answers, failures } = solveConstraints(c.constraints, fields);
    if (c.unsat) {
      assert.equal(failures.length, 1, JSON.stringify(failures));
      assert.equal(failures[0].fieldId, c.unsat.fieldId);
      for (const m of c.unsat.mentions) assert.ok(failures[0].requirement.includes(m), failures[0].requirement);
    } else {
      assert.deepEqual(failures, []);
      if (c.expect) assert.deepEqual(answers, c.expect);
      c.check?.(answers);
    }
    console.log(`  ok   - ${c.name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL - ${c.name}\n         ${(err as Error).message}`);
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
if (failed) process.exit(1);
