/**
 * Live smoke test: generatePropertyProposal end-to-end against the real API.
 * Exercises the strict propose_operations tool, validate→repair loop, and
 * Haiku acceptance checks. Run: CLAUDE_API_KEY=... npx tsx scripts/smoke-live-generation.ts
 */
import { generatePropertyProposal } from "../app/api/generate-property/route";
import { computeAnthropicCost } from "../lib/pricing";

const key = process.env.CLAUDE_API_KEY;
if (!key) { console.error("CLAUDE_API_KEY not set"); process.exit(1); }

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  ok  - ${name}`);
  else { failures++; console.error(`  FAIL - ${name}`, detail ?? ""); }
}

async function main() {
  console.log("[1] From-scratch generation: income 3x rent ($2000) + pet rejection");
  const usages: string[] = [];
  const r1 = await generatePropertyProposal(key!, {
    description:
      "Rent is $2000/month. Ask for the applicant's monthly income and reject anyone earning less than 3x the rent. Also ask if they have pets and reject anyone with pets, telling them pets are not allowed.",
    existingFields: [],
    existingQuestions: [],
    variables: [],
    links: { videoUrl: "", bookingUrl: "" },
    aiInstructions: {},
    onUsage: (u, model) => {
      usages.push(JSON.stringify(u));
      console.log(`  ${model}: ${JSON.stringify(u)} ≈ $${computeAnthropicCost(model, u).toFixed(4)}`);
    },
  });

  check("has new fields", r1.newFields.length >= 2, r1.newFields);
  check("has questions", r1.questions.length >= 1, r1.questions.length);
  const allBranches = r1.questions.flatMap((q) => q.branches ?? []);
  check("has at least one reject branch", allBranches.some((b) => b.outcome === "reject"), allBranches);
  const checks = r1.acceptanceChecks ?? [];
  console.log(`  acceptance checks: ${checks.length} (${checks.filter((c) => c.passed).length} passed)`);
  check("no failing acceptance checks", checks.every((c) => c.passed), checks.filter((c) => !c.passed));
  check("usage recorded for >=1 call", usages.length >= 1);

  console.log("[2] Targeted edit on the generated state: add smoking question, reject smokers");
  const existingFields = r1.newFields.map((f) => ({ id: f.id, label: f.label, value_kind: f.value_kind as string, options: f.options }));
  const existingQuestions = r1.questions.map((q) => ({
    id: q.id, text: q.text, fieldIds: q.fieldIds,
    branches: (q.branches ?? []).map((b) => ({ ...b, condition: { ...b.condition, value: String(b.condition.value) } })),
  }));
  const r2 = await generatePropertyProposal(key!, {
    description: "Also ask whether they smoke, and reject smokers politely.",
    existingFields,
    existingQuestions,
    variables: [],
    links: { videoUrl: "", bookingUrl: "" },
    aiInstructions: {},
  });
  check("edit adds a smoking-ish field", r2.newFields.some((f) => /smok/i.test(f.id) || /smok/i.test(f.label)), r2.newFields);
  check("edit does not delete existing questions", r2.deletedQuestionIds.length === 0, r2.deletedQuestionIds);
  const editBranches = r2.questions.flatMap((q) => q.branches ?? []);
  check("edit has a reject branch", editBranches.some((b) => b.outcome === "reject"), editBranches);
  check("edit touches few questions (ops-scoped, not whole-tree rewrite)", r2.questions.length <= 2, r2.questions.length);

  console.log(failures === 0 ? "\nALL LIVE GENERATION CHECKS PASSED" : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("UNCAUGHT:", e); process.exit(1); });
