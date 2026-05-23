import type { LandlordField, FieldValueKind } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { AiInstructions, PropertyVariable } from "@/lib/property";
import { evalBranchCondition } from "@/lib/rule-engine";

export function isValidExtraction(
  value: string,
  kind: FieldValueKind,
  options?: string[],
): boolean {
  switch (kind) {
    case "number":  return !isNaN(Number(value));
    case "boolean": return ["true", "false"].includes(value.toLowerCase());
    case "date":    return !isNaN(Date.parse(value));
    case "enum":    return (options ?? []).some((o) => o.toLowerCase() === value.toLowerCase());
    case "text":    return true;
    default:        return true;
  }
}

export type WalkResult = {
  nextQuestion: Question | null;
  branchOutcome: "reject" | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  triggerBranch?: any;
};

export function walkTree(
  qs: Question[],
  fields: LandlordField[],
  answers: Record<string, string>,
  variables: PropertyVariable[] = [],
  completedQIds: Set<string> = new Set(),
): WalkResult {
  const sorted = [...qs].sort((a, b) => a.sort_order - b.sort_order);

  for (const q of sorted) {
    const matchingBranch = q.branches.find((b) =>
      evalBranchCondition(b.condition, fields, answers, variables),
    );
    const outcome = matchingBranch?.outcome ?? "continue";

    if (outcome === "reject") return { nextQuestion: null, branchOutcome: "reject", triggerBranch: matchingBranch };

    if (outcome === "followups" && matchingBranch?.subQuestions.length) {
      const sub = walkTree(matchingBranch.subQuestions, fields, answers, variables, completedQIds);
      if (sub.nextQuestion || sub.branchOutcome) return sub;
    }

    // Recapture questions are treated as unanswered until explicitly completed,
    // even if their fields were filled by an earlier question.
    const allFilled = (q.recapture && !completedQIds.has(q.id))
      ? false
      : q.fieldIds.every((fid) => answers[fid] !== undefined);

    if (!allFilled) {
      return { nextQuestion: q, branchOutcome: null };
    }
  }

  return { nextQuestion: null, branchOutcome: null };
}

export function interpolateVars(text: string, variables: PropertyVariable[]): string {
  if (!variables.length) return text;
  return text.replace(/\{\{([^}]+)\}\}/g, (_, expr) => {
    const m = expr.trim().match(/^([a-z][a-z0-9_]*)(?:\s*([+\-*])\s*(\d+(?:\.\d+)?))?$/);
    if (!m) return `{{${expr}}}`;
    const [, key, op, offsetStr] = m;
    const v = variables.find((x) => x.id === key);
    if (!v) return `{{${expr}}}`;
    
    if (!op) return v.value;
    
    const offsetNum = parseFloat(offsetStr);
    if (v.value_kind === "date") {
      const ts = Date.parse(v.value);
      if (isNaN(ts)) return v.value;
      if (op === "*") return v.value;
      const d = new Date(ts + (op === "+" ? 1 : -1) * offsetNum * 86_400_000);
      return d.toISOString().slice(0, 10);
    }
    if (v.value_kind === "number") {
      const num = Number(v.value);
      if (isNaN(num)) return v.value;
      if (op === "*") return String(num * offsetNum);
      return String(op === "+" ? num + offsetNum : num - offsetNum);
    }
    
    return v.value;
  });
}

export function buildSystemPrompt(
  title: string,
  description: string,
  fields: LandlordField[],
  questions: Question[],
  answers: Record<string, string>,
  ai: AiInstructions,
  variables: PropertyVariable[] = [],
  overrideBranchOutcome?: "reject" | null,
): string {
  const walked = walkTree(questions, fields, answers, variables);
  const nextQuestion = walked.nextQuestion;
  const branchOutcome = overrideBranchOutcome !== undefined ? overrideBranchOutcome : walked.branchOutcome;

  const fieldSchemaBlock = fields.length > 0
    ? fields
        .map((f) => {
          let line = `  - ${f.id}: ${f.value_kind}`;
          if (f.label) line += ` ("${f.label}")`;
          if (f.options?.length) line += `, options: [${f.options.join(", ")}]`;
          const val = answers[f.id];
          line += val !== undefined ? ` = "${val}" ✅` : ` = ? ❌`;
          return line;
        })
        .join("\n")
    : "  None defined.";

  const answeredFields = fields.filter((f) => answers[f.id] !== undefined);

  const questionsBlock = questions.length > 0
    ? [...questions]
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((q, i) => {
          const allFilled = q.fieldIds.every((fid) => answers[fid] !== undefined);
          const status = allFilled ? "✅ done" : "❌ pending";
          return `  ${i + 1}. "${interpolateVars(q.text, variables)}" → fields: [${q.fieldIds.join(", ")}] ${status}`;
        })
        .join("\n")
    : "  None defined.";

  const groundingInstruction =
    "Only answer property questions using the property description above. If the information is not there, say you don't have that detail and suggest contacting the landlord, then redirect the applicant back to the screening questions. Never invent details.";

  let nextInstruction: string;
  if (nextQuestion) {
    const missingFieldIds = nextQuestion.fieldIds.filter((fid) => answers[fid] === undefined);
    const partiallyAnswered = nextQuestion.fieldIds.some((fid) => answers[fid] !== undefined);

    if (partiallyAnswered && missingFieldIds.length > 0) {
      const missingList = missingFieldIds
        .map((fid) => {
          const f = fields.find((x) => x.id === fid);
          return f ? `"${f.label || f.id}" (${f.id}, type: ${f.value_kind})` : fid;
        })
        .join(", ");
      nextInstruction = `FOLLOW-UP REQUIRED: The applicant's previous answer didn't cover all fields. Ask a follow-up to collect these missing fields: ${missingList}. Be conversational — don't just list the fields, ask naturally.`;
    } else {
      const fieldDetails = missingFieldIds
        .map((fid) => {
          const f = fields.find((x) => x.id === fid);
          return f ? `${f.id} (${f.value_kind})` : fid;
        })
        .join(", ");
      nextInstruction = `NEXT QUESTION: Ask exactly this: "${interpolateVars(nextQuestion.text, variables)}". This question collects fields: [${fieldDetails}].`;
    }
  } else if (branchOutcome === "reject") {
    nextInstruction = "Do not ask any more questions. A rejection message will follow in your instructions below.";
  } else {
    nextInstruction =
      "All screening questions have been collected. Do not ask any more questions. Thank the applicant and let them know their application is complete and will be reviewed.";
  }

  let prompt = `You are a rental screening assistant for "${title}".

PROPERTY:
${description}

FIELD SCHEMA (data to collect):
${fieldSchemaBlock}

INTERVIEW QUESTIONS (ask in this order):
${questionsBlock}

STATUS: ${answeredFields.length}/${fields.length} fields collected.`;

  if (ai.style) {
    prompt += `\n\nSTYLE (follow these instructions closely):\n${ai.style}`;
  }

  if (ai.examples?.length) {
    const pairs = ai.examples
      .filter((e) => e.user.trim() && e.assistant.trim())
      .map((e) => `Tenant: "${e.user}"\nYou: "${e.assistant}"`)
      .join("\n\n");
    if (pairs) {
      prompt += `\n\nEXAMPLES (match this tone and style):\n${pairs}`;
    }
  }

  prompt += `\n\nINSTRUCTIONS:
- ${groundingInstruction}
- Extract screening values from each message into the FIELD SCHEMA. Values: plain strings, numbers like "3500", booleans as "true"/"false".
- ${nextInstruction}
- NEVER invent new fields or ask about topics not in the FIELD SCHEMA.
- NEVER deviate from the INTERVIEW QUESTIONS order, EXCEPT to follow up on missing fields from a previous question.`;

  if (ai.style) {
    prompt += `\n- CRITICAL STYLE ENFORCEMENT: You must adopt the following persona/style explicitly: "${ai.style.trim()}". Tone, formatting, and especially length constraints must be followed strictly on every single message.`;
  }

  return prompt;
}
