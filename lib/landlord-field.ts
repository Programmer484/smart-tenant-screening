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
