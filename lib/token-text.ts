// Display ↔ storage translation for text that references fields and variables.
//
//   stored (AI/backend):   monthly_income / 3 >= {{min_ratio}}      "Move in by {{avail + 15}}?"
//   display (landlord):    [Monthly income] / 3 >= {Min ratio}     "Move in by {Available from + 15}?"
//
// Fields are bare ids in storage → [Label]; variables are {{id}} (optionally {{id ± n}}) → {Label}.
// Ids never reach the landlord; labels never reach storage, so renaming a label updates every reference.
// ponytail: labels are matched by exact text (first match wins); add uniqueness validation if duplicate labels show up.

import type { LandlordField } from "./landlord-field";
import type { PropertyVariable } from "./property";

type Ref = { id: string; label?: string | null };

const VAR_STORED = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*((?:[+\-*]\s*\d+(?:\.\d+)?)?)\s*\}\}/g;
const IDENT = /\b[a-zA-Z_][a-zA-Z0-9_]*\b/g;

const labelOf = (r: Ref) => r.label || r.id;
const byText = (refs: Ref[], text: string) => {
  const t = text.trim();
  return refs.find((r) => labelOf(r) === t) ?? refs.find((r) => labelOf(r).toLowerCase() === t.toLowerCase()) ?? refs.find((r) => r.id === t);
};

/** Stored → display. `withFields` turns bare field ids into [Label] (formulas only; question text has no field refs). */
export function toDisplay(stored: string, fields: LandlordField[], variables: PropertyVariable[], withFields = true): string {
  // Split on variable tokens so field-id replacement never touches what's inside {{…}}.
  let out = "";
  let last = 0;
  for (const m of stored.matchAll(VAR_STORED)) {
    out += replaceFieldIds(stored.slice(last, m.index), fields, withFields);
    const v = variables.find((x) => x.id === m[1]);
    const math = m[2] ? ` ${m[2].replace(/\s+/g, "").replace(/^([+\-*])/, "$1 ")}` : "";
    out += `{${v ? labelOf(v) : m[1]}${math}}`;
    last = m.index! + m[0].length;
  }
  return out + replaceFieldIds(stored.slice(last), fields, withFields);
}

function replaceFieldIds(text: string, fields: LandlordField[], withFields: boolean) {
  if (!withFields) return text;
  return text.replace(IDENT, (w) => {
    const f = fields.find((x) => x.id === w);
    return f ? `[${labelOf(f)}]` : w;
  });
}

export type TokenProblem = { kind: "field" | "variable"; text: string };

/** Display → stored. Unknown names are kept as typed and reported, so nothing the landlord typed is lost. */
export function toStored(display: string, fields: LandlordField[], variables: PropertyVariable[]): { stored: string; problems: TokenProblem[] } {
  const problems: TokenProblem[] = [];
  const stored = display
    .replace(/\[([^\[\]{}]+)\]/g, (whole, name: string) => {
      const f = byText(fields, name);
      if (f) return f.id;
      problems.push({ kind: "field", text: name });
      return whole;
    })
    .replace(/\{([^\[\]{}]+)\}/g, (whole, inner: string) => {
      const v = byText(variables, inner);
      if (v) return `{{${v.id}}}`;
      const m = inner.match(/^(.+?)\s*([+\-*])\s*(\d+(?:\.\d+)?)\s*$/);
      const mv = m && byText(variables, m[1]);
      if (m && mv) return `{{${mv.id} ${m[2]} ${m[3]}}}`;
      problems.push({ kind: "variable", text: inner });
      return whole;
    });
  return { stored, problems };
}

/** Splits display text into plain/field/variable segments for highlighting. */
export function segmentDisplay(display: string, fields: LandlordField[], variables: PropertyVariable[]) {
  const segs: { kind: "text" | "field" | "variable"; text: string; known: boolean }[] = [];
  let last = 0;
  for (const m of display.matchAll(/\[[^\[\]{}]*\]|\{[^\[\]{}]*\}/g)) {
    if (m.index! > last) segs.push({ kind: "text", text: display.slice(last, m.index), known: true });
    const isField = m[0][0] === "[";
    const { problems } = toStored(m[0], fields, variables);
    segs.push({ kind: isField ? "field" : "variable", text: m[0], known: problems.length === 0 && m[0].length > 2 });
    last = m.index! + m[0].length;
  }
  if (last < display.length) segs.push({ kind: "text", text: display.slice(last), known: true });
  return segs;
}
