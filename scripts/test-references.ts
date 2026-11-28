// Run: npx tsx scripts/test-references.ts
import assert from "node:assert/strict";
import { collectRefs, findReferences, removeReferences, renameReferences, usesRef } from "../lib/references";
import type { Question } from "../lib/question";
import type { PropertyVariable } from "../lib/property";

const q = (id: string, text: string, fieldIds: string[], branches: Question["branches"] = []): Question =>
  ({ id, text, fieldIds, sort_order: 0, branches }) as Question;
const b = (id: string, fieldId: string, value: string, extra: Partial<Question["branches"][number]> = {}) =>
  ({ id, condition: { fieldId, operator: ">", value }, outcome: "reject", subQuestions: [], ...extra }) as Question["branches"][number];

const tree: Question[] = [
  q("q1", "Rent is {{rent}} and move-in by {{avail + 15}}.", ["income"], [
    b("b1", "income / 3", "{{rent}}", { customMessage: "Below {{rent}} x3." }),
    b("b2", "income", "5000", {
      outcome: "followups",
      subQuestions: [q("q1a", "How many?", ["occupants"], [b("b3", "occupants", "{{max_occ}}")])],
    }),
  ]),
  q("q2", "Pets?", ["has_pets"], [b("b4", "has_pets", "true")]),
];

// usesRef: word boundaries + var/field separation
assert.equal(usesRef("{{rent_min}}", "variable", "rent"), false);
assert.equal(usesRef("{{ rent + 5 }}", "variable", "rent"), true);
assert.equal(usesRef("{{avail}} - {{grace}}", "variable", "grace"), true);
assert.equal(usesRef("{{income}}", "field", "income"), false); // a var named like a field isn't a field ref
assert.equal(usesRef("income2 + 1", "field", "income"), false);

// findReferences reaches nested questions, formulas and messages
const rentRefs = findReferences(tree, "variable", "rent");
assert.deepEqual(rentRefs.map((r) => r.question.id), ["q1"]);
assert.equal(rentRefs[0].inText, true);
assert.deepEqual(rentRefs[0].branches.map((x) => [x.branch.id, x.inCondition, x.inMessage]), [["b1", true, true]]);
assert.deepEqual(findReferences(tree, "variable", "max_occ").map((r) => r.question.id), ["q1a"]);
assert.deepEqual(findReferences(tree, "field", "income").map((r) => [r.question.id, r.captures, r.branches.length]), [["q1", true, 2]]);

// collectRefs: formula fields, offset/maths vars, message vars
const refs = collectRefs(tree);
for (const f of ["income", "occupants", "has_pets"]) assert.ok(refs.fields.has(f), f);
for (const v of ["rent", "avail", "max_occ"]) assert.ok(refs.variables.has(v), v);

// rename variable everywhere, without touching look-alikes
const renamed = renameReferences(tree, "variable", "rent", "monthly_rent");
assert.equal(renamed[0].text, "Rent is {{monthly_rent}} and move-in by {{avail + 15}}.");
assert.equal(renamed[0].branches[0].condition.value, "{{monthly_rent}}");
assert.equal(renamed[0].branches[0].customMessage, "Below {{monthly_rent}} x3.");

// rename field in captures + formula
const rf = renameReferences(tree, "field", "income", "gross_income");
assert.deepEqual(rf[0].fieldIds, ["gross_income"]);
assert.equal(rf[0].branches[0].condition.fieldId, "gross_income / 3");

// remove variable: text keeps wording with the value inlined; branch using it in a condition goes
const rent: PropertyVariable = { id: "rent", label: "Rent", value_kind: "number", value: "2500" } as PropertyVariable;
const rv = removeReferences(tree, "variable", "rent", rent);
assert.equal(rv.questions[0].text, "Rent is 2500 and move-in by {{avail + 15}}.");
assert.deepEqual(rv.questions[0].branches.map((x) => x.id), ["b2"]);
assert.equal(rv.removedBranches, 1);

// remove field: question capturing only it is deleted, at any depth
const ro = removeReferences(tree, "field", "occupants");
assert.equal(ro.removedQuestions, 1);
assert.deepEqual(ro.questions[0].branches[1].subQuestions, []);
const ri = removeReferences(tree, "field", "income");
assert.deepEqual(ri.questions.map((x) => x.id), ["q2"]);

console.log("references: all checks passed");
