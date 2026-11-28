// Single source of truth for "where is this field / variable used?" across a question tree.
//
// Where references live (stored form):
//   field     q.fieldIds (captures) · branch condition LHS/RHS as a bare id, possibly inside a formula
//   variable  q.text · branch condition LHS/RHS · branch customMessage — as {{id}}, {{id ± n}}, or {{a}} - {{id}}
//
// Everything that finds, renames, deletes or protects references goes through here, so a new
// place that can hold a reference only needs adding once.

import type { Branch, Question } from "./question";
import type { PropertyVariable } from "./property";
import { interpolateVars } from "./chat-engine";

export type RefKind = "field" | "variable";

const VAR_TOKEN = /\{\{[^{}]*\}\}/g;
const VAR_ID_IN_TOKEN = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)/g;
const IDENT = /\b[a-zA-Z_][a-zA-Z0-9_]*\b/g;
const esc = (id: string) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Applies fn to the parts of expr outside {{…}} — where bare field ids live. */
function outsideVarTokens(expr: string, fn: (s: string) => string): string {
  let out = "";
  let last = 0;
  for (const m of expr.matchAll(VAR_TOKEN)) {
    out += fn(expr.slice(last, m.index)) + m[0];
    last = m.index! + m[0].length;
  }
  return out + fn(expr.slice(last));
}

export function usesRef(expr: string | undefined, kind: RefKind, id: string): boolean {
  if (!expr || !id) return false;
  if (kind === "variable") return new RegExp(`\\{\\{\\s*${esc(id)}\\b`).test(expr);
  let hit = false;
  outsideVarTokens(expr, (s) => { if (new RegExp(`\\b${esc(id)}\\b`).test(s)) hit = true; return s; });
  return hit;
}

export function renameRef(expr: string, kind: RefKind, oldId: string, newId: string): string {
  if (!expr) return expr;
  if (kind === "variable") return expr.replace(new RegExp(`\\{\\{(\\s*)${esc(oldId)}\\b`, "g"), `{{$1${newId}`);
  return outsideVarTokens(expr, (s) => s.replace(new RegExp(`\\b${esc(oldId)}\\b`, "g"), newId));
}

const conditionUses = (b: Branch, kind: RefKind, id: string) =>
  usesRef(b.condition.fieldId, kind, id) || usesRef(b.condition.value, kind, id);

// ─── Finding ────────────────────────────────────────────────────────────────

export type BranchRef = { branch: Branch; inCondition: boolean; inMessage: boolean };
export type QuestionRef = { question: Question; captures: boolean; inText: boolean; branches: BranchRef[] };

/** Every question (at any depth) that references the id, with what exactly references it. */
export function findReferences(qs: Question[], kind: RefKind, id: string): QuestionRef[] {
  const out: QuestionRef[] = [];
  const walk = (list: Question[]) => {
    for (const q of list) {
      const branches = q.branches
        .map((b) => ({ branch: b, inCondition: conditionUses(b, kind, id), inMessage: kind === "variable" && usesRef(b.customMessage, kind, id) }))
        .filter((r) => r.inCondition || r.inMessage);
      const captures = kind === "field" && q.fieldIds.includes(id);
      const inText = kind === "variable" && usesRef(q.text, kind, id);
      if (captures || inText || branches.length) out.push({ question: q, captures, inText, branches });
      for (const b of q.branches) walk(b.subQuestions);
    }
  };
  walk(qs);
  return out;
}

/** All field / variable ids referenced anywhere in the tree (for "is it safe to delete?" checks). */
export function collectRefs(qs: Question[]): { fields: Set<string>; variables: Set<string> } {
  const fields = new Set<string>();
  const variables = new Set<string>();
  const scanExpr = (e: string | undefined) => {
    if (!e) return;
    for (const m of e.matchAll(VAR_ID_IN_TOKEN)) variables.add(m[1]);
    outsideVarTokens(e, (s) => { for (const m of s.matchAll(IDENT)) fields.add(m[0]); return s; });
  };
  const walk = (list: Question[]) => {
    for (const q of list) {
      q.fieldIds.forEach((f) => fields.add(f));
      for (const m of q.text.matchAll(VAR_ID_IN_TOKEN)) variables.add(m[1]);
      for (const b of q.branches) {
        scanExpr(b.condition.fieldId);
        scanExpr(String(b.condition.value ?? ""));
        for (const m of (b.customMessage ?? "").matchAll(VAR_ID_IN_TOKEN)) variables.add(m[1]);
        walk(b.subQuestions);
      }
    }
  };
  walk(qs);
  return { fields, variables };
}

// ─── Renaming ───────────────────────────────────────────────────────────────

export function renameReferences(qs: Question[], kind: RefKind, oldId: string, newId: string): Question[] {
  if (!oldId || !newId || oldId === newId) return qs;
  const r = (s: string) => renameRef(s, kind, oldId, newId);
  return qs.map((q) => ({
    ...q,
    text: kind === "variable" ? r(q.text) : q.text,
    fieldIds: kind === "field" ? q.fieldIds.map((f) => (f === oldId ? newId : f)) : q.fieldIds,
    branches: q.branches.map((b) => ({
      ...b,
      condition: { ...b.condition, fieldId: r(b.condition.fieldId), value: r(b.condition.value) },
      ...(b.customMessage && kind === "variable" ? { customMessage: r(b.customMessage) } : {}),
      subQuestions: renameReferences(b.subQuestions, kind, oldId, newId),
    })),
  }));
}

// ─── Removing ───────────────────────────────────────────────────────────────

export type RemoveResult = { questions: Question[]; removedBranches: number; removedQuestions: number };

/**
 * Removes every reference to a field or variable.
 * - Branches whose condition uses it are deleted (a rule can't run without it).
 * - Variable in question text / rejection message: replaced by its current value, so the wording survives.
 * - Field captures: unlinked; a question left capturing nothing is deleted (it has no purpose).
 */
export function removeReferences(qs: Question[], kind: RefKind, id: string, variable?: PropertyVariable): RemoveResult {
  let removedBranches = 0;
  let removedQuestions = 0;
  const inline = (s: string) => {
    if (kind !== "variable" || !usesRef(s, kind, id)) return s;
    const filled = variable ? interpolateVars(s, [variable]) : s;
    // Anything still unresolved (e.g. bad date math) is dropped rather than left dangling.
    return filled.replace(new RegExp(`\\{\\{\\s*${esc(id)}\\b[^{}]*\\}\\}`, "g"), "").replace(/\s{2,}/g, " ").replace(/\s+([.,!?])/g, "$1").trim();
  };
  const walk = (list: Question[]): Question[] =>
    list.flatMap((q) => {
      const fieldIds = kind === "field" ? q.fieldIds.filter((f) => f !== id) : q.fieldIds;
      if (kind === "field" && q.fieldIds.length > 0 && fieldIds.length === 0) { removedQuestions++; return []; }
      const branches = q.branches
        .filter((b) => { const hit = conditionUses(b, kind, id); if (hit) removedBranches++; return !hit; })
        .map((b) => ({
          ...b,
          ...(b.customMessage ? { customMessage: inline(b.customMessage) } : {}),
          subQuestions: walk(b.subQuestions),
        }));
      return [{ ...q, text: inline(q.text), fieldIds, branches }];
    });
  const questions = walk(qs);
  return { questions, removedBranches, removedQuestions };
}
