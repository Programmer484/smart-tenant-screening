import { NextResponse } from "next/server";
import {
  LandlordField,
  FIELD_VALUE_KINDS,
  validateLandlordFieldId,
  validateLandlordFieldLabel,
  normalizeEnumOptions,
  validateEnumOptions,
  FIELD_GENERATION_PROMPT,
} from "@/lib/landlord-field";
import { Branch, BranchOutcome, Question, QUESTION_GENERATION_PROMPT } from "@/lib/question";
import type { PropertyVariable, PropertyLinks, AiInstructions } from "@/lib/property";
import { OPERATORS_BY_KIND, RULE_GENERATION_PROMPT } from "@/lib/landlord-rule";
import { callClaude, extractText, stripCodeFences, MODEL, SONNET_MODEL } from "@/lib/anthropic";
import { sanitizeQuestions } from "@/lib/condition-utils";
import { enumeratePaths } from "@/lib/testing/treeWalker";
import { extractTokens } from "@/lib/rule-engine";
import { createClient } from "@/lib/supabase/server";

const DEFAULT_MAX_FIELDS_PER_QUESTION = 3;
const DEBUG = process.env.NODE_ENV !== "production";

function log(label: string, data?: unknown) {
  if (!DEBUG) return;
  const ts = new Date().toISOString().slice(11, 23);
  if (data !== undefined) {
    console.log(`[generate-property ${ts}] ${label}`, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  } else {
    console.log(`[generate-property ${ts}] ${label}`);
  }
}

function repairJson(raw: string): string {
  let s = raw.trim();
  s = s.replace(/,\s*([\]}])/g, "$1");
  const opens = { "{": "}", "[": "]" };
  const closes = new Set(["}", "]"]);
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch in opens) stack.push(opens[ch as keyof typeof opens]);
    else if (closes.has(ch)) stack.pop();
  }
  while (stack.length > 0) s += stack.pop();
  return s;
}

const VALID_OUTCOMES: BranchOutcome[] = ["continue", "followups", "reject"];

type ExistingQuestion = {
  id: string;
  text: string;
  fieldIds: string[];
  branches?: { condition: { fieldId: string; operator: string; value: string }; outcome: string; customMessage?: string }[];
};

function formatExistingQuestions(questions: ExistingQuestion[]): string {
  return questions.map((q) => {
    const base = `  - id: "${q.id}", text: "${q.text}", fieldIds: [${q.fieldIds.join(", ")}]`;
    if (!q.branches?.length) return base;
    const branchLines = q.branches
      .map((b) => {
        const msgStr = b.customMessage ? `, customMessage: "${b.customMessage}"` : "";
        return `      - [${b.condition.fieldId} ${b.condition.operator} ${b.condition.value}] → ${b.outcome}${msgStr}`;
      })
      .join("\n");
    return `${base}\n    branches:\n${branchLines}`;
  }).join("\n");
}

export function buildSystemPrompt(
  existingFields: { id: string; label: string; value_kind: string }[],
  existingQuestions: ExistingQuestion[],
  variables: PropertyVariable[],
  links: PropertyLinks,
  aiInstructions: Partial<AiInstructions>,
  maxFieldsPerQuestion: number,
  generationAttempt: 0 | 1,
): string {
  const fieldDescriptions = existingFields
    .filter((f) => OPERATORS_BY_KIND[f.value_kind as keyof typeof OPERATORS_BY_KIND])
    .map((f) => {
      const base = `  - id: "${f.id}", value_kind: "${f.value_kind}", label: "${f.label}"`;
      const ops = OPERATORS_BY_KIND[f.value_kind as keyof typeof OPERATORS_BY_KIND].join(", ");
      const opLine = `    valid operators: [${ops}]`;
      return [base, opLine].join("\n");
    })
    .join("\n");

  let prompt = `You are a rental application assistant. Given a landlord's instruction, your goal is to update the property's screening configuration.
You have the power to update: Data Fields, Interview Questions, Variables, Links, and AI Settings.

IMPORTANT GUIDELINES:
1. Identify what needs to change based on the prompt. Only return the arrays/objects that need modification.
2. For "newFields" and "questions", follow the strict schemas below.

--- FIELDS & QUESTIONS ---
- A question CAN collect multiple fields, max ${maxFieldsPerQuestion}.
- Every field ID in "fieldIds" MUST appear in EXISTING FIELDS or in your "newFields" output.

${FIELD_GENERATION_PROMPT}

${QUESTION_GENERATION_PROMPT}

${RULE_GENERATION_PROMPT}

--- FIELD UPDATES (existing enum fields only) ---
- If the landlord wants to ADD a value to an existing enum field's option list, emit a "fieldUpdates" entry — DO NOT duplicate the field in "newFields".
- Each entry: { "id": "<existing_field_id>", "addOptions": ["<new option>", ...] }.
- The field must already exist in EXISTING FIELDS with value_kind="enum". Adding options is additive — existing options are preserved automatically.
- Skip if the option already exists. Only valid for enum fields right now (no label/kind/id edits — for those, instruct the landlord to edit manually or recreate).

--- DELETIONS (fields / variables) ---
You CAN request deletions, but only when the deletion leaves the schema referentially clean. The server will silently drop any deletion that would still leave a reference behind, so coordinate your changes carefully:
- "deletedFieldIds": ids of existing fields to remove.
- "deletedVariableIds": ids of existing variables to remove.

For a field deletion to take effect, after your proposal is applied there must be NO remaining question whose fieldIds contains the id, AND NO remaining branch condition referencing the id. To make this work you usually need ONE of:
  (a) Delete every question that captures the field (via "deletedQuestionIds"), OR
  (b) Update every referencing question via "questions" (same id) so its fieldIds/branches no longer reference the deleted field.

For a variable deletion to take effect, no remaining question text or branch condition value may contain "{{var_id}}". Update or delete the referencing questions in the same proposal.

When unsure whether all references will be cleaned up, prefer asking the landlord rather than emitting a doomed deletion.

--- AI SETTINGS & LINKS ---
- You can update AI behavior (offTopicLimit, etc) or links (videoUrl, bookingUrl). Only include what needs changing.

RETURN ONLY A VALID JSON OBJECT:
{
  "notesToUser": [
    "A very short, simple, human-friendly sentence summarizing what was generated (e.g. 'Added a pet policy and move-in date check').",
    "Keep this incredibly simple. Never explain implementation details, limitations, assumptions, or variable math."
  ],
  "newFields": [
    { "id": "snake_case_id", "label": "Human label", "value_kind": "text|number|boolean|date|enum", "options": ["only", "for", "enum"] }
  ],
  "fieldUpdates": [
    { "id": "existing_enum_field_id", "addOptions": ["new_option_label"] }
  ],
  "deletedFieldIds": [],
  "questions": [
    { "id": "q_id", "text": "Question?", "fieldIds": ["field_id"], "recapture": false, "branches": [
      { "condition": { "fieldId": "has_pets", "operator": "==", "value": "true" }, "outcome": "reject", "customMessage": "We do not allow pets.", "subQuestions": [] }
    ]}
  ],
  "deletedQuestionIds": [],
  "variables": [
    { "id": "min_income", "label": "Minimum Income", "value": "3000", "value_kind": "number" }
  ],
  "deletedVariableIds": [],
  "links": { "videoUrl": "...", "bookingUrl": "..." },
  "aiInstructions": { "rejectionPrompt": "..." }
}

If no changes are needed for a particular section, omit the key or return empty. Keep "notesToUser" concise: summarize what was added or changed in a human-friendly way. DO NOT explain limitations or variable math.

EXISTING STATE:
`;

  if (existingFields.length > 0) {
    prompt += `\nEXISTING FIELDS:\n${fieldDescriptions}\n`;
  }
  if (existingQuestions.length > 0) {
    prompt += `\nEXISTING QUESTIONS:\n${formatExistingQuestions(existingQuestions)}\n`;
  }
  if (variables.length > 0) {
    prompt += `\nEXISTING VARIABLES:\n${JSON.stringify(variables, null, 2)}\n`;
  }

  if (generationAttempt === 1) {
    prompt += `\n\nGENERATION ATTEMPT: 2 (retry). A previous pass referenced field IDs that were not in the schema; missing definitions were added to EXISTING FIELDS. Regenerate a complete, consistent proposal. Every "fieldIds" and "fieldId" must match EXISTING FIELDS or "newFields".`;
  }

  return prompt;
}

function buildRepairFieldsPrompt(missingIds: string[]): string {
  return `You are a rental application schema assistant. The generator referenced field IDs that are not yet defined.
Return ONLY valid JSON:
{ "newFields": [ { "id": "exact_snake_case_id", "label": "Human label", "value_kind": "text|number|boolean|date|enum", "options": ["only","for","enum"] } ] }

Missing field ids to define:
${missingIds.map((id) => `  - "${id}"`).join("\n")}`;
}

function parseGeneratedField(v: unknown): LandlordField | null {
  if (typeof v !== "object" || v === null) return null;
  const f = v as Record<string, unknown>;
  if (
    typeof f.id !== "string" ||
    validateLandlordFieldId(f.id) !== null ||
    typeof f.label !== "string" ||
    validateLandlordFieldLabel(f.label) !== null
  ) return null;
  const value_kind = f.value_kind as LandlordField["value_kind"];
  if (!FIELD_VALUE_KINDS.includes(value_kind)) return null;

  const out: LandlordField = { id: f.id, label: f.label, value_kind };
  if (value_kind === "enum") {
    if (!Array.isArray(f.options)) return null;
    const rawOpts = f.options.filter((x) => typeof x === "string").map((x) => x as string);
    const options = normalizeEnumOptions(rawOpts);
    if (validateEnumOptions(options) !== null) return null;
    out.options = options;
  }
  return out;
}

function parseBranch(v: unknown): Branch | null {
  if (typeof v !== "object" || v === null) return null;
  const b = v as Record<string, unknown>;
  if (typeof b.condition !== "object" || b.condition === null) return null;
  const cond = b.condition as Record<string, unknown>;
  if (typeof cond.fieldId !== "string" || typeof cond.operator !== "string" || cond.value == null) return null;
  const outcome = typeof b.outcome === "string" ? b.outcome as BranchOutcome : null;
  if (!outcome || !VALID_OUTCOMES.includes(outcome)) return null;

  const subQuestions: Question[] = [];
  if (Array.isArray(b.subQuestions)) {
    for (const sq of b.subQuestions) {
      const parsed = parseGeneratedQuestion(sq);
      if (parsed) subQuestions.push(parsed);
    }
  }
  return {
    id: generateId(),
    condition: { fieldId: cond.fieldId, operator: cond.operator, value: String(cond.value).trim() },
    outcome,
    customMessage: typeof b.customMessage === "string" && b.customMessage.trim() ? b.customMessage.trim() : undefined,
    subQuestions,
  };
}

function parseGeneratedQuestion(v: unknown): Question | null {
  if (typeof v !== "object" || v === null) return null;
  const q = v as Record<string, unknown>;
  if (typeof q.id !== "string" || typeof q.text !== "string" || !q.text.trim()) return null;
  if (!Array.isArray(q.fieldIds) || q.fieldIds.length === 0) return null;
  const fieldIds = (q.fieldIds as unknown[]).filter((x): x is string => typeof x === "string");
  if (fieldIds.length === 0) return null;

  const branches: Branch[] = [];
  if (Array.isArray(q.branches)) {
    for (const b of q.branches) {
      const parsed = parseBranch(b);
      if (parsed) branches.push(parsed);
    }
  }
  const recapture = q.recapture === true ? true : undefined;
  return { id: q.id, text: q.text, fieldIds, sort_order: 0, branches, ...(recapture && { recapture }) };
}

function generateId() {
  return Math.random().toString(36).slice(2, 9);
}

function knownFieldIdSet(existingFields: { id: string }[], newFields: LandlordField[]): Set<string> {
  const s = new Set<string>();
  for (const f of existingFields) s.add(f.id);
  for (const f of newFields) s.add(f.id);
  return s;
}

function collectOrphanFieldIds(questions: Question[], known: Set<string>): string[] {
  const out = new Set<string>();
  function walk(q: Question) {
    for (const fid of q.fieldIds) if (!known.has(fid)) out.add(fid);
    for (const branch of q.branches) {
      if (!known.has(branch.condition.fieldId)) out.add(branch.condition.fieldId);
      for (const sq of branch.subQuestions) walk(sq);
    }
  }
  for (const q of questions) walk(q);
  return [...out];
}

async function callClaudeJson(
  key: string,
  system: string,
  user: string,
  model: string,
  onUsage?: (usage: NonNullable<Awaited<ReturnType<typeof callClaude>>["usage"]>) => void,
): Promise<unknown> {
  const response = await callClaude(key, { model, system, messages: [{ role: "user", content: user }], max_tokens: 4096 });
  if (onUsage && response.usage) onUsage(response.usage);
  const raw = extractText(response);
  const cleaned = stripCodeFences(raw);
  try {
    return JSON.parse(cleaned);
  } catch {
    return JSON.parse(repairJson(cleaned));
  }
}

export type GeneratePropertyInput = {
  description: string;
  existingFields: { id: string; label: string; value_kind: string; options?: string[] }[];
  existingQuestions: ExistingQuestion[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: Partial<AiInstructions>;
  generationModelOverride?: string;
  /** Called once per internal Claude call with the raw usage object. */
  onUsage?: (usage: NonNullable<Awaited<ReturnType<typeof callClaude>>["usage"]>) => void;
};

export type FieldUpdate = {
  id: string;
  /** New enum options to add to an existing enum field. Existing options are preserved. */
  addOptions: string[];
};

export type GeneratePropertyResult = {
  notesToUser: string[];
  newFields: LandlordField[];
  fieldUpdates: FieldUpdate[];
  /** Existing fields the AI wants to remove. Honored only if no remaining question/branch references the id. */
  deletedFieldIds: string[];
  questions: Question[];
  deletedQuestionIds: string[];
  variables?: PropertyVariable[];
  /** Existing variable ids the AI wants to remove. Honored only if no remaining question text/branch value references {{id}}. */
  deletedVariableIds: string[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
};

export async function generatePropertyProposal(
  key: string,
  input: GeneratePropertyInput,
): Promise<GeneratePropertyResult> {
  const { description, existingFields, existingQuestions, variables, links, aiInstructions, generationModelOverride, onUsage } = input;

  const usedModel = generationModelOverride === "high" ? MODEL : SONNET_MODEL;
  const system0 = buildSystemPrompt(existingFields, existingQuestions, variables, links, aiInstructions, 3, 0);

  const generationPrompt = `${description}

Return the required JSON schema. Use the "notesToUser" array to summarize what you did in a simple, friendly way.`;

  let parsed0: unknown;
  try {
    parsed0 = await callClaudeJson(key, system0, generationPrompt, usedModel, onUsage);
  } catch {
    throw new Error("AI returned invalid JSON");
  }
  if (typeof parsed0 !== "object" || !parsed0) {
    throw new Error("AI response was not an object");
  }

  const existingEnumFields = new Map<string, { options: string[] }>();
  for (const f of existingFields) {
    if (f.value_kind === "enum") {
      existingEnumFields.set(f.id, { options: Array.isArray(f.options) ? f.options : [] });
    }
  }

  const parsePass = (obj: any) => {
    const notesToUser = Array.isArray(obj.notesToUser) ? obj.notesToUser.filter((x: any) => typeof x === "string") : [];
    const newFields = Array.isArray(obj.newFields) ? obj.newFields.map(parseGeneratedField).filter(Boolean) as LandlordField[] : [];
    const questions = Array.isArray(obj.questions) ? obj.questions.map(parseGeneratedQuestion).filter(Boolean) as Question[] : [];
    const deletedQuestionIds = Array.isArray(obj.deletedQuestionIds) ? obj.deletedQuestionIds : [];

    // Parse fieldUpdates — only enum option additions are supported. Each must target
    // an existing enum field and the additions must be non-empty strings not already present.
    const fieldUpdates: FieldUpdate[] = [];
    if (Array.isArray(obj.fieldUpdates)) {
      for (const raw of obj.fieldUpdates) {
        if (typeof raw !== "object" || raw === null) continue;
        const r = raw as Record<string, unknown>;
        if (typeof r.id !== "string") continue;
        const existing = existingEnumFields.get(r.id);
        if (!existing) {
          log(`dropped fieldUpdate for unknown enum field: ${r.id}`);
          continue;
        }
        const adds = Array.isArray(r.addOptions) ? r.addOptions : [];
        const existingLower = new Set(existing.options.map((o) => o.toLowerCase()));
        const cleaned: string[] = [];
        const seen = new Set<string>();
        for (const a of adds) {
          if (typeof a !== "string") continue;
          const trimmed = a.trim();
          if (!trimmed) continue;
          const lower = trimmed.toLowerCase();
          if (existingLower.has(lower)) continue;
          if (seen.has(lower)) continue;
          seen.add(lower);
          cleaned.push(trimmed);
        }
        if (cleaned.length === 0) continue;
        fieldUpdates.push({ id: r.id, addOptions: cleaned });
      }
    }

    const deletedFieldIds = Array.isArray(obj.deletedFieldIds)
      ? (obj.deletedFieldIds as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const deletedVariableIds = Array.isArray(obj.deletedVariableIds)
      ? (obj.deletedVariableIds as unknown[]).filter((x): x is string => typeof x === "string")
      : [];

    return { notesToUser, newFields, fieldUpdates, deletedFieldIds, questions, deletedQuestionIds, variables: obj.variables, deletedVariableIds, links: obj.links, aiInstructions: obj.aiInstructions };
  };

  let result = parsePass(parsed0);
  const known = knownFieldIdSet(existingFields, result.newFields);
  const orphans = collectOrphanFieldIds(result.questions, known);

  if (orphans.length > 0) {
    log("Repairing orphans:", orphans);
    const repairSystem = buildRepairFieldsPrompt(orphans);
    const repairContext = `Prompt: ${description}\nQuestions: ${JSON.stringify(result.questions)}`;
    const parsedRepair: any = await callClaudeJson(key, repairSystem, repairContext, usedModel, onUsage);

    const repairFields = Array.isArray(parsedRepair?.newFields) ? parsedRepair.newFields.map(parseGeneratedField).filter(Boolean) as LandlordField[] : [];

    const augmentedFields = [...existingFields, ...result.newFields, ...repairFields];
    const system1 = buildSystemPrompt(augmentedFields, existingQuestions, variables, links, aiInstructions, 3, 1);

    try {
      const parsed1 = await callClaudeJson(key, system1, generationPrompt, usedModel, onUsage);
      const result1 = parsePass(parsed1);
      const known1 = knownFieldIdSet(augmentedFields, result1.newFields);
      const orphans1 = collectOrphanFieldIds(result1.questions, known1);
      if (orphans1.length === 0) {
        result = result1;
        result.newFields = [...result.newFields, ...repairFields, ...result1.newFields].filter((v,i,a)=>a.findIndex(t=>(t.id===v.id))===i);
      }
    } catch {
      log("Retry failed, using base with repaired fields");
      result.newFields = [...result.newFields, ...repairFields];
    }
  }

  // Apply the same condition checks the FlowEditor enforces for users
  const allFields: LandlordField[] = [
    ...existingFields.map((f) => ({
      id: f.id,
      label: f.label,
      value_kind: f.value_kind as LandlordField["value_kind"],
      options: f.options,
    })),
    ...result.newFields,
  ];
  result.questions = sanitizeQuestions(
    result.questions,
    allFields,
    variables,
    (qid, bid, reason) => log(`dropped branch ${bid} on ${qid}: ${reason}`),
  );

  // Referential integrity check for field/variable deletions.
  // Compute what remains AFTER applying the proposal, then drop deletion requests
  // for ids still referenced. Operates on the flat existingQuestions data the
  // generator was given; the property page does a second, deeper check at apply time.
  if (result.deletedFieldIds.length > 0 || result.deletedVariableIds.length > 0) {
    const deletedQSet = new Set<string>(result.deletedQuestionIds);
    const proposedQById = new Map(result.questions.map((q) => [q.id, q]));

    // Remaining questions = (existing not deleted, replaced by proposed if same id) + brand-new proposed
    const remainingTopLevel: Array<{ text: string; fieldIds: string[]; branches: { condition: { fieldId: string; value: string } }[] }> = [];
    for (const eq of existingQuestions) {
      if (deletedQSet.has(eq.id)) continue;
      const replacement = proposedQById.get(eq.id);
      if (replacement) {
        remainingTopLevel.push({
          text: replacement.text,
          fieldIds: replacement.fieldIds,
          branches: replacement.branches.map((b) => ({ condition: { fieldId: b.condition.fieldId, value: b.condition.value } })),
        });
      } else {
        remainingTopLevel.push({
          text: eq.text,
          fieldIds: eq.fieldIds,
          branches: (eq.branches ?? []).map((b) => ({ condition: { fieldId: b.condition.fieldId, value: String(b.condition.value) } })),
        });
      }
    }
    const existingIds = new Set(existingQuestions.map((q) => q.id));
    for (const pq of result.questions) {
      if (existingIds.has(pq.id) || deletedQSet.has(pq.id)) continue;
      remainingTopLevel.push({
        text: pq.text,
        fieldIds: pq.fieldIds,
        branches: pq.branches.map((b) => ({ condition: { fieldId: b.condition.fieldId, value: b.condition.value } })),
      });
    }

    // Collect referenced field ids and variable ids
    const refdFields = new Set<string>();
    const refdVars = new Set<string>();
    const VAR_RE = /\{\{([a-z][a-z0-9_]*)/g;
    for (const q of remainingTopLevel) {
      for (const fid of q.fieldIds) refdFields.add(fid);
      for (const m of q.text.matchAll(VAR_RE)) refdVars.add(m[1]);
      for (const b of q.branches) {
        const lhsTokens = extractTokens(b.condition.fieldId);
        const rhsTokens = extractTokens(b.condition.value);
        for (const f of lhsTokens.fields) refdFields.add(f);
        for (const f of rhsTokens.fields) refdFields.add(f);
        for (const v of lhsTokens.variables) refdVars.add(v);
        for (const v of rhsTokens.variables) refdVars.add(v);
      }
    }

    result.deletedFieldIds = result.deletedFieldIds.filter((id) => {
      if (refdFields.has(id)) { log(`dropped deletedFieldId ${id}: still referenced after proposal`); return false; }
      return true;
    });
    result.deletedVariableIds = result.deletedVariableIds.filter((id) => {
      if (refdVars.has(id)) { log(`dropped deletedVariableId ${id}: still referenced after proposal`); return false; }
      return true;
    });
  }

  return result;
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const key = process.env.CLAUDE_API_KEY;
  if (!key) return NextResponse.json({ error: "CLAUDE_API_KEY is not set" }, { status: 500 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }

  const description = String(body.description || "").trim();
  if (!description) return NextResponse.json({ error: "Missing description" }, { status: 400 });

  try {
    const result = await generatePropertyProposal(key, {
      description,
      existingFields: Array.isArray(body.existingFields) ? body.existingFields : [],
      existingQuestions: Array.isArray(body.existingQuestions) ? body.existingQuestions : [],
      variables: Array.isArray(body.variables) ? body.variables : [],
      links: typeof body.links === "object" ? body.links : {},
      aiInstructions: typeof body.aiInstructions === "object" ? body.aiInstructions : {},
      generationModelOverride: body.generationModelOverride,
    });
    return NextResponse.json({ ok: true, ...result });
  } catch (err: any) {
    const msg = err?.message ?? "Generation failed";
    const status = msg.includes("AI returned invalid JSON") || msg.includes("AI response was not an object") ? 502 : 500;
    return NextResponse.json({ error: msg }, { status });
  }
}
