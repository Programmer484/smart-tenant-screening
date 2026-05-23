import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { PropertyVariable } from "@/lib/property";
import { callClaude, ClaudeApiError, HAIKU_MODEL } from "@/lib/anthropic";
import { createClient } from "@/lib/supabase/server";
import { recordAnthropicUsage } from "@/lib/usage-recorder";

const PERSONAS_TOOL = {
  name: "test_personas",
  description:
    "Return a diverse set of realistic applicant personas. Each persona must include a full answers map covering every field this applicant would plausibly answer.",
  input_schema: {
    type: "object" as const,
    properties: {
      personas: {
        type: "array",
        description:
          "List of distinct personas. Aim for 4 covering: a strong qualifier, a borderline qualifier, a clear reject (failing one of the rules), and one edge case (e.g. solo applicant when the flow assumes couples, or vice versa).",
        items: {
          type: "object",
          properties: {
            name: {
              type: "string",
              description: "Short label naming the persona (e.g. 'Solo high-income tech worker', 'Couple with new baby on the way').",
            },
            scenario: {
              type: "string",
              description: "One-sentence summary of who this applicant is.",
            },
            answers: {
              type: "object",
              description:
                "Field-id → answer-string map covering every field this persona would plausibly answer. Skip fields that don't apply (e.g. occupant_2_* for a solo applicant). Booleans 'true'/'false', dates YYYY-MM-DD, numbers numeric strings, enums exact option spelling.",
              additionalProperties: { type: "string" },
            },
          },
          required: ["name", "scenario", "answers"],
        },
      },
    },
    required: ["personas"],
  },
};

function summarizeFields(fields: LandlordField[]): string {
  if (fields.length === 0) return "  (none defined)";
  return fields
    .map((f) => {
      let line = `  - ${f.id} (${f.value_kind})`;
      if (f.label) line += ` — "${f.label}"`;
      if (f.options?.length) line += ` options: [${f.options.join(", ")}]`;
      return line;
    })
    .join("\n");
}

function summarizeQuestions(questions: Question[]): string {
  if (questions.length === 0) return "  (no questions defined)";
  const lines: string[] = [];
  function walk(qs: Question[], depth: number) {
    const indent = "  ".repeat(depth + 1);
    for (const q of [...qs].sort((a, b) => a.sort_order - b.sort_order)) {
      lines.push(`${indent}- "${q.text}" → [${q.fieldIds.join(", ")}]`);
      for (const b of q.branches) {
        const cond = `${b.condition.fieldId} ${b.condition.operator} ${b.condition.value}`;
        lines.push(`${indent}  • IF ${cond} → ${b.outcome}${b.customMessage ? ` ("${b.customMessage}")` : ""}`);
        if (b.outcome === "followups" && b.subQuestions.length) {
          walk(b.subQuestions, depth + 2);
        }
      }
    }
  }
  walk(questions, 0);
  return lines.join("\n");
}

function summarizeVariables(variables: PropertyVariable[]): string {
  if (!variables.length) return "  (none)";
  return variables
    .map((v) => `  - {{${v.id}}} = "${v.value}" (${v.value_kind ?? "text"}) — ${v.label}`)
    .join("\n");
}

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

  const rec = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const propertyId = typeof rec.propertyId === "string" ? rec.propertyId : null;
  const title = typeof rec.title === "string" ? rec.title : "Rental property";
  const description = typeof rec.description === "string" ? rec.description : "";
  const fields = Array.isArray(rec.fields) ? (rec.fields as LandlordField[]) : [];
  const questions = Array.isArray(rec.questions)
    ? (rec.questions as Question[]).map((q) => ({ ...q, branches: q.branches ?? [] }))
    : [];
  const variables = Array.isArray(rec.variables) ? (rec.variables as PropertyVariable[]) : [];

  if (fields.length === 0 || questions.length === 0) {
    return NextResponse.json(
      { error: "Define at least one field and one question before generating personas." },
      { status: 422 },
    );
  }

  const system = `You generate realistic test personas for a tenant screening flow. The landlord will roleplay as each persona when verifying the flow.

PROPERTY: "${title}"
DESCRIPTION:
${description || "(no description)"}

FIELDS:
${summarizeFields(fields)}

VARIABLES (referenced in branch conditions):
${summarizeVariables(variables)}

QUESTIONS (with branches):
${summarizeQuestions(questions)}

GOALS:
- Produce exactly 4 personas, diverse on income, occupants, pets, dates, and any other relevant axes.
- Each persona must have a FULL answers map: every field they would plausibly answer for THIS property. Skip fields that don't apply (e.g. occupant_2_* for a solo applicant).
- Each persona should land on a different outcome of the flow when possible (strong qualifier, borderline, clear reject, edge case).
- Be realistic, not adversarial. Names should be plausible.
- Use exact field IDs from FIELDS. Values must match value_kind: booleans "true"/"false", dates YYYY-MM-DD, numbers numeric strings, enums exact option spelling.

Respond via the test_personas tool only.`;

  let response;
  try {
    response = await callClaude(key, {
      model: HAIKU_MODEL,
      system,
      messages: [{ role: "user", content: "Generate the personas now." }],
      tools: [PERSONAS_TOOL],
      tool_choice: { type: "tool", name: "test_personas" },
      max_tokens: 4096,
    });
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  if (response.usage) {
    void recordAnthropicUsage({
      userId: user.id,
      propertyId,
      source: "landlord_chat",
      model: HAIKU_MODEL,
      usage: response.usage,
      metadata: { feature: "test_lab", phase: "personas" },
    });
  }

  const block = response.content?.find((b) => b.type === "tool_use");
  const input = (block && block.type === "tool_use" ? block.input : undefined) as
    | { personas?: unknown[] }
    | undefined;

  const rawPersonas = Array.isArray(input?.personas) ? input!.personas : [];
  const knownFieldIds = new Set(fields.map((f) => f.id));

  type Persona = {
    id: string;
    name: string;
    scenario: string;
    answers: Record<string, string>;
  };

  const personas: Persona[] = [];
  const now = Date.now().toString(36);
  for (let i = 0; i < rawPersonas.length; i++) {
    const p = rawPersonas[i];
    if (typeof p !== "object" || p === null) continue;
    const r = p as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const scenario = typeof r.scenario === "string" ? r.scenario.trim() : "";
    if (!name || !scenario) continue;

    const rawAnswers =
      typeof r.answers === "object" && r.answers !== null
        ? (r.answers as Record<string, unknown>)
        : {};
    const answers: Record<string, string> = {};
    for (const [fid, value] of Object.entries(rawAnswers)) {
      if (!knownFieldIds.has(fid)) continue;
      if (value === null || value === undefined) continue;
      answers[fid] = String(value).trim();
    }

    personas.push({
      id: `p_${i}_${now}`,
      name,
      scenario,
      answers,
    });
  }

  if (personas.length === 0) {
    return NextResponse.json(
      { error: "AI returned no usable personas. Try again." },
      { status: 502 },
    );
  }

  return NextResponse.json({ personas });
}
