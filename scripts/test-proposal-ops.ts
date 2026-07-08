/**
 * Pure-function tests for lib/proposal-ops.ts (no network / no API key).
 * Run: npx tsx scripts/test-proposal-ops.ts
 */
import {
  stateFromInput,
  applyOps,
  diffToResult,
  type ProposalOp,
  type StateInput,
} from "../lib/proposal-ops";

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

const baseInput: StateInput = {
  existingFields: [
    { id: "name", label: "Full Name", value_kind: "text" },
    { id: "has_pets", label: "Has Pets", value_kind: "boolean" },
    { id: "pet_type", label: "Pet Type", value_kind: "enum", options: ["Dog", "Cat"] },
  ],
  existingQuestions: [
    { id: "q_pets", text: "Do you have pets?", fieldIds: ["has_pets"], branches: [] },
  ],
  variables: [{ id: "min_income", label: "Min Income", value: "3000", value_kind: "number" }],
};

// --- add_field + add_question referencing it (order matters) ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "add_field", id: "monthly_income", label: "Monthly Income", value_kind: "number" },
    { op: "add_question", id: "q_income", text: "What is your monthly income?", fieldIds: ["monthly_income"] },
    { op: "note_to_user", text: "Added an income question." },
  ];
  const { state: after, errors } = applyOps(state, ops);
  check("add_field + add_question apply cleanly", errors.length === 0, errors);
  const result = diffToResult(state, after);
  check("newFields contains monthly_income", result.newFields.some((f) => f.id === "monthly_income"));
  check("questions contains q_income upsert", result.questions.some((q) => q.id === "q_income"));
  check("notesToUser captured", result.notesToUser[0] === "Added an income question.");
}

// --- unknown fieldId error ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [{ op: "add_question", id: "q_x", text: "?", fieldIds: ["nonexistent"] }];
  const { errors } = applyOps(state, ops);
  check("unknown fieldId produces an error", errors.some((e) => e.code === "unknown_field"), errors);
}

// --- max fields error ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "add_field", id: "a", label: "A", value_kind: "text" },
    { op: "add_field", id: "b", label: "B", value_kind: "text" },
    { op: "add_field", id: "c", label: "C", value_kind: "text" },
    { op: "add_field", id: "d", label: "D", value_kind: "text" },
    { op: "add_question", id: "q_many", text: "?", fieldIds: ["a", "b", "c", "d"] },
  ];
  const { errors } = applyOps(state, ops, { maxFieldsPerQuestion: 3 });
  check("too many fields produces error", errors.some((e) => e.code === "too_many_fields"), errors);
}

// --- invalid operator for enum ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "add_branch", questionId: "q_pets", branchId: "b1", condition: { fieldId: "pet_type", operator: ">", value: "Dog" }, outcome: "reject" },
  ];
  const { errors } = applyOps(state, ops);
  check("invalid enum operator produces error", errors.some((e) => e.code === "invalid_condition"), errors);
}

// --- enum value not in options ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "add_branch", questionId: "q_pets", branchId: "b1", condition: { fieldId: "pet_type", operator: "==", value: "Ferret" }, outcome: "reject" },
  ];
  const { errors } = applyOps(state, ops);
  check("enum value not in options produces error", errors.some((e) => e.code === "invalid_condition"), errors);
}

// --- valid branch on boolean, then a followups sub-question ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "add_branch", questionId: "q_pets", branchId: "b_pets", condition: { fieldId: "has_pets", operator: "==", value: "true" }, outcome: "followups" },
    { op: "add_question", id: "q_pet_type", text: "What type of pet?", fieldIds: ["pet_type"], parent: { questionId: "q_pets", branchId: "b_pets" } },
  ];
  const { state: after, errors } = applyOps(state, ops);
  check("valid branch + sub-question apply", errors.length === 0, errors);
  const result = diffToResult(state, after);
  const q = result.questions.find((x) => x.id === "q_pets");
  check("q_pets is an upsert with the new branch", !!q && q.branches.some((b) => b.id === "b_pets" && b.subQuestions.some((s) => s.id === "q_pet_type")), result.questions);
}

// --- update_enum_field produces a fieldUpdate diff, not a newField ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [{ op: "update_enum_field", id: "pet_type", addOptions: ["Bird", "Dog"] }];
  const { state: after, errors } = applyOps(state, ops);
  check("update_enum_field applies", errors.length === 0, errors);
  const result = diffToResult(state, after);
  check("fieldUpdate has only the genuinely-new option", result.fieldUpdates.some((u) => u.id === "pet_type" && u.addOptions.length === 1 && u.addOptions[0] === "Bird"), result.fieldUpdates);
  check("no newField for the enum update", !result.newFields.some((f) => f.id === "pet_type"));
}

// --- delete_field that is still referenced -> final-sweep error ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [{ op: "delete_field", id: "has_pets" }];
  const { errors } = applyOps(state, ops);
  check("deleting a referenced field is reported (not silently dropped)", errors.some((e) => e.code === "dangling_field_ref"), errors);
}

// --- delete_field cleanly (delete the referencing question too) ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "delete_question", id: "q_pets" },
    { op: "delete_field", id: "has_pets" },
  ];
  const { state: after, errors } = applyOps(state, ops);
  check("clean field+question deletion applies", errors.length === 0, errors);
  const result = diffToResult(state, after);
  check("deletedFieldIds includes has_pets", result.deletedFieldIds.includes("has_pets"));
  check("deletedQuestionIds includes q_pets", result.deletedQuestionIds.includes("q_pets"));
}

// --- no-op diff: untouched state yields empty result ---
{
  const state = stateFromInput(baseInput);
  const { state: after, errors } = applyOps(state, [{ op: "note_to_user", text: "hi" }]);
  const result = diffToResult(state, after);
  check("note-only change leaves questions/fields empty", errors.length === 0 && result.newFields.length === 0 && result.questions.length === 0 && result.deletedFieldIds.length === 0, result);
}

// --- variable set + delete ---
{
  const state = stateFromInput(baseInput);
  const ops: ProposalOp[] = [
    { op: "set_variable", id: "max_occupants", label: "Max Occupants", value: "4", value_kind: "number" },
  ];
  const { state: after, errors } = applyOps(state, ops);
  check("set_variable applies", errors.length === 0, errors);
  const result = diffToResult(state, after);
  check("variables diff includes new variable", !!result.variables?.some((v) => v.id === "max_occupants"), result.variables);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
