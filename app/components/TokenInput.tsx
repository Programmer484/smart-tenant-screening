"use client";

// The one text input for anything that references fields or variables (rule formulas, question text).
// The landlord sees and types [Field label] and {Variable label}; storage keeps ids (see lib/token-text).
// Highlighting uses a mirror div under a transparent-text textarea, so colors never change text metrics.

import { Fragment, useRef, useState } from "react";
import TextareaAutosize from "react-textarea-autosize";
import type { LandlordField } from "@/lib/landlord-field";
import type { PropertyVariable } from "@/lib/property";
import { segmentDisplay, toDisplay, toStored } from "@/lib/token-text";

type Option = { group: "Fields" | "Variables"; label: string; token: string };

export function TokenInput({
  value,
  onChange,
  fields,
  variables,
  withFields = true,
  numericOnly = false,
  placeholder,
  boxClassName,
  trailing,
  inputRef,
  readOnly,
}: {
  value: string;
  onChange: (stored: string) => void;
  fields: LandlordField[];
  variables: PropertyVariable[];
  /** Allow [field] references (formulas). Question text only takes {variables}. */
  withFields?: boolean;
  /** Only offer number fields/variables in the menu (formulas are arithmetic). */
  numericOnly?: boolean;
  placeholder?: string;
  /** Border/padding/font/background — applied to both the textarea and its highlight mirror. */
  boxClassName: string;
  trailing?: React.ReactNode;
  inputRef?: React.RefObject<HTMLTextAreaElement | null>;
  readOnly?: boolean;
}) {
  const ownRef = useRef<HTMLTextAreaElement>(null);
  const ref = inputRef ?? ownRef;
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState("");
  const [caret, setCaret] = useState(0);
  const [menu, setMenu] = useState<"typing" | "all" | null>(null);
  const [active, setActive] = useState(0);

  // While editing, the draft is the source of truth (keeps half-typed "[Mon" intact);
  // otherwise always re-derive, so label renames show up immediately.
  const text = focused ? draft : toDisplay(value, fields, variables, withFields);

  const fit = (kind?: string | null) => !numericOnly || kind === "number";
  const options: Option[] = [
    ...(withFields ? fields.filter((f) => fit(f.value_kind)).map((f) => ({ group: "Fields" as const, label: f.label || f.id, token: `[${f.label || f.id}]` })) : []),
    ...variables.filter((v) => fit(v.value_kind)).map((v) => ({ group: "Variables" as const, label: v.label || v.id, token: `{${v.label || v.id}}` })),
  ];

  // An unclosed "[…" or "{…" right before the caret is an in-progress reference.
  const open = text.slice(0, caret).match(/([[{])([^[\]{}]*)$/);
  const trigger = open && (open[1] === "[" ? (withFields ? "Fields" : null) : "Variables");
  const query = (open?.[2] ?? "").toLowerCase();
  const matches =
    menu === "typing" && trigger ? options.filter((o) => o.group === trigger && o.label.toLowerCase().includes(query))
    : menu === "all" ? options
    : [];
  const showMenu = focused && matches.length > 0;

  const commit = (t: string) => { setDraft(t); onChange(toStored(t, fields, variables).stored); };

  const pick = (token: string) => {
    const el = ref.current;
    let start = caret;
    let end = el?.selectionEnd && el.selectionEnd > caret ? el.selectionEnd : caret;
    if (menu === "typing" && open) {
      start = caret - open[0].length;
      // Typing inside an existing reference: replace through its closing bracket.
      const rest = text.slice(end).match(/^[^[\]{}]*[\]}]/);
      if (rest) end += rest[0].length;
    }
    const before = text.slice(0, start);
    const after = text.slice(end);
    const post = after && !/^[\s),.?!]/.test(after) ? " " : "";
    const pos = (before + token + post).length;
    commit(before + token + post + after);
    setMenu(null);
    setCaret(pos);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(pos, pos); });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!showMenu) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % matches.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a - 1 + matches.length) % matches.length); }
    else if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(matches[Math.min(active, matches.length - 1)].token); }
    else if (e.key === "Escape") { e.preventDefault(); setMenu(null); }
  };

  const pad = trailing ? "pr-16" : options.length ? "pr-9" : "";
  const hint = withFields ? "Type [ for a field, { for a variable" : "Type { to insert a variable";

  return (
    <div className="relative">
      {/* Highlight mirror — same box, same text, colored spans; sits behind the transparent textarea. */}
      <div aria-hidden className={`${boxClassName} ${pad} pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words`}>
        {segmentDisplay(text, withFields ? fields : [], variables).map((s, i) =>
          s.kind === "text" ? <Fragment key={i}>{s.text}</Fragment> : (
            <span
              key={i}
              className={`rounded-sm ${!s.known ? "bg-red-50 text-red-600 underline decoration-wavy decoration-red-400" : s.kind === "field" ? "bg-teal-50 text-teal-700" : "bg-violet-50 text-violet-700"}`}
            >
              {s.text}
            </span>
          ),
        )}
        {"​"}
      </div>
      <TextareaAutosize
        ref={ref}
        minRows={1}
        value={text}
        readOnly={readOnly}
        onChange={(e) => { commit(e.target.value); setCaret(e.target.selectionStart); setActive(0); setMenu("typing"); }}
        onKeyDown={onKeyDown}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onFocus={() => { setDraft(toDisplay(value, fields, variables, withFields)); setFocused(true); }}
        onBlur={() => { setFocused(false); setMenu(null); }}
        placeholder={placeholder}
        title={options.length ? hint : undefined}
        role="combobox"
        aria-expanded={showMenu}
        aria-autocomplete="list"
        className={`${boxClassName} ${pad} relative block w-full resize-none !bg-transparent text-transparent caret-foreground selection:bg-teal-300/40`}
      />
      {(options.length > 0 || trailing) && !readOnly && (
        <div className="absolute right-1 top-1 flex h-7 items-center gap-0.5">
          {options.length > 0 && (
            <button
              type="button"
              // mousedown + preventDefault keeps the caret where the user left it
              onMouseDown={(e) => { e.preventDefault(); ref.current?.focus(); setActive(0); setMenu((m) => (m === "all" ? null : "all")); }}
              title={`Insert a ${withFields ? "field or variable" : "variable"} — or ${hint.toLowerCase()}`}
              aria-label={`Insert a ${withFields ? "field or variable" : "variable"}`}
              className={`flex h-7 w-7 items-center justify-center rounded text-base leading-none ${menu === "all" && showMenu ? "bg-teal-50 text-teal-700" : "text-foreground/40 hover:bg-foreground/5 hover:text-foreground/70"}`}
            >
              +
            </button>
          )}
          {trailing}
        </div>
      )}
      {showMenu && (
        <ul role="listbox" className="absolute left-0 top-full z-20 mt-1 max-h-64 w-full min-w-[16rem] overflow-auto rounded-md border border-foreground/12 bg-white py-1 shadow-lg">
          {matches.map((o, i) => (
            <Fragment key={o.token}>
              {(i === 0 || matches[i - 1].group !== o.group) && (
                <li className="px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-foreground/40">{o.group}</li>
              )}
              <li
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => { e.preventDefault(); pick(o.token); }}
                onMouseEnter={() => setActive(i)}
                className={`cursor-pointer truncate px-3 py-1.5 text-sm ${i === active ? (o.group === "Fields" ? "bg-teal-50 text-teal-800" : "bg-violet-50 text-violet-800") : "text-foreground/80"}`}
                title={o.label}
              >
                <span className="text-foreground/35">{o.group === "Fields" ? "[" : "{"}</span>
                {o.label}
                <span className="text-foreground/35">{o.group === "Fields" ? "]" : "}"}</span>
              </li>
            </Fragment>
          ))}
        </ul>
      )}
    </div>
  );
}
