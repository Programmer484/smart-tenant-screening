"use client";

import { useMemo, useRef, useState, useEffect, Fragment } from "react";
import { FieldPickerPopover } from "@/app/components/FieldPickerPopover";
import type { Question, Branch, BranchOutcome } from "@/lib/question";
import { computeLabel } from "@/lib/question";
import type { LandlordField } from "@/lib/landlord-field";
import { OPERATORS_BY_KIND, defaultOperatorForKind, defaultValueForKind } from "@/lib/landlord-rule";
import type { PropertyVariable } from "@/lib/property";
import { generateId } from "@/lib/id-utils";
import { describeCondition, resolveVarTokens } from "@/lib/condition-utils";
import { extractTokens } from "@/lib/rule-engine";
import { TokenInput } from "@/app/components/TokenInput";

// ─── Navigation types ────────────────────────────────────────────────────────

// Each step in the path: questionId is the question at this level,
// branchId (when set) is the branch of THIS question that leads to the next level.
type NavStep = { questionId: string; branchId?: string };
type NavPath = NavStep[];

type TreeItem = {
  question: Question;
  path: NavPath;
  label: string;
  level: number;
  hasChildren: boolean;
};

// ─── Utilities ───────────────────────────────────────────────────────────────

function pathsEqual(a: NavPath, b: NavPath) {
  return (
    a.length === b.length &&
    a.every((s, i) => s.questionId === b[i].questionId && s.branchId === b[i].branchId)
  );
}

function flattenQuestions(qs: Question[]): Question[] {
  const out: Question[] = [];
  function walk(list: Question[]) {
    for (const q of list) {
      out.push(q);
      for (const b of q.branches) walk(b.subQuestions);
    }
  }
  walk(qs);
  return out;
}

function findPathToQuestion(qs: Question[], targetId: string, currentPath: NavPath = []): NavPath | null {
  for (const q of qs) {
    if (q.id === targetId) return [...currentPath, { questionId: q.id }];
    for (const b of q.branches) {
      if (b.outcome === "followups") {
        const found = findPathToQuestion(b.subQuestions, targetId, [...currentPath, { questionId: q.id, branchId: b.id }]);
        if (found) return found;
      }
    }
  }
  return null;
}

function getAtPath(rootQs: Question[], path: NavPath): Question | null {
  let list = rootQs;
  let found: Question | null = null;
  for (const step of path) {
    const q = list.find((q) => q.id === step.questionId);
    if (!q) return null;
    found = q;
    if (step.branchId) {
      const b = q.branches.find((b) => b.id === step.branchId);
      if (!b) return null;
      list = b.subQuestions;
    }
  }
  return found;
}

function updateAtPath(
  rootQs: Question[],
  path: NavPath,
  fn: (q: Question) => Question,
): Question[] {
  if (!path.length) return rootQs;
  const [head, ...tail] = path;
  return rootQs.map((q) => {
    if (q.id !== head.questionId) return q;
    if (!tail.length) return fn(q);
    return {
      ...q,
      branches: q.branches.map((b) =>
        b.id === head.branchId
          ? { ...b, subQuestions: updateAtPath(b.subQuestions, tail, fn) }
          : b,
      ),
    };
  });
}

// Builds a flat list of tree items for the sidebar, with correct labels and paths.
// parentIndices tracks the depth-index chain, startIdx offsets within the current level
// so sub-questions from multiple branches share a single alphabetical sequence.
function buildTree(
  qs: Question[],
  pathPrefix: NavPath,
  focusedPath: NavPath,
  parentIndices: number[],
  startIdx = 0,
): TreeItem[] {
  const focusedIds = new Set(focusedPath.map((s) => s.questionId));
  const items: TreeItem[] = [];

  qs.forEach((q, i) => {
    const myIndices = [...parentIndices, startIdx + i];
    const path: NavPath = [...pathPrefix, { questionId: q.id }];
    const followupBranches = q.branches.filter((b) => b.outcome === "followups");
    const hasChildren = followupBranches.some((b) => b.subQuestions.length > 0);

    items.push({ question: q, path, label: computeLabel(myIndices), level: myIndices.length - 1, hasChildren });

    if (focusedIds.has(q.id) && hasChildren) {
      let nextIdx = 0;
      for (const branch of followupBranches) {
        items.push(
          ...buildTree(
            branch.subQuestions,
            [...pathPrefix, { questionId: q.id, branchId: branch.id }],
            focusedPath,
            myIndices,
            nextIdx,
          ),
        );
        nextIdx += branch.subQuestions.length;
      }
    }
  });

  return items;
}

// ─── Outcome config ──────────────────────────────────────────────────────────

type OutcomeCfg = {
  label: string;
  textCls: string;   // collapsed-row outcome label
  activeCls: string; // outcome select
};

const OUTCOME_CFG: Record<BranchOutcome, OutcomeCfg> = {
  continue:  { label: "Continue",       textCls: "text-foreground/80", activeCls: "bg-white border-foreground/12 text-foreground" },
  followups: { label: "Add follow-ups", textCls: "text-teal-700",      activeCls: "bg-teal-50 border-teal-300 text-teal-800" },
  reject:    { label: "Reject",         textCls: "text-red-600",       activeCls: "bg-red-50 border-red-300 text-red-700" },
};

// One height/border/focus style for every control in a rule row so they line up.
// Colors are split out because Tailwind can't override a conflicting class by order.
const CONTROL_BASE = "h-9 rounded-md border px-2.5 text-sm placeholder:text-foreground/30 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/10";
const CONTROL_CLS = `${CONTROL_BASE} border-foreground/12 bg-white text-foreground`;
const FORMULA_BOX_CLS = "min-h-9 rounded-md border border-foreground/12 bg-white px-2.5 py-[7px] text-sm leading-5 text-foreground placeholder:text-foreground/30 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/10";
const ROW_LABEL_CLS = "flex h-9 w-10 shrink-0 items-center text-sm font-medium text-foreground/40";

// ─── Condition editor ─────────────────────────────────────────────────────────

function ConditionEditor({
  condition,
  fields,
  customVars,
  onChange,
}: {
  condition: { fieldId: string; operator: string; value: string };
  fields: LandlordField[];
  customVars: PropertyVariable[];
  onChange: (c: { fieldId: string; operator: string; value: string }) => void;
}) {
  const source = fields.find((f) => f.id === condition.fieldId);
  // Formula mode = the left side is an expression rather than one field id. It's
  // derived from the data (anything that isn't a bare field id), plus a local flag
  // so toggling it on keeps the current field as the formula's starting point.
  const [formulaOn, setFormulaOn] = useState(false);
  const isLhsMath = formulaOn || (!source && condition.fieldId.trim() !== "");

  const FORMULA_OPTION = "__formula__";
  const firstNumberField = fields.find((f) => f.value_kind === "number");
  const enterFormula = () => {
    setFormulaOn(true);
    // Seed the formula with the current field when it's numeric, else the first numeric one.
    if (source?.value_kind !== "number" && firstNumberField)
      onChange({ fieldId: firstNumberField.id, operator: defaultOperatorForKind("number"), value: defaultValueForKind("number") });
  };
  const exitFormula = () => {
    setFormulaOn(false);
    if (source) return; // still a bare field id — nothing to convert
    // Collapse the formula back to the field it was built from.
    const next = fields.find((f) => extractTokens(condition.fieldId).fields.includes(f.id)) ?? fields[0];
    if (!next) return;
    onChange(next.value_kind === "number"
      ? { ...condition, fieldId: next.id }
      : { fieldId: next.id, operator: defaultOperatorForKind(next.value_kind), value: defaultValueForKind(next.value_kind) });
  };
  const effectiveKind = isLhsMath ? "number" : (source?.value_kind ?? "text");

  const ops = OPERATORS_BY_KIND[effectiveKind] ?? [];
  const effectiveOp = ops.includes(condition.operator) ? condition.operator : (ops[0] ?? condition.operator);
  
  const matchingVars = customVars.filter((v) => v.value_kind === effectiveKind);
  const numberVars = customVars.filter((v) => v.value_kind === "number");

  const isDropdownValue = effectiveKind === "boolean" || (effectiveKind === "enum" && (source?.options?.length ?? 0) > 0);

  const EXPR_RE = /^\{\{([a-z][a-z0-9_]*)\}\}(?:\s*([+\-*])\s*(?:(\d+(?:\.\d+)?)|\{\{([a-z][a-z0-9_]*)\}\}))?$/;
  const exprMatch = condition.value.trim().match(EXPR_RE);
  const isExprMode = !isDropdownValue && !!exprMatch;
  const exprKey = exprMatch?.[1] ?? "";
  const exprOp = (exprMatch?.[2] ?? "+") as "+" | "-" | "*";
  const exprOffsetNum = exprMatch?.[3] !== undefined ? parseFloat(exprMatch[3]) : null;
  const exprOffsetVar = exprMatch?.[4] ?? null;
  const hasOffset = exprMatch?.[2] !== undefined;
  const supportsOffset = effectiveKind === "date"; // Numbers use ExpressionInput now
  const valueMode: "literal" | "variable" = isExprMode ? "variable" : "literal";

  const selectCls = `${CONTROL_CLS} max-w-[14rem]`;
  const smallInputCls = CONTROL_CLS;
  const opLabels: Record<string, string> = effectiveKind === "date"
    ? { "==": "is on", "!=": "is not on", ">": "is after", ">=": "is on or after", "<": "is before", "<=": "is on or before" }
    : { "==": "equals", "!=": "doesn't equal", ">": "is more than", ">=": "is at least", "<": "is less than", "<=": "is at most" };

  return (
    <div className="flex items-start gap-2">
      <span className={ROW_LABEL_CLS}>If</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      {isLhsMath ? (
        <div className="w-64"><TokenInput
          value={condition.fieldId}
          onChange={(v) => onChange({ ...condition, fieldId: v })}
          variables={customVars}
          fields={fields}
          numericOnly
          boxClassName={FORMULA_BOX_CLS}
          placeholder="e.g. [Income] / 3"
          trailing={
            <button type="button" onClick={exitFormula} title="Use a single field instead" aria-label="Use a single field instead" className="rounded px-1.5 py-0.5 text-sm text-foreground/40 hover:bg-foreground/5 hover:text-foreground/70">↩</button>
          }
        /></div>
      ) : (
        <select
          value={condition.fieldId}
          onChange={(e) => {
            if (e.target.value === FORMULA_OPTION) return enterFormula();
            const s = fields.find((s) => s.id === e.target.value);
            if (!s) return;
            onChange({ fieldId: s.id, operator: defaultOperatorForKind(s.value_kind), value: defaultValueForKind(s.value_kind) });
          }}
          className={selectCls}
        >
          {fields.length === 0 && <option value="">— no linked fields —</option>}
          {fields.map((s) => (
            <option key={s.id} value={s.id}>{s.label || s.id}</option>
          ))}
          {firstNumberField && (
            <>
              <hr />
              <option value={FORMULA_OPTION}>ƒx Custom formula…</option>
            </>
          )}
        </select>
      )}

      <select value={effectiveOp} onChange={(e) => onChange({ ...condition, operator: e.target.value })} className={selectCls}>
        {ops.map((op) => <option key={op} value={op}>{opLabels[op] ?? op}</option>)}
      </select>

      {effectiveKind === "number" ? (
        <div className="w-64"><TokenInput value={condition.value} onChange={(v) => onChange({ ...condition, value: v })} variables={customVars} fields={fields} numericOnly boxClassName={FORMULA_BOX_CLS} placeholder="value or formula" /></div>
      ) : isDropdownValue ? (
        effectiveKind === "boolean" ? (
          <select value={condition.value} onChange={(e) => onChange({ ...condition, value: e.target.value })} className={selectCls}>
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <select value={condition.value} onChange={(e) => onChange({ ...condition, value: e.target.value })} className={selectCls}>
            {source?.options?.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
          </select>
        )
      ) : (
        <>
          {matchingVars.length > 0 && (
            <div className="inline-flex items-center gap-0.5 rounded-full bg-foreground/[0.06] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => onChange({ ...condition, value: defaultValueForKind(effectiveKind) })}
                className={`rounded-full px-2.5 py-0.5 transition-all ${valueMode === "literal" ? "bg-white font-medium text-foreground/70 shadow-sm" : "text-foreground/35 hover:text-foreground/55"}`}
              >
                Value
              </button>
              <button
                type="button"
                onClick={() => { const first = matchingVars[0]; if (first) onChange({ ...condition, value: `{{${first.id}}}` }); }}
                className={`rounded-full px-2.5 py-0.5 transition-all ${valueMode === "variable" ? "bg-white font-medium text-foreground/70 shadow-sm" : "text-foreground/35 hover:text-foreground/55"}`}
              >
                Variable
              </button>
            </div>
          )}

          {valueMode === "variable" ? (
            <>
              <select value={exprKey} onChange={(e) => onChange({ ...condition, value: `{{${e.target.value}}}` })} className={selectCls}>
                {matchingVars.map((v, i) => (
                  <option key={v.id || i} value={v.id}>{v.label}</option>
                ))}
              </select>

              {supportsOffset && (
                hasOffset ? (
                  <>
                    <button type="button" onClick={() => onChange({ ...condition, value: exprOffsetVar !== null ? `{{${exprKey}}} ${exprOp === "+" ? "-" : "+"} {{${exprOffsetVar}}}` : `{{${exprKey}}} ${exprOp === "+" ? "-" : "+"} ${exprOffsetNum ?? 0}` })} className="w-7 rounded border border-foreground/15 bg-white py-1 text-center text-sm font-bold text-foreground/60 hover:bg-foreground/5">{exprOp}</button>
                    {exprOffsetVar !== null ? (
                      <>
                        <select value={exprOffsetVar} onChange={(e) => onChange({ ...condition, value: `{{${exprKey}}} ${exprOp} {{${e.target.value}}}` })} className={selectCls}>
                          {numberVars.map((v, i) => <option key={v.id || i} value={v.id}>{v.label}</option>)}
                        </select>
                        <button type="button" onClick={() => onChange({ ...condition, value: `{{${exprKey}}} ${exprOp} 0` })} className="text-[11px] text-foreground/30 hover:text-foreground/60">×</button>
                      </>
                    ) : (
                      <>
                        <input type="number" step="any" min={0} value={exprOffsetNum ?? 0} onChange={(e) => onChange({ ...condition, value: `{{${exprKey}}} ${exprOp} ${Math.max(0, parseFloat(e.target.value) || 0)}` })} className={`w-16 ${smallInputCls}`} />
                        <span className="text-[11px] text-foreground/40">days</span>
                        {numberVars.length > 0 && <button type="button" onClick={() => onChange({ ...condition, value: `{{${exprKey}}} ${exprOp} {{${numberVars[0].id}}}` })} className="rounded border border-foreground/12 bg-white px-2 py-0.5 text-[11px] text-foreground/45 hover:text-foreground/70">use var</button>}
                      </>
                    )}
                    <button type="button" onClick={() => onChange({ ...condition, value: `{{${exprKey}}}` })} className="text-[11px] text-foreground/30 hover:text-red-400">× offset</button>
                  </>
                ) : (
                  <button type="button" onClick={() => onChange({ ...condition, value: `{{${exprKey}}} + 0` })} className="rounded border border-dashed border-foreground/20 px-2 py-0.5 text-[11px] text-foreground/40 hover:border-foreground/30 hover:text-foreground/60">± offset</button>
                )
              )}
            </>
          ) : (
            <input
              type={effectiveKind === "date" ? "date" : "text"}
              value={condition.value}
              onChange={(e) => onChange({ ...condition, value: e.target.value })}
              placeholder="value"
              className={`w-32 ${smallInputCls}`}
            />
          )}
          {/* Offsets ("30 days after …") only exist relative to a date variable — say so instead of hiding it. */}
          {effectiveKind === "date" && matchingVars.length === 0 && (
            <span className="text-[11px] text-foreground/40">
              Need a relative date, like 30 days after availability? Add a date variable under Advanced → Variables.
            </span>
          )}
        </>
      )}
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function FlowEditor({
  questions,
  fields,
  customVariables = [],
  aiInstructions,
  onChange,
  readOnly = false,
  onCreateField,
  externalFocus,
}: {
  questions: Question[];
  fields: LandlordField[];
  customVariables?: PropertyVariable[];
  aiInstructions?: { rejectionPrompt?: string };
  readOnly?: boolean;
  onChange?: (qs: Question[]) => void;
  onCreateField?: (label: string) => string;
  externalFocus?: { id: string; target: { questionId?: string; branchId?: string } } | null;
}) {
  const [focusedPath, setFocusedPath] = useState<NavPath>([]);
  const [activeBranchId, setActiveBranchId] = useState<string | null>(null);
  const [fieldPickerOpen, setFieldPickerOpen] = useState(false);
  const [fieldPickerAnchor, setFieldPickerAnchor] = useState<DOMRect | null>(null);
  const fieldPickerBtnRef = useRef<HTMLButtonElement>(null);
  const questionInputRef = useRef<HTMLTextAreaElement>(null);
  const [dragSubIdx, setDragSubIdx] = useState<number | null>(null);
  const [dragPath, setDragPath] = useState<NavPath | null>(null);
  const [dragOverQid, setDragOverQid] = useState<string | null>(null);
  const [dragOverSubIdx, setDragOverSubIdx] = useState<number | null>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!externalFocus?.target?.questionId) return;
    const path = findPathToQuestion(questions, externalFocus.target.questionId);
    if (!path) return;
    setFocusedPath(path);
    const branchId = externalFocus.target.branchId;
    if (branchId) {
      setActiveBranchId(branchId);
    } else {
      const q = getAtPath(questions, path);
      setActiveBranchId(q?.branches[0]?.id ?? null);
    }
    requestAnimationFrame(() => {
      const qid = externalFocus.target.questionId!;
      const item = sidebarRef.current?.querySelector(`[data-qid="${qid}"]`);
      item?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      questionInputRef.current?.focus();
      questionInputRef.current?.select();
    });
  }, [externalFocus]); // eslint-disable-line react-hooks/exhaustive-deps

  const focusedIds = new Set(focusedPath.map((s) => s.questionId));
  const treeItems = buildTree(questions, [], focusedPath, [], 0);
  const focusedQuestion = getAtPath(questions, focusedPath);
  const currentItem = treeItems.find((t) => pathsEqual(t.path, focusedPath));

  const lockedFieldIds = useMemo(() => {
    if (!focusedQuestion) return new Set<string>();
    const set = new Set<string>();
    for (const q of flattenQuestions(questions)) {
      if (q.id === focusedQuestion.id) continue;
      for (const id of q.fieldIds) set.add(id);
    }
    return set;
  }, [questions, focusedQuestion]);

  // Build ancestor list (all path steps except the last)
  type Ancestor = { question: Question; branch?: Branch; label: string; path: NavPath };
  const ancestors: Ancestor[] = focusedPath.slice(0, -1).flatMap((step, i) => {
    const ancestorPath = focusedPath.slice(0, i + 1);
    const q = getAtPath(questions, ancestorPath);
    const branch = q?.branches.find((b) => b.id === step.branchId);
    const item = treeItems.find((t) => pathsEqual(t.path, ancestorPath));
    return q && item ? [{ question: q, branch, label: item.label, path: ancestorPath }] : [];
  });

  // ── Mutation helpers ────────────────────────────────────────────────────────

  function mutate(fn: (q: Question) => Question) {
    onChange?.(updateAtPath(questions, focusedPath, fn));
  }

  function updateBranch(branchId: string, fn: (b: Branch) => Branch) {
    mutate((q) => ({ ...q, branches: q.branches.map((b) => (b.id === branchId ? fn(b) : b)) }));
  }

  // ── Actions ─────────────────────────────────────────────────────────────────

  function addTopLevelQuestion() {
    const newQ: Question = { id: `q_${generateId()}`, text: "", fieldIds: [], sort_order: questions.length, branches: [] };
    onChange?.([...questions, newQ]);
    setFocusedPath([{ questionId: newQ.id }]);
    setActiveBranchId(null);
  }

  function deleteQuestion() {
    if (!focusedQuestion) return;
    const qid = focusedQuestion.id;

    if (focusedPath.length === 1) {
      // Top-level question
      onChange?.(questions.filter((q) => q.id !== qid).map((q, i) => ({ ...q, sort_order: i })));
      setFocusedPath([]);
      setActiveBranchId(null);
      return;
    }

    // Sub-question: remove from the parent branch's subQuestions
    const parentPath = focusedPath.slice(0, -1);
    const parentStep = parentPath[parentPath.length - 1];
    const newQs = updateAtPath(questions, parentPath, (parentQ) => ({
      ...parentQ,
      branches: parentQ.branches.map((b) =>
        b.id === parentStep.branchId
          ? { ...b, subQuestions: b.subQuestions.filter((sq) => sq.id !== qid) }
          : b,
      ),
    }));
    onChange?.(newQs);
    setFocusedPath(parentPath.map((s) => ({ questionId: s.questionId })));
    setActiveBranchId(parentStep.branchId ?? null);
  }

  // Drag-reorder in the sidebar. Only siblings (same parent question + branch) can swap places.
  function reorderSibling(fromPath: NavPath, toPath: NavPath) {
    const parentPath = fromPath.slice(0, -1);
    if (!pathsEqual(parentPath, toPath.slice(0, -1))) return;
    const fromId = fromPath[fromPath.length - 1].questionId;
    const toId = toPath[toPath.length - 1].questionId;
    if (fromId === toId) return;
    const move = (list: Question[]) => {
      const next = [...list];
      const [moved] = next.splice(list.findIndex((q) => q.id === fromId), 1);
      next.splice(list.findIndex((q) => q.id === toId), 0, moved); // lands in the target's slot
      return next;
    };
    if (parentPath.length === 0) {
      onChange?.(move(questions).map((q, i) => ({ ...q, sort_order: i })));
      return;
    }
    const branchId = parentPath[parentPath.length - 1].branchId;
    onChange?.(updateAtPath(questions, parentPath, (parentQ) => ({
      ...parentQ,
      branches: parentQ.branches.map((b) => (b.id === branchId ? { ...b, subQuestions: move(b.subQuestions) } : b)),
    })));
  }

  function addBranch() {
    if (!focusedQuestion || !focusedQuestion.fieldIds.length) return;
    const f = fields.find((fi) => fi.id === focusedQuestion.fieldIds[0]);
    if (!f) return;
    const branch: Branch = {
      id: `b_${generateId()}`,
      condition: { fieldId: f.id, operator: defaultOperatorForKind(f.value_kind), value: defaultValueForKind(f.value_kind) },
      outcome: "continue",
      subQuestions: [],
    };
    mutate((q) => ({ ...q, branches: [...q.branches, branch] }));
    setActiveBranchId(branch.id);
  }

  function deleteBranch(branchId: string) {
    mutate((q) => ({ ...q, branches: q.branches.filter((b) => b.id !== branchId) }));
    if (activeBranchId === branchId) setActiveBranchId(null);
  }

  function addSubQuestion(branchId: string) {
    if (!focusedQuestion) return;
    const newQ: Question = { id: `q_${generateId()}`, text: "", fieldIds: [], sort_order: 0, branches: [] };
    const lastStep = focusedPath[focusedPath.length - 1];
    updateBranch(branchId, (b) => ({ ...b, subQuestions: [...b.subQuestions, newQ] }));
    setFocusedPath([...focusedPath.slice(0, -1), { ...lastStep, branchId }, { questionId: newQ.id }]);
    setActiveBranchId(null);
  }

  function openSubQuestion(branchId: string, subQId: string) {
    const lastStep = focusedPath[focusedPath.length - 1];
    setFocusedPath([...focusedPath.slice(0, -1), { ...lastStep, branchId }, { questionId: subQId }]);
    const subQ = focusedQuestion?.branches.find((b) => b.id === branchId)?.subQuestions.find((q) => q.id === subQId);
    setActiveBranchId(subQ?.branches[0]?.id ?? null);
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="grid min-h-[560px] content-start gap-3 md:grid-cols-[260px_minmax(0,1fr)]">

      {/* ── Left: flow tree ──────────────────────────────────────────────── */}
      <div className="rounded-lg border border-black/8 bg-white p-2">
        <p className="mb-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-foreground/70">Flow</p>
        <div ref={sidebarRef} className="space-y-px">
          {treeItems.map((item, idx) => {
            // Insertion line: dragged item lands in the target's slot, so moving down → below it, up → above it.
            const dragIdx = dragPath ? treeItems.findIndex((t) => pathsEqual(t.path, dragPath)) : -1;
            const dropLine = (qid: string) =>
              dragOverQid !== qid || dragIdx === idx ? "" :
              dragIdx < idx ? "shadow-[inset_0_-2px_0_0_var(--color-teal-500)] " : "shadow-[inset_0_2px_0_0_var(--color-teal-500)] ";
            const isCurrent = pathsEqual(item.path, focusedPath);
            const isOpen = item.hasChildren && focusedIds.has(item.question.id);
            return (
              <div
                key={item.path.map((s) => s.questionId).join(".")}
                data-qid={item.question.id}
                role="button"
                tabIndex={0}
                draggable={!readOnly}
                onDragStart={() => setDragPath(item.path)}
                onDragOver={(e) => {
                  if (dragPath && pathsEqual(dragPath.slice(0, -1), item.path.slice(0, -1))) { e.preventDefault(); setDragOverQid(item.question.id); }
                }}
                onDrop={() => { if (dragPath) reorderSibling(dragPath, item.path); setDragPath(null); setDragOverQid(null); }}
                onDragEnd={() => { setDragPath(null); setDragOverQid(null); }}
                onClick={() => {
                  setFocusedPath(item.path);
                  setActiveBranchId(item.question.branches[0]?.id ?? null);
                }}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { setFocusedPath(item.path); setActiveBranchId(item.question.branches[0]?.id ?? null); } }}
                className={`flex cursor-pointer items-center gap-1.5 rounded-md py-1 text-xs transition-colors ${
                  dropLine(item.question.id)
                }${dragPath?.[dragPath.length - 1].questionId === item.question.id ? "opacity-40 " : ""}${
                  isCurrent
                    ? "bg-teal-50 font-medium text-teal-800"
                    : "text-foreground/70 hover:bg-[#f7f9f8] hover:text-foreground/70"
                }`}
                style={{ paddingLeft: `${8 + item.level * 16}px`, paddingRight: "8px" }}
              >
                <span className={`w-2.5 shrink-0 text-[9px] ${isCurrent ? "text-teal-400" : "text-foreground/20"}`}>
                  {item.hasChildren ? (isOpen ? "▾" : "▸") : ""}
                </span>
                <span className={`w-7 shrink-0 font-mono text-[10px] ${isCurrent ? "text-teal-600" : "text-foreground/55"}`}>
                  {item.label}
                </span>
                <span className="truncate">
                  {item.question.text
                    ? resolveVarTokens(item.question.text, customVariables)
                    : <em className="opacity-60">untitled</em>}
                </span>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          hidden={readOnly}
          onClick={addTopLevelQuestion}
          className="mt-3 px-2 text-[11px] text-teal-700 hover:text-teal-900"
        >
          + add question
        </button>
      </div>

      {/* ── Right: focused editor ─────────────────────────────────────────── */}
      <div className="flex min-w-0 flex-col rounded-lg border border-black/8 bg-white p-4">
        {!focusedQuestion ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-foreground/60">
            <p className="text-sm">{questions.length ? "Select a question from the flow" : "No questions in this flow yet."}</p>
            <button hidden={readOnly} type="button" onClick={addTopLevelQuestion} className="text-xs text-teal-700 hover:text-teal-900">
              + add first question
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">

            {/* Breadcrumb */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-black/5 pb-3 text-[11px]">
              <button type="button" onClick={() => { setFocusedPath([]); setActiveBranchId(null); }} className="text-foreground/60 transition-colors hover:text-foreground">
                Flow
              </button>
              {ancestors.map((anc) => (
                <span key={anc.path.map((s) => s.questionId).join(".")} className="flex items-center gap-1.5">
                  <span className="text-foreground/20">›</span>
                  <button
                    type="button"
                    onClick={() => { setFocusedPath(anc.path); setActiveBranchId(anc.question.branches[0]?.id ?? null); }}
                    className="flex items-center gap-1.5 rounded bg-[#f7f9f8] px-2 py-0.5 text-foreground/60 hover:bg-teal-50 hover:text-teal-800"
                  >
                    <span className="font-mono text-[10px] text-foreground/55">{anc.label}</span>
                    {anc.branch && (
                      <span className="max-w-[180px] truncate text-[10px] text-teal-600">
                        {describeCondition(anc.branch.condition, fields, customVariables)}
                      </span>
                    )}
                  </button>
                </span>
              ))}
              <span className="text-foreground/20">›</span>
              <span className="rounded bg-[#f7f9f8] px-2 py-0.5 font-mono text-[10px] text-foreground/60">
                {currentItem?.label}
              </span>
            </div>

            {/* Question — sits directly in the panel; the panel is the only frame */}
            <div className="flex flex-col">

              {/* Question text + metadata */}
              <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-3 pb-4 disabled:[&_button]:hidden">
                <TokenInput
                  inputRef={questionInputRef}
                  value={focusedQuestion.text}
                  onChange={(t) => mutate((q) => ({ ...q, text: t }))}
                  fields={fields}
                  variables={customVariables}
                  withFields={false}
                  readOnly={readOnly}
                  placeholder="Type the question the AI will ask…"
                  boxClassName="rounded-lg border border-foreground/10 bg-[#f7f9f8] px-4 py-3 text-base leading-7 text-foreground placeholder:text-foreground/25 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20"
                />

                {/* Captures + insert — single row */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-0.5">
                  {/* Captures */}
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-foreground/40">Saves answer to</span>
                    {focusedQuestion.fieldIds.length > 0 ? (
                      <>
                        {focusedQuestion.fieldIds.map((fid) => {
                          const f = fields.find((x) => x.id === fid);
                          return (
                            <span key={fid} className="rounded border border-teal-200 bg-teal-50 px-2 py-0.5 text-[11px] font-medium text-teal-800">
                              {f?.label || fid}
                            </span>
                          );
                        })}
                        <button
                          ref={fieldPickerBtnRef}
                          type="button"
                          onClick={() => { setFieldPickerAnchor(fieldPickerBtnRef.current?.getBoundingClientRect() ?? null); setFieldPickerOpen(true); }}
                          className="text-[10px] text-foreground/35 hover:text-teal-700 transition-colors"
                        >
                          Edit
                        </button>
                      </>
                    ) : (
                      <button
                        ref={fieldPickerBtnRef}
                        type="button"
                        onClick={() => { setFieldPickerAnchor(fieldPickerBtnRef.current?.getBoundingClientRect() ?? null); setFieldPickerOpen(true); }}
                        disabled={fields.length === 0}
                        className="rounded border border-teal-700/20 bg-teal-50/40 px-2 py-0.5 text-[11px] font-medium text-teal-700 transition-colors hover:bg-teal-50 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {fields.length === 0 ? "Add fields first" : "Link field…"}
                      </button>
                    )}
                    <FieldPickerPopover
                      open={fieldPickerOpen && fields.length > 0}
                      anchorRect={fieldPickerAnchor}
                      fields={fields}
                      selectedIds={focusedQuestion.fieldIds}
                      lockedFieldIds={lockedFieldIds}
                      onChange={(next) => {
                        mutate((q) => ({ ...q, fieldIds: next }));
                      }}
                      onClose={() => setFieldPickerOpen(false)}
                      onCreateField={onCreateField ? (label) => {
                        const newId = onCreateField(label);
                        mutate((q) => ({ ...q, fieldIds: [...q.fieldIds, newId] }));
                      } : undefined}
                    />
                  </div>

                  {/* Recapture toggle — shown only when question re-uses a field captured upstream */}
                  {focusedQuestion.fieldIds.some((fid) =>
                    questions.some((q) => q.id !== focusedQuestion.id && q.fieldIds.includes(fid))
                  ) && (
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={!!focusedQuestion.recapture}
                        onChange={(e) => mutate((q) => ({ ...q, recapture: e.target.checked || undefined }))}
                        className="h-3.5 w-3.5 rounded border-foreground/20 accent-teal-700"
                      />
                      <span className="text-[11px] text-foreground/50">Re-ask even if already answered</span>
                    </label>
                  )}
                </div>
              </fieldset>

              {/* Branches — one row per branch; the active row expands in place */}
              <div className="border-t border-black/6 pt-3">
                <div className="flex flex-col divide-y divide-black/6">
                  {focusedQuestion.branches.map((branch) => {
                    const cfg = OUTCOME_CFG[branch.outcome];
                    if (activeBranchId !== branch.id) {
                      return (
                        <button
                          key={branch.id}
                          type="button"
                          onClick={() => setActiveBranchId(branch.id)}
                          className="-mx-2 flex items-start gap-3 rounded-md px-2 py-2 text-left text-sm transition-colors hover:bg-foreground/[0.03]"
                        >
                          <span className="mt-1 min-w-0 flex-1 truncate text-foreground/80">
                            <span className="text-foreground/45">If </span>
                            {describeCondition(branch.condition, fields, customVariables)}
                          </span>
                          <span className="mt-1 shrink-0 text-foreground/45">→ <span className={`font-medium ${cfg.textCls}`}>{cfg.label}</span></span>
                        </button>
                      );
                    }
                    return (
                      <div key={branch.id} className="flex items-start gap-3 py-3">
                        <div className="flex min-w-0 flex-1 flex-col gap-3">
                          <fieldset disabled={readOnly} className="flex flex-col gap-3 disabled:[&_button]:hidden">
                            <ConditionEditor
                              condition={branch.condition}
                              fields={fields}
                              customVars={customVariables}
                              onChange={(c) => updateBranch(branch.id, (b) => ({ ...b, condition: c }))}
                            />
                            <div className="flex items-center gap-2">
                              <span className={ROW_LABEL_CLS}>Then</span>
                              <select
                                value={branch.outcome}
                                onChange={(e) =>
                                  updateBranch(branch.id, (b) => ({
                                    ...b,
                                    outcome: e.target.value as BranchOutcome,
                                    subQuestions: e.target.value === "followups" ? b.subQuestions : [],
                                  }))
                                }
                                className={`${CONTROL_BASE} w-fit font-medium ${cfg.activeCls}`}
                              >
                                {(Object.entries(OUTCOME_CFG) as [BranchOutcome, OutcomeCfg][]).map(([outcome, c]) => (
                                  <option key={outcome} value={outcome} className={`bg-white ${c.textCls}`}>{c.label}</option>
                                ))}
                              </select>
                            </div>
                          </fieldset>

                          {/* Follow-up questions */}
                          {branch.outcome === "followups" && (
                            <div className="flex flex-col gap-1 pl-12">
                              {branch.subQuestions.map((sq, sqIdx) => {
                                const sqItem = treeItems.find((t) => t.question.id === sq.id);
                                const isDraggingOver = dragOverSubIdx === sqIdx && dragSubIdx !== sqIdx;
                                return (
                                  <div
                                    key={sq.id}
                                    draggable={!readOnly}
                                    onDragStart={() => setDragSubIdx(sqIdx)}
                                    onDragOver={(e) => { e.preventDefault(); setDragOverSubIdx(sqIdx); }}
                                    onDrop={() => {
                                      if (dragSubIdx === null || dragSubIdx === sqIdx) { setDragSubIdx(null); setDragOverSubIdx(null); return; }
                                      const sqs = [...branch.subQuestions];
                                      const [moved] = sqs.splice(dragSubIdx, 1);
                                      sqs.splice(sqIdx, 0, moved);
                                      updateBranch(branch.id, (b) => ({ ...b, subQuestions: sqs }));
                                      setDragSubIdx(null); setDragOverSubIdx(null);
                                    }}
                                    onDragEnd={() => { setDragSubIdx(null); setDragOverSubIdx(null); }}
                                    className={`group flex max-w-xl items-center gap-2 rounded-md px-2 py-1.5 transition-colors ${
                                      isDraggingOver ? "bg-teal-50 ring-1 ring-teal-400" : "hover:bg-foreground/[0.03]"
                                    } ${dragSubIdx === sqIdx ? "opacity-40" : ""}`}
                                  >
                                    <span className="shrink-0 cursor-grab text-foreground/25 hover:text-foreground/50 active:cursor-grabbing">
                                      <svg width="12" height="14" viewBox="0 0 12 14" fill="currentColor" aria-hidden>
                                        <circle cx="3" cy="2.5" r="1.2"/><circle cx="9" cy="2.5" r="1.2"/>
                                        <circle cx="3" cy="7" r="1.2"/><circle cx="9" cy="7" r="1.2"/>
                                        <circle cx="3" cy="11.5" r="1.2"/><circle cx="9" cy="11.5" r="1.2"/>
                                      </svg>
                                    </span>
                                    <span className="w-6 shrink-0 font-mono text-[10px] text-teal-600">{sqItem?.label ?? "—"}</span>
                                    <span className="flex-1 truncate text-sm text-foreground/80">
                                      {sq.text || <em className="text-foreground/35">Untitled</em>}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => openSubQuestion(branch.id, sq.id)}
                                      className="shrink-0 text-xs font-medium text-teal-700 hover:text-teal-900"
                                    >
                                      {readOnly ? "View →" : "Edit →"}
                                    </button>
                                  </div>
                                );
                              })}
                              <button
                                type="button"
                                hidden={readOnly}
                                onClick={() => addSubQuestion(branch.id)}
                                className="w-fit px-2 text-sm font-medium text-teal-700 hover:text-teal-900"
                              >
                                + Add follow-up question
                              </button>
                            </div>
                          )}

                          {/* Rejection message — empty is treated as "no custom message" everywhere downstream */}
                          {branch.outcome === "reject" && (
                            <div className="pl-12">
                              <TokenInput
                                value={branch.customMessage ?? ""}
                                onChange={(t) => updateBranch(branch.id, (b) => ({ ...b, customMessage: t }))}
                                fields={fields}
                                variables={customVariables}
                                withFields={false}
                                readOnly={readOnly}
                                placeholder={aiInstructions?.rejectionPrompt || "Message to applicant (optional)"}
                                boxClassName={FORMULA_BOX_CLS}
                              />
                            </div>
                          )}

                          <div className="flex items-center justify-end gap-4">
                            <button
                              type="button"
                              hidden={readOnly}
                              onClick={() => deleteBranch(branch.id)}
                              className="text-xs text-foreground/35 transition-colors hover:text-red-500"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveBranchId(null)}
                              className="text-xs font-medium text-teal-700 hover:text-teal-900"
                            >
                              Done
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                </div>

                {focusedQuestion.branches.length === 0 && (
                  <p className="py-2 text-sm text-foreground/45">No rules — always moves on to the next question.</p>
                )}
                <div hidden={readOnly} className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={addBranch}
                    disabled={focusedQuestion.fieldIds.length === 0}
                    className="text-sm font-medium text-teal-700 hover:text-teal-900 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    + Add rule
                  </button>
                  {focusedQuestion.fieldIds.length === 0 && (
                    <span className="text-xs text-foreground/40">Link a field first</span>
                  )}
                </div>
              </div>
            </div>

            <div hidden={readOnly} className="pt-1">
              <button
                type="button"
                onClick={deleteQuestion}
                className="text-[11px] text-red-500 hover:text-red-700"
              >
                Delete question
              </button>
            </div>

          </div>
        )}


      </div>
    </div>
  );
}
