export type BranchCondition = {
  fieldId: string;
  operator: string;
  value: string;
};

export type BranchOutcome = "continue" | "followups" | "reject";

export const QUESTION_GENERATION_PROMPT = `
QUESTION RULES:
- Prefer FEWER questions: if new fields are on the SAME TOPIC as an existing question, UPDATE that question (return its original "id", merge new fieldIds, revise text). Only create a NEW question when the topic is clearly separate.
- When UPDATING an existing question, return its FULL fieldIds list (existing + new) AND all branches (existing plus any changes). When ADDING a new question, use a new id starting with "q_".
- If a question is being REPLACED or MERGED into another, include the old question's id in "deletedQuestionIds".
- CONDITIONAL FIELDS: Do NOT combine conditionally relevant fields into a single question. For example, do not ask "How many occupants, and what is your relationship?" in one question. Instead, ask "How many occupants?" first, and use a "followups" branch (if total_occupants > 1) to ask for the relationship. This ensures fields are only collected when strictly applicable.
- RECAPTURE: If a follow-up question needs to collect an updated value for a field already captured by an earlier question (e.g. confirming a revised move-in date), reuse that field's ID in "fieldIds" and set "recapture": true on the question. This tells the system to re-ask even if the field is already filled. Only set recapture when the question genuinely needs to update a previously collected value.

BRANCH RULES:
- Each question may have a "branches" array. Add branches ONLY when a specific answer meaningfully changes what happens next.
- Each branch: { "condition": { "fieldId": "...", "operator": "...", "value": "..." }, "outcome": "...", "subQuestions": [...] }
- Outcomes:
    "continue"  — normal flow (rarely needed; omit unless necessary)
    "followups" — ask sub-questions when condition matches (e.g. collect pet details only if has_pets == true)
    "reject"    — immediately reject applicant (clear policy violation). If an outcome is "reject", you CAN optionally include a "customMessage" string explaining why they were rejected.
- subQuestions applies only to "followups". Sub-questions follow the same structure as top-level questions.
- Most questions need NO branches. Keep branches array empty ([]) unless the answer truly changes routing.
- Branch conditions can reference ANY field in the schema, not just the ones the current question captures.
`.trim();

export type Branch = {

  id: string;
  condition: BranchCondition;
  outcome: BranchOutcome;
  subQuestions: Question[];
  customMessage?: string;
};

/**
 * Questions are the tenant-facing collection layer.
 * Each question maps to one or more fields (the truth/data layer).
 * Branches route applicants to different outcomes or follow-up questions
 * based on the values they provide.
 */
export type Question = {
  id: string;
  text: string;
  fieldIds: string[];
  sort_order: number;
  branches: Branch[];
  /** If true, walkTree treats this question's fields as unanswered until it has been explicitly asked, even if those fields were captured by an earlier question. */
  recapture?: boolean;
};

export function toRoman(n: number): string {
  const map: [number, string][] = [
    [1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"],
    [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"],
  ];
  return map.reduce((s, [v, r]) => { while (n >= v) { s += r; n -= v; } return s; }, "");
}

export function computeLabel(indices: number[]): string {
  if (indices.length === 1) return `Q${indices[0] + 1}`;
  if (indices.length === 2) return `Q${indices[0] + 1}${String.fromCharCode(97 + indices[1])}`;
  return `Q${indices[0] + 1}${String.fromCharCode(97 + indices[1])}.${toRoman(indices[2] + 1)}`;
}
