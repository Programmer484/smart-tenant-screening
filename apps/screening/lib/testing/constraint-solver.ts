/**
 * Deterministic solver for the test-lab "jump to state" feature.
 *
 * Input is the constraint chain compiled by app/api/property/test-jump-state
 * (a conjunction of single-field comparisons over a flat schema). Output is an
 * answers map that satisfies it, or a FieldFailure per field whose constraints
 * provably contradict each other.
 *
 * ponytail: instead of an explicit interval-set domain, each field gets a small
 * finite candidate set (every literal it is compared against, ±1 step, and the
 * midpoints between literals — or the enum options / booleans). For conjunctions
 * of comparisons against literals at least one candidate lands in every
 * non-empty cell of the number line, so filtering candidates through
 * evalBranchCondition is exact while reusing the rule engine's real semantics.
 */
import type { LandlordField } from "../landlord-field";
import { evalBranchCondition, evaluateExpression, extractTokens } from "../rule-engine";

export type Constraint = {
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

export type FieldFailure = {
  fieldId: string;
  fieldLabel: string;
  attempted: string | null;
  requirement: string;
  reason: "wrong_value" | "missing" | "should_be_unset";
  questionText: string;
};

/** One condition that must evaluate to `want`. */
type Pred = {
  fieldId: string;
  operator: string;
  value: string;
  want: boolean;
  why: string;
  questionText: string;
};

const DAY = 86_400_000;

function holds(p: Pred, fields: LandlordField[], answers: Record<string, string>): boolean {
  return evalBranchCondition(p, fields, answers, []) === p.want;
}

/** Mirrors evalBranchCondition: a bare field id is "simple" (missing ⇒ false); anything else is math (missing ⇒ 0). */
function isSimple(p: Pred): boolean {
  return extractTokens(p.fieldId).fields[0] === p.fieldId;
}

function candidates(field: LandlordField | undefined, literals: string[]): string[] {
  const kind = field?.value_kind ?? "text";
  if (kind === "boolean") return ["true", "false"];
  if (kind === "enum" && field?.options?.length) return field.options;
  if (kind === "number" || kind === "date") {
    const isDate = kind === "date";
    const toNum = (s: string) => (isDate ? Math.floor(Date.parse(s) / DAY) : Number(s));
    const fmt = (n: number) => (isDate ? new Date(n * DAY).toISOString().slice(0, 10) : String(n));
    const pts = [...new Set(literals.map(toNum).filter(Number.isFinite))].sort((a, b) => a - b);
    // Bounds first (closed ends), then ±1 (open ends), then midpoints (gaps narrower than 1).
    const mids = isDate ? [] : pts.slice(1).map((p, i) => (pts[i] + p) / 2);
    const fallback = isDate ? toNum("2025-01-01") : 1;
    return [...pts, ...pts.flatMap((p) => [p - 1, p + 1]), ...mids, fallback].map(fmt);
  }
  return [...literals, "Test value", "other"];
}

export function solveConstraints(
  constraints: Constraint[],
  fields: LandlordField[],
): { answers: Record<string, string>; failures: FieldFailure[] } {
  const preds: Pred[] = [];
  const mustSet = new Map<string, string>(); // fieldId → question that needs it answered
  const forbidden = new Map<string, string>(); // fieldId → target question that must pause on it

  for (const c of constraints) {
    for (const fid of c.requiredFieldIds) {
      if (c.isTarget && !c.targetTakesBranch) forbidden.set(fid, c.questionText);
      // A question's branches only run once all its fields are answered, so a
      // target branch needs the whole question filled, not just its condition field.
      else if ((!c.isTarget || c.targetTakesBranch) && !mustSet.has(fid)) mustSet.set(fid, c.questionText);
    }
    const s = c.satisfy;
    if (s) {
      preds.push({ ...s, want: true, why: `must be ${s.operator} ${s.value} (branch ${s.branchId})`, questionText: c.questionText });
    }
    for (const a of c.avoid) {
      preds.push({ ...a, want: false, why: `must NOT be ${a.operator} ${a.value} (avoid ${a.branchId} → ${a.outcome})`, questionText: c.questionText });
    }
  }

  const answers: Record<string, string> = {};
  const failures: FieldFailure[] = [];
  const label = (fid: string) => fields.find((f) => f.id === fid)?.label ?? fid;
  const ownPreds = (fid: string) => preds.filter((p) => isSimple(p) && p.fieldId === fid);
  const fail = (fieldId: string, requirement: string, questionText: string, reason: FieldFailure["reason"] = "wrong_value") =>
    failures.push({ fieldId, fieldLabel: label(fieldId), attempted: null, requirement, reason, questionText });

  // 1. Simple-LHS predicates: per-field domain intersection.
  const fieldIds = new Set([...mustSet.keys(), ...preds.filter(isSimple).map((p) => p.fieldId)]);
  for (const fid of fieldIds) {
    const own = ownPreds(fid);
    const setter = own.find((p) => p.want);
    const need = mustSet.has(fid) || !!setter;
    if (forbidden.has(fid)) {
      if (need) {
        const why = mustSet.has(fid)
          ? `must be set to move past "${mustSet.get(fid)}"`
          : `${setter!.why} at "${setter!.questionText}"`;
        fail(fid, `${why} AND must stay unset so the walker pauses at "${forbidden.get(fid)}" — impossible`, forbidden.get(fid)!, "should_be_unset");
      }
      continue;
    }
    // Unset falsifies every simple-LHS condition (even `!=`), so avoids alone never force a value.
    if (!need) continue;

    const field = fields.find((f) => f.id === fid);
    const cands = candidates(field, own.map((p) => p.value));
    const sat = (ps: Pred[]) => cands.find((v) => ps.every((p) => holds(p, fields, { [fid]: v })));
    const pick = sat(own);
    if (pick !== undefined) {
      answers[fid] = pick;
      continue;
    }
    // Proven empty: name the smallest contradicting subset (one or two predicates, else all of them).
    let culprits = own;
    search: for (let i = 0; i < own.length; i++) {
      for (let j = i; j < own.length; j++) {
        if (sat([own[i], own[j]]) === undefined) {
          culprits = i === j ? [own[i]] : [own[i], own[j]];
          break search;
        }
      }
    }
    const parts = culprits.map((p) => `${p.why} at "${p.questionText}"`);
    if (culprits.every((p) => !p.want)) parts.unshift(`must be set to move past "${mustSet.get(fid)}"`);
    fail(fid, `${parts.join(" AND ")} — impossible`, culprits[0].questionText);
  }

  // 2. Math-expression LHS (missing fields count as 0): if the current answers
  //    don't already satisfy it, solve for one number field in the expression.
  // ponytail: one pass, one field per expression; a later fix that breaks an
  // earlier expression is caught by the route's checkConstraints assertion.
  for (const p of preds.filter((q) => !isSimple(q))) {
    if (holds(p, fields, answers)) continue;
    const fixed = extractTokens(p.fieldId).fields.some((fid) => {
      const field = fields.find((f) => f.id === fid);
      if (field?.value_kind !== "number" || forbidden.has(fid)) return false;
      const at = (x: number) =>
        Number(evaluateExpression(p.fieldId, fields, { ...answers, [fid]: String(x) }, [], "number"));
      const slope = at(1) - at(0);
      if (!slope) return false;
      const root = (Number(p.value) - at(0)) / slope;
      const roots = [root, Math.floor(root), Math.ceil(root)].map(String);
      const own = ownPreds(fid);
      // ponytail: linear roots miss non-linear expressions like (age - 8) * (15 - age), so fall
      // back to small integers; widen the range if thresholds ever exceed it.
      const small = Array.from({ length: 201 }, (_, i) => String(i));
      const pick = candidates(field, [...own.map((q) => q.value), ...roots, ...small]).find((v) =>
        [...own, p].every((q) => holds(q, fields, { ...answers, [fid]: v })),
      );
      if (pick === undefined) return false;
      answers[fid] = pick;
      return true;
    });
    if (!fixed) fail(p.fieldId, `${p.why} at "${p.questionText}" — no value for its fields satisfies this`, p.questionText);
  }

  return { answers, failures };
}
