import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question, Branch } from "@/lib/question";
import type { PropertyVariable } from "@/lib/property";
import { callClaude, ClaudeApiError, SONNET_MODEL } from "@/lib/anthropic";
import { createClient } from "@/lib/supabase/server";
import { recordAnthropicUsage } from "@/lib/usage-recorder";
import { resolveExpression, evalBranchCondition } from "@/lib/rule-engine";
import { walkWithAnswers, type WalkTrace } from "@/lib/testing/treeWalker";

type PathStep = { questionId: string; branchId?: string };

// ─── Tools ───────────────────────────────────────────────────────────────────

const FULL_TOOL = {
  name: "test_state",
  description:
    "Return the minimal answers map that routes the deterministic walker to the requested target.",
  input_schema: {
    type: "object" as const,
    properties: {
      scenario: {
        type: "string",
        description: "One-sentence summary of the persona this state implies.",
      },
      answers: {
        type: "object",
        description:
          "Field-id → answer-string map. Booleans 'true'/'false', dates YYYY-MM-DD, numbers numeric strings, enums must match an option exactly.",
        additionalProperties: { type: "string" },
      },
    },
    required: ["scenario", "answers"],
  },
};

const PATCH_TOOL = {
  name: "fix_fields",
  description:
    "Return revised values for ONLY the fields that failed validation in the previous attempt. Other fields are kept as-is.",
  input_schema: {
    type: "object" as const,
    properties: {
      answers: {
        type: "object",
        description:
          "Field-id → revised-answer-string map. Include ONLY the field IDs listed as failing. Booleans 'true'/'false', dates YYYY-MM-DD, numbers numeric strings, enums exact option spelling.",
        additionalProperties: { type: "string" },
      },
    },
    required: ["answers"],
  },
};

// ─── Constraint collection ──────────────────────────────────────────────────

type Constraint = {
  questionId: string;
  questionText: string;
  /** Branches that must not match at this question (otherwise the walker would route off the target path). */
  avoid: Array<{
    branchId: string;
    fieldId: string;
    operator: string;
    value: string;
    outcome: string;
  }>;
  /** When the path takes a specific branch here, that branch's condition must match. */
  satisfy?: {
    branchId: string;
    fieldId: string;
    operator: string;
    value: string;
  };
  /** Fields this question collects. */
  requiredFieldIds: string[];
  /** True for the target step (last constraint). */
  isTarget: boolean;
  /** True if the target step also requires a satisfy (path ends on a branch). */
  targetTakesBranch: boolean;
};

function resolveBranchValue(
  branch: Branch,
  variables: PropertyVariable[],
  fields: LandlordField[],
): string {
  const field = fields.find((f) => f.id === branch.condition.fieldId);
  if (!field) return branch.condition.value;
  return resolveExpression(branch.condition.value, variables, field.value_kind);
}

function collectPathConstraints(
  questions: Question[],
  path: PathStep[],
  variables: PropertyVariable[],
  fields: LandlordField[],
): { constraints: Constraint[]; targetText: string | null } {
  const constraints: Constraint[] = [];
  let list = questions;
  let targetText: string | null = null;

  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    const isTargetStep = i === path.length - 1;
    const sortedAtLevel = [...list].sort((a, b) => a.sort_order - b.sort_order);

    for (const q of sortedAtLevel) {
      if (q.id === step.questionId) {
        if (isTargetStep) targetText = q.text;
        const avoid: Constraint["avoid"] = [];
        let satisfy: Constraint["satisfy"];

        for (const b of q.branches) {
          if (b.id === step.branchId) {
            satisfy = {
              branchId: b.id,
              fieldId: b.condition.fieldId,
              operator: b.condition.operator,
              value: resolveBranchValue(b, variables, fields),
            };
          } else {
            avoid.push({
              branchId: b.id,
              fieldId: b.condition.fieldId,
              operator: b.condition.operator,
              value: resolveBranchValue(b, variables, fields),
              outcome: b.outcome,
            });
          }
        }

        constraints.push({
          questionId: q.id,
          questionText: q.text,
          avoid,
          satisfy,
          requiredFieldIds: q.fieldIds,
          isTarget: isTargetStep,
          targetTakesBranch: isTargetStep && !!step.branchId,
        });

        if (step.branchId) {
          const branch = q.branches.find((b) => b.id === step.branchId);
          if (branch && branch.outcome === "followups") {
            list = branch.subQuestions;
          } else {
            list = [];
          }
        } else {
          list = [];
        }
        break;
      }

      // Question appears before the target in this level — must walk past it.
      // Avoid every reject branch (would terminate here) AND every followups
      // branch (would descend into a sub-tree the walker may pause inside,
      // never reaching the target).
      const avoid: Constraint["avoid"] = q.branches
        .filter((b) => b.outcome === "reject" || b.outcome === "followups")
        .map((b) => ({
          branchId: b.id,
          fieldId: b.condition.fieldId,
          operator: b.condition.operator,
          value: resolveBranchValue(b, variables, fields),
          outcome: b.outcome,
        }));
      constraints.push({
        questionId: q.id,
        questionText: q.text,
        avoid,
        requiredFieldIds: q.fieldIds,
        isTarget: false,
        targetTakesBranch: false,
      });
    }
  }

  return { constraints, targetText };
}

// ─── Validation ─────────────────────────────────────────────────────────────

export type FieldFailure = {
  fieldId: string;
  fieldLabel: string;
  attempted: string | null;
  requirement: string;
  reason: "wrong_value" | "missing" | "should_be_unset";
  questionText: string;
};

function describeOp(op: string): string {
  switch (op) {
    case "==": return "equal to";
    case "!=": return "not equal to";
    case ">":  return "greater than";
    case ">=": return "at least";
    case "<":  return "less than";
    case "<=": return "at most";
    default:   return op;
  }
}

function lookupLabel(fields: LandlordField[], fid: string): string {
  return fields.find((f) => f.id === fid)?.label ?? fid;
}

function checkConstraints(
  constraints: Constraint[],
  answers: Record<string, string>,
  fields: LandlordField[],
): FieldFailure[] {
  const failures: FieldFailure[] = [];

  for (const c of constraints) {
    // 1. Required fields on pre-target steps must be set, or the walker stops early.
    if (!c.isTarget) {
      for (const fid of c.requiredFieldIds) {
        if (answers[fid] === undefined || answers[fid] === "") {
          failures.push({
            fieldId: fid,
            fieldLabel: lookupLabel(fields, fid),
            attempted: null,
            requirement: `needs a value so the walker can move past "${c.questionText}"`,
            reason: "missing",
            questionText: c.questionText,
          });
        }
      }
    }

    // 2. Target step: required fields should NOT be set when pausing here
    //    (we want the walker to stop awaiting answers). Skip when the target
    //    takes a branch (reject), because then the branch field must be set.
    if (c.isTarget && !c.targetTakesBranch) {
      for (const fid of c.requiredFieldIds) {
        if (answers[fid] !== undefined && answers[fid] !== "") {
          failures.push({
            fieldId: fid,
            fieldLabel: lookupLabel(fields, fid),
            attempted: answers[fid],
            requirement: `must NOT be set — the walker should pause at "${c.questionText}" so the landlord can answer it during the chat`,
            reason: "should_be_unset",
            questionText: c.questionText,
          });
        }
      }
    }

    // 3. The satisfy condition (if the path takes a branch at this question).
    if (c.satisfy) {
      const cond = {
        fieldId: c.satisfy.fieldId,
        operator: c.satisfy.operator,
        value: c.satisfy.value,
      };
      // Use variables=[] since we passed pre-resolved literal values.
      if (!evalBranchCondition(cond, fields, answers, [])) {
        failures.push({
          fieldId: c.satisfy.fieldId,
          fieldLabel: lookupLabel(fields, c.satisfy.fieldId),
          attempted: answers[c.satisfy.fieldId] ?? null,
          requirement: `must be ${describeOp(c.satisfy.operator)} ${c.satisfy.value}`,
          reason: answers[c.satisfy.fieldId] === undefined ? "missing" : "wrong_value",
          questionText: c.questionText,
        });
      }
    }

    // 4. Avoid conditions must NOT match (otherwise the walker routes off path).
    for (const a of c.avoid) {
      const cond = {
        fieldId: a.fieldId,
        operator: a.operator,
        value: a.value,
      };
      if (evalBranchCondition(cond, fields, answers, [])) {
        failures.push({
          fieldId: a.fieldId,
          fieldLabel: lookupLabel(fields, a.fieldId),
          attempted: answers[a.fieldId] ?? null,
          requirement: `must NOT be ${describeOp(a.operator)} ${a.value} (would route → ${a.outcome})`,
          reason: "wrong_value",
          questionText: c.questionText,
        });
      }
    }
  }

  return failures;
}

function checkWalker(
  questions: Question[],
  fields: LandlordField[],
  variables: PropertyVariable[],
  path: PathStep[],
  answers: Record<string, string>,
): FieldFailure[] {
  // Final cross-check: actually walk and ensure we land at the target.
  const trace = walkWithAnswers(questions, fields, variables, answers);
  const last = path[path.length - 1];

  if (last.branchId) {
    if (
      trace.terminal.kind === "rejected" &&
      trace.terminal.questionId === last.questionId &&
      trace.terminal.branchId === last.branchId
    ) {
      return [];
    }
  } else {
    if (trace.terminal.kind === "pending" && trace.terminal.questionId === last.questionId) {
      return [];
    }
  }

  // Walker disagrees with constraint check — surface a generic failure so the
  // UI shows something rather than silently proceeding.
  return [
    {
      fieldId: "(walker)",
      fieldLabel: "(walker mismatch)",
      attempted: null,
      requirement: `walker terminal: ${
        trace.terminal.kind === "qualified"
          ? "qualified (walked past every question)"
          : trace.terminal.kind === "rejected"
            ? `rejected at ${trace.terminal.questionId} via ${trace.terminal.branchId}`
            : `pending at ${trace.terminal.questionId}, missing ${trace.terminal.missingFieldIds.join(", ") || "no fields"}`
      }`,
      reason: "wrong_value",
      questionText: "(deterministic walker)",
    },
  ];
}

// ─── Prompt building ─────────────────────────────────────────────────────────

function fieldSummaryLine(fields: LandlordField[], fid: string): string {
  const f = fields.find((x) => x.id === fid);
  if (!f) return `  - ${fid} (unknown field)`;
  let line = `  - ${fid} (${f.value_kind})`;
  if (f.label) line += ` — "${f.label}"`;
  if (f.options?.length) line += ` options: [${f.options.join(", ")}]`;
  return line;
}

function buildInitialPrompt(
  targetText: string | null,
  constraints: Constraint[],
  referencedFieldIds: string[],
  fields: LandlordField[],
): string {
  const constraintBlock = constraints
    .map((c, idx) => {
      const lines: string[] = [];
      lines.push(`Step ${idx + 1}: question "${c.questionText}" (${c.questionId})`);
      if (c.isTarget) lines.push("  (this is the TARGET step)");
      if (c.isTarget && !c.targetTakesBranch) {
        lines.push(`  PROVIDE VALUES for fields BEFORE this step only. Do NOT set: [${c.requiredFieldIds.join(", ") || "(none)"}] — walker must pause here.`);
      } else {
        lines.push(`  Required fields to set: [${c.requiredFieldIds.join(", ") || "(none)"}]`);
      }
      if (c.satisfy) {
        lines.push(`  MUST satisfy: ${c.satisfy.fieldId} ${c.satisfy.operator} ${c.satisfy.value}`);
      }
      for (const a of c.avoid) {
        const consequence =
          a.outcome === "reject"
            ? "would reject the applicant here"
            : a.outcome === "followups"
              ? "would divert into a sub-question tree, never reaching the target"
              : `would route → ${a.outcome}`;
        lines.push(`  MUST NOT match: ${a.fieldId} ${a.operator} ${a.value}  (${consequence})`);
      }
      return lines.join("\n");
    })
    .join("\n\n");

  const fieldsBlock = referencedFieldIds.map((fid) => fieldSummaryLine(fields, fid)).join("\n");

  const lastConstraint = constraints[constraints.length - 1];
  const goal = lastConstraint?.targetTakesBranch
    ? `Walker must REJECT at "${lastConstraint.questionText}" via the satisfied branch.`
    : `Walker must PAUSE awaiting answers at "${targetText ?? lastConstraint?.questionText}".`;

  return `You produce a minimal applicant state that routes a deterministic question-tree walker to a specific node.

GOAL: ${goal}

CONSTRAINTS (in walker order):
${constraintBlock}

RELEVANT FIELDS:
${fieldsBlock}

RULES:
- Return values ONLY for fields above. Do not invent field IDs.
- Every "MUST satisfy" condition must be TRUE given your values; every "MUST NOT match" condition must be FALSE.
- For PAUSE goal: do NOT set the target step's required fields.
- For REJECT goal: DO set the target step's required field that satisfies the reject branch's condition.
- Values must match each field's value_kind: booleans "true"/"false", dates YYYY-MM-DD, numbers numeric strings, enums exact option spelling.
- Be realistic, not adversarial.

Respond via the test_state tool only.`;
}

function buildRetryPrompt(
  failures: FieldFailure[],
  previousAnswers: Record<string, string>,
  fields: LandlordField[],
): string {
  const failBlock = failures
    .map((f) => {
      const attempted = f.attempted === null
        ? "(not set)"
        : `"${f.attempted}"`;
      return `  - ${f.fieldId} (${lookupLabel(fields, f.fieldId)}): you set it to ${attempted}, but it ${f.requirement}.`;
    })
    .join("\n");

  const failingIds = new Set(failures.map((f) => f.fieldId).filter((id) => id !== "(walker)"));
  const failingIdList = [...failingIds].join(", ") || "(see above)";
  const failingFieldsBlock = [...failingIds]
    .map((fid) => fieldSummaryLine(fields, fid))
    .join("\n");

  return `Your previous attempt did not satisfy these constraints:

${failBlock}

Your previous full answers map was:
${JSON.stringify(previousAnswers, null, 2)}

Return REVISED values via the fix_fields tool, ONLY for these field IDs: ${failingIdList}

Fields needing fixing:
${failingFieldsBlock}

Rules:
- Output ONLY the failing field IDs. Other fields keep their previous values automatically.
- For "must NOT be set" failures, omit that field from your output (we will remove it).
- For "must be …" failures, output a value that satisfies the requirement and matches the field's value_kind.
- Pick realistic values — do not just flip booleans without considering the persona.`;
}

// ─── Handler ─────────────────────────────────────────────────────────────────

export type JumpDiagnostics = {
  /** Question IDs in the order the deterministic walker would inspect them. */
  walkOrder: string[];
  /** The compiled constraint chain we handed the model. */
  constraints: Array<{
    questionId: string;
    questionText: string;
    isTarget: boolean;
    requiredFieldIds: string[];
    satisfy: { fieldId: string; operator: string; value: string } | null;
    avoid: Array<{ fieldId: string; operator: string; value: string; outcome: string }>;
  }>;
  /** What the model produced on each attempt (post-normalization). */
  attempts: Array<{
    label: "initial" | "retry";
    answers: Record<string, string>;
    failuresAfter: FieldFailure[];
  }>;
  /** Where the deterministic walker actually ends up with the final answers. */
  walker: WalkTrace;
};

export type JumpResponse =
  | { ok: true; scenario: string; answers: Record<string, string> }
  | {
      ok: false;
      failures: FieldFailure[];
      lastAnswers: Record<string, string>;
      scenario: string;
      diagnostics: JumpDiagnostics;
    };

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const key = process.env.CLAUDE_API_KEY;
  if (!key) {
    return NextResponse.json({ error: "CLAUDE_API_KEY is not set" }, { status: 500 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const rec = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const propertyId = typeof rec.propertyId === "string" ? rec.propertyId : null;
  const fields = Array.isArray(rec.fields) ? (rec.fields as LandlordField[]) : [];
  const questions = Array.isArray(rec.questions)
    ? (rec.questions as Question[]).map((q) => ({ ...q, branches: q.branches ?? [] }))
    : [];
  const variables = Array.isArray(rec.variables) ? (rec.variables as PropertyVariable[]) : [];
  const path: PathStep[] = Array.isArray(rec.path)
    ? (rec.path as unknown[])
        .filter((x): x is PathStep =>
          typeof x === "object" && x !== null && typeof (x as PathStep).questionId === "string",
        )
        .map((x) => ({ questionId: x.questionId, branchId: x.branchId }))
    : [];

  if (path.length === 0) {
    return NextResponse.json({ error: "Empty path" }, { status: 400 });
  }
  if (fields.length === 0 || questions.length === 0) {
    return NextResponse.json({ error: "Property has no fields/questions" }, { status: 422 });
  }

  const { constraints, targetText } = collectPathConstraints(questions, path, variables, fields);

  if (constraints.length === 0) {
    return NextResponse.json(
      { error: "Could not resolve path against the current question tree." },
      { status: 422 },
    );
  }

  const knownFieldIds = new Set(fields.map((f) => f.id));
  const referencedFieldIds = (() => {
    const ids = new Set<string>();
    for (const c of constraints) {
      for (const fid of c.requiredFieldIds) ids.add(fid);
      if (c.satisfy) ids.add(c.satisfy.fieldId);
      for (const a of c.avoid) ids.add(a.fieldId);
    }
    return [...ids];
  })();

  // Diagnostics accumulator — populated as we go so any failure exit can attach it.
  const constraintsForDiag: JumpDiagnostics["constraints"] = constraints.map((c) => ({
    questionId: c.questionId,
    questionText: c.questionText,
    isTarget: c.isTarget,
    requiredFieldIds: c.requiredFieldIds,
    satisfy: c.satisfy
      ? { fieldId: c.satisfy.fieldId, operator: c.satisfy.operator, value: c.satisfy.value }
      : null,
    avoid: c.avoid.map((a) => ({
      fieldId: a.fieldId,
      operator: a.operator,
      value: a.value,
      outcome: a.outcome,
    })),
  }));
  const attempts: JumpDiagnostics["attempts"] = [];

  const buildDiagnostics = (finalAnswers: Record<string, string>): JumpDiagnostics => ({
    walkOrder: constraints.map((c) => c.questionId),
    constraints: constraintsForDiag,
    attempts,
    walker: walkWithAnswers(questions, fields, variables, finalAnswers),
  });

  // ── Trivial case: empty answers already satisfy the path. ───────────────
  // Most commonly: the target is the first question, so there's nothing to
  // pre-answer — the chat should just start there.
  {
    const emptyFailures = checkConstraints(constraints, {}, fields);
    const trivial =
      emptyFailures.length === 0 &&
      checkWalker(questions, fields, variables, path, {}).length === 0;
    if (trivial) {
      return NextResponse.json({
        ok: true,
        scenario: `Fresh applicant — paused at "${targetText ?? path[path.length - 1].questionId}".`,
        answers: {},
      } satisfies JumpResponse);
    }
  }

  // ── Attempt 1: full generation ───────────────────────────────────────────
  const initialSystem = buildInitialPrompt(targetText, constraints, referencedFieldIds, fields);

  let attempt1Response;
  try {
    attempt1Response = await callClaude(key, {
      model: SONNET_MODEL,
      system: initialSystem,
      messages: [{ role: "user", content: "Produce the state now." }],
      tools: [FULL_TOOL],
      tool_choice: { type: "tool", name: "test_state" },
      max_tokens: 1024,
    });
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  if (attempt1Response.usage) {
    void recordAnthropicUsage({
      userId: user.id,
      propertyId,
      source: "landlord_chat",
      model: SONNET_MODEL,
      usage: attempt1Response.usage,
      metadata: { feature: "test_lab", phase: "jump_state", attempt: 0 },
    });
  }

  const attempt1Block = attempt1Response.content?.find((b) => b.type === "tool_use");
  const attempt1Input =
    (attempt1Block && attempt1Block.type === "tool_use" ? attempt1Block.input : undefined) as
      | { scenario?: string; answers?: Record<string, unknown> }
      | undefined;

  const scenario = typeof attempt1Input?.scenario === "string" ? attempt1Input.scenario.trim() : "";

  const answers: Record<string, string> = {};
  if (attempt1Input?.answers && typeof attempt1Input.answers === "object") {
    for (const [fid, value] of Object.entries(attempt1Input.answers)) {
      if (!knownFieldIds.has(fid)) continue;
      if (value === null || value === undefined) continue;
      const stringValue = String(value).trim();
      if (stringValue === "") continue;
      answers[fid] = stringValue;
    }
  }

  if (Object.keys(answers).length === 0 && referencedFieldIds.length > 0) {
    // Edge case: AI returned an empty map. Treat every required field as missing.
    const emptyFailures: FieldFailure[] = referencedFieldIds.map((fid) => ({
      fieldId: fid,
      fieldLabel: lookupLabel(fields, fid),
      attempted: null,
      requirement: "field not provided by the AI",
      reason: "missing" as const,
      questionText: "(initial generation)",
    }));
    attempts.push({ label: "initial", answers: {}, failuresAfter: emptyFailures });
    return NextResponse.json({
      ok: false,
      scenario,
      lastAnswers: {},
      failures: emptyFailures,
      diagnostics: buildDiagnostics({}),
    } satisfies JumpResponse);
  }

  // Check constraint failures.
  let failures = checkConstraints(constraints, answers, fields);

  // If the constraints pass, also run the walker cross-check.
  if (failures.length === 0) {
    failures = checkWalker(questions, fields, variables, path, answers);
  }
  attempts.push({ label: "initial", answers: { ...answers }, failuresAfter: failures });

  if (failures.length === 0) {
    return NextResponse.json({ ok: true, scenario, answers } satisfies JumpResponse);
  }

  // ── Attempt 2: targeted retry on failing fields only ─────────────────────
  // For "should_be_unset" failures, just remove those fields locally — no need
  // to ask the AI to do this.
  const removedKeys = new Set<string>();
  for (const f of failures) {
    if (f.reason === "should_be_unset") {
      delete answers[f.fieldId];
      removedKeys.add(f.fieldId);
    }
  }
  // Re-check after local removal.
  let remainingFailures = checkConstraints(constraints, answers, fields);
  if (remainingFailures.length === 0) {
    remainingFailures = checkWalker(questions, fields, variables, path, answers);
  }
  if (remainingFailures.length === 0) {
    return NextResponse.json({ ok: true, scenario, answers } satisfies JumpResponse);
  }

  const fixableFailures = remainingFailures.filter((f) => f.fieldId !== "(walker)");
  if (fixableFailures.length === 0) {
    // Only walker-level failure with no specific field — can't retry meaningfully.
    return NextResponse.json({
      ok: false,
      scenario,
      lastAnswers: answers,
      failures: remainingFailures,
      diagnostics: buildDiagnostics(answers),
    } satisfies JumpResponse);
  }

  const retrySystem = buildRetryPrompt(fixableFailures, answers, fields);

  let attempt2Response;
  try {
    attempt2Response = await callClaude(key, {
      model: SONNET_MODEL,
      system: retrySystem,
      messages: [{ role: "user", content: "Provide revised values for the failing fields now." }],
      tools: [PATCH_TOOL],
      tool_choice: { type: "tool", name: "fix_fields" },
      max_tokens: 512,
    });
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  if (attempt2Response.usage) {
    void recordAnthropicUsage({
      userId: user.id,
      propertyId,
      source: "landlord_chat",
      model: SONNET_MODEL,
      usage: attempt2Response.usage,
      metadata: { feature: "test_lab", phase: "jump_state", attempt: 1 },
    });
  }

  const attempt2Block = attempt2Response.content?.find((b) => b.type === "tool_use");
  const attempt2Input =
    (attempt2Block && attempt2Block.type === "tool_use" ? attempt2Block.input : undefined) as
      | { answers?: Record<string, unknown> }
      | undefined;

  const failingFieldSet = new Set(fixableFailures.map((f) => f.fieldId));
  if (attempt2Input?.answers && typeof attempt2Input.answers === "object") {
    for (const [fid, value] of Object.entries(attempt2Input.answers)) {
      if (!failingFieldSet.has(fid)) continue; // Ignore fields the AI shouldn't be revising
      if (value === null || value === undefined) continue;
      const stringValue = String(value).trim();
      if (stringValue === "") {
        delete answers[fid];
      } else {
        answers[fid] = stringValue;
      }
    }
  }

  // Re-validate.
  let finalFailures = checkConstraints(constraints, answers, fields);
  if (finalFailures.length === 0) {
    finalFailures = checkWalker(questions, fields, variables, path, answers);
  }
  attempts.push({ label: "retry", answers: { ...answers }, failuresAfter: finalFailures });

  if (finalFailures.length === 0) {
    return NextResponse.json({ ok: true, scenario, answers } satisfies JumpResponse);
  }

  return NextResponse.json({
    ok: false,
    scenario,
    lastAnswers: answers,
    failures: finalFailures,
    diagnostics: buildDiagnostics(answers),
  } satisfies JumpResponse);
}
