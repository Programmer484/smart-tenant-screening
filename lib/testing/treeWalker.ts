import type { LandlordField } from "../landlord-field";
import type { Question, Branch } from "../question";
import type { PropertyVariable } from "../property";
import { evalBranchCondition } from "../rule-engine";

/**
 * Identifies a node visited during a walk. branchId is set when the walker
 * descended into a "followups" branch of this question.
 */
export type WalkStep = {
  questionId: string;
  branchId?: string;
};

export type WalkTerminal =
  | { kind: "qualified" }
  | {
      kind: "rejected";
      questionId: string;
      branchId: string;
      reason: string;
    }
  | {
      kind: "pending";
      /** The first question the walker would ask the applicant. */
      questionId: string;
      /** Fields still needing values on that question. */
      missingFieldIds: string[];
    };

export type WalkTrace = {
  /** Ordered list of question nodes the walker entered. Every step is a question that was inspected. */
  visited: WalkStep[];
  terminal: WalkTerminal;
};

type WalkContext = {
  fields: LandlordField[];
  answers: Record<string, string>;
  variables: PropertyVariable[];
  visited: WalkStep[];
  /** When set, recapture questions not in it count as unanswered (mirrors chat-engine walkTree). */
  completedQIds?: Set<string>;
};

function recordVisit(visited: WalkStep[], step: WalkStep): void {
  const last = visited[visited.length - 1];
  if (
    last &&
    last.questionId === step.questionId &&
    last.branchId === step.branchId
  ) {
    return;
  }
  visited.push(step);
}

function walkLevel(qs: Question[], ctx: WalkContext): WalkTerminal | null {
  const sorted = [...qs].sort((a, b) => a.sort_order - b.sort_order);

  for (const q of sorted) {
    recordVisit(ctx.visited, { questionId: q.id });

    // Same rule as the tenant chat (chat-engine walkTree): branches run only
    // once the question's own fields are answered.
    const missing = q.recapture && ctx.completedQIds && !ctx.completedQIds.has(q.id)
      ? [...q.fieldIds]
      : q.fieldIds.filter((fid) => ctx.answers[fid] === undefined || ctx.answers[fid] === "");
    if (missing.length) return { kind: "pending", questionId: q.id, missingFieldIds: missing };

    const matchingBranch: Branch | undefined = q.branches.find((b) =>
      evalBranchCondition(b.condition, ctx.fields, ctx.answers, ctx.variables),
    );

    if (matchingBranch?.outcome === "reject") {
      recordVisit(ctx.visited, {
        questionId: q.id,
        branchId: matchingBranch.id,
      });
      return {
        kind: "rejected",
        questionId: q.id,
        branchId: matchingBranch.id,
        reason:
          (matchingBranch.customMessage && matchingBranch.customMessage.trim()) ||
          describeRejection(matchingBranch),
      };
    }

    if (
      matchingBranch?.outcome === "followups" &&
      matchingBranch.subQuestions.length > 0
    ) {
      recordVisit(ctx.visited, {
        questionId: q.id,
        branchId: matchingBranch.id,
      });
      const sub = walkLevel(matchingBranch.subQuestions, ctx);
      if (sub) return sub;
    }
  }

  return null;
}

function describeRejection(branch: Branch): string {
  const { fieldId, operator, value } = branch.condition;
  return `Rejected on rule: ${fieldId} ${operator} ${value}`;
}

/**
 * Walk the entire question tree against a fully-populated answers map and
 * produce a full trace of which nodes were inspected, what branches fired,
 * and the final outcome.
 *
 * Unlike the chat-route walker, this function does not stop at the first
 * unanswered question if it can advance further. It will report "pending"
 * only when a question genuinely has missing fields in `answers`. Treat the
 * `answers` map as the complete output of an applicant who has already
 * answered everything they would ever answer.
 */
export function walkWithAnswers(
  questions: Question[],
  fields: LandlordField[],
  variables: PropertyVariable[],
  answers: Record<string, string>,
  completedQIds?: Set<string>,
): WalkTrace {
  const ctx: WalkContext = { fields, answers, variables, visited: [], completedQIds };
  const terminal = walkLevel(questions, ctx);
  return {
    visited: ctx.visited,
    terminal: terminal ?? { kind: "qualified" },
  };
}

/** Convenience: returns true when the given questionId/branchId pair was visited in the trace. */
export function traceContains(
  trace: WalkTrace,
  questionId: string,
  branchId?: string,
): boolean {
  return trace.visited.some(
    (s) => s.questionId === questionId && s.branchId === branchId,
  );
}

/** Returns the index in `visited` of the step matching this id pair, or -1. */
export function traceIndexOf(
  trace: WalkTrace,
  questionId: string,
  branchId?: string,
): number {
  return trace.visited.findIndex(
    (s) => s.questionId === questionId && s.branchId === branchId,
  );
}

// ─── Path enumeration ────────────────────────────────────────────────────────

/**
 * A decision at one question along a path: which branch (if any) the walker
 * takes. `branchId: null` means "no branch's condition matches at this
 * question and the walker advanced past it". `branchId: string` means the
 * walker matched that branch — whether it terminated (reject) or descended
 * (followups) depends on the branch's outcome, recoverable from the question.
 */
export type PathDecision = {
  questionId: string;
  branchId: string | null;
};

export type PathTerminal =
  | { kind: "qualified" }
  | { kind: "rejected"; questionId: string; branchId: string };

export type TreePath = {
  decisions: PathDecision[];
  terminal: PathTerminal;
};

/**
 * Enumerate every distinct terminal path through the question tree based
 * solely on branch structure. Each call to a question either picks one of
 * its branches OR represents "no branch fires" — the walker can only end
 * up in one of those states.
 *
 * Paths are returned in roughly outcome order: every reject path first
 * (in tree order), then qualified paths.
 *
 * Output is capped at `limit` paths. Callers should surface a warning if
 * the cap is hit so the landlord knows coverage is incomplete.
 */
export function enumeratePaths(
  questions: Question[],
  limit: number = 16,
): { paths: TreePath[]; truncated: boolean } {
  const all: TreePath[] = [];
  let truncated = false;

  function expandLevel(
    list: Question[],
    decisionsSoFar: PathDecision[],
  ): TreePath[] {
    if (list.length === 0) {
      return [{ decisions: decisionsSoFar, terminal: { kind: "qualified" } }];
    }

    const sorted = [...list].sort((a, b) => a.sort_order - b.sort_order);
    const [q, ...rest] = sorted;
    const out: TreePath[] = [];

    // Each branch is one choice: fire that branch.
    for (const b of q.branches) {
      const decisionsWithBranch: PathDecision[] = [
        ...decisionsSoFar,
        { questionId: q.id, branchId: b.id },
      ];

      if (b.outcome === "reject") {
        out.push({
          decisions: decisionsWithBranch,
          terminal: { kind: "rejected", questionId: q.id, branchId: b.id },
        });
        continue;
      }

      if (b.outcome === "followups") {
        const subPaths = expandLevel(b.subQuestions, decisionsWithBranch);
        for (const sub of subPaths) {
          if (sub.terminal.kind === "rejected") {
            out.push(sub);
          } else {
            // Sub-level qualified: continue past q to remaining siblings.
            const continuations = expandLevel(rest, sub.decisions);
            out.push(...continuations);
          }
        }
        continue;
      }

      // "continue" outcome: same as no-op, just advance past q.
      const continuations = expandLevel(rest, decisionsWithBranch);
      out.push(...continuations);
    }

    // Plus the "no branch fires" choice — walker advances past q.
    const noFire: PathDecision[] = [
      ...decisionsSoFar,
      { questionId: q.id, branchId: null },
    ];
    const continuations = expandLevel(rest, noFire);
    out.push(...continuations);

    return out;
  }

  const raw = expandLevel(questions, []);

  // Order: rejected paths first (in tree order), then qualified paths.
  raw.sort((a, b) => {
    if (a.terminal.kind !== b.terminal.kind) {
      return a.terminal.kind === "rejected" ? -1 : 1;
    }
    return 0;
  });

  for (const p of raw) {
    if (all.length >= limit) {
      truncated = true;
      break;
    }
    all.push(p);
  }

  return { paths: all, truncated };
}
