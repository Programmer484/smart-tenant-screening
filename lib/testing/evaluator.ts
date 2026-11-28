import { callClaude, extractText, MODEL, stripCodeFences } from "@/lib/anthropic";
import type { ModelUsage } from "@/lib/pricing";
import type { TestCase, AIQuestionOutput } from "./aiQuestionTestCases";

export type EvaluationResult = {
  pass: boolean;
  score: number;
  summary: string;
  passedRequirements: string[];
  failedRequirements: string[];
  concerns: string[];
  suggestedFixes: string[];
  /** Judge call usage, for cost tracking. */
  usage?: ModelUsage;
};

export const QUESTION_EVALUATION_PROMPT = `You are an expert AI evaluator for a rental application question generation system.
Your job is to strictly evaluate the output of the generation system against a set of explicit requirements.

You will be given:
1. Test Case Name
2. Description & Prompt (context for what was asked)
3. Existing Fields & Questions (the pre-existing schema before generation — may be empty)
4. Requirements (the strict criteria the output MUST meet)
5. Generated Output (JSON object containing proposed fields, questions, rules, etc.)

## Data model notes — read carefully before evaluating

**Operators:** Branch conditions use raw operator symbols in the JSON: "==", "!=", ">", ">=", "<", "<=".
- Boolean fields support both "==" and "!=" operators. "has_pets == true" and "has_pets != false" are equivalent and both valid.
- Number fields support all six operators.
- Date fields support all six operators.
- Text/enum fields support "==" and "!=" only.

**Variable expressions in condition values:** The condition \`value\` field may be a variable expression instead of a plain literal. Valid formats:
- \`{{key}}\` — resolves to the current value of that variable
- \`{{key}} + N\` — variable value plus N days (for date fields) or plus N (for number fields)
- \`{{key}} - N\` — variable value minus N days (for date fields) or minus N (for number fields)
- \`{{key1}} + {{key2}}\` — variable plus another variable (number fields only)

A requirement that says "use the expression \`{{availability_date}} - 30\`" means the condition value string must be literally \`{{availability_date}} - 30\`. Treat any semantically equivalent expression (same variable, same operator, same offset) as passing even if the spacing differs slightly.

**Math in conditions (number fields):** A condition's \`fieldId\` may be an arithmetic expression over number field ids, variables and constants, e.g. \`occupant_1_income + occupant_2_income\` or \`(child_age - 8) * (child_age - 15)\`. This is valid and evaluated at runtime; judge it by what it computes.

**How branches run:** A question's branches are checked in order and only the FIRST matching branch fires. A later branch (e.g. a catch-all reject) never runs when an earlier one matched. A question's branches run only after that question is answered. reject ends the interview; followups asks the sub-questions, then continues with the next question; no match continues. Trace concrete applicants through the branches in order before deciding a rule is wrong.

## Evaluation instructions

- Carefully evaluate the Generated Output against EACH Requirement.
- Be strict about the Requirements. If a requirement says "Must collect a boolean field", check the value_kind in the output.
- Be lenient about exact wording if the meaning is intact, UNLESS the requirement specifies exact wording.
- Evaluate whether the output satisfies the core intent and all requirements.
- Calculate a score from 0 to 100. 100 means all requirements met perfectly. 0 means none met.

Do NOT raise concerns about:
- A field being re-declared in newFields that already appears in the existing schema. The generator receives existing context and should avoid redeclaring, but this is not a requirement failure.
- Value type formatting differences (e.g. "true" vs true, "3000" vs 3000) — as long as the value is semantically correct for the condition, treat it as passing.
- Equivalent boolean expressions: \`== false\` and \`!= true\` are interchangeable for boolean fields.

DO raise concerns about:
- Genuine redundancy: e.g. asking the same information twice (in a top-level question text AND again in a sub-question), or duplicate fields capturing the same data under different names.
- Structural issues that would break the interview flow.
- Hardcoded dates or values where a variable expression was explicitly required.

Return your evaluation ONLY as a valid JSON object matching this schema. Do not include markdown formatting or explanations outside the JSON.
{
  "pass": boolean, // true if ALL requirements are passed, false otherwise
  "score": number, // 0-100
  "summary": string, // short overall explanation
  "passedRequirements": string[], // list of requirements that passed
  "failedRequirements": string[], // list of requirements that failed
  "concerns": string[], // genuine concerns (redundancy, structural issues) — not formatting or redeclaration
  "suggestedFixes": string[] // what the generator should have done instead
}`;

export async function evaluateOutput(
  apiKey: string,
  testCase: Omit<TestCase, "mockOutput">,
  output: AIQuestionOutput
): Promise<EvaluationResult> {
  const variablesBlock = testCase.variables
    ? `\nVariables Context:\n${Object.entries(testCase.variables).map(([k, v]) => `- {{${k}}}: ${v}`).join("\n")}\n`
    : "";

  const existingBlock = (testCase.existingFields?.length || testCase.existingQuestions?.length)
    ? `\nExisting Schema (pre-generation state):\nFields: ${JSON.stringify(testCase.existingFields ?? [])}\nQuestions: ${JSON.stringify(testCase.existingQuestions ?? [])}\n`
    : "\nExisting Schema: (none — generating from scratch)\n";

  const userPrompt = `Test Case Name: ${testCase.name}

Description: ${testCase.description}

Prompt (User Intent): ${testCase.prompt}
${variablesBlock}${existingBlock}
Requirements:
${testCase.requirements.map(r => `- ${r}`).join("\n")}

Generated Output:
${JSON.stringify(output, null, 2)}
`;

  const response = await callClaude(apiKey, {
    system: QUESTION_EVALUATION_PROMPT,
    messages: [{ role: "user", content: userPrompt }],
  });

  const raw = extractText(response);
  const cleaned = stripCodeFences(raw);

  try {
    const parsed = JSON.parse(cleaned) as EvaluationResult;
    return {
      pass: !!parsed.pass,
      score: typeof parsed.score === "number" ? parsed.score : 0,
      summary: parsed.summary || "No summary provided",
      passedRequirements: Array.isArray(parsed.passedRequirements) ? parsed.passedRequirements : [],
      failedRequirements: Array.isArray(parsed.failedRequirements) ? parsed.failedRequirements : [],
      concerns: Array.isArray(parsed.concerns) ? parsed.concerns : [],
      suggestedFixes: Array.isArray(parsed.suggestedFixes) ? parsed.suggestedFixes : [],
      usage: { model: MODEL, ...response.usage },
    };
  } catch (error) {
    throw new Error(`Evaluator returned invalid JSON: ${cleaned}\n\nError: ${(error as Error).message}`);
  }
}
