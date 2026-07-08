"use client";

import { useEffect, useMemo, useRef } from "react";
import type { LandlordField } from "@/lib/landlord-field";
import type { AiInstructions, PropertyLinks, PropertyVariable } from "@/lib/property";
import type { Branch, Question } from "@/lib/question";
import { resolveVarTokens } from "@/lib/condition-utils";
import { applyProposalToProperty, type ProposalInput, type UpsertQuestion } from "@/lib/apply-proposal";
import type { AcceptanceCheck } from "@/lib/testing/acceptance-checks";
import {
  computeBehavioralDiff,
  renderConditionRef,
  renderOutcomeChange,
  type BehavioralState,
  type RejectPathEntry,
} from "@/lib/testing/behavioral-diff";

const OUTCOME_STYLES: Record<string, { label: string; badge: string; border: string; bg: string; text: string }> = {
  reject:   { label: "Reject",        badge: "bg-red-100 text-red-700 border-red-200",    border: "border-red-200",   bg: "bg-red-50/40",   text: "text-red-900/70" },
  review:   { label: "Manual Review", badge: "bg-amber-100 text-amber-700 border-amber-200", border: "border-amber-200", bg: "bg-amber-50/40", text: "text-amber-900/70" },
  followups:{ label: "Follow-ups",    badge: "bg-blue-100 text-blue-700 border-blue-200",   border: "border-blue-200",  bg: "bg-blue-50/30",  text: "text-blue-900/70" },
  continue: { label: "Continue",      badge: "bg-gray-100 text-gray-600 border-gray-200",   border: "border-gray-200",  bg: "bg-gray-50/40",  text: "text-gray-700" },
};

const OP_LABEL: Record<string, string> = {
  "==": "is", "!=": "is not", ">": ">", ">=": "≥", "<": "<", "<=": "≤",
};

type DiffBranch = {
  status: "added" | "removed" | "unchanged" | "modified";
  branch: Branch;
  oldBranch?: Branch;
};

function BranchList({ branches, oldBranches, fieldLabel, variables, depth = 0 }: {
  branches: Branch[];
  oldBranches?: Branch[];
  fieldLabel: (id: string) => string;
  variables: PropertyVariable[];
  depth?: number;
}) {
  const getSig = (b: Branch) => `${b.condition.fieldId}|${b.condition.operator}|${b.condition.value}`;
  
  const diffs: DiffBranch[] = [];
  const newSigs = new Map<string, Branch>();
  
  if (oldBranches) {
    for (const b of branches) newSigs.set(getSig(b), b);
    
    // Find removed and modified
    for (const ob of oldBranches) {
      const sig = getSig(ob);
      const nb = newSigs.get(sig);
      if (!nb) {
        diffs.push({ status: "removed", branch: ob });
      } else {
        const isModified = nb.outcome !== ob.outcome || nb.customMessage !== ob.customMessage || JSON.stringify(nb.subQuestions) !== JSON.stringify(ob.subQuestions);
        if (isModified) {
          diffs.push({ status: "modified", branch: nb, oldBranch: ob });
        } else {
          diffs.push({ status: "unchanged", branch: nb });
        }
        newSigs.delete(sig); // Mark as processed
      }
    }
    // Anything left in newSigs is added
    for (const nb of newSigs.values()) {
      diffs.push({ status: "added", branch: nb });
    }
  } else {
    for (const b of branches) {
      diffs.push({ status: "added", branch: b });
    }
  }

  if (diffs.length === 0) return null;
  return (
    <div className={`flex flex-col gap-1.5 ${depth > 0 ? "ml-4 mt-1.5" : "mt-2"}`}>
      {diffs.map(({ status, branch: b, oldBranch }) => {
        const style = OUTCOME_STYLES[b.outcome] ?? OUTCOME_STYLES.continue;
        const displayValue = resolveVarTokens(b.condition.value, variables);
        const condLabel = `${fieldLabel(b.condition.fieldId)} ${OP_LABEL[b.condition.operator] ?? b.condition.operator} ${displayValue}`;
        
        return (
          <div key={b.id || getSig(b)} className={`rounded-lg border px-2.5 py-1.5 ${
            status === "removed" ? "border-red-200 bg-red-50/40 opacity-70" :
            status === "added" && oldBranches ? "border-green-200 bg-green-50/40" :
            status === "modified" ? "border-amber-200 bg-amber-50/40" :
            `${style.border} ${style.bg}`
          }`}>
            <div className="flex items-center gap-2 flex-wrap">
              {status === "added" && oldBranches && <span className="text-[10px] font-bold text-green-700 bg-green-200 px-1 rounded uppercase tracking-wider">+ New</span>}
              {status === "removed" && <span className="text-[10px] font-bold text-red-700 bg-red-200 px-1 rounded uppercase tracking-wider">- Removed</span>}
              {status === "modified" && <span className="text-[10px] font-bold text-amber-700 bg-amber-200 px-1 rounded uppercase tracking-wider">~ Changed</span>}
              
              <span className={`text-[10px] uppercase tracking-wide font-medium ${status === "removed" ? "text-red-900/40 line-through" : "text-foreground/40"}`}>if</span>
              <span className={`text-xs font-mono ${status === "removed" ? "text-red-900/60 line-through" : "text-foreground/70"}`}>{condLabel}</span>
              
              <div className="ml-auto flex items-center gap-2">
                {status === "modified" && oldBranch && oldBranch.outcome !== b.outcome && (
                  <span className={`text-[10px] font-semibold uppercase tracking-wide border rounded px-1.5 py-0.5 line-through opacity-50 ${OUTCOME_STYLES[oldBranch.outcome]?.badge ?? ""}`}>
                    {OUTCOME_STYLES[oldBranch.outcome]?.label ?? oldBranch.outcome}
                  </span>
                )}
                {status === "removed" ? (
                  <span className={`text-[10px] font-semibold uppercase tracking-wide border rounded px-1.5 py-0.5 opacity-60 ${style.badge}`}>
                    {style.label}
                  </span>
                ) : (
                  <span className={`text-[10px] font-semibold uppercase tracking-wide border rounded px-1.5 py-0.5 ${style.badge}`}>
                    {style.label}
                  </span>
                )}
              </div>
            </div>
            {b.subQuestions.length > 0 && status !== "removed" && (
              <div className="mt-1.5 flex flex-col gap-1.5 border-l-2 border-blue-200 pl-2.5">
                {b.subQuestions.map((sq) => (
                  <div key={sq.id} className="flex flex-col gap-0.5">
                    <div className="text-xs font-medium text-foreground/80">{resolveVarTokens(sq.text, variables)}</div>
                    <div className="flex flex-wrap gap-1">
                      {sq.fieldIds.map((fid) => (
                        <span key={fid} className="text-[10px] rounded bg-black/5 border border-black/5 px-1.5 py-0.5 text-black/50">{fid}</span>
                      ))}
                    </div>
                    <BranchList branches={sq.branches} fieldLabel={fieldLabel} variables={variables} depth={depth + 1} />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** One reject-path change row in the behavioral diff (condition chain + reason). */
function RejectPathRow({ entry, kind }: { entry: RejectPathEntry; kind: "added" | "removed" }) {
  const added = kind === "added";
  return (
    <div className={`rounded-lg border px-2.5 py-1.5 ${added ? "border-red-200 bg-red-50/60" : "border-gray-200 bg-gray-50/60 opacity-80"}`}>
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-[10px] font-bold px-1 rounded uppercase tracking-wider ${added ? "text-red-700 bg-red-200" : "text-gray-600 bg-gray-200"}`}>
          {added ? "+ Now rejects" : "- No longer rejects"}
        </span>
        <span className={`text-xs font-mono ${added ? "text-red-900/80" : "text-gray-700/70 line-through"}`}>
          {entry.conditions.length ? entry.conditions.map(renderConditionRef).join(" → ") : "(always)"}
        </span>
      </div>
      {entry.message && <div className="mt-0.5 text-[11px] text-red-900/60 italic">“{entry.message}”</div>}
    </div>
  );
}

export type Proposal = {
  newFields: LandlordField[];
  /** Additive edits to existing enum fields (option lists only, for now). */
  fieldUpdates: { id: string; addOptions: string[] }[];
  /** Existing field ids to remove. Only applied when no remaining question/branch references them. */
  deletedFieldIds: string[];
  proposedQuestions: UpsertQuestion[];
  deletedQuestionIds: string[];
  variables?: PropertyVariable[];
  /** Existing variable ids to remove. Only applied when no remaining text/value references {{id}}. */
  deletedVariableIds: string[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
  notesToUser?: string[];
  /** Proposal-time behavioral verification results (failing ones surface as a warning). */
  acceptanceChecks?: AcceptanceCheck[];
};

export function RuleProposalModal({
  open,
  proposal,
  existingQuestions,
  existingFields,
  existingVariables,
  onConfirm,
  onCancel,
  onDismiss,
  onEditWithAI,
}: {
  open: boolean;
  proposal: Proposal | null;
  existingQuestions: Question[];
  existingFields?: LandlordField[];
  existingVariables?: PropertyVariable[];
  onConfirm: () => void;
  onCancel: () => void;
  /** Dialog-level close (ESC). Defaults to onCancel, but callers can pass a
   *  non-destructive dismiss so an accidental ESC doesn't discard the draft. */
  onDismiss?: () => void;
  onEditWithAI?: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  if (!open || !proposal) return null;

  return (
    <dialog
      ref={dialogRef}
      onClose={onDismiss ?? onCancel}
      className="fixed inset-0 z-50 m-auto max-w-xl rounded-xl border border-black/8 bg-white p-0 shadow-xl backdrop:bg-black/40"
    >
      <ProposalReviewContent
        proposal={proposal}
        existingQuestions={existingQuestions}
        existingFields={existingFields}
        existingVariables={existingVariables}
        onConfirm={onConfirm}
        onCancel={onCancel}
        onEditWithAI={onEditWithAI}
      />
    </dialog>
  );
}

export function ProposalReviewContent({
  proposal,
  existingQuestions,
  existingFields,
  existingVariables,
  onConfirm,
  onCancel,
  onEditWithAI,
  showActions = true,
}: {
  proposal: Proposal;
  existingQuestions: Question[];
  existingFields?: LandlordField[];
  existingVariables?: PropertyVariable[];
  onConfirm?: () => void;
  onCancel?: () => void;
  onEditWithAI?: () => void;
  showActions?: boolean;
}) {
  const hasFieldChanges = proposal.newFields.length > 0 || proposal.fieldUpdates.length > 0 || proposal.deletedFieldIds.length > 0;
  const hasQuestionChanges = proposal.proposedQuestions.length > 0 || proposal.deletedQuestionIds.length > 0;
  const hasVarDeletions = proposal.deletedVariableIds.length > 0;

  const currentVars: PropertyVariable[] = existingVariables ?? [];
  const proposedVars = proposal.variables;
  // Merged variable set for display: proposed values take precedence over existing
  const effectiveVars: PropertyVariable[] = [
    ...currentVars.filter((cv) => !proposedVars?.find((pv) => pv.id === cv.id)),
    ...(proposedVars ?? []),
  ];

  let newVars: PropertyVariable[] = [];
  let modifiedVars: { old: PropertyVariable; new: PropertyVariable }[] = [];
  let deletedVars: PropertyVariable[] = [];
  let hasVariableChanges = false;

  if (proposedVars) {
    newVars = proposedVars.filter((pv) => !currentVars.find((cv) => cv.id === pv.id));
    modifiedVars = proposedVars
      .map((pv) => ({ new: pv, old: currentVars.find((cv) => cv.id === pv.id) }))
      .filter((v): v is { old: PropertyVariable; new: PropertyVariable } =>
        v.old != null && (v.old.value !== v.new.value || v.old.label !== v.new.label),
      );
    deletedVars = currentVars.filter((cv) => !proposedVars.find((pv) => pv.id === cv.id));
    hasVariableChanges = newVars.length > 0 || modifiedVars.length > 0 || deletedVars.length > 0;
  }

  const hasChanges = hasFieldChanges || hasQuestionChanges || hasVariableChanges || hasVarDeletions;

  const fieldLabel = (id: string) => {
    const f = existingFields?.find((ef) => ef.id === id) ?? proposal.newFields.find((nf) => nf.id === id);
    return f?.label || id;
  };

  const deletedQuestions = proposal.deletedQuestionIds
    .map((id) => existingQuestions.find((q) => q.id === id))
    .filter((q): q is Question => q != null);

  // Behavioral diff — derived CLIENT-SIDE by applying the proposal to a copy of
  // the current state (nothing is mutated) and comparing applicant-facing paths.
  const behavioral = useMemo(() => {
    const before: BehavioralState = {
      fields: existingFields ?? [],
      questions: existingQuestions,
      variables: existingVariables ?? [],
    };
    const afterProp = applyProposalToProperty(
      { ...before, links: { videoUrl: "", bookingUrl: "" }, aiInstructions: {} as AiInstructions },
      proposal as ProposalInput,
    );
    return computeBehavioralDiff(before, {
      fields: afterProp.fields,
      questions: afterProp.questions,
      variables: afterProp.variables,
    });
  }, [existingFields, existingQuestions, existingVariables, proposal]);

  const failingChecks = (proposal.acceptanceChecks ?? []).filter((c) => !c.passed);

  return (
    <div className="flex max-h-[85vh] flex-col h-full bg-white">
      <div className="border-b border-black/5 p-6 pb-4">
        <h3 className="text-lg font-semibold text-[#1a2e2a]">Review Proposed Changes</h3>
        <p className="mt-1 text-sm text-[#1a2e2a]/60">
          {hasFieldChanges
            ? "The AI proposed changes that include new fields. Please review everything below."
            : "Please review the proposed changes."}
        </p>
        {proposal.notesToUser && proposal.notesToUser.length > 0 && (
          <div className="mt-4 rounded-lg border border-teal-200 bg-teal-50/50 p-4">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-teal-800 mb-2 flex items-center gap-2">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              AI Notes & Assumptions
            </h4>
            <ul className="list-disc pl-5 text-sm text-teal-900/80 space-y-1">
              {proposal.notesToUser.map((note, i) => (
                <li key={i}>{note}</li>
              ))}
            </ul>
          </div>
        )}
        {failingChecks.length > 0 && (
          <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-800 mb-2 flex items-center gap-2">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v4m0 4h.01M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
              </svg>
              The generated flow may not match your intent
            </h4>
            <ul className="list-disc pl-5 text-sm text-amber-900/80 space-y-1">
              {failingChecks.map((c, i) => (
                <li key={i}>
                  {c.note || `Expected ${c.expect}`}{" "}
                  <span className="text-amber-800/60 font-mono text-[11px]">
                    ({Object.entries(c.answers).map(([k, v]) => `${k}=${v}`).join(", ")} → expected {c.expect})
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      <div className="overflow-y-auto p-6 flex flex-col gap-6 flex-1">
          {/* What changes for applicants — behavioral diff (most prominent) */}
          {behavioral.hasChanges && (
            <div className="rounded-xl border border-black/10 bg-[#f7f9f8]/60 p-4">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-[#1a2e2a]/70 flex items-center gap-2">
                What changes for applicants
                {behavioral.truncated && (
                  <span className="text-[10px] font-medium text-amber-700 bg-amber-100 border border-amber-200 rounded px-1.5 py-0.5 normal-case tracking-normal">
                    coverage incomplete
                  </span>
                )}
              </h4>

              {(behavioral.rejectPathsAdded.length > 0 || behavioral.rejectPathsRemoved.length > 0) && (
                <div className="mt-3 flex flex-col gap-2">
                  <h5 className="text-[10px] font-semibold text-red-600 uppercase tracking-wide">Rejection outcomes</h5>
                  {behavioral.rejectPathsAdded.map((p, i) => (
                    <RejectPathRow key={`a${i}`} entry={p} kind="added" />
                  ))}
                  {behavioral.rejectPathsRemoved.map((p, i) => (
                    <RejectPathRow key={`r${i}`} entry={p} kind="removed" />
                  ))}
                </div>
              )}

              {behavioral.outcomeChanges.length > 0 && (
                <div className="mt-3 flex flex-col gap-1">
                  <h5 className="text-[10px] font-semibold text-amber-600 uppercase tracking-wide">Branch outcomes changed</h5>
                  {behavioral.outcomeChanges.map((c, i) => (
                    <div key={i} className="text-xs font-mono text-amber-900/80">{renderOutcomeChange(c)}</div>
                  ))}
                </div>
              )}

              {(behavioral.questionsAdded.length > 0 || behavioral.questionsRemoved.length > 0 || behavioral.reordered) && (
                <div className="mt-3 flex flex-col gap-1">
                  <h5 className="text-[10px] font-semibold text-blue-600 uppercase tracking-wide">Questions asked</h5>
                  {behavioral.questionsAdded.map((q) => (
                    <div key={`qa${q.id}`} className="text-xs text-green-800/80">+ {resolveVarTokens(q.text, effectiveVars)}</div>
                  ))}
                  {behavioral.questionsRemoved.map((q) => (
                    <div key={`qr${q.id}`} className="text-xs text-red-800/70 line-through">{resolveVarTokens(q.text, effectiveVars)}</div>
                  ))}
                  {behavioral.reordered && <div className="text-xs text-foreground/60">Question order changed.</div>}
                </div>
              )}
            </div>
          )}

          {/* New Fields */}
          {proposal.newFields.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-purple-600">Fields to Add</h4>
              <div className="mt-2 flex flex-wrap gap-2">
                {proposal.newFields.map((f, i) => (
                  <div key={i} className="rounded border border-purple-200 bg-purple-50 px-2 py-1 flex items-center gap-1.5 shadow-sm">
                    <span className="text-xs font-medium text-purple-900">{f.label || f.id}</span>
                    <span className="text-[10px] text-purple-700/60 uppercase tracking-widest bg-purple-100 px-1 rounded">{f.value_kind}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Field deletions */}
          {proposal.deletedFieldIds.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-red-600">Fields to remove</h4>
              <div className="mt-2 flex flex-wrap gap-2">
                {proposal.deletedFieldIds.map((id) => {
                  const f = existingFields?.find((ef) => ef.id === id);
                  return (
                    <div key={id} className="rounded border border-red-200 bg-red-50 px-2 py-1 flex items-center gap-1.5 opacity-80">
                      <span className="text-xs font-medium text-red-900 line-through">{f?.label || id}</span>
                      <span className="text-[10px] text-red-700/60 uppercase tracking-widest">{id}</span>
                    </div>
                  );
                })}
              </div>
              <p className="mt-1 text-[10px] text-red-600/70">Will be removed only if no remaining question/branch references them.</p>
            </div>
          )}

          {/* Field Updates (enum option additions) */}
          {proposal.fieldUpdates.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-700">Enum options to add</h4>
              <div className="mt-2 flex flex-col gap-2">
                {proposal.fieldUpdates.map((u, i) => {
                  const field = existingFields?.find((ef) => ef.id === u.id);
                  const label = field?.label || u.id;
                  return (
                    <div key={i} className="flex flex-wrap items-center gap-2 rounded border border-amber-200 bg-amber-50/60 px-2.5 py-1.5">
                      <span className="text-xs font-medium text-amber-900">{label}</span>
                      <span className="text-[10px] text-amber-700/60 uppercase tracking-widest">{u.id}</span>
                      <span className="text-amber-500">+</span>
                      <div className="flex flex-wrap gap-1">
                        {u.addOptions.map((opt, j) => (
                          <span key={j} className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-900">
                            {opt}
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Variable deletions (existing-id-based) */}
          {proposal.deletedVariableIds.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-red-600">Variables to remove</h4>
              <div className="mt-2 flex flex-wrap gap-2">
                {proposal.deletedVariableIds.map((id) => {
                  const v = existingVariables?.find((ev) => ev.id === id);
                  return (
                    <div key={id} className="rounded border border-red-200 bg-red-50 px-2 py-1 flex flex-col gap-0.5 opacity-80">
                      <span className="text-[10px] font-medium text-red-900 line-through">{v?.label || id}</span>
                      <span className="text-xs font-mono text-red-800/60 line-through">{v?.value ?? "—"}</span>
                    </div>
                  );
                })}
              </div>
              <p className="mt-1 text-[10px] text-red-600/70">Will be removed only if no remaining question/branch references {`{{id}}`}.</p>
            </div>
          )}

          {/* Variable Changes */}
          {hasVariableChanges && (
            <div className="flex flex-col gap-4">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-pink-600">Variable Changes</h4>

              {deletedVars.length > 0 && (
                <div>
                  <h5 className="text-[10px] font-semibold text-red-600 uppercase mb-1">Removed</h5>
                  <div className="flex flex-wrap gap-2">
                    {deletedVars.map((v, i) => (
                      <div key={i} className="rounded border border-red-200 bg-red-50 px-2 py-1 flex flex-col gap-0.5 opacity-70">
                        <span className="text-[10px] font-medium text-red-900/70 line-through">{v.label || v.id}</span>
                        <span className="text-xs font-mono text-red-800/60 line-through">{v.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {modifiedVars.length > 0 && (
                <div>
                  <h5 className="text-[10px] font-semibold text-amber-600 uppercase mb-1">Modified</h5>
                  <div className="flex flex-col gap-2">
                    {modifiedVars.map((v, i) => (
                      <div key={i} className="flex flex-wrap items-center gap-2 rounded border border-amber-200 bg-amber-50/50 p-2">
                        <div className="flex flex-col gap-0.5 opacity-60 line-through">
                          <span className="text-[10px] font-medium text-amber-900/70">{v.old.label || v.old.id}</span>
                          <span className="text-xs font-mono text-amber-800/60">{v.old.value}</span>
                        </div>
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-amber-400">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14m-7-7l7 7-7 7" />
                        </svg>
                        <div className="flex flex-col gap-0.5">
                          <span className="text-[10px] font-medium text-amber-900">{v.new.label || v.new.id}</span>
                          <span className="text-xs font-mono font-medium text-amber-900">{v.new.value}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {newVars.length > 0 && (
                <div>
                  <h5 className="text-[10px] font-semibold text-pink-600 uppercase mb-1">Added</h5>
                  <div className="flex flex-wrap gap-2">
                    {newVars.map((v, i) => (
                      <div key={i} className="rounded border border-pink-200 bg-pink-50 px-2 py-1 flex flex-col gap-0.5 shadow-sm">
                        <span className="text-[10px] font-medium text-pink-900">{v.label || v.id}</span>
                        <span className="text-xs font-mono font-medium text-pink-900">{v.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Deleted Questions */}
          {deletedQuestions.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-red-600">Questions to Remove</h4>
              <ul className="mt-2 flex flex-col gap-2">
                {deletedQuestions.map((q, i) => (
                  <li key={i} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm opacity-70">
                    <div className="text-red-900/70 line-through">{resolveVarTokens(q.text, effectiveVars)}</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {q.fieldIds.map((fid) => (
                        <span key={fid} className="text-[10px] rounded bg-red-100 px-1.5 py-0.5 text-red-800/60 line-through">{fid}</span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Question Updates */}
          {proposal.proposedQuestions.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-blue-600">Question Flow Updates</h4>
              <ul className="mt-2 flex flex-col gap-3">
                {proposal.proposedQuestions.map((q, i) => {
                  const existing = existingQuestions.find((eq) => eq.id === q.id);
                  const isUpdate = !!existing;

                  return (
                    <li key={i} className="rounded-xl border border-blue-100 bg-blue-50/30 overflow-hidden shadow-sm">
                      <div className="bg-blue-100/50 px-3 py-1.5 flex items-center justify-between text-[11px] font-semibold text-blue-800 uppercase tracking-wide">
                        {isUpdate ? "Modified Existing Question" : "New Question"}
                      </div>
                      <div className="p-3 bg-white flex flex-col gap-2 relative">
                        {isUpdate && existing.text !== q.text && (
                          <div className="text-sm text-foreground/40 line-through mb-1">{resolveVarTokens(existing.text, effectiveVars)}</div>
                        )}
                        <div className="text-sm font-medium text-foreground">{resolveVarTokens(q.text, effectiveVars)}</div>

                        <div className="flex flex-wrap gap-1">
                          {Array.from(new Set([...(isUpdate ? existing.fieldIds : []), ...q.fieldIds])).map((fid) => {
                            const isNewlyLinked = isUpdate && !existing.fieldIds.includes(fid);
                            const isRemoved = isUpdate && !q.fieldIds.includes(fid);
                            
                            return (
                              <span key={fid} className={`text-[10px] rounded px-1.5 py-0.5 ${
                                isNewlyLinked ? "bg-green-100 text-green-800 font-bold border border-green-200" : 
                                isRemoved ? "bg-red-100 text-red-800/60 font-medium border border-red-200 line-through" :
                                "bg-black/5 text-black/50 border border-black/5"
                              }`}>
                                {isNewlyLinked ? "+" : isRemoved ? "-" : ""}
                                {fid}
                              </span>
                            );
                          })}
                        </div>

                        {((q.branches?.length ?? 0) > 0 || (isUpdate && existing.branches.length > 0)) && (
                          <BranchList branches={q.branches ?? []} oldBranches={isUpdate ? existing.branches : undefined} fieldLabel={fieldLabel} variables={effectiveVars} />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {!hasChanges && (
            <p className="text-sm text-foreground/50 italic">No meaningful changes were proposed.</p>
          )}
        </div>

        {showActions && (
          <div className="border-t border-black/5 p-6 pt-4 flex items-center gap-3 bg-[#f7f9f8]/50">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-black/10 px-4 py-2 text-sm text-[#1a2e2a]/60 transition-colors hover:bg-black/5"
            >
              Cancel
            </button>
            <div className="ml-auto flex gap-3">
              {onEditWithAI && (
                <button
                  type="button"
                  onClick={onEditWithAI}
                  className="flex items-center gap-1.5 rounded-lg border border-teal-700/30 px-4 py-2 text-sm font-medium text-teal-700 transition-colors hover:bg-teal-700/5"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                    <path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 17l-6.2 4.3 2.4-7.4L2 9.4h7.6L12 2z" />
                  </svg>
                  Edit with AI
                </button>
              )}
              <button
                type="button"
                onClick={onConfirm}
                disabled={!hasChanges}
                className="rounded-lg bg-teal-700 px-5 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 shadow-sm disabled:opacity-50"
              >
                Accept & Apply
              </button>
            </div>
          </div>
        )}
      </div>
    );
}
