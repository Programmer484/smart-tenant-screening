"use client";

import { useRef, useState } from "react";
import type { PropertyVariable } from "@/lib/property";
import { generateId, labelToId } from "@/lib/id-utils";
import {
  ValueKindSelect,
  InlineDeleteButton,
  textInputCls,
} from "@/app/components/field-primitives";


function VariableRow({
  row,
  siblings,
  onChange,
  onDelete,
}: {
  row: PropertyVariable;
  siblings: PropertyVariable[];
  onChange: (updated: PropertyVariable) => void;
  onDelete: () => void;
}) {
  const isLocked = false;

  const [touched, setTouched] = useState(false);
  const emptyLabelError = touched && !row.label.trim() ? "Label is required" : null;
  const duplicateLabelError = row.label.trim() &&
    siblings.filter(s => s.label.trim().toLowerCase() === row.label.trim().toLowerCase()).length > 1
    ? "Variable name must be unique" : null;

  const labelBeforeEdit = useRef(row.label);

  function handleLabelChange(label: string) {
    const updated: PropertyVariable = { ...row, label };
    if (!isLocked && (!row.id || row.id === labelToId(row.label))) {
      updated.id = labelToId(label);
    }
    onChange(updated);
  }

  function handleLabelBlur() {
    if (duplicateLabelError || emptyLabelError) {
      if (!labelBeforeEdit.current.trim()) {
        onDelete();
        return;
      }
      const reverted: PropertyVariable = { ...row, label: labelBeforeEdit.current };
      if (!isLocked && (!row.id || row.id === labelToId(row.label))) {
        reverted.id = labelToId(labelBeforeEdit.current);
      }
      onChange(reverted);
    } else {
      labelBeforeEdit.current = row.label;
    }
  }

  return (
    <div className="flex items-start gap-3 rounded-xl border border-foreground/10 bg-background p-3 shadow-sm">
      <div className="flex flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={row.label}
            onChange={(e) => handleLabelChange(e.target.value)}
            onFocus={() => { labelBeforeEdit.current = row.label; }}
            onBlur={() => { setTouched(true); handleLabelBlur(); }}
            placeholder="Label (e.g. Move-in date)"
            className={`min-w-0 flex-1 ${textInputCls} ${emptyLabelError ? "border-red-400 focus:border-red-400 focus:ring-red-400/20" : ""}`}
          />
          <ValueKindSelect
            value={row.value_kind ?? "text"}
            onChange={(k) => onChange({ ...row, value_kind: k })}
            exclude={["enum"]}
          />
        </div>
        {emptyLabelError && <p className="text-xs text-red-500">{emptyLabelError}</p>}
        {duplicateLabelError && <p className="text-xs text-red-500">{duplicateLabelError}</p>}
        {(row.value_kind ?? "text") === "boolean" ? (
          <select
            value={row.value || "true"}
            onChange={(e) => onChange({ ...row, value: e.target.value })}
            className={`w-full ${textInputCls}`}
          >
            <option value="true">Yes</option>
            <option value="false">No</option>
          </select>
        ) : (
          <input
            type={
              (row.value_kind ?? "text") === "number" ? "number" :
              (row.value_kind ?? "text") === "date"   ? "date"   : "text"
            }
            value={row.value}
            onChange={(e) => onChange({ ...row, value: e.target.value })}
            placeholder={
              (row.value_kind ?? "text") === "number" ? "e.g. 2500" :
              (row.value_kind ?? "text") === "date"   ? "" :
              "e.g. June 1, 2025"
            }
            className={`w-full ${textInputCls}`}
          />
        )}
        <p className="text-[10px] text-foreground/35">
          Appears as{" "}
          <span className="inline-flex items-center rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 leading-none">
            {row.label || "—"}
          </span>{" "}
          in question text
        </p>
      </div>
      <InlineDeleteButton onClick={onDelete} ariaLabel="Delete variable" />
    </div>
  );
}

export default function VariablesSection({
  variables,
  onChange,
  onBeforeDelete,
}: {
  variables: PropertyVariable[];
  onChange: (vars: PropertyVariable[]) => void;
  questionTexts?: string[];
  onBeforeDelete?: (index: number) => boolean;
}) {
  function handleAdd() {
    onChange([...variables, { id: generateId(), label: "", value: "", value_kind: "text" }]);
  }

  function requestDelete(i: number) {
    if (onBeforeDelete) {
      const shouldProceed = onBeforeDelete(i);
      if (!shouldProceed) return;
    }
    onChange(variables.filter((_, j) => j !== i));
  }

  return (
    <section className="flex flex-col gap-3">
      {variables.length > 0 ? (
        <div className="flex flex-col gap-3">
          {variables.map((row, i) => (
            <VariableRow
              key={row.id || i}
              row={row}
              siblings={variables}
              onChange={(updated) => {
                const next = [...variables];
                next[i] = updated;
                onChange(next);
              }}
              onDelete={() => requestDelete(i)}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-foreground/35">
          No variables yet. Add one to reference it in question text like{" "}
          <span className="font-mono text-violet-600">{"{{move_in_date}}"}</span>.
        </p>
      )}
      <button
        type="button"
        onClick={handleAdd}
        className="self-start rounded-lg border border-dashed border-foreground/20 px-4 py-2 text-sm text-foreground/50 transition-colors hover:border-foreground/40 hover:text-foreground/70"
      >
        + Add variable
      </button>
    </section>
  );
}
