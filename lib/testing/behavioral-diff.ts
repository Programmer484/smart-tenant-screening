import type { LandlordField } from "../landlord-field";
import type { Question, Branch, BranchOutcome } from "../question";
import type { PropertyVariable } from "../property";
import { enumeratePaths } from "./treeWalker";

/**
 * The subset of property state that determines applicant-facing behavior. The
 * behavioral diff is computed purely from these three collections on the
 * "before" and "after" trees — no network, no mutation.
 */
export type BehavioralState = {
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
};

/** One condition along a path, pre-resolved for display (field label + value). */
export type ConditionRef = {
  questionId: string;
  branchId: string;
  fieldId: string;
  operator: string;
  /** Raw condition value ({{var}} tokens intact) — used for stable keying. */
  rawValue: string;
  /** {{var}} tokens resolved to their variable values, for display. */
  value: string;
  /** Field label (falls back to the field id). */
  label: string;
};

export type RejectPathEntry = {
  /** Ordered condition chain (fired branches) that reaches this rejection. */
  conditions: ConditionRef[];
  /** The reject branch's custom message, if any. */
  message: string | null;
  /** Stable semantic key (raw condition chain) for before/after matching. */
  key: string;
};

export type QuestionRef = { id: string; text: string };

export type OutcomeChange = {
  questionId: string;
  questionText: string;
  condition: ConditionRef;
  before: BranchOutcome;
  after: BranchOutcome;
};

export type BehavioralDiff = {
  /** Reject paths present after but not before — highest-stakes changes. */
  rejectPathsAdded: RejectPathEntry[];
  /** Reject paths present before but not after. */
  rejectPathsRemoved: RejectPathEntry[];
  questionsAdded: QuestionRef[];
  questionsRemoved: QuestionRef[];
  /** True when the surviving (common) questions changed relative order. */
  reordered: boolean;
  /** Branch-outcome flips on branches that survive in both trees. */
  outcomeChanges: OutcomeChange[];
  /** True when path enumeration hit its cap on either tree (coverage incomplete). */
  truncated: boolean;
  hasChanges: boolean;
};

// ─── helpers (computation) ───────────────────────────────────────────────────

function findQuestionDeep(questions: Question[], id: string): Question | null {
  for (const q of questions) {
    if (q.id === id) return q;
    for (const b of q.branches) {
      const found = findQuestionDeep(b.subQuestions, id);
      if (found) return found;
    }
  }
  return null;
}

function fieldLabelOf(fieldId: string, fields: LandlordField[]): string {
  return fields.find((f) => f.id === fieldId)?.label || fieldId;
}

/** Resolve {{var}} (and simple {{var}} +/-/* N math) tokens to variable values. */
function resolveValue(value: string, variables: PropertyVariable[]): string {
  return value.replace(
    /\{\{([a-z][a-z0-9_]*)(?:\s*([+\-*])\s*(\d+(?:\.\d+)?))?\}\}/g,
    (whole, key: string, op: string | undefined, num: string | undefined) => {
      const v = variables.find((x) => x.id === key);
      if (!v) return whole;
      if (!op || num === undefined) return v.value;
      const base = Number(v.value);
      const off = Number(num);
      if (isNaN(base) || isNaN(off)) return v.value;
      if (op === "+") return String(base + off);
      if (op === "-") return String(base - off);
      return String(base * off);
    },
  );
}

function condSig(c: { fieldId: string; operator: string; value: string }): string {
  return `${c.fieldId}|${c.operator}|${c.value}`;
}

function toConditionRef(state: BehavioralState, questionId: string, branch: Branch): ConditionRef {
  return {
    questionId,
    branchId: branch.id,
    fieldId: branch.condition.fieldId,
    operator: branch.condition.operator,
    rawValue: branch.condition.value,
    value: resolveValue(branch.condition.value, state.variables),
    label: fieldLabelOf(branch.condition.fieldId, state.fields),
  };
}

/** Collect every reject path in the tree, keyed by its raw condition chain. */
function collectRejectPaths(state: BehavioralState, limit: number): { map: Map<string, RejectPathEntry>; truncated: boolean } {
  const { paths, truncated } = enumeratePaths(state.questions, limit);
  const map = new Map<string, RejectPathEntry>();

  for (const p of paths) {
    const terminal = p.terminal;
    if (terminal.kind !== "rejected") continue;
    const conditions: ConditionRef[] = [];
    for (const d of p.decisions) {
      if (d.branchId == null) continue;
      const q = findQuestionDeep(state.questions, d.questionId);
      const b = q?.branches.find((x) => x.id === d.branchId);
      if (!q || !b) continue;
      conditions.push(toConditionRef(state, q.id, b));
    }
    const tq = findQuestionDeep(state.questions, terminal.questionId);
    const tb = tq?.branches.find((x) => x.id === terminal.branchId);
    const message = (tb?.customMessage && tb.customMessage.trim()) || null;
    const key = conditions.map((c) => `${c.fieldId}|${c.operator}|${c.rawValue}`).join(" & ") || "(always)";
    if (!map.has(key)) map.set(key, { conditions, message, key });
  }

  return { map, truncated };
}

/** Flatten the tree into the order the walker would encounter questions. */
function walkOrder(questions: Question[]): QuestionRef[] {
  const out: QuestionRef[] = [];
  const visit = (qs: Question[]) => {
    for (const q of [...qs].sort((a, b) => a.sort_order - b.sort_order)) {
      out.push({ id: q.id, text: q.text });
      for (const b of q.branches) visit(b.subQuestions);
    }
  };
  visit(questions);
  return out;
}

function flatten(questions: Question[]): Map<string, Question> {
  const map = new Map<string, Question>();
  const visit = (qs: Question[]) => {
    for (const q of qs) {
      map.set(q.id, q);
      for (const b of q.branches) visit(b.subQuestions);
    }
  };
  visit(questions);
  return map;
}

/**
 * Compute what changes for applicants between two trees. Reject-path changes are
 * derived from full path enumeration; question adds/removes/reorders are derived
 * from walk order; outcome changes are branch-level flips on surviving branches.
 */
export function computeBehavioralDiff(
  before: BehavioralState,
  after: BehavioralState,
  limit = 24,
): BehavioralDiff {
  const beforeRejects = collectRejectPaths(before, limit);
  const afterRejects = collectRejectPaths(after, limit);

  const rejectPathsAdded: RejectPathEntry[] = [];
  for (const [key, entry] of afterRejects.map) {
    if (!beforeRejects.map.has(key)) rejectPathsAdded.push(entry);
  }
  const rejectPathsRemoved: RejectPathEntry[] = [];
  for (const [key, entry] of beforeRejects.map) {
    if (!afterRejects.map.has(key)) rejectPathsRemoved.push(entry);
  }

  const beforeOrder = walkOrder(before.questions);
  const afterOrder = walkOrder(after.questions);
  const beforeIds = new Set(beforeOrder.map((q) => q.id));
  const afterIds = new Set(afterOrder.map((q) => q.id));

  const questionsAdded = afterOrder.filter((q) => !beforeIds.has(q.id));
  const questionsRemoved = beforeOrder.filter((q) => !afterIds.has(q.id));

  // Reorder: compare the relative order of the questions common to both.
  const commonBefore = beforeOrder.filter((q) => afterIds.has(q.id)).map((q) => q.id);
  const commonAfter = afterOrder.filter((q) => beforeIds.has(q.id)).map((q) => q.id);
  const reordered = commonBefore.join(">") !== commonAfter.join(">");

  // Outcome changes: branches (matched by condition) whose outcome flipped.
  const beforeFlat = flatten(before.questions);
  const afterFlat = flatten(after.questions);
  const outcomeChanges: OutcomeChange[] = [];
  for (const [id, aq] of afterFlat) {
    const bq = beforeFlat.get(id);
    if (!bq) continue;
    const beforeBySig = new Map(bq.branches.map((b) => [condSig(b.condition), b]));
    for (const ab of aq.branches) {
      const bb = beforeBySig.get(condSig(ab.condition));
      if (bb && bb.outcome !== ab.outcome) {
        outcomeChanges.push({
          questionId: id,
          questionText: aq.text,
          condition: toConditionRef(after, id, ab),
          before: bb.outcome,
          after: ab.outcome,
        });
      }
    }
  }

  const truncated = beforeRejects.truncated || afterRejects.truncated;
  const hasChanges =
    rejectPathsAdded.length > 0 ||
    rejectPathsRemoved.length > 0 ||
    questionsAdded.length > 0 ||
    questionsRemoved.length > 0 ||
    reordered ||
    outcomeChanges.length > 0;

  return {
    rejectPathsAdded,
    rejectPathsRemoved,
    questionsAdded,
    questionsRemoved,
    reordered,
    outcomeChanges,
    truncated,
    hasChanges,
  };
}

// ─── rendering helpers (kept separate so the UI can style the pieces) ─────────

export function renderConditionRef(c: ConditionRef): string {
  return `${c.label} ${c.operator} ${c.value}`;
}

export function renderRejectPath(entry: RejectPathEntry): string {
  const chain = entry.conditions.map(renderConditionRef).join(" → ");
  return `${chain || "(always)"} → rejected${entry.message ? `: "${entry.message}"` : ""}`;
}

export function renderOutcomeChange(change: OutcomeChange): string {
  return `${renderConditionRef(change.condition)} → ${change.before} becomes ${change.after}`;
}
