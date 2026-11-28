"use client";

// One confirm dialog for deleting a field or a variable. It lists exactly what
// removeReferences() (lib/references) will do, per affected question.

import { useEffect, useRef } from "react";
import type { LandlordField } from "@/lib/landlord-field";
import type { PropertyVariable } from "@/lib/property";
import { describeCondition } from "@/lib/condition-utils";
import type { QuestionRef, RefKind } from "@/lib/references";
import { toDisplay } from "@/lib/token-text";

export function DeleteReferenceDialog({
  kind,
  name,
  refs,
  fields,
  variables,
  onConfirm,
  onCancel,
}: {
  kind: RefKind;
  /** Label of the field/variable being deleted; null = closed. */
  name: string | null;
  refs: QuestionRef[];
  fields: LandlordField[];
  variables: PropertyVariable[];
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const open = name !== null;

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    else if (!open && el.open) el.close();
  }, [open]);

  if (!open) return null;

  const noun = kind === "field" ? "field" : "variable";
  const show = (s: string, max: number) => {
    const t = toDisplay(s, fields, variables, false);
    return t.length > max ? t.slice(0, max) + "…" : t;
  };

  return (
    <dialog
      ref={dialogRef}
      onClose={onCancel}
      className="fixed inset-0 z-50 m-auto w-full max-w-md rounded-xl border border-black/8 bg-white p-0 shadow-xl backdrop:bg-black/40"
    >
      <div className="p-6">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-red-50">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M8 3v5M8 11v1" stroke="#dc2626" strokeWidth="1.75" strokeLinecap="round" />
              <path d="M2.5 13.5l5-10a.6.6 0 011 0l5 10a.6.6 0 01-.5.9h-10a.6.6 0 01-.5-.9z" stroke="#dc2626" strokeWidth="1.5" />
            </svg>
          </div>
          <div>
            <h3 className="text-sm font-semibold text-[#1a2e2a]">Delete &ldquo;{name}&rdquo;?</h3>
            <p className="mt-1 text-sm text-[#1a2e2a]/55">
              {refs.length === 0
                ? `This ${noun} isn't used anywhere and can be safely removed.`
                : `Used in ${refs.length} question${refs.length !== 1 ? "s" : ""}. Here's what will change:`}
            </p>
          </div>
        </div>

        {refs.length > 0 && (
          <ul className="mt-4 flex max-h-80 flex-col gap-1.5 overflow-auto">
            {refs.map(({ question: q, captures, inText, branches }) => {
              const remaining = q.fieldIds.length - 1;
              return (
                <li key={q.id} className="rounded-lg border border-black/8 bg-[#f7f9f8] px-3 py-2.5">
                  <p className="text-sm leading-snug text-[#1a2e2a]/80">&ldquo;{show(q.text || "(untitled question)", 100)}&rdquo;</p>
                  <ul className="mt-1.5 flex flex-col gap-1 text-[11px]">
                    {captures && (remaining === 0
                      ? <li className="text-red-500/80">No fields remain. This question will be deleted.</li>
                      : <li className="text-[#1a2e2a]/45">Unlinked from this question ({remaining} other field{remaining !== 1 ? "s" : ""} remain)</li>)}
                    {inText && <li className="text-[#1a2e2a]/45">Replaced with its current value in the question text</li>}
                    {branches.map(({ branch: b, inCondition, inMessage }) => (
                      <li key={b.id} className={inCondition ? "text-red-500/80" : "text-[#1a2e2a]/45"}>
                        {inCondition
                          ? <>Rule &ldquo;{describeCondition(b.condition, fields, variables)}&rdquo; will be deleted</>
                          : inMessage && <>Replaced with its current value in a rejection message</>}
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ul>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-black/10 px-4 py-2 text-sm text-[#1a2e2a]/60 transition-colors hover:bg-[#f7f9f8]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            Delete {noun}
          </button>
        </div>
      </div>
    </dialog>
  );
}
