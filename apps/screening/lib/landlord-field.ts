/**
 * Fields defined by the landlord for this listing (no global catalog).
 * Used for UI and future validation / question generation.
 */
export const FIELD_VALUE_KINDS = [
  "text",
  "number",
  "date",
  "boolean",
  "enum",
] as const;

export type FieldValueKind = (typeof FIELD_VALUE_KINDS)[number];

export const FIELD_GENERATION_PROMPT = `
FLAT SCHEMA — COLLECTIONS AND RELATIONSHIPS:
This system stores only scalar (single-value) fields — no arrays, lists, or nested objects. Apply these rules whenever a prompt implies a list of people, pets, references, or other repeating entities:

1. NUMBERED FLAT FIELDS: Represent N items as N separate numbered fields.
   Good: occupant_2_name, occupant_2_relationship, occupant_3_name, occupant_3_relationship
   Bad:  occupants (array or object)

2. OCCUPANT 1 IS ALWAYS THE APPLICANT: The person filling out the form is occupant 1. Never create fields for occupant 1. Start additional occupants at occupant_2.

3. INFER THE MAX COUNT: If the prompt states or implies a maximum (e.g. "up to 3 people", "2 adults"), create exactly that many numbered slots. If no max is given, default to a sensible cap (typically 3).

4. RELATIONSHIP FIELDS: Use enum type for relationship fields. Always include options that cover family roles (spouse/partner, child, sibling, parent) plus friend and other. Name the field after the entity: occupant_2_relationship means "applicant's relationship to occupant 2".

5. GROUP BY ENTITY: Link all fields about the same entity to the same question when practical (e.g. occupant_2_name and occupant_2_relationship together).

6. INFER, DON'T ASK TWICE: If a required fact can be inferred from an existing field's value (e.g. child presence from a relationship field value of "Child"), do NOT add a redundant boolean to ask for it again. Branch directly on the relationship field value instead.

7. YES/NO FOR RULES: When a rule accepts or rejects on whether something applies (has a dog, smokes, has an eviction), store it as a boolean field ("Do you have a dog?" -> has_dog) and branch on == true/false. Never branch on a free-text field with == for this: text must match exactly, so an answer like "a dog and a cat" would not equal "dog" and the rule would silently miss it. Use an enum only when the applicant picks exactly one option from a fixed list.

NAMING (fields AND variables):
Labels appear as chips in the landlord's rule editor, so they must be short and scannable.
- Label: the shortest clear noun phrase, 1-3 words, sentence case. No questions, no parentheticals, no trailing punctuation.
    Good: "Total occupants"   Bad: "Number of people living in the unit (including applicant)"
    Good: "Has pets"          Bad: "Do you have any pets?"
- Put clarifications and units ("including yourself", "before taxes", "in months") in the QUESTION TEXT, not the label.
- Id: snake_case version of the label, ≤ 3 words. Booleans start with has_/is_/can_. Money is monthly unless stated (monthly_income, not income_per_month_usd).
- Reuse an existing field or variable if one already means the same thing; never create near-duplicates (total_occupants vs occupant_count).

Typical fields (reuse these names when they fit):
  total_occupants (number) "Total occupants"      monthly_income (number) "Monthly income"
  move_in_date (date) "Move-in date"              has_pets (boolean) "Has pets"
  pet_count (number) "Pet count"                  is_smoker (boolean) "Smoker"
  has_eviction (boolean) "Prior eviction"         employment_status (enum) "Employment status"
  credit_score (number) "Credit score"            lease_months (number) "Lease length"
Typical variables (landlord policy values, referenced as {{id}}):
  monthly_rent "Monthly rent"   min_income "Minimum income"   income_multiple "Income multiple"
  max_occupants "Max occupants" availability_date "Available from"   max_pets "Max pets"   security_deposit "Deposit"
`.trim();

export type LandlordField = {
  id: string;
  label: string;
  value_kind: FieldValueKind;
  collect_hint?: string;
  /** Required when value_kind is "enum": allowed choices for the applicant */
  options?: string[];
  /** Permanent fields cannot be deleted or reordered below position 0 */
  permanent?: boolean;
  /** Archived fields are kept for historical answer data but hidden from the AI and field picker */
  archived?: boolean;
};

/** An edit to an existing field: add enum options and/or rename its label.
 *  The id never changes — answers, questions and rules are keyed by it. */
export type FieldUpdate = {
  id: string;
  /** New enum options to add to an existing enum field. Existing options are preserved. */
  addOptions: string[];
  /** New display label. */
  label?: string;
};

/** Apply a FieldUpdate to a field: dedupe-merge enum options, rename label. */
export function applyFieldUpdate(f: LandlordField, u: FieldUpdate): LandlordField {
  let next = f;
  if (u.label?.trim()) next = { ...next, label: u.label.trim() };
  if (u.addOptions.length && f.value_kind === "enum") {
    const seen = new Set((f.options ?? []).map((o) => o.toLowerCase()));
    const options = [...(f.options ?? [])];
    for (const a of u.addOptions) if (!seen.has(a.toLowerCase())) { options.push(a); seen.add(a.toLowerCase()); }
    next = { ...next, options };
  }
  return next;
}

/** The built-in name field — always present on every property */
export const NAME_FIELD: LandlordField = {
  id: "name",
  label: "Full Name",
  value_kind: "text",
  permanent: true,
};

const ID_RE = /^[a-z][a-z0-9_]*$/;

export function validateLandlordFieldId(id: string): string | null {
  const t = id.trim();
  if (!t) return "Id is required";
  if (!ID_RE.test(t)) {
    return "Use snake_case: letters, numbers, underscores; start with a letter";
  }
  return null;
}

export function validateLandlordFieldLabel(label: string): string | null {
  if (!label.trim()) return "Label is required";
  return null;
}

/** Normalize option strings: trim, drop empties, enforce uniqueness + min count */
export function normalizeEnumOptions(options: string[] | undefined): string[] {
  if (!options?.length) return [];
  const trimmed = options.map((o) => o.trim()).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const o of trimmed) {
    const key = o.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(o);
  }
  return out;
}

export function validateEnumOptions(options: string[] | undefined): string | null {
  const normalized = normalizeEnumOptions(options);
  if (normalized.length < 2) {
    return "Options: add at least two different choices";
  }
  return null;
}
