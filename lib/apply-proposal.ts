import { collectRefs } from "./references";
import {
  type LandlordField,
  type FieldUpdate,
  applyFieldUpdate,
  validateLandlordFieldId,
  validateLandlordFieldLabel,
  validateEnumOptions,
} from "./landlord-field";
import type { Question, Branch } from "./question";
import type { PropertyVariable, PropertyLinks, AiInstructions } from "./property";
import type { GeneratePropertyResult } from "@/app/api/generate-property/route";

/**
 * An upserted question. Unlike a stored `Question`, `branches` is OPTIONAL so
 * "undefined vs []" is representable: `branches: undefined` PRESERVES the target
 * question's existing branches, while an explicit array (including `[]`)
 * REPLACES them. The ops differ always emits explicit arrays, so generated
 * proposals always replace; manual callers can omit `branches` to leave them.
 */
export type UpsertQuestion = Omit<Question, "branches"> & { branches?: Branch[] };

/**
 * A proposal as held client-side (and sent back as `pendingProposal`). Mirrors
 * the `Proposal` type in RuleProposalModal — `proposedQuestions` are upserts.
 */
export type ProposalInput = {
  newFields?: LandlordField[];
  fieldUpdates?: FieldUpdate[];
  deletedFieldIds?: string[];
  proposedQuestions?: UpsertQuestion[];
  deletedQuestionIds?: string[];
  variables?: PropertyVariable[];
  deletedVariableIds?: string[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
};

type Mergeable = {
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
};


/**
 * Returns a copy of `property` with `proposal` applied — the same merge rules the
 * client uses on Accept (upsert questions by id, add/update/delete fields with
 * reference guards, merge variables/links/AI instructions). Used server-side only
 * to build the baseline the agent reasons and regenerates against, so refinements
 * are cumulative rather than reconstructed from memory. Nothing here is persisted.
 */
export function applyProposalToProperty<T extends Mergeable>(property: T, proposal: ProposalInput): T {
  // 1. Merged question tree: delete, upsert by id (preserving branches unless the
  //    replacement supplies new ones), append genuinely-new questions, renumber.
  const deleteSet = new Set(proposal.deletedQuestionIds ?? []);
  const proposedById = new Map((proposal.proposedQuestions ?? []).map((q) => [q.id, q]));
  const walk = (qs: Question[]): Question[] => {
    const out: Question[] = [];
    for (const q of qs) {
      if (deleteSet.has(q.id)) continue;
      const replacement = proposedById.get(q.id);
      if (replacement) {
        // An explicitly-provided branches array (including empty) REPLACES; an
        // undefined branches field PRESERVES the target's existing branches.
        const branches = replacement.branches !== undefined
          ? replacement.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions ?? []) }))
          : q.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions) }));
        out.push({ ...q, text: replacement.text, fieldIds: replacement.fieldIds, branches });
      } else {
        out.push({ ...q, branches: q.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions) })) });
      }
    }
    return out;
  };
  const questions = walk(property.questions);
  const existingIds = new Set<string>();
  (function collect(qs: Question[]) {
    for (const q of qs) { existingIds.add(q.id); for (const b of q.branches) collect(b.subQuestions); }
  })(property.questions);
  // New top-level questions go back to the position the generator placed them at
  // (their sort_order is their index in the proposed flow); without one they append.
  const added = (proposal.proposedQuestions ?? [])
    .filter((pq) => !existingIds.has(pq.id) && !deleteSet.has(pq.id))
    .sort((a, b) => (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity));
  for (const pq of added) {
    const at = typeof pq.sort_order === "number" ? Math.min(pq.sort_order, questions.length) : questions.length;
    questions.splice(at, 0, { ...pq, branches: pq.branches ?? [] });
  }
  const mergedQuestions = questions.map((q, i) => ({ ...q, sort_order: i }));

  // 2. References that survive in the merged tree — deletions are honored only
  //    when the id is no longer referenced.
  const { fields: refdFields, variables: refdVars } = collectRefs(mergedQuestions);

  // 3. Fields: add valid new ones, merge enum option additions, drop safe deletions.
  let fields = property.fields;
  const newFields = proposal.newFields ?? [];
  if (newFields.length > 0) {
    const fieldIds = new Set(fields.map((f) => f.id));
    const fieldLabels = new Set(fields.map((f) => f.label.toLowerCase()));
    const validNew = newFields.filter((f) => {
      if (!f.id || validateLandlordFieldId(f.id)) return false;
      if (!f.label || validateLandlordFieldLabel(f.label)) return false;
      if (fieldIds.has(f.id) || fieldLabels.has(f.label.toLowerCase())) return false;
      if (f.value_kind === "enum" && validateEnumOptions(f.options)) return false;
      return true;
    });
    fields = [...fields, ...validNew];
  }
  if (proposal.fieldUpdates?.length) {
    const updatesById = new Map(proposal.fieldUpdates.map((u) => [u.id, u]));
    fields = fields.map((f) => {
      const u = updatesById.get(f.id);
      return u ? applyFieldUpdate(f, u) : f;
    });
  }
  const safeFieldDeletes = new Set((proposal.deletedFieldIds ?? []).filter((id) => !refdFields.has(id)));
  if (safeFieldDeletes.size > 0) fields = fields.filter((f) => !f.id || !safeFieldDeletes.has(f.id));

  // 4. Variables: keep referenced ones the proposal omitted, upsert its set, drop safe deletions.
  let variables = property.variables;
  const safeVarDeletes = new Set((proposal.deletedVariableIds ?? []).filter((id) => !refdVars.has(id)));
  if (Array.isArray(proposal.variables) || safeVarDeletes.size > 0) {
    if (Array.isArray(proposal.variables)) {
      const stillUsed = collectRefs(property.questions).variables;
      const proposalKeys = new Set(proposal.variables.map((v) => v.id));
      const protectedVars = property.variables.filter((v) => !proposalKeys.has(v.id) && stillUsed.has(v.id));
      variables = [...protectedVars, ...proposal.variables];
    } else {
      variables = [...variables];
    }
    if (safeVarDeletes.size > 0) variables = variables.filter((v) => !safeVarDeletes.has(v.id));
  }

  // 5. Links + AI instructions (sanitize the numeric instruction fields).
  const links = proposal.links ? { ...property.links, ...proposal.links } : property.links;
  let aiInstructions = property.aiInstructions;
  if (proposal.aiInstructions) {
    const ai = { ...proposal.aiInstructions };
    if (typeof ai.offTopicLimit === "number") ai.offTopicLimit = Math.max(0, Math.round(ai.offTopicLimit));
    else delete ai.offTopicLimit;
    if (typeof ai.qualifiedFollowUps === "number") ai.qualifiedFollowUps = Math.max(0, Math.round(ai.qualifiedFollowUps));
    else delete ai.qualifiedFollowUps;
    aiInstructions = { ...property.aiInstructions, ...ai };
  }

  return { ...property, fields, questions: mergedQuestions, variables, links, aiInstructions };
}

/** Re-shapes a generated result back into the client-facing proposal shape
 *  (`questions` → `proposedQuestions`) so it can seed a subsequent merge or be
 *  applied to a property as a baseline. */
export function resultToProposalInput(r: GeneratePropertyResult): ProposalInput {
  return {
    newFields: r.newFields,
    fieldUpdates: r.fieldUpdates,
    deletedFieldIds: r.deletedFieldIds,
    proposedQuestions: r.questions,
    deletedQuestionIds: r.deletedQuestionIds,
    variables: r.variables,
    deletedVariableIds: r.deletedVariableIds,
    links: r.links,
    aiInstructions: r.aiInstructions,
  };
}

/**
 * Combines a prior draft (`pending`, relative to the saved property) with a freshly
 * generated `increment` (relative to the draft-applied baseline) into one cumulative
 * proposal that is still relative to the saved property. Union by id; the increment
 * wins on conflicts because it reflects the latest desired state.
 */
export function mergeProposals(pending: ProposalInput, increment: GeneratePropertyResult): GeneratePropertyResult {
  const union = (a?: string[], b?: string[]) => Array.from(new Set([...(a ?? []), ...(b ?? [])]));

  const qById = new Map<string, UpsertQuestion>();
  for (const q of pending.proposedQuestions ?? []) qById.set(q.id, q);
  for (const q of increment.questions) qById.set(q.id, q);

  const fById = new Map<string, LandlordField>();
  for (const f of pending.newFields ?? []) fById.set(f.id, f);
  for (const f of increment.newFields) fById.set(f.id, f);

  // Options union; the latest label wins.
  const fuById = new Map<string, FieldUpdate>();
  for (const u of [...(pending.fieldUpdates ?? []), ...increment.fieldUpdates]) {
    const prev = fuById.get(u.id);
    fuById.set(u.id, {
      id: u.id,
      addOptions: Array.from(new Set([...(prev?.addOptions ?? []), ...u.addOptions])),
      ...((u.label ?? prev?.label) ? { label: u.label ?? prev?.label } : {}),
    });
  }

  const links = { ...(pending.links ?? {}), ...(increment.links ?? {}) };
  const aiInstructions = { ...(pending.aiInstructions ?? {}), ...(increment.aiInstructions ?? {}) };

  // A delete wins over an earlier draft-add of the same id (added then removed
  // across refinements → net absent), so drop those upserts.
  const deletedFieldIds = union(pending.deletedFieldIds, increment.deletedFieldIds);
  const deletedQuestionIds = union(pending.deletedQuestionIds, increment.deletedQuestionIds);
  for (const id of deletedFieldIds) fById.delete(id);
  for (const id of deletedQuestionIds) qById.delete(id);

  return {
    newFields: Array.from(fById.values()),
    fieldUpdates: Array.from(fuById.values()),
    deletedFieldIds,
    // Normalize back to stored Question shape (branches always present). Both
    // sources are produced by the differ, which always emits explicit arrays.
    questions: Array.from(qById.values()).map((q) => ({ ...q, branches: q.branches ?? [] })),
    deletedQuestionIds,
    variables: increment.variables ?? pending.variables,
    deletedVariableIds: union(pending.deletedVariableIds, increment.deletedVariableIds),
    links: Object.keys(links).length ? links : undefined,
    aiInstructions: Object.keys(aiInstructions).length ? aiInstructions : undefined,
    acceptanceChecks: increment.acceptanceChecks,
  };
}
