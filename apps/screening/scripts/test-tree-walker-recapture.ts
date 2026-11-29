/**
 * The test-lab walker must honour `recapture` the same way the chat engine does.
 * Run: npx tsx scripts/test-tree-walker-recapture.ts
 */
import assert from "node:assert/strict";
import type { LandlordField } from "../lib/landlord-field";
import type { Question } from "../lib/question";
import { walkWithAnswers } from "../lib/testing/treeWalker";
import { walkTree } from "../lib/chat-engine";
import { solveJump } from "../app/api/property/test-jump-state/route";

const fields: LandlordField[] = [{ id: "move_in", label: "Move-in", value_kind: "date" }];
const questions: Question[] = [{
  id: "q_move", text: "When?", fieldIds: ["move_in"], sort_order: 0,
  branches: [{
    id: "b_late", outcome: "followups", condition: { fieldId: "move_in", operator: ">", value: "2027-02-15" },
    subQuestions: [{
      id: "q_flex", text: "Any flexibility?", fieldIds: ["move_in"], sort_order: 0, recapture: true,
      branches: [{ id: "b_rej", outcome: "reject", condition: { fieldId: "move_in", operator: ">", value: "2027-02-15" }, subQuestions: [] }],
    }],
  }],
}];
const late = { move_in: "2027-06-01" };
const term = (completed?: Set<string>, answers: Record<string, string> = late) => walkWithAnswers(questions, fields, [], answers, completed).terminal;

// Not yet asked → pending on the recapture question, same as the chat engine.
assert.deepEqual(term(new Set()), { kind: "pending", questionId: "q_flex", missingFieldIds: ["move_in"] });
assert.equal(walkTree(questions, fields, late, [], new Set()).nextQuestion?.id, "q_flex");

// Asked, applicant kept the late date → rejected.
assert.equal(term(new Set(["q_flex"])).kind, "rejected");
// Asked, applicant moved the date earlier → the parent branch no longer fires → qualified.
assert.equal(term(new Set(["q_flex"]), { move_in: "2027-02-01" }).kind, "qualified");

// No set passed → legacy behaviour (acceptance checks / answer keys rely on this).
assert.equal(term().kind, "rejected");

// "Test from here" can reach the recapture question and its reject branch (lands paused there).
for (const path of [
  [{ questionId: "q_move", branchId: "b_late" }, { questionId: "q_flex" }],
  [{ questionId: "q_move", branchId: "b_late" }, { questionId: "q_flex", branchId: "b_rej" }],
]) {
  const r = solveJump(fields, questions, [], path) as { ok?: boolean; answers?: Record<string, string> };
  assert.equal(r.ok, true, `jump ${JSON.stringify(path)}: ${JSON.stringify(r)}`);
  assert.equal(term(new Set(), r.answers).kind, "pending");
}

// A recapture question ABOVE the target: the jump walks past it and tells the chat it was asked.
const f2: LandlordField[] = [{ id: "x", label: "X", value_kind: "number" }, { id: "y", label: "Y", value_kind: "number" }];
const q2: Question[] = [{
  id: "q_a", text: "x?", fieldIds: ["x"], sort_order: 0,
  branches: [{ id: "b_a", outcome: "followups", condition: { fieldId: "x", operator: ">", value: "5" }, subQuestions: [{
    id: "q_b", text: "x again?", fieldIds: ["x"], sort_order: 0, recapture: true,
    branches: [{ id: "b_b", outcome: "followups", condition: { fieldId: "x", operator: ">", value: "5" }, subQuestions: [
      { id: "q_c", text: "y?", fieldIds: ["y"], sort_order: 0, branches: [] },
    ] }],
  }] }],
}];
const j = solveJump(f2, q2, [], [{ questionId: "q_a", branchId: "b_a" }, { questionId: "q_b", branchId: "b_b" }, { questionId: "q_c" }]);
assert.ok("ok" in j && j.ok, JSON.stringify(j));
assert.deepEqual(j.completedQIds, ["q_b"]);
assert.deepEqual(walkTree(q2, f2, j.answers, [], new Set(j.completedQIds)).nextQuestion?.id, "q_c");

console.log("tree walker recapture: all passed");
