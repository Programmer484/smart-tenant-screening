/**
 * Landlord walkthrough: one realistic multi-turn conversation with the property
 * agent, starting from an empty property. Every proposal is accepted the way the
 * review modal's "Accept & Apply" does it, then simulated applicants check the
 * resulting screening flow. Costs real API money (a few cents).
 *
 *   npx tsx --env-file=.env.local scripts/landlord-walkthrough.ts
 */
import { runPropertyAgent } from "../app/api/property-agent/route";
import { applyProposalToProperty, resultToProposalInput } from "../lib/apply-proposal";
import { computeAnthropicCost, type ModelUsage } from "../lib/pricing";
import { DEFAULT_AI_INSTRUCTIONS } from "../lib/property";
import type { LandlordField } from "../lib/landlord-field";
import { simulate } from "../lib/testing/question-answer-keys";
import type { Interview } from "../lib/testing/question-scenarios";
import type { GeneratePropertyResult } from "../app/api/generate-property/route";

const key = process.env.CLAUDE_API_KEY;
if (!key) { console.error("CLAUDE_API_KEY not set"); process.exit(1); }

let property = {
  title: "Sunny 1BR in Oak Park",
  description: "1-bedroom apartment, $1,850/month, available January 15, 2027. Quiet building.",
  fields: [] as LandlordField[], questions: [] as Interview["questions"], variables: [] as Interview["variables"],
  links: { videoUrl: "", bookingUrl: "" }, aiInstructions: DEFAULT_AI_INSTRUCTIONS, agentMemory: "",
};

type Rule = [RegExp, string | ((f: LandlordField) => string | undefined)];
const enumOr = (re: RegExp, fallback: string) => (f: LandlordField) =>
  f.value_kind === "enum" ? f.options?.find((o) => re.test(o)) : fallback;
/** A solid applicant; each check overrides one trait. */
function applicant(overrides: Rule[] = []): { rules: Rule[] } {
  return { rules: [
    ...overrides,
    [/income|earn|salary/i, (f) => (f.value_kind === "number" ? "9000" : undefined)],
    [/smok/i, (f) => (f.value_kind === "boolean" ? "false" : enumOr(/no|never|non/i, "no")(f))],
    [/dog/i, (f) => (f.value_kind === "boolean" ? "false" : undefined)],
    [/pet/i, (f) => (f.value_kind === "boolean" ? "false" : f.value_kind === "number" ? "0" : enumOr(/none|no/i, "none")(f))],
    [/occupant|people|household|living|live/i, (f) => (f.value_kind === "number" && !/income/i.test(f.id + f.label) ? "1" : undefined)],
    [/move|date/i, (f) => (f.value_kind === "date" ? "2027-01-15" : undefined)],
    [/phone/i, "555-0100"],
  ] };
}
const income = (n: number): Rule => [/income|earn|salary/i, (f) => (f.value_kind === "number" ? String(n) : undefined)];
const pet = (kind: "dog" | "cat"): Rule[] => [
  [/dog/i, (f) => (f.value_kind === "boolean" ? String(kind === "dog") : undefined)],
  [/cat/i, (f) => (f.value_kind === "boolean" ? String(kind === "cat") : undefined)],
  [/pet/i, (f) => (f.value_kind === "boolean" ? "true" : f.value_kind === "number" ? "1"
    : f.value_kind === "enum" ? f.options?.find((o) => new RegExp(kind, "i").test(o)) : kind)],
];
const people = (n: number): Rule => [/occupant|people|household|living|live/i, (f) => (f.value_kind === "number" && !/income/i.test(f.id + f.label) ? String(n) : undefined)];
const moveIn = (d: string): Rule => [/move|date/i, (f) => (f.value_kind === "date" ? d : undefined)];
const smoker: Rule = [/smok/i, (f) => (f.value_kind === "boolean" ? "true" : enumOr(/yes|daily|regular|occasion/i, "yes")(f))];

type Expect = [string, ReturnType<typeof applicant>, "qualified" | "rejected"];
const turns: { say: string; expectProposal: boolean; checks?: Expect[] }[] = [
  { say: "Hi! What's the difference between a field and a question here?", expectProposal: false },
  {
    say: "Set up screening for this unit. Applicants need to earn at least 3x the rent, no smokers, cats are fine but no dogs, and no more than 2 people living there.",
    expectProposal: true,
    checks: [
      ["good applicant qualifies", applicant(), "qualified"],
      ["income exactly 3x rent (5550) qualifies", applicant([income(5550)]), "qualified"],
      ["income 5549 rejected", applicant([income(5549)]), "rejected"],
      ["smoker rejected", applicant([smoker]), "rejected"],
      ["cat owner qualifies", applicant(pet("cat")), "qualified"],
      ["dog owner rejected", applicant(pet("dog")), "rejected"],
      ["2 people qualify", applicant([people(2)]), "qualified"],
      ["3 people rejected", applicant([people(3)]), "rejected"],
    ],
  },
  {
    say: "Actually, lower the income requirement to 2.5x rent.",
    expectProposal: true,
    checks: [
      ["income 4625 now qualifies", applicant([income(4625)]), "qualified"],
      ["income 4624 rejected", applicant([income(4624)]), "rejected"],
      ["smoker still rejected", applicant([smoker]), "rejected"],
    ],
  },
  {
    say: "Also ask when they want to move in. It's available January 15, 2027 — anyone who can't move in by two weeks after that is out.",
    expectProposal: true,
    checks: [
      ["move-in Jan 29 qualifies", applicant([moveIn("2027-01-29")]), "qualified"],
      ["move-in Jan 30 rejected", applicant([moveIn("2027-01-30")]), "rejected"],
      ["income 4624 still rejected", applicant([income(4624)]), "rejected"],
    ],
  },
  { say: "If someone has a dog and a cat, what happens right now?", expectProposal: false },
  {
    say: "Please also collect a phone number for their current landlord. Don't reject anyone over it.",
    expectProposal: true,
    checks: [["good applicant still qualifies", applicant(), "qualified"]],
  },
];

async function main() {
  let history: unknown[] = [];
  let total = 0;
  let failures = 0;
  for (const turn of turns) {
    const started = Date.now();
    const res = await runPropertyAgent(key!, { property, messages: [...history, { role: "user", content: turn.say }] }, null, null);
    const lines = (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const done = lines.at(-1);
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    if (done.type !== "done") {
      failures++;
      console.log(`\nLANDLORD: ${turn.say}\n  ERROR: ${done.error}`);
      continue;
    }
    const usd = (done.usages ?? []).reduce((s: number, u: ModelUsage) => s + computeAnthropicCost(u.model, u), 0);
    total += usd;
    const tools = (done.newMessages ?? []).flatMap((m: { content: unknown }) =>
      Array.isArray(m.content) ? m.content.filter((b: { type: string }) => b.type === "tool_use").map((b: { name: string }) => b.name) : []);
    console.log(`\nLANDLORD: ${turn.say}\nAGENT (${seconds}s, $${usd.toFixed(4)}, ${done.debug?.route} → ${done.debug?.model}, tools: ${tools.join(", ") || "none"}):\n  ${String(done.reply).replace(/\n/g, "\n  ")}`);
    history = [...history, { role: "user", content: turn.say }, ...(done.newMessages ?? [])];
    if (!!done.proposal !== turn.expectProposal) {
      failures++;
      console.log(`  FAIL expected ${turn.expectProposal ? "a" : "no"} proposal`);
    }
    if (done.proposal) {
      property = { ...property, ...applyProposalToProperty(property, resultToProposalInput(done.proposal as GeneratePropertyResult)) };
      for (const [name, persona, want] of turn.checks ?? []) {
        const sim = simulate(property, persona);
        const ok = sim.trace.terminal.kind === want;
        if (!ok) failures++;
        console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (got ${sim.trace.terminal.kind}; answers ${JSON.stringify(sim.answers)})`}`);
      }
    }
  }
  console.log(`\nFinal flow:`);
  const show = (qs: Interview["questions"], pad = "  "): void => qs.forEach((q) => {
    console.log(`${pad}- ${q.text} [${q.fieldIds.join(", ")}]`);
    q.branches.forEach((b) => { console.log(`${pad}    if ${b.condition.fieldId} ${b.condition.operator} ${b.condition.value} -> ${b.outcome}`); show(b.subQuestions, pad + "      "); });
  });
  show(property.questions);
  console.log(`Variables: ${property.variables.map((v) => `${v.id}=${v.value}`).join(", ") || "none"}`);
  console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL CHECKS PASSED"} — $${total.toFixed(4)} total`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
