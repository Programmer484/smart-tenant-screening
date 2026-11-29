/**
 * Pure-function tests for proposal-time behavioral verification (no network).
 * Covers: behavioral diff (added reject path, removed question, truncation),
 * acceptance-assertion sanitization, and the apply-proposal branches
 * []-vs-undefined replace/preserve fix.
 * Run: npx tsx scripts/test-behavioral-diff.ts
 */
import { isDeepStrictEqual } from "node:util";
import { stateFromInput, applyOps, diffToResult } from "../lib/proposal-ops";
import type { LandlordField } from "../lib/landlord-field";
import type { Question, Branch } from "../lib/question";
import type { PropertyVariable, PropertyLinks, AiInstructions } from "../lib/property";
import { computeBehavioralDiff, renderRejectPath, type BehavioralState } from "../lib/testing/behavioral-diff";
import { sanitizeAssertions } from "../lib/testing/acceptance-checks";
import { applyProposalToProperty, resultToProposalInput, type UpsertQuestion } from "../lib/apply-proposal";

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

const branch = (id: string, fieldId: string, operator: string, value: string, outcome: Branch["outcome"], customMessage?: string): Branch => ({
  id, condition: { fieldId, operator, value }, outcome, subQuestions: [], ...(customMessage ? { customMessage } : {}),
});
const q = (id: string, text: string, fieldIds: string[], sort_order: number, branches: Branch[] = []): Question => ({
  id, text, fieldIds, sort_order, branches,
});

const petsField: LandlordField = { id: "has_pets", label: "Has Pets", value_kind: "boolean" };
const incomeField: LandlordField = { id: "monthly_income", label: "Monthly Income", value_kind: "number" };

// ── 1. added reject path detected ────────────────────────────────────────────
{
  const before: BehavioralState = { fields: [petsField], questions: [q("q_pets", "Pets?", ["has_pets"], 0)], variables: [] };
  const after: BehavioralState = {
    fields: [petsField],
    questions: [q("q_pets", "Pets?", ["has_pets"], 0, [branch("b1", "has_pets", "==", "true", "reject", "We do not allow pets.")])],
    variables: [],
  };
  const diff = computeBehavioralDiff(before, after);
  check("added reject path detected", diff.rejectPathsAdded.length === 1, diff.rejectPathsAdded);
  check("reject path renders with label + message", renderRejectPath(diff.rejectPathsAdded[0]).includes("Has Pets == true") && renderRejectPath(diff.rejectPathsAdded[0]).includes("We do not allow pets."), renderRejectPath(diff.rejectPathsAdded[0]));
  check("no reject paths removed", diff.rejectPathsRemoved.length === 0);
  check("hasChanges true", diff.hasChanges);
}

// ── 2. removed question detected ─────────────────────────────────────────────
{
  const before: BehavioralState = { fields: [petsField, incomeField], questions: [q("q_pets", "Pets?", ["has_pets"], 0), q("q_income", "Income?", ["monthly_income"], 1)], variables: [] };
  const after: BehavioralState = { fields: [petsField], questions: [q("q_pets", "Pets?", ["has_pets"], 0)], variables: [] };
  const diff = computeBehavioralDiff(before, after);
  check("removed question detected", diff.questionsRemoved.some((x) => x.id === "q_income"), diff.questionsRemoved);
  check("no question added", diff.questionsAdded.length === 0);
}

// ── 3. truncation flag surfaced ──────────────────────────────────────────────
{
  // Three independent reject branches → many enumerated paths; a tiny limit trips truncation.
  const questions = [
    q("q1", "a", ["monthly_income"], 0, [branch("b1", "monthly_income", "<", "1000", "reject")]),
    q("q2", "b", ["monthly_income"], 1, [branch("b2", "monthly_income", "<", "2000", "reject")]),
    q("q3", "c", ["monthly_income"], 2, [branch("b3", "monthly_income", "<", "3000", "reject")]),
  ];
  const state: BehavioralState = { fields: [incomeField], questions, variables: [] };
  const diff = computeBehavioralDiff(state, state, 2);
  check("truncation flag surfaced", diff.truncated === true, diff);
}

// ── 4. assertion sanitization ────────────────────────────────────────────────
{
  const proposedFields: LandlordField[] = [
    incomeField,
    { id: "pet_type", label: "Pet Type", value_kind: "enum", options: ["Dog", "Cat"] },
  ];
  const raw = [
    { answers: { monthly_income: "2000" }, expect: "rejected", note: "low income rejects" },
    { answers: { unknown_field: "x" }, expect: "rejected", note: "references unknown field" },
    { answers: { pet_type: "Ferret" }, expect: "rejected", note: "bad enum value" },
    { answers: { pet_type: "Dog" }, expect: "qualified", note: "valid enum" },
    { answers: {}, expect: "qualified", note: "empty answers" },
    { answers: { monthly_income: "5000" }, expect: "maybe", note: "invalid expect" },
  ];
  const sane = sanitizeAssertions(raw, proposedFields);
  check("valid assertions kept", sane.length === 2, sane);
  check("unknown fieldId dropped", !sane.some((a) => "unknown_field" in a.answers));
  check("bad enum value dropped", !sane.some((a) => a.answers.pet_type === "Ferret"));
  check("empty answers dropped", !sane.some((a) => Object.keys(a.answers).length === 0));
  check("invalid expect dropped", !sane.some((a) => a.expect !== "qualified" && a.expect !== "rejected"));
}

// ── 5. apply-proposal branches [] REPLACES, undefined PRESERVES ──────────────
{
  const baseQ = q("q_pets", "Pets?", ["has_pets"], 0, [branch("b1", "has_pets", "==", "true", "reject", "No pets")]);
  const baseProperty = {
    fields: [petsField],
    questions: [baseQ],
    variables: [] as PropertyVariable[],
    links: { videoUrl: "", bookingUrl: "" } as PropertyLinks,
    aiInstructions: {} as AiInstructions,
  };

  // Explicit empty array REPLACES (branches cleared).
  const emptyUpsert: UpsertQuestion = { id: "q_pets", text: "Pets?", fieldIds: ["has_pets"], sort_order: 0, branches: [] };
  const cleared = applyProposalToProperty(baseProperty, { proposedQuestions: [emptyUpsert] });
  check("explicit [] branches REPLACES (cleared)", cleared.questions[0].branches.length === 0, cleared.questions[0].branches);

  // Undefined branches PRESERVES existing branches.
  const noBranchUpsert: UpsertQuestion = { id: "q_pets", text: "Pets (reworded)?", fieldIds: ["has_pets"], sort_order: 0 };
  const preserved = applyProposalToProperty(baseProperty, { proposedQuestions: [noBranchUpsert] });
  check("undefined branches PRESERVES existing", preserved.questions[0].branches.length === 1, preserved.questions[0].branches);
  check("undefined branches still applies text change", preserved.questions[0].text === "Pets (reworded)?");
}

// A wording-only edit must round-trip the whole stored tree through generation and approval.
{
  const details = branch("b_details", "has_pets", "==", "true", "followups");
  const followup = branch("b_confirm", "has_pets", "==", "true", "followups");
  followup.subQuestions = [{ ...q("q_confirm", "Still bringing a pet?", ["has_pets"], 3), recapture: true }];
  details.subQuestions = [
    q("q_details", "Are you bringing a pet?", ["has_pets"], 2, [followup]),
    q("q_other", "Any other pets?", ["has_pets"], 4),
  ];
  const parent = { ...q("q_pets", "Pets?", ["has_pets"], 0, [details]), recapture: true };
  const saved = {
    fields: [petsField], questions: [parent], variables: [],
    links: { videoUrl: "", bookingUrl: "" }, aiInstructions: {} as AiInstructions,
  };
  const before = stateFromInput({ existingFields: saved.fields, existingQuestions: saved.questions, variables: [] });
  const text = "Will you bring any pets?";
  const { state, errors } = applyOps(before, [{ op: "update_question", id: parent.id, text }]);
  const result = diffToResult(before, state);
  const expected = [{ ...parent, text }];
  check("wording edit preserves the full tree in the generated proposal", !errors.length && isDeepStrictEqual(result.questions, expected));
  const approved = applyProposalToProperty(saved, resultToProposalInput(result));
  check("approval changes only the parent wording", isDeepStrictEqual(approved.questions, expected));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
