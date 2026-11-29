/**
 * A reject turn must not hand the reply model a pending question to ask.
 * Run: npx tsx scripts/test-reject-turn-context.ts
 */
import assert from "node:assert/strict";
import type { LandlordField } from "../lib/landlord-field";
import type { Question } from "../lib/question";
import { buildTurnContext } from "../lib/chat-engine";

const fields: LandlordField[] = [
  { id: "income", label: "Income", value_kind: "number" },
  { id: "occupants", label: "Occupants", value_kind: "number" },
];
const questions: Question[] = [
  { id: "q_income", text: "Income?", fieldIds: ["income"], sort_order: 0, branches: [
    { id: "b", outcome: "reject", condition: { fieldId: "income", operator: "<", value: "6000" }, subQuestions: [] },
  ] },
  { id: "q_occ", text: "How many people will live here?", fieldIds: ["occupants"], sort_order: 1, branches: [] },
];

// Branch reject: income 5999 fails, occupants still pending.
const branch = buildTurnContext(fields, questions, { income: "5999" }, [], { overrideBranchOutcome: "reject" });
assert.ok(!branch.includes("How many people"), branch);
assert.ok(branch.includes("REJECTED"), branch);

// Off-topic reject: walker has a next question, but the reject override must win.
const offTopic = buildTurnContext(fields, questions, {}, [], { overrideBranchOutcome: "reject" });
assert.ok(!offTopic.includes("Ask exactly this"), offTopic);

// Normal turn still asks the next question.
assert.ok(buildTurnContext(fields, questions, { income: "7000" }).includes("How many people"));

// An unrecorded answer is flagged on a normal turn, never on a reject turn.
assert.ok(buildTurnContext(fields, questions, { income: "7000" }, [], { unrecorded: ["Occupants"] }).includes("NOT RECORDED"));
assert.ok(!buildTurnContext(fields, questions, { income: "5999" }, [], { overrideBranchOutcome: "reject", unrecorded: ["Occupants"] }).includes("NOT RECORDED"));

console.log("reject turn context: all passed");
