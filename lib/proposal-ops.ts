import {
  type LandlordField,
  type FieldValueKind,
  type FieldUpdate,
  FIELD_VALUE_KINDS,
  validateLandlordFieldId,
  validateLandlordFieldLabel,
  validateEnumOptions,
  normalizeEnumOptions,
} from "./landlord-field";
import {
  type Branch,
  type BranchCondition,
  type BranchOutcome,
  type Question,
} from "./question";
import type { PropertyVariable, PropertyLinks, AiInstructions } from "./property";
import { validateBranchCondition } from "./condition-utils";
import { canonicalExpr, isConditionValid } from "./rule-engine";
import { generateId } from "./id-utils";

/**
 * Operation-based generation vocabulary.
 *
 * The AI no longer returns a whole-document JSON proposal. Instead it emits a
 * flat, ordered list of `ProposalOp`s. `applyOps` runs them transactionally
 * against a deep-cloned `ProposalState`, returning machine-readable `OpError`s
 * for anything invalid (never silently dropping). A differ (`diffToResult`)
 * then turns (before, after) states back into the existing
 * `GeneratePropertyResult` shape so the rest of the pipeline is unchanged.
 */

export const DEFAULT_MAX_FIELDS_PER_QUESTION = 3;

const VALID_OUTCOMES: BranchOutcome[] = ["continue", "followups", "reject"];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export type ProposalState = {
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: Partial<AiInstructions>;
};

export type ExistingQuestion = {
  id: string;
  text: string;
  fieldIds: string[];
  sort_order?: number;
  recapture?: boolean;
  branches?: {
    id?: string;
    condition: BranchCondition;
    outcome: string;
    customMessage?: string;
    subQuestions?: ExistingQuestion[];
  }[];
};

export type StateInput = {
  existingFields: { id: string; label: string; value_kind: string; options?: string[] }[];
  existingQuestions: ExistingQuestion[];
  variables: PropertyVariable[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
};

function normalizeQuestion(q: ExistingQuestion, index: number): Question {
  return {
    id: q.id,
    text: q.text,
    fieldIds: [...q.fieldIds],
    sort_order: q.sort_order ?? index,
    branches: (q.branches ?? []).map((b) => ({
      id: b.id ?? generateId(),
      condition: { fieldId: b.condition.fieldId, operator: b.condition.operator, value: String(b.condition.value) },
      outcome: (VALID_OUTCOMES as string[]).includes(b.outcome) ? (b.outcome as BranchOutcome) : "continue",
      subQuestions: (b.subQuestions ?? []).map(normalizeQuestion),
      ...(b.customMessage ? { customMessage: b.customMessage } : {}),
    })),
    ...(q.recapture !== undefined ? { recapture: q.recapture } : {}),
  };
}

export function stateFromInput(input: StateInput): ProposalState {
  const fields: LandlordField[] = input.existingFields.map((f) => ({
    id: f.id,
    label: f.label,
    value_kind: (FIELD_VALUE_KINDS as readonly string[]).includes(f.value_kind)
      ? (f.value_kind as FieldValueKind)
      : "text",
    ...(Array.isArray(f.options) ? { options: f.options } : {}),
  }));

  return {
    fields,
    questions: input.existingQuestions.map(normalizeQuestion),
    variables: input.variables.map((v) => ({ ...v })),
    links: { videoUrl: input.links?.videoUrl ?? "", bookingUrl: input.links?.bookingUrl ?? "" },
    aiInstructions: { ...(input.aiInstructions ?? {}) },
  };
}

// ---------------------------------------------------------------------------
// Op vocabulary
// ---------------------------------------------------------------------------

export type ProposalOp =
  | { op: "add_field"; id: string; label: string; value_kind: FieldValueKind; options?: string[] }
  | { op: "update_enum_field"; id: string; addOptions: string[] }
  | { op: "rename_field"; id: string; label: string }
  | { op: "delete_field"; id: string }
  | {
      op: "add_question";
      id: string;
      text: string;
      fieldIds: string[];
      recapture?: boolean;
      afterQuestionId?: string;
      sortOrder?: number;
      parent?: { questionId: string; branchId: string };
    }
  | { op: "update_question"; id: string; text?: string; fieldIds?: string[]; recapture?: boolean }
  | { op: "delete_question"; id: string }
  | {
      op: "add_branch";
      questionId: string;
      branchId: string;
      condition: BranchCondition;
      outcome: BranchOutcome;
      customMessage?: string;
    }
  | {
      op: "update_branch";
      questionId: string;
      branchId: string;
      condition?: BranchCondition;
      outcome?: BranchOutcome;
      customMessage?: string;
    }
  | { op: "delete_branch"; questionId: string; branchId: string }
  | { op: "set_variable"; id: string; label: string; value: string; value_kind: FieldValueKind }
  | { op: "delete_variable"; id: string }
  | { op: "set_links"; videoUrl?: string; bookingUrl?: string }
  | { op: "set_ai_instructions"; instructions: Partial<AiInstructions> };

export type OpError = { opIndex: number; code: string; message: string };

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

function collectQuestionIds(questions: Question[], out: Set<string> = new Set()): Set<string> {
  for (const q of questions) {
    out.add(q.id);
    for (const b of q.branches) collectQuestionIds(b.subQuestions, out);
  }
  return out;
}

function findQuestion(questions: Question[], id: string): Question | null {
  for (const q of questions) {
    if (q.id === id) return q;
    for (const b of q.branches) {
      const found = findQuestion(b.subQuestions, id);
      if (found) return found;
    }
  }
  return null;
}

function findBranch(questions: Question[], questionId: string, branchId: string): Branch | null {
  const q = findQuestion(questions, questionId);
  if (!q) return null;
  return q.branches.find((b) => b.id === branchId) ?? null;
}

/** Remove a question by id anywhere in the tree. Returns true if removed. */
function removeQuestion(questions: Question[], id: string): boolean {
  const idx = questions.findIndex((q) => q.id === id);
  if (idx >= 0) {
    questions.splice(idx, 1);
    return true;
  }
  for (const q of questions) {
    for (const b of q.branches) {
      if (removeQuestion(b.subQuestions, id)) return true;
    }
  }
  return false;
}

const VAR_TOKEN_RE = /\{\{([a-z][a-z0-9_]*)/g;

/** Combined branch-condition check: prefers the FlowEditor rule
 *  (validateBranchCondition) and falls back to the math-expression aware
 *  isConditionValid so multi-field/variable expressions are accepted. */
function conditionError(cond: BranchCondition, state: ProposalState): string | null {
  const simple = validateBranchCondition(cond, state.fields, state.variables);
  if (simple === null) return null;
  if (isConditionValid(cond, state.fields, state.variables)) return null;
  return simple;
}

function fieldExists(state: ProposalState, id: string): boolean {
  return state.fields.some((f) => f.id === id);
}

function varExists(state: ProposalState, id: string): boolean {
  return state.variables.some((v) => v.id === id);
}

// ---------------------------------------------------------------------------
// Applier
// ---------------------------------------------------------------------------

export type ApplyOptions = {
  maxFieldsPerQuestion?: number;
};

/**
 * Apply an ordered op list to a deep clone of `state`. Ops run in order so a
 * later op can reference something an earlier op created. Each op that fails
 * validation is recorded as an `OpError` and skipped (its mutation is not
 * committed); every other op applies. A final referential-integrity sweep
 * catches breakage caused by deletions. The caller should only commit the
 * returned state when `errors` is empty.
 */
export function applyOps(state: ProposalState, ops: ProposalOp[], options: ApplyOptions = {}): { state: ProposalState; errors: OpError[] } {
  const maxFields = options.maxFieldsPerQuestion ?? DEFAULT_MAX_FIELDS_PER_QUESTION;
  const next: ProposalState = structuredClone(state);
  const errors: OpError[] = [];
  const err = (opIndex: number, code: string, message: string) => errors.push({ opIndex, code, message });

  ops.forEach((op, i) => {
    switch (op.op) {
      case "add_field": {
        const idErr = validateLandlordFieldId(op.id);
        if (idErr) return err(i, "invalid_field_id", `add_field: ${idErr} (got "${op.id}")`);
        if (fieldExists(next, op.id)) return err(i, "duplicate_field", `add_field: field "${op.id}" already exists`);
        const labelErr = validateLandlordFieldLabel(op.label ?? "");
        if (labelErr) return err(i, "invalid_field_label", `add_field "${op.id}": ${labelErr}`);
        if (!(FIELD_VALUE_KINDS as readonly string[]).includes(op.value_kind)) {
          return err(i, "invalid_value_kind", `add_field "${op.id}": value_kind must be one of ${FIELD_VALUE_KINDS.join(", ")}`);
        }
        const field: LandlordField = { id: op.id, label: op.label, value_kind: op.value_kind };
        if (op.value_kind === "enum") {
          const options = normalizeEnumOptions(op.options);
          const optErr = validateEnumOptions(options);
          if (optErr) return err(i, "invalid_enum_options", `add_field "${op.id}": ${optErr}`);
          field.options = options;
        }
        next.fields.push(field);
        return;
      }

      case "update_enum_field": {
        const field = next.fields.find((f) => f.id === op.id);
        if (!field) return err(i, "unknown_field", `update_enum_field: field "${op.id}" does not exist`);
        if (field.value_kind !== "enum") return err(i, "not_enum_field", `update_enum_field: field "${op.id}" is not an enum (value_kind "${field.value_kind}")`);
        const adds = Array.isArray(op.addOptions) ? op.addOptions.filter((x): x is string => typeof x === "string") : [];
        const existingLower = new Set((field.options ?? []).map((o) => o.toLowerCase()));
        const cleaned: string[] = [];
        for (const a of adds) {
          const t = a.trim();
          if (!t || existingLower.has(t.toLowerCase())) continue;
          existingLower.add(t.toLowerCase());
          cleaned.push(t);
        }
        if (cleaned.length === 0) return err(i, "empty_enum_add", `update_enum_field "${op.id}": no new options to add`);
        field.options = [...(field.options ?? []), ...cleaned];
        return;
      }

      case "rename_field": {
        const field = next.fields.find((f) => f.id === op.id);
        if (!field) return err(i, "unknown_field", `rename_field: field "${op.id}" does not exist`);
        const label = (op.label ?? "").trim();
        const labelErr = validateLandlordFieldLabel(label);
        if (labelErr) return err(i, "invalid_field_label", `rename_field "${op.id}": ${labelErr}`);
        if (next.fields.some((f) => f.id !== op.id && f.label.trim().toLowerCase() === label.toLowerCase())) {
          return err(i, "duplicate_field_label", `rename_field "${op.id}": another field is already labeled "${label}"`);
        }
        field.label = label;
        return;
      }

      case "delete_field": {
        const idx = next.fields.findIndex((f) => f.id === op.id);
        if (idx < 0) return err(i, "unknown_field", `delete_field: field "${op.id}" does not exist`);
        if (next.fields[idx].permanent) return err(i, "permanent_field", `delete_field: field "${op.id}" is permanent and cannot be deleted`);
        next.fields.splice(idx, 1);
        return;
      }

      case "add_question": {
        if (collectQuestionIds(next.questions).has(op.id)) return err(i, "duplicate_question", `add_question: question "${op.id}" already exists`);
        if (!op.text || !op.text.trim()) return err(i, "empty_question_text", `add_question "${op.id}": text is required`);
        const fieldIds = Array.isArray(op.fieldIds) ? op.fieldIds : [];
        if (fieldIds.length === 0) return err(i, "no_fields", `add_question "${op.id}": link at least one field`);
        if (fieldIds.length > maxFields) return err(i, "too_many_fields", `add_question "${op.id}" exceeds max ${maxFields} fields (has ${fieldIds.length})`);
        for (const fid of fieldIds) {
          if (!fieldExists(next, fid)) return err(i, "unknown_field", `add_question "${op.id}": unknown fieldId "${fid}" — must exist or be added by a prior add_field op`);
        }
        const question: Question = {
          id: op.id,
          text: op.text,
          fieldIds: [...fieldIds],
          sort_order: 0,
          branches: [],
          ...(op.recapture ? { recapture: true as const } : {}),
        };
        if (op.parent) {
          const branch = findBranch(next.questions, op.parent.questionId, op.parent.branchId);
          if (!branch) return err(i, "unknown_parent", `add_question "${op.id}": parent branch "${op.parent.branchId}" on question "${op.parent.questionId}" not found`);
          branch.subQuestions.push(question);
        } else if (op.afterQuestionId) {
          const idx = next.questions.findIndex((q) => q.id === op.afterQuestionId);
          if (idx < 0) return err(i, "unknown_anchor", `add_question "${op.id}": afterQuestionId "${op.afterQuestionId}" not found among top-level questions`);
          next.questions.splice(idx + 1, 0, question);
        } else if (typeof op.sortOrder === "number") {
          const at = Math.max(0, Math.min(next.questions.length, Math.round(op.sortOrder)));
          next.questions.splice(at, 0, question);
        } else {
          next.questions.push(question);
        }
        return;
      }

      case "update_question": {
        const q = findQuestion(next.questions, op.id);
        if (!q) return err(i, "unknown_question", `update_question: question "${op.id}" does not exist`);
        if (typeof op.text === "string") {
          if (!op.text.trim()) return err(i, "empty_question_text", `update_question "${op.id}": text cannot be empty`);
          q.text = op.text;
        }
        if (Array.isArray(op.fieldIds)) {
          if (op.fieldIds.length === 0) return err(i, "no_fields", `update_question "${op.id}": link at least one field`);
          if (op.fieldIds.length > maxFields) return err(i, "too_many_fields", `update_question "${op.id}" exceeds max ${maxFields} fields (has ${op.fieldIds.length})`);
          for (const fid of op.fieldIds) {
            if (!fieldExists(next, fid)) return err(i, "unknown_field", `update_question "${op.id}": unknown fieldId "${fid}" — must exist or be added by a prior add_field op`);
          }
          q.fieldIds = [...op.fieldIds];
        }
        if (typeof op.recapture === "boolean") {
          if (op.recapture) q.recapture = true;
          else delete q.recapture;
        }
        return;
      }

      case "delete_question": {
        if (!removeQuestion(next.questions, op.id)) return err(i, "unknown_question", `delete_question: question "${op.id}" does not exist`);
        return;
      }

      case "add_branch": {
        const q = findQuestion(next.questions, op.questionId);
        if (!q) return err(i, "unknown_question", `add_branch: question "${op.questionId}" does not exist`);
        if (q.branches.some((b) => b.id === op.branchId)) return err(i, "duplicate_branch", `add_branch: branch "${op.branchId}" already exists on question "${op.questionId}"`);
        if (!op.condition || typeof op.condition.fieldId !== "string") return err(i, "invalid_condition", `add_branch on "${op.questionId}": condition.fieldId is required`);
        if (!(VALID_OUTCOMES as string[]).includes(op.outcome)) return err(i, "invalid_outcome", `add_branch on "${op.questionId}": outcome must be one of ${VALID_OUTCOMES.join(", ")}`);
        const condition: BranchCondition = {
          fieldId: op.condition.fieldId,
          operator: op.condition.operator,
          value: canonicalExpr(String(op.condition.value ?? "").trim()),
        };
        const condErr = conditionError(condition, next);
        if (condErr) return err(i, "invalid_condition", `add_branch "${op.branchId}" on "${op.questionId}": ${condErr}`);
        q.branches.push({
          id: op.branchId,
          condition,
          outcome: op.outcome,
          subQuestions: [],
          ...(op.customMessage && op.customMessage.trim() ? { customMessage: op.customMessage.trim() } : {}),
        });
        return;
      }

      case "update_branch": {
        const branch = findBranch(next.questions, op.questionId, op.branchId);
        if (!branch) return err(i, "unknown_branch", `update_branch: branch "${op.branchId}" on question "${op.questionId}" does not exist`);
        if (op.outcome !== undefined) {
          if (!(VALID_OUTCOMES as string[]).includes(op.outcome)) return err(i, "invalid_outcome", `update_branch "${op.branchId}": outcome must be one of ${VALID_OUTCOMES.join(", ")}`);
          branch.outcome = op.outcome;
        }
        if (op.condition !== undefined) {
          const condition: BranchCondition = {
            fieldId: op.condition.fieldId,
            operator: op.condition.operator,
            value: canonicalExpr(String(op.condition.value ?? "").trim()),
          };
          const condErr = conditionError(condition, next);
          if (condErr) return err(i, "invalid_condition", `update_branch "${op.branchId}" on "${op.questionId}": ${condErr}`);
          branch.condition = condition;
        }
        if (op.customMessage !== undefined) {
          const m = op.customMessage.trim();
          if (m) branch.customMessage = m;
          else delete branch.customMessage;
        }
        return;
      }

      case "delete_branch": {
        const q = findQuestion(next.questions, op.questionId);
        if (!q) return err(i, "unknown_question", `delete_branch: question "${op.questionId}" does not exist`);
        const idx = q.branches.findIndex((b) => b.id === op.branchId);
        if (idx < 0) return err(i, "unknown_branch", `delete_branch: branch "${op.branchId}" on question "${op.questionId}" does not exist`);
        q.branches.splice(idx, 1);
        return;
      }

      case "set_variable": {
        const idErr = validateLandlordFieldId(op.id);
        if (idErr) return err(i, "invalid_variable_id", `set_variable: ${idErr} (got "${op.id}")`);
        if (!op.label || !op.label.trim()) return err(i, "invalid_variable_label", `set_variable "${op.id}": label is required`);
        if (!(FIELD_VALUE_KINDS as readonly string[]).includes(op.value_kind)) {
          return err(i, "invalid_value_kind", `set_variable "${op.id}": value_kind must be one of ${FIELD_VALUE_KINDS.join(", ")}`);
        }
        const existing = next.variables.find((v) => v.id === op.id);
        if (existing) {
          existing.label = op.label;
          existing.value = op.value;
          existing.value_kind = op.value_kind;
        } else {
          next.variables.push({ id: op.id, label: op.label, value: op.value, value_kind: op.value_kind });
        }
        return;
      }

      case "delete_variable": {
        const idx = next.variables.findIndex((v) => v.id === op.id);
        if (idx < 0) return err(i, "unknown_variable", `delete_variable: variable "${op.id}" does not exist`);
        next.variables.splice(idx, 1);
        return;
      }

      case "set_links": {
        if (typeof op.videoUrl === "string") next.links.videoUrl = op.videoUrl;
        if (typeof op.bookingUrl === "string") next.links.bookingUrl = op.bookingUrl;
        return;
      }

      case "set_ai_instructions": {
        if (!op.instructions || typeof op.instructions !== "object") return err(i, "invalid_ai_instructions", `set_ai_instructions: instructions object is required`);
        // The strict schema requires every key, with null meaning "unchanged" —
        // strip nulls so they don't clobber existing values.
        const changed = Object.fromEntries(
          Object.entries(op.instructions).filter(([, v]) => v !== null && v !== undefined),
        );
        next.aiInstructions = { ...next.aiInstructions, ...changed };
        return;
      }

      default: {
        const _exhaustive: never = op;
        void _exhaustive;
        err(i, "unknown_op", `unknown op "${(op as { op?: string }).op ?? "?"}"`);
      }
    }
  });

  // Final referential-integrity sweep — catches breakage a deletion introduced
  // after an earlier op validated cleanly.
  const seen = new Set<string>(errors.map((e) => `${e.opIndex}:${e.message}`));
  const pushFinal = (code: string, message: string) => {
    const k = `-1:${message}`;
    if (seen.has(k)) return;
    seen.add(k);
    errors.push({ opIndex: -1, code, message });
  };
  const sweep = (questions: Question[]) => {
    for (const q of questions) {
      for (const fid of q.fieldIds) {
        if (!fieldExists(next, fid)) pushFinal("dangling_field_ref", `question "${q.id}" references unknown fieldId "${fid}"`);
      }
      for (const m of q.text.matchAll(VAR_TOKEN_RE)) {
        if (!varExists(next, m[1])) pushFinal("dangling_var_ref", `question "${q.id}" text references unknown variable "{{${m[1]}}}"`);
      }
      for (const b of q.branches) {
        const condErr = conditionError(b.condition, next);
        if (condErr) pushFinal("invalid_condition", `question "${q.id}" branch "${b.id}": ${condErr}`);
        for (const m of (b.customMessage ?? "").matchAll(VAR_TOKEN_RE)) {
          if (!varExists(next, m[1])) pushFinal("dangling_var_ref", `question "${q.id}" branch "${b.id}" customMessage references unknown variable "{{${m[1]}}}"`);
        }
        sweep(b.subQuestions);
      }
    }
  };
  sweep(next.questions);

  // Renumber top-level sort_order for a stable diff.
  next.questions.forEach((q, i) => (q.sort_order = i));

  return { state: next, errors };
}

/** "questionId/branchId" of every followups branch with no sub-questions (a branch that does nothing). */
export function emptyFollowupBranches(questions: Question[]): string[] {
  return questions.flatMap((q) => q.branches.flatMap((b) => [
    ...(b.outcome === "followups" && b.subQuestions.length === 0 ? [`${q.id}/${b.id}`] : []),
    ...emptyFollowupBranches(b.subQuestions),
  ]));
}

// ---------------------------------------------------------------------------
// Differ — (before, after) => GeneratePropertyResult shape
// ---------------------------------------------------------------------------

export type DiffResult = {
  newFields: LandlordField[];
  fieldUpdates: FieldUpdate[];
  deletedFieldIds: string[];
  questions: Question[];
  deletedQuestionIds: string[];
  variables?: PropertyVariable[];
  deletedVariableIds: string[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
};

function eq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Convert (beforeState, afterState) into the existing GeneratePropertyResult shape. */
export function diffToResult(before: ProposalState, after: ProposalState): DiffResult {
  const beforeFieldById = new Map(before.fields.map((f) => [f.id, f]));
  const afterFieldById = new Map(after.fields.map((f) => [f.id, f]));

  const newFields: LandlordField[] = [];
  const fieldUpdates: FieldUpdate[] = [];
  for (const f of after.fields) {
    const prev = beforeFieldById.get(f.id);
    if (!prev) {
      newFields.push(f);
      continue;
    }
    const u: FieldUpdate = { id: f.id, addOptions: [] };
    if (f.value_kind === "enum" && prev.value_kind === "enum") {
      const prevOpts = new Set((prev.options ?? []).map((o) => o.toLowerCase()));
      u.addOptions = (f.options ?? []).filter((o) => !prevOpts.has(o.toLowerCase()));
    }
    if (f.label !== prev.label) u.label = f.label;
    if (u.addOptions.length || u.label) fieldUpdates.push(u);
  }
  const deletedFieldIds = before.fields.filter((f) => !afterFieldById.has(f.id)).map((f) => f.id);

  // Questions — diff only the top level; sub-question changes ride along inside
  // their parent's upsert (apply-proposal replaces a matched question's branches
  // wholesale).
  const beforeQById = new Map(before.questions.map((q) => [q.id, q]));
  const afterIds = new Set(after.questions.map((q) => q.id));
  const questions: Question[] = [];
  for (const q of after.questions) {
    const prev = beforeQById.get(q.id);
    // sort_order is excluded: inserting a question renumbers everything after it,
    // which is not a change to those questions. New questions carry their own
    // sort_order so applyProposalToProperty can place them.
    if (!prev || !eq({ ...prev, sort_order: 0 }, { ...q, sort_order: 0 })) questions.push(q);
  }
  const deletedQuestionIds = before.questions.filter((q) => !afterIds.has(q.id)).map((q) => q.id);

  // Variables
  const afterVarIds = new Set(after.variables.map((v) => v.id));
  const deletedVariableIds = before.variables.filter((v) => !afterVarIds.has(v.id)).map((v) => v.id);
  const variablesChanged = !eq(before.variables, after.variables);

  // Links
  const links: Partial<PropertyLinks> = {};
  if (before.links.videoUrl !== after.links.videoUrl) links.videoUrl = after.links.videoUrl;
  if (before.links.bookingUrl !== after.links.bookingUrl) links.bookingUrl = after.links.bookingUrl;

  // AI instructions
  const aiInstructions: Partial<AiInstructions> = {};
  const aiKeys = new Set([...Object.keys(before.aiInstructions), ...Object.keys(after.aiInstructions)]) as Set<keyof AiInstructions>;
  for (const k of aiKeys) {
    if (!eq(before.aiInstructions[k], after.aiInstructions[k])) {
      (aiInstructions as Record<string, unknown>)[k] = after.aiInstructions[k];
    }
  }

  return {
    newFields,
    fieldUpdates,
    deletedFieldIds,
    questions,
    deletedQuestionIds,
    ...(variablesChanged ? { variables: after.variables } : {}),
    deletedVariableIds,
    ...(Object.keys(links).length ? { links } : {}),
    ...(Object.keys(aiInstructions).length ? { aiInstructions } : {}),
  };
}

// ---------------------------------------------------------------------------
// Tool schema (Anthropic strict tool use) + prompt vocabulary text
// ---------------------------------------------------------------------------

export const OPERATIONS_TOOL_NAME = "propose_operations";

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });

const conditionSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    fieldId: { type: "string", description: "Field id, or a math expression like 'a + b' for number fields." },
    operator: { type: "string", enum: ["==", "!=", ">", ">=", "<", "<="] },
    value: { type: "string", description: "Literal value (dates as YYYY-MM-DD), or a variable expression with any arithmetic outside the braces, e.g. {{availability_date}} - 30 or {{rent}} * 3." },
  },
  required: ["fieldId", "operator", "value"],
};

function variant(op: string, properties: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    properties: { op: { type: "string", enum: [op] }, ...properties },
    required: ["op", ...Object.keys(properties)],
  };
}

/** input_schema for the `propose_operations` strict tool. */
export function operationsInputSchema(): Record<string, unknown> {
  const valueKind = { type: "string", enum: [...FIELD_VALUE_KINDS] };
  const outcome = { type: "string", enum: [...VALID_OUTCOMES] };
  const parentSchema = {
    type: "object",
    additionalProperties: false,
    properties: { questionId: { type: "string" }, branchId: { type: "string" } },
    required: ["questionId", "branchId"],
  };

  const variants = [
    variant("add_field", {
      id: { type: "string" },
      label: { type: "string" },
      value_kind: valueKind,
      options: nullable({ type: "array", items: { type: "string" } }),
    }),
    variant("update_enum_field", {
      id: { type: "string" },
      addOptions: { type: "array", items: { type: "string" } },
    }),
    variant("rename_field", { id: { type: "string" }, label: { type: "string" } }),
    variant("delete_field", { id: { type: "string" } }),
    variant("add_question", {
      id: { type: "string" },
      text: { type: "string" },
      fieldIds: { type: "array", items: { type: "string" } },
      recapture: nullable({ type: "boolean" }),
      afterQuestionId: nullable({ type: "string" }),
      sortOrder: nullable({ type: "number" }),
      parent: nullable(parentSchema),
    }),
    variant("update_question", {
      id: { type: "string" },
      text: nullable({ type: "string" }),
      fieldIds: nullable({ type: "array", items: { type: "string" } }),
      recapture: nullable({ type: "boolean" }),
    }),
    variant("delete_question", { id: { type: "string" } }),
    variant("add_branch", {
      questionId: { type: "string" },
      branchId: { type: "string" },
      condition: conditionSchema,
      outcome,
      customMessage: nullable({ type: "string" }),
    }),
    variant("update_branch", {
      questionId: { type: "string" },
      branchId: { type: "string" },
      condition: nullable(conditionSchema),
      outcome: nullable(outcome),
      customMessage: nullable({ type: "string" }),
    }),
    variant("delete_branch", { questionId: { type: "string" }, branchId: { type: "string" } }),
    variant("set_variable", {
      id: { type: "string" },
      label: { type: "string" },
      value: { type: "string" },
      value_kind: valueKind,
    }),
    variant("delete_variable", { id: { type: "string" } }),
    variant("set_links", { videoUrl: nullable({ type: "string" }), bookingUrl: nullable({ type: "string" }) }),
    variant("set_ai_instructions", {
      instructions: {
        type: "object",
        additionalProperties: false,
        description: "AI instruction keys to change. Set keys you are NOT changing to null.",
        properties: {
          style: nullable({ type: "string" }),
          rejectionPrompt: nullable({ type: "string" }),
          greetingWithName: nullable({ type: "string" }),
          greetingWithoutName: nullable({ type: "string" }),
          offTopicLimit: nullable({ type: "number" }),
          qualifiedFollowUps: nullable({ type: "number" }),
        },
        required: [
          "style", "rejectionPrompt", "greetingWithName", "greetingWithoutName",
          "offTopicLimit", "qualifiedFollowUps",
        ],
      },
    }),
  ];

  return {
    type: "object",
    additionalProperties: false,
    properties: {
      operations: {
        type: "array",
        description: "Ordered list of operations. Emit ONLY ops for what changes.",
        items: { anyOf: variants },
      },
    },
    required: ["operations"],
  };
}

/**
 * The propose_operations tool definition passed to callClaude.
 *
 * Deliberately NOT strict: the API's strict compiler caps schemas at 16
 * union-typed parameters and this op vocabulary's nullable fields exceed that.
 * Schema conformance is enforced server-side instead — applyOps validates every
 * op and the repair loop feeds violations back to the model — which covers
 * everything strict mode would, plus semantic checks strict mode can't do.
 */
export function proposeOperationsTool(description: string) {
  return {
    name: OPERATIONS_TOOL_NAME,
    description,
    input_schema: operationsInputSchema(),
  };
}

/** Human-readable op vocabulary for the system prompt's output section. */
export const OP_VOCABULARY_PROMPT = `
OUTPUT FORMAT — OPERATIONS
Call the \`${OPERATIONS_TOOL_NAME}\` tool with an ordered "operations" array. Do NOT return prose or JSON in text. Emit ONLY ops for what actually changes; reference existing ids EXACTLY as shown in the state below. Ops apply in order, so a later op may reference an id an earlier op created (e.g. add_field then add_question).

Available operations (op = one of):
- add_field { id, label, value_kind (text|number|date|boolean|enum), options? (enum only, ≥2) }
- update_enum_field { id, addOptions[] } — add options to an EXISTING enum field (never re-add a field to change options).
- rename_field { id, label } — change an existing field's display label only; the id stays fixed. Only when the landlord asks to rename/shorten/clean up labels.
- delete_field { id } — only when no remaining question/branch references it.
- add_question { id, text, fieldIds[] (≤ max), recapture?, afterQuestionId? | sortOrder?, parent? { questionId, branchId } } — parent adds a sub-question under a followups branch.
- update_question { id, text?, fieldIds?, recapture? } — change an existing question in place.
- delete_question { id }
- add_branch { questionId, branchId (a new unique id you choose), condition { fieldId, operator, value }, outcome (continue|followups|reject), customMessage? }
- update_branch { questionId, branchId (from state), condition?, outcome?, customMessage? }
- delete_branch { questionId, branchId }
- set_variable { id, label, value, value_kind } — creates or replaces a variable.
- delete_variable { id }
- set_links { videoUrl?, bookingUrl? }
- set_ai_instructions { instructions: { style, rejectionPrompt, greetingWithName, greetingWithoutName, offTopicLimit, qualifiedFollowUps } } — set keys you are NOT changing to null

RULES
- Prefer updating an existing question/field over creating a duplicate.
- Condition operators: number/date: ==,!=,>,>=,<,<=  boolean: ==,!=  text/enum: ==,!=. Enum values must be one of that field's options.
- Every fieldId you reference must already exist OR be added by an earlier add_field op in the same list.

HOW BRANCHES RUN (the screening flow follows these exactly)
- A question's branches are checked in order and ONLY THE FIRST matching branch fires. New branches are appended, and branches cannot be reordered, so keep conditions on one question mutually exclusive (e.g. "== 2" and "== 3", never ">= 2" alongside "== 3").
- reject ends the interview. followups asks the branch's sub-questions, then the interview continues with the next question. No matching branch = continue.
- A sub-question's branches may test any field answered earlier on the path.
- Before emitting, walk each kind of applicant the request describes (each count, each boundary value, each relevant answer) through your branches and confirm every one is accepted or rejected exactly as asked.
`.trim();
