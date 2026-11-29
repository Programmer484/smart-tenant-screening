/**
 * Seeds a property with deliberately tricky screening logic + saved test personas,
 * and asserts each persona's outcome with the real tree walker before writing.
 *
 * Dry run (verify only):  npx tsx scripts/seed-tricky-test-property.ts
 * Write to Supabase:      npx tsx scripts/seed-tricky-test-property.ts <propertyId> --apply
 *
 * ponytail: overwrites fields/questions/variables/test_personas on the target property.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { LandlordField } from "../lib/landlord-field";
import type { Question, Branch, BranchCondition } from "../lib/question";
import type { Persona, PropertyVariable } from "../lib/property";
import { walkWithAnswers } from "../lib/testing/treeWalker";
import { validatePublishableProperty } from "../lib/property-validation";

let n = 0;
const bid = () => `b_seed_${++n}`;
const cond = (fieldId: string, operator: string, value: string): BranchCondition => ({ fieldId, operator, value });
const reject = (c: BranchCondition, customMessage: string): Branch =>
  ({ id: bid(), condition: c, outcome: "reject", subQuestions: [], customMessage });
const followups = (c: BranchCondition, subQuestions: Question[]): Branch =>
  ({ id: bid(), condition: c, outcome: "followups", subQuestions });
const q = (id: string, sort_order: number, text: string, fieldIds: string[], branches: Branch[] = [], extra: Partial<Question> = {}): Question =>
  ({ id, sort_order, text, fieldIds, branches, ...extra });

const variables: PropertyVariable[] = [
  { id: "monthly_rent", label: "Monthly rent", value: "2000", value_kind: "number" },
  { id: "income_multiple", label: "Income multiple", value: "3", value_kind: "number" },
  { id: "availability_date", label: "Available from", value: "2027-01-01", value_kind: "date" },
  { id: "max_occupants", label: "Max occupants", value: "3", value_kind: "number" },
  { id: "max_pets", label: "Max pets", value: "2", value_kind: "number" },
];

const fields: LandlordField[] = [
  { id: "name", label: "Full Name", value_kind: "text", permanent: true },
  { id: "move_in_date", label: "Move-in date", value_kind: "date" },
  { id: "can_wait", label: "Can wait", value_kind: "boolean" },
  { id: "monthly_income", label: "Monthly income", value_kind: "number" },
  { id: "employment_status", label: "Employment status", value_kind: "enum", options: ["Full-time", "Part-time", "Self-employed", "Student", "Unemployed"] },
  { id: "has_guarantor", label: "Has guarantor", value_kind: "boolean" },
  { id: "months_self_employed", label: "Months self-employed", value_kind: "number" },
  { id: "total_occupants", label: "Total occupants", value_kind: "number" },
  { id: "occupant_2_relationship", label: "Occupant 2 relationship", value_kind: "enum", options: ["Spouse/partner", "Child", "Sibling", "Parent", "Friend", "Other"] },
  { id: "occupant_2_income", label: "Occupant 2 income", value_kind: "number" },
  { id: "has_pets", label: "Has pets", value_kind: "boolean" },
  { id: "pet_count", label: "Pet count", value_kind: "number" },
  { id: "pet_type", label: "Pet type", value_kind: "enum", options: ["Dog", "Cat", "Other"] },
  { id: "dog_weight", label: "Dog weight", value_kind: "number" },
  { id: "is_smoker", label: "Smoker", value_kind: "boolean" },
  { id: "has_eviction", label: "Prior eviction", value_kind: "boolean" },
  { id: "lease_months", label: "Lease length", value_kind: "number" },
];

const questions: Question[] = [
  // Two branches on the same date field: too early → can you wait; too late → recapture the date.
  q("q_move_in", 0, "When would you like to move in? The unit is available from {{availability_date}}.", ["move_in_date"], [
    followups(cond("move_in_date", "<", "{{availability_date}}"), [
      q("q_can_wait", 0, "The unit isn't ready until {{availability_date}}. Could you wait until then?", ["can_wait"], [
        reject(cond("can_wait", "==", "false"), "The unit can't be ready before the availability date."),
      ]),
    ]),
    followups(cond("move_in_date", ">", "{{availability_date}} + 45"), [
      q("q_move_in_flex", 0, "We're hoping to fill the unit within about six weeks of {{availability_date}}. Is there any flexibility on your move-in date?", ["move_in_date"], [
        reject(cond("move_in_date", ">", "{{availability_date}} + 45"), "We need a tenant within six weeks of the availability date."),
      ], { recapture: true }),
    ]),
  ]),
  // Branch ORDER is the policy: students with a guarantor skip the income check;
  // self-employed are only checked for tenure after passing the income check.
  q("q_income", 1, "What's your employment situation, and your total gross monthly income? Rent is ${{monthly_rent}}/month.", ["employment_status", "monthly_income"], [
    reject(cond("employment_status", "==", "Unemployed"), "We require current employment or a guarantor-backed student."),
    followups(cond("employment_status", "==", "Student"), [
      q("q_guarantor", 0, "As a student, do you have a guarantor (e.g. a parent) who can co-sign?", ["has_guarantor"], [
        reject(cond("has_guarantor", "==", "false"), "Students need a guarantor to co-sign."),
      ]),
    ]),
    reject(cond("monthly_income", "<", "{{monthly_rent}} * {{income_multiple}}"), "Income needs to be at least 3× the monthly rent."),
    followups(cond("employment_status", "==", "Self-employed"), [
      q("q_self_employed", 0, "How many months have you been self-employed?", ["months_self_employed"], [
        reject(cond("months_self_employed", "<", "24"), "Self-employed applicants need 2+ years of history."),
      ]),
    ]),
  ]),
  // Three levels deep: occupants → relationship → roommate income.
  q("q_household", 2, "How many people will live here, including you?", ["total_occupants"], [
    reject(cond("total_occupants", ">", "{{max_occupants}}"), "The unit allows at most {{max_occupants}} occupants."),
    followups(cond("total_occupants", ">", "1"), [
      q("q_occupant_2", 0, "What's your relationship to the other person moving in with you?", ["occupant_2_relationship"], [
        followups(cond("occupant_2_relationship", "==", "Friend"), [
          q("q_roommate_income", 0, "What's your roommate's gross monthly income?", ["occupant_2_income"], [
            reject(cond("occupant_2_income", "<", "{{monthly_rent}}"), "Roommates each need income of at least one month's rent."),
          ]),
        ]),
      ]),
    ]),
  ]),
  q("q_pets", 3, "Do you have any pets?", ["has_pets"], [
    followups(cond("has_pets", "==", "true"), [
      q("q_pet_details", 0, "How many pets, and what kind?", ["pet_count", "pet_type"], [
        reject(cond("pet_count", ">", "{{max_pets}}"), "We allow at most {{max_pets}} pets."),
        followups(cond("pet_type", "==", "Dog"), [
          q("q_dog_weight", 0, "Roughly how much does your dog weigh, in pounds?", ["dog_weight"], [
            reject(cond("dog_weight", ">", "50"), "Dogs must be 50 lbs or under."),
          ]),
        ]),
      ]),
    ]),
  ]),
  // Two booleans, two independent rejects, one question.
  q("q_history", 4, "Does anyone in the household smoke, and have you ever been evicted?", ["is_smoker", "has_eviction"], [
    reject(cond("is_smoker", "==", "true"), "This is a non-smoking building."),
    reject(cond("has_eviction", "==", "true"), "We can't accept applicants with a prior eviction."),
  ]),
  q("q_lease", 5, "How long a lease are you looking for, in months? Our minimum is 12.", ["lease_months"], [
    reject(cond("lease_months", "<", "12"), "The minimum lease is 12 months."),
  ]),
];

const clean = {
  name: "Alex Clean", move_in_date: "2027-01-01", monthly_income: "7000", employment_status: "Full-time",
  total_occupants: "1", has_pets: "false", is_smoker: "false", has_eviction: "false", lease_months: "12",
};

type Expect = "qualified" | `rejected@${string}` | `pending@${string}`;
const cases: Array<{ p: Omit<Persona, "source">; expect: Expect }> = [
  { expect: "qualified", p: { id: "seed_boundary_income", name: "Exactly 3× rent", scenario: "Income is exactly $6,000 (3 × $2,000). The rule is `<`, so this must QUALIFY.", answers: { ...clean, monthly_income: "6000" } } },
  { expect: "rejected@q_income", p: { id: "seed_one_dollar_short", name: "$1 short", scenario: "$5,999 income — one dollar under the 3× threshold.", answers: { ...clean, monthly_income: "5999" } } },
  { expect: "qualified", p: { id: "seed_student_guarantor", name: "Student, $0 income, guarantor", scenario: "Student branch comes BEFORE the income rule, so a guarantor exempts them from income. Qualifies with $0.", answers: { ...clean, employment_status: "Student", monthly_income: "0", has_guarantor: "true" } } },
  { expect: "rejected@q_guarantor", p: { id: "seed_student_no_guarantor", name: "Student, no guarantor", scenario: "Student with a part-time $8k income but no co-signer — still rejected at the guarantor follow-up.", answers: { ...clean, employment_status: "Student", monthly_income: "8000", has_guarantor: "false" } } },
  { expect: "rejected@q_income", p: { id: "seed_selfemp_low_income", name: "Self-employed, low income", scenario: "Income rule fires before the self-employed follow-up, so tenure is never asked.", answers: { ...clean, employment_status: "Self-employed", monthly_income: "4000" } } },
  { expect: "rejected@q_self_employed", p: { id: "seed_selfemp_new", name: "Self-employed 18 months", scenario: "High income ($9k) but only 18 months self-employed.", answers: { ...clean, employment_status: "Self-employed", monthly_income: "9000", months_self_employed: "18" } } },
  { expect: "qualified", p: { id: "seed_early_will_wait", name: "Too early, will wait", scenario: "Wants Dec 15 (before availability) but agrees to wait.", answers: { ...clean, move_in_date: "2026-12-15", can_wait: "true" } } },
  { expect: "rejected@q_can_wait", p: { id: "seed_early_wont_wait", name: "Too early, won't wait", scenario: "Needs Dec 15 and can't wait.", answers: { ...clean, move_in_date: "2026-12-15", can_wait: "false" } } },
  { expect: "qualified", p: { id: "seed_day_45", name: "Move-in on day 45", scenario: "Feb 15 2027 = availability + 45 exactly. Rule is `>`, so no follow-up fires.", answers: { ...clean, move_in_date: "2027-02-15" } } },
  { expect: "pending@q_move_in_flex", p: { id: "seed_too_late", name: "Too late — test recapture", scenario: "Says June 2027. in chat, answer 'I could do Feb 1' (should continue) or 'no, June is firm' (should reject).", answers: { name: "Riley Late", move_in_date: "2027-06-01" } } },
  { expect: "rejected@q_household", p: { id: "seed_family_of_4", name: "Family of 4", scenario: "4 occupants vs max of 3 — rejected before the relationship follow-up.", answers: { ...clean, total_occupants: "4" } } },
  { expect: "qualified", p: { id: "seed_partner", name: "Living with partner", scenario: "2 occupants, Spouse/partner — no roommate income check.", answers: { ...clean, total_occupants: "2", occupant_2_relationship: "Spouse/partner" } } },
  { expect: "rejected@q_roommate_income", p: { id: "seed_roommate_low", name: "Roommate earns $1,500", scenario: "Three levels deep: occupants → Friend → roommate income below one month's rent.", answers: { ...clean, total_occupants: "2", occupant_2_relationship: "Friend", occupant_2_income: "1500" } } },
  { expect: "rejected@q_dog_weight", p: { id: "seed_big_dog", name: "51 lb dog", scenario: "One dog, 51 lbs — just over the 50 lb limit.", answers: { ...clean, has_pets: "true", pet_count: "1", pet_type: "Dog", dog_weight: "51" } } },
  { expect: "rejected@q_pet_details", p: { id: "seed_three_cats", name: "Three cats", scenario: "3 pets vs max of 2. Count rule fires before the dog follow-up.", answers: { ...clean, has_pets: "true", pet_count: "3", pet_type: "Cat" } } },
  { expect: "rejected@q_history", p: { id: "seed_evicted", name: "Non-smoker, prior eviction", scenario: "Two booleans in one question; only the second reject fires.", answers: { ...clean, has_eviction: "true" } } },
  { expect: "rejected@q_lease", p: { id: "seed_short_lease", name: "6-month lease", scenario: "Perfect applicant until the very last question.", answers: { ...clean, lease_months: "6" } } },
  { expect: "pending@q_move_in", p: { id: "seed_messy_talker", name: "Roleplay: messy answers", scenario: "Empty start. Type: 'ASAP' → '$6.5k/mo, I freelance' → 'me and my gf' → 'a dog and a cat, the dog is like 40lbs' → 'nope and nope' → 'a year'. Tests normalization, enum mapping and multi-pet ambiguity.", answers: {} } },
  { expect: "pending@q_pets", p: { id: "seed_changes_mind", name: "Roleplay: changes earlier answer", scenario: "Partway through. When asked about pets, say 'no pets — oh and actually I need to move in May 1st instead'. Should re-extract move_in_date and route to the flexibility question.", answers: { name: "Sam Switch", move_in_date: "2027-01-10", employment_status: "Full-time", monthly_income: "7000", total_occupants: "1" } } },
];

// ── Verify ──
const issues = validatePublishableProperty({ fields, questions, variables });
assert.deepEqual(issues, [], `validation issues: ${JSON.stringify(issues)}`);
for (const { p, expect } of cases) {
  const t = walkWithAnswers(questions, fields, variables, p.answers, new Set()).terminal as { kind: string; questionId?: string };
  const got = t.kind === "qualified" ? "qualified" : `${t.kind}@${t.questionId}`;
  assert.equal(got, expect, `${p.name}: expected ${expect}, walker says ${got}`);
  console.log(`✓ ${p.name.padEnd(34)} ${got}`);
}

// ── Apply ──
const [propertyId, flag] = process.argv.slice(2);
if (flag === "--apply" && propertyId) void (async () => {
  const env = Object.fromEntries(
    readFileSync(".env.local", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
  );
  const res = await fetch(`${env.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/properties?id=eq.${propertyId}`, {
    method: "PATCH",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify({
      title: "Tricky test cases",
      description: "1-bed apartment, $2,000/month, available Jan 1 2027. Seeded test property.",
      fields, questions, variables,
      test_personas: cases.map(({ p }) => ({ ...p, source: "custom" })),
    }),
  });
  const rows = await res.json();
  assert.ok(res.ok && Array.isArray(rows) && rows.length === 1, `update failed: ${res.status} ${JSON.stringify(rows)}`);
  console.log(`\nWrote ${cases.length} personas to property ${propertyId}`);
})();
