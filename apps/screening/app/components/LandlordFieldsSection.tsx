"use client";

import React, { useState, useRef, useId } from "react";
import {
  LandlordField,
  validateEnumOptions,
} from "@/lib/landlord-field";
import { labelToId, uniqueId } from "@/lib/id-utils";
import {
  ValueKindSelect,
  InlineDeleteButton,
  LockBadge,
  textInputCls,
} from "@/app/components/field-primitives";


function FieldRow({
  field,
  index,
  total,
  onChange,
  onDelete,
  onArchiveToggle,
  onMoveUp,
  onMoveDown,
  action,
  siblings,
}: {
  field: LandlordField;
  index: number;
  total: number;
  onChange: (updated: LandlordField) => void;
  onDelete: () => void;
  onArchiveToggle: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  action?: React.ReactNode;
  siblings: LandlordField[];
}) {
  const uid = useId();
  const [touched, setTouched] = useState(false);
  // While brand new, the name also sets the id. Once committed the id is frozen
  // (stored answers, questions and rules are keyed by it) — only the label stays
  // editable, as a display-only rename.
  const [isNew, setIsNew] = useState(!!(field as { _isNew?: boolean })._isNew);
  const emptyLabelError = touched && !field.label.trim() ? "Label is required" : null;
  const duplicateLabelError = field.label.trim() &&
    siblings.filter(f => f.label.trim().toLowerCase() === field.label.trim().toLowerCase()).length > 1
    ? "Field name must be unique" : null;
  const enumOptionsError = field.value_kind === "enum" ? validateEnumOptions(field.options) : null;

  const labelBeforeEdit = useRef(field.label);

  function handleNameChange(label: string) {
    onChange({ ...field, label, id: labelToId(label) });
  }

  function handleNameBlur() {
    setTouched(true);
    const label = field.label.trim();
    if (!label) {
      if (!field.permanent) onDelete();
      return;
    }
    if (duplicateLabelError) {
      // Revert to the last good name; never strip _isNew on a failed commit.
      onChange({ ...field, label: labelBeforeEdit.current, id: labelToId(labelBeforeEdit.current) });
      return;
    }
    // Commit: resolve any id collision, then freeze the name (drop _isNew).
    const otherIds = siblings.filter((s) => s !== field).map((s) => s.id);
    const finalId = uniqueId(labelToId(label), otherIds);
    const next = { ...field, label, id: finalId } as LandlordField & { _isNew?: boolean };
    delete next._isNew;
    onChange(next);
    labelBeforeEdit.current = label;
    setIsNew(false);
  }

  function handleRenameBlur() {
    const label = field.label.trim();
    if (!label || duplicateLabelError) {
      onChange({ ...field, label: labelBeforeEdit.current });
      return;
    }
    if (label !== field.label) onChange({ ...field, label });
    labelBeforeEdit.current = label;
  }

  return (
    <div className={`flex gap-3 rounded-xl border border-foreground/10 bg-background p-3 shadow-sm ${field.archived ? "opacity-55" : ""}`}>
      {/* Reorder controls */}
      <div className="flex flex-col items-center gap-0.5 pt-1 text-foreground/30">
        {field.permanent ? (
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className="opacity-20 mt-0.5" aria-hidden>
            <rect x="1" y="5" width="10" height="2" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <>
            <button type="button" onClick={onMoveUp} disabled={index === 0} aria-label="Move up"
              className="rounded p-0.5 transition-colors hover:text-foreground/70 disabled:opacity-20 disabled:cursor-not-allowed">
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path d="M2 8l4-4 4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <svg width="10" height="14" viewBox="0 0 10 14" fill="none" className="opacity-40">
              <circle cx="3" cy="3" r="1" fill="currentColor" />
              <circle cx="7" cy="3" r="1" fill="currentColor" />
              <circle cx="3" cy="7" r="1" fill="currentColor" />
              <circle cx="7" cy="7" r="1" fill="currentColor" />
              <circle cx="3" cy="11" r="1" fill="currentColor" />
              <circle cx="7" cy="11" r="1" fill="currentColor" />
            </svg>
            <button type="button" onClick={onMoveDown} disabled={index === total - 1} aria-label="Move down"
              className="rounded p-0.5 transition-colors hover:text-foreground/70 disabled:opacity-20 disabled:cursor-not-allowed">
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
                <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </>
        )}
      </div>

      {/* Field content */}
      <div className="flex flex-1 flex-col gap-2">
        <div>
          {isNew && !field.permanent ? (
            <input
              id={`${uid}-label`}
              type="text"
              value={field.label}
              onChange={(e) => handleNameChange(e.target.value)}
              onFocus={() => { labelBeforeEdit.current = field.label; }}
              onBlur={handleNameBlur}
              placeholder="Question or label for this field…"
              autoFocus
              className={`w-full ${textInputCls} ${emptyLabelError ? "border-red-400 focus:border-red-400 focus:ring-red-400/20" : ""}`}
            />
          ) : (
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="Field label"
                value={field.label}
                onChange={(e) => onChange({ ...field, label: e.target.value })}
                onFocus={() => { labelBeforeEdit.current = field.label; }}
                onBlur={handleRenameBlur}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") { onChange({ ...field, label: labelBeforeEdit.current }); requestAnimationFrame(() => (e.target as HTMLInputElement).blur()); }
                }}
                className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 -mx-1.5 text-sm text-foreground hover:border-foreground/12 focus:border-teal-700/40 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-700/10"
              />
              <code className="shrink-0 font-mono text-[11px] text-foreground/35" title="Id — fixed; answers and rules reference it">{field.id}</code>
              {field.archived && (
                <span className="rounded-full bg-foreground/10 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-foreground/45">
                  Archived
                </span>
              )}
            </div>
          )}
          {emptyLabelError && <p className="mt-1 text-xs text-red-500">{emptyLabelError}</p>}
          {duplicateLabelError && <p className="mt-1 text-xs text-red-500">{duplicateLabelError}</p>}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ValueKindSelect
            value={field.value_kind}
            disabled={!!field.permanent}
            onChange={(k) => {
              const next: LandlordField = { ...field, value_kind: k };
              if (k === "enum") {
                next.options = field.options?.length ? [...field.options] : ["", ""];
              } else {
                delete next.options;
              }
              onChange(next);
            }}
          />
          {action && <div className="ml-auto">{action}</div>}
        </div>

        {field.value_kind === "enum" && (
          <div className="flex flex-col gap-2 pt-1">
            <span className="text-xs text-foreground/50">Answer choices (at least two)</span>
            <ul className="flex list-none flex-col gap-2 p-0">
              {(field.options ?? [""]).map((opt, optIdx) => (
                <li key={optIdx} className="flex gap-2">
                  <input
                    type="text"
                    value={opt}
                    onChange={(e) => {
                      const opts = [...(field.options ?? [""])];
                      opts[optIdx] = e.target.value;
                      onChange({ ...field, options: opts });
                    }}
                    placeholder={`Choice ${optIdx + 1}`}
                    className={`min-w-0 flex-1 ${textInputCls}`}
                  />
                  <button
                    type="button"
                    disabled={(field.options ?? []).length <= 1}
                    onClick={() => {
                      const opts = (field.options ?? []).filter((_, j) => j !== optIdx);
                      onChange({ ...field, options: opts.length ? opts : [""] });
                    }}
                    className="shrink-0 rounded-lg px-2 text-xs text-foreground/45 transition-colors hover:text-red-500 disabled:opacity-25"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => onChange({ ...field, options: [...(field.options ?? []), ""] })}
              className="self-start text-xs text-foreground/50 underline-offset-2 hover:text-foreground/75 hover:underline"
            >
              + Add choice
            </button>
            {enumOptionsError && <p className="text-xs text-red-500">{enumOptionsError}</p>}
          </div>
        )}
      </div>

      {field.permanent ? (
        <LockBadge />
      ) : (
        <div className="flex shrink-0 flex-col items-center">
          <button
            type="button"
            onClick={onArchiveToggle}
            aria-label={field.archived ? "Unarchive field" : "Archive field"}
            title={field.archived ? "Unarchive — make visible to the AI again" : "Archive — hide from the AI and field picker, keep stored answers"}
            className="mt-1 rounded-lg p-1.5 text-foreground/25 transition-colors hover:bg-foreground/5 hover:text-foreground/60"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M2 4.5h12M3.5 4.5V13a1 1 0 001 1h7a1 1 0 001-1V4.5M2 2.5h12v2H2zM6.5 8h3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <InlineDeleteButton onClick={onDelete} ariaLabel="Delete field" />
        </div>
      )}
    </div>
  );
}

export default function LandlordFieldsSection({
  fields,
  onChange,
  fieldAction,
  onBeforeDelete,
}: {
  fields: LandlordField[];
  onChange: (fields: LandlordField[]) => void;
  fieldAction?: (field: LandlordField) => React.ReactNode;
  onBeforeDelete?: (field: LandlordField, index: number) => boolean;
}) {
  function handleChange(index: number, updated: LandlordField) {
    const next = [...fields];
    next[index] = updated;
    onChange(next);
  }

  function handleDelete(index: number) {
    const field = fields[index];
    if (field?.permanent) return;
    if (field && onBeforeDelete && !onBeforeDelete(field, index)) return;
    onChange(fields.filter((_, i) => i !== index));
  }

  function handleArchiveToggle(index: number) {
    const field = fields[index];
    if (field?.permanent) return;
    handleChange(index, { ...field, archived: !field.archived });
  }

  function handleMoveUp(index: number) {
    if (index === 0) return;
    if (fields[index - 1]?.permanent) return;
    const next = [...fields];
    [next[index - 1], next[index]] = [next[index], next[index - 1]];
    onChange(next);
  }

  function handleMoveDown(index: number) {
    if (index === fields.length - 1) return;
    const next = [...fields];
    [next[index], next[index + 1]] = [next[index + 1], next[index]];
    onChange(next);
  }

  return (
    <section className="flex flex-col gap-3">
      {fields.length > 0 && (
        <div className="flex flex-col gap-3">
          {fields.map((field, i) => (
            <FieldRow
              key={field.id}
              field={field}
              index={i}
              total={fields.length}
              onChange={(updated) => handleChange(i, updated)}
              onDelete={() => handleDelete(i)}
              onArchiveToggle={() => handleArchiveToggle(i)}
              onMoveUp={() => handleMoveUp(i)}
              onMoveDown={() => handleMoveDown(i)}
              action={fieldAction && field.id ? fieldAction(field) : undefined}
              siblings={fields}
            />
          ))}
        </div>
      )}
      <button
        type="button"
        onClick={() => onChange([...fields, { id: "", label: "", value_kind: "text", _isNew: true } as unknown as LandlordField])}
        className="self-start rounded-lg border border-dashed border-foreground/20 px-4 py-2 text-sm text-foreground/50 transition-colors hover:border-foreground/40 hover:text-foreground/70"
      >
        + Add field
      </button>
    </section>
  );
}
