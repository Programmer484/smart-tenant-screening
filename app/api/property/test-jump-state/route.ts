import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question, Branch } from "@/lib/question";
import type { PropertyVariable } from "@/lib/property";
import { createClient } from "@/lib/supabase/server";
import { resolveExpression, evalBranchCondition } from "@/lib/rule-engine";
import { walkWithAnswers, type WalkTrace } from "@/lib/testing/treeWalker";
import {
  solveConstraints,
  type Constraint,
  type FieldFailure,
} from "@/lib/testing/constraint-solver";

export type { FieldFailure };

type PathStep = { questionId: string; branchId?: string };

// ─── Constraint collection ──────────────────────────────────────────────────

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
): { constraints: Constraint[]; targetText: string | null; targetRecapture: boolean; passedRecapture: string[] } {
  const constraints: Constraint[] = [];
  let list = questions;
  let targetText: string | null = null;
  let targetRecapture = false;
  // Recapture questions the jump walks past: the chat must treat them as already asked.
  const passedRecapture: string[] = [];

  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    const isTargetStep = i === path.length - 1;
    const sortedAtLevel = [...list].sort((a, b) => a.sort_order - b.sort_order);

    for (const q of sortedAtLevel) {
      if (q.id === step.questionId) {
        if (isTargetStep) {
          targetText = q.text;
          targetRecapture = !!q.recapture;
        } else if (q.recapture) {
          passedRecapture.push(q.id);
        }
        const avoid: Constraint["avoid"] = [];
        let satisfy: Constraint["satisfy"];

        // Branches are first-match: only those before the chosen one must not match.
        // A target the walker should pause at is unanswered, so its branches never run.
        for (const b of isTargetStep && !step.branchId ? [] : q.branches) {
          if (b.id === step.branchId) {
            satisfy = {
              branchId: b.id,
              fieldId: b.condition.fieldId,
              operator: b.condition.operator,
              value: resolveBranchValue(b, variables, fields),
            };
            break;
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
          // A recapture target pauses even with its (shared) fields filled, so they needn't be unset.
          requiredFieldIds: isTargetStep && !step.branchId && q.recapture ? [] : q.fieldIds,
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
      if (q.recapture) passedRecapture.push(q.id);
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

  return { constraints, targetText, targetRecapture, passedRecapture };
}

// ─── Validation ─────────────────────────────────────────────────────────────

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
  targetRecapture = false,
  completedQIds: string[] = [],
): FieldFailure[] {
  // Final cross-check: actually walk and ensure we land at the target.
  // Recapture questions on the way count as asked; the target (if recapture) does not.
  const trace = walkWithAnswers(questions, fields, variables, answers, new Set(completedQIds));
  const last = path[path.length - 1];

  if (last.branchId) {
    if (
      trace.terminal.kind === "rejected" &&
      trace.terminal.questionId === last.questionId &&
      trace.terminal.branchId === last.branchId
    ) {
      return [];
    }
    // The chat always asks a recapture question before its branches run, so a jump to
    // one of its reject branches lands paused there with a value that will trigger it.
    if (targetRecapture && trace.terminal.kind === "pending" && trace.terminal.questionId === last.questionId) {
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

// ─── Handler ─────────────────────────────────────────────────────────────────

export type JumpDiagnostics = {
  /** Question IDs in the order the deterministic walker would inspect them. */
  walkOrder: string[];
  /** The compiled constraint chain handed to the solver. */
  constraints: Array<{
    questionId: string;
    questionText: string;
    isTarget: boolean;
    requiredFieldIds: string[];
    satisfy: { fieldId: string; operator: string; value: string } | null;
    avoid: Array<{ fieldId: string; operator: string; value: string; outcome: string }>;
  }>;
  /** What the solver produced (always a single attempt). */
  attempts: Array<{
    label: "solver";
    answers: Record<string, string>;
    failuresAfter: FieldFailure[];
  }>;
  /** Where the deterministic walker actually ends up with the final answers. */
  walker: WalkTrace;
};

export type JumpResponse =
  | { ok: true; scenario: string; answers: Record<string, string>; completedQIds: string[] }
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

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const rec = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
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

  const result = solveJump(fields, questions, variables, path);
  return "error" in result ? NextResponse.json(result, { status: 422 }) : NextResponse.json(result);
}

/** Answers that walk the flow to `path`'s target, or why none exist. Pure, so scripts can fuzz it. */
export function solveJump(
  fields: LandlordField[],
  questions: Question[],
  variables: PropertyVariable[],
  path: PathStep[],
): JumpResponse | { error: string } {
  const { constraints, targetText, targetRecapture, passedRecapture } = collectPathConstraints(questions, path, variables, fields);

  if (constraints.length === 0) {
    return { error: "Could not resolve path against the current question tree." };
  }

  const target = targetText ?? path[path.length - 1].questionId;
  const scenario = path[path.length - 1].branchId
    ? `Test applicant — rejected at "${target}".`
    : `Test applicant — paused at "${target}".`;

  // Solve, then assert: an unsat proof comes back as failures directly; a
  // solved map must still pass the constraint check and the real walker.
  // A walker mismatch here means the constraint compiler above is wrong.
  const { answers, failures: unsat } = solveConstraints(constraints, fields);
  let failures = unsat.length > 0 ? unsat : checkConstraints(constraints, answers, fields);
  if (failures.length === 0) {
    failures = checkWalker(questions, fields, variables, path, answers, targetRecapture, passedRecapture);
  }

  if (failures.length === 0) {
    return { ok: true, scenario, answers, completedQIds: passedRecapture };
  }

  return {
    ok: false,
    scenario,
    lastAnswers: answers,
    failures,
    diagnostics: {
      walkOrder: constraints.map((c) => c.questionId),
      constraints: constraints.map((c) => ({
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
      })),
      attempts: [{ label: "solver", answers: { ...answers }, failuresAfter: failures }],
      walker: walkWithAnswers(questions, fields, variables, answers, new Set(passedRecapture)),
    },
  };
}
