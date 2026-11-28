import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import { FIELD_GENERATION_PROMPT } from "@/lib/landlord-field";
import { type Question, QUESTION_GENERATION_PROMPT } from "@/lib/question";
import type { PropertyVariable } from "@/lib/property";
import { ClaudeApiError, MODEL, type SystemBlock } from "@/lib/anthropic";
import { RULE_GENERATION_PROMPT, OPERATORS_BY_KIND } from "@/lib/landlord-rule";
import {
  type ProposalState,
  DEFAULT_MAX_FIELDS_PER_QUESTION,
  stateFromInput,
  OP_VOCABULARY_PROMPT,
  OPERATIONS_TOOL_NAME,
} from "@/lib/proposal-ops";
import { runOpsGeneration } from "@/app/api/generate-property/route";
import { createClient } from "@/lib/supabase/server";

const DEBUG = process.env.NODE_ENV !== "production";

function log(label: string, data?: unknown) {
  if (!DEBUG) return;
  const ts = new Date().toISOString().slice(11, 23);
  if (data !== undefined) {
    console.log(`[generate-fields ${ts}] ${label}`, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  } else {
    console.log(`[generate-fields ${ts}] ${label}`);
  }
}

function renderFields(fields: LandlordField[]): string {
  return fields
    .filter((f) => OPERATORS_BY_KIND[f.value_kind])
    .map((f) => {
      const opts = f.value_kind === "enum" && f.options?.length ? `, options: [${f.options.join(", ")}]` : "";
      return `  - id: "${f.id}", label: "${f.label}", value_kind: "${f.value_kind}"${opts}`;
    })
    .join("\n");
}

function renderQuestions(questions: Question[]): string {
  return questions
    .map((q) => {
      let block = `  - id: "${q.id}", text: "${q.text}", fieldIds: [${q.fieldIds.join(", ")}]`;
      for (const b of q.branches) {
        block += `\n      branch id: "${b.id}" — [${b.condition.fieldId} ${b.condition.operator} ${b.condition.value}] → ${b.outcome}`;
      }
      return block;
    })
    .join("\n");
}

/**
 * Scoped system prompt for op-based field/question generation. Same op
 * vocabulary as the property generator, but limited guidance (no links / AI
 * settings). Stable instructions first (cached block), volatile state last
 * (separate uncached block).
 */
export function buildSystemBlocks(state: ProposalState, maxFieldsPerQuestion: number): SystemBlock[] {
  const stable = `You are a rental application assistant. Given a landlord's prompt, generate the data FIELDS needed and the interview QUESTIONS to collect them, by emitting a list of operations.

IMPORTANT:
- Create fields (the data schema) and questions (the interview flow) via operations.
- A question may collect at most ${maxFieldsPerQuestion} field(s). If you need more, split into multiple questions.
- Every field referenced by a question or branch MUST already exist in EXISTING FIELDS or be created by an earlier add_field op in your list.
- Do NOT duplicate fields that already exist.

${FIELD_GENERATION_PROMPT}

${QUESTION_GENERATION_PROMPT}

${RULE_GENERATION_PROMPT}

${OP_VOCABULARY_PROMPT}

`;

  let prompt = `EXISTING STATE:
`;
  if (state.fields.length > 0) prompt += `\nEXISTING FIELDS (do NOT duplicate):\n${renderFields(state.fields)}\n`;
  if (state.questions.length > 0) prompt += `\nEXISTING QUESTIONS (reference by exact id to update/delete):\n${renderQuestions(state.questions)}\n`;
  if (state.variables.length > 0) {
    prompt += `\nEXISTING VARIABLES:\n${state.variables
      .map((v) => `  - {{${v.id}}} — ${v.label} (${v.value_kind ?? "text"}) = "${v.value}"`)
      .join("\n")}\n`;
  }

  return [
    { type: "text", text: stable, cache_control: { type: "ephemeral" } },
    { type: "text", text: prompt },
  ];
}

/** Flat-string view of {@link buildSystemBlocks}, for the dev test page's prompt preview. */
export function buildSystemPrompt(state: ProposalState, maxFieldsPerQuestion: number): string {
  return buildSystemBlocks(state, maxFieldsPerQuestion).map((b) => b.text).join("");
}

export type GenerateFieldsResponse =
  | { ok: true; newFields: LandlordField[]; questions: Question[]; deletedQuestionIds: string[] }
  | { ok: false; error: string };

const TOOL_DESCRIPTION =
  "Emit the ordered list of operations that create the data fields and interview questions (with branches) to collect them. Only include operations for what actually changes.";

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const key = process.env.CLAUDE_API_KEY;
  if (!key) {
    return NextResponse.json({ error: "CLAUDE_API_KEY is not set" }, { status: 500 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};

  const description = typeof rec.description === "string" ? rec.description.trim() : "";
  if (!description) {
    return NextResponse.json({ error: "Missing description" }, { status: 400 });
  }

  const maxFieldsPerQuestion =
    typeof rec.maxFieldsPerQuestion === "number" && rec.maxFieldsPerQuestion >= 1
      ? rec.maxFieldsPerQuestion
      : DEFAULT_MAX_FIELDS_PER_QUESTION;

  const asRec = (x: unknown): Record<string, unknown> => (x && typeof x === "object" ? (x as Record<string, unknown>) : {});

  const existingFields = Array.isArray(rec.existingFields)
    ? (rec.existingFields as unknown[]).filter(
        (x): x is { id: string; label: string; value_kind: string; options?: string[] } =>
          typeof asRec(x).id === "string" && typeof asRec(x).label === "string",
      )
    : [];

  const existingQuestions = Array.isArray(rec.existingQuestions)
    ? (rec.existingQuestions as unknown[]).filter(
        (x): x is { id: string; text: string; fieldIds: string[] } =>
          typeof asRec(x).id === "string" && typeof asRec(x).text === "string",
      )
    : [];

  const variables: PropertyVariable[] = Array.isArray(rec.variables)
    ? (rec.variables as unknown[]).filter(
        (x): x is PropertyVariable => typeof asRec(x).id === "string" && typeof asRec(x).value === "string",
      )
    : [];

  try {
    log("prompt (user)", description);
    log("existingFields", existingFields.length);
    log("existingQuestions", existingQuestions.length);
    log("maxFieldsPerQuestion", maxFieldsPerQuestion);

    const baseState = stateFromInput({ existingFields, existingQuestions, variables });
    const system = buildSystemBlocks(baseState, maxFieldsPerQuestion);
    const userPrompt = `${description}

Call the ${OPERATIONS_TOOL_NAME} tool with the operations needed to create the fields and questions.`;

    const { result } = await runOpsGeneration(key, {
      system,
      userPrompt,
      baseState,
      model: MODEL,
      toolDescription: TOOL_DESCRIPTION,
      maxFieldsPerQuestion,
    });

    log("success", { newFields: result.newFields.length, questions: result.questions.length });
    return NextResponse.json({
      ok: true,
      newFields: result.newFields,
      questions: result.questions,
      deletedQuestionIds: result.deletedQuestionIds,
    } satisfies GenerateFieldsResponse);
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Generation failed";
    log("generation failed", msg);
    return NextResponse.json({ ok: false, error: msg } satisfies GenerateFieldsResponse, { status: 422 });
  }
}
