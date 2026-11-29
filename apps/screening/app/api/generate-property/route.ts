import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import { FIELD_GENERATION_PROMPT } from "@/lib/landlord-field";
import { type Question, QUESTION_GENERATION_PROMPT } from "@/lib/question";
import type { PropertyVariable, PropertyLinks, AiInstructions } from "@/lib/property";
import { OPERATORS_BY_KIND, RULE_GENERATION_PROMPT } from "@/lib/landlord-rule";
import type { ModelUsage } from "@/lib/pricing";
import { callClaude, GENERATION_EFFORT, GENERATION_MODEL, HAIKU_MODEL, type Effort, type AnthropicBlock, type SystemBlock } from "@/lib/anthropic";
import type { AiInstructions as AiInstructionsType } from "@/lib/property";
import {
  type ProposalOp,
  type ProposalState,
  type ExistingQuestion,
  DEFAULT_MAX_FIELDS_PER_QUESTION,
  stateFromInput,
  applyOps,
  emptyFollowupBranches,
  diffToResult,
  proposeOperationsTool,
  OPERATIONS_TOOL_NAME,
  OP_VOCABULARY_PROMPT,
} from "@/lib/proposal-ops";
import { applyProposalToProperty, resultToProposalInput } from "@/lib/apply-proposal";
import type { BehavioralState } from "@/lib/testing/behavioral-diff";
import {
  type AcceptanceAssertion,
  type AcceptanceCheck,
  acceptanceChecksTool,
  ACCEPTANCE_TOOL_NAME,
  ACCEPTANCE_SYSTEM_PROMPT,
  buildAcceptancePrompt,
  sanitizeAssertions,
  evaluateAssertions,
} from "@/lib/testing/acceptance-checks";
import { createClient } from "@/lib/supabase/server";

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

// ---------------------------------------------------------------------------
// State rendering (volatile — kept LAST in the prompt)
// ---------------------------------------------------------------------------

function renderFields(fields: LandlordField[]): string {
  return fields
    .filter((f) => OPERATORS_BY_KIND[f.value_kind])
    .map((f) => {
      const base = `  - id: "${f.id}", value_kind: "${f.value_kind}", label: "${f.label}"`;
      const ops = OPERATORS_BY_KIND[f.value_kind].join(", ");
      const optLine = f.value_kind === "enum" && f.options?.length ? `\n    options: [${f.options.join(", ")}]` : "";
      return `${base}\n    valid operators: [${ops}]${optLine}`;
    })
    .join("\n");
}

function renderQuestions(questions: Question[], depth = 0): string {
  const pad = "  ".repeat(depth + 1);
  return questions
    .map((q) => {
      const recap = q.recapture ? ", recapture: true" : "";
      let block = `${pad}- id: "${q.id}", text: "${q.text}", fieldIds: [${q.fieldIds.join(", ")}]${recap}`;
      for (const b of q.branches) {
        const msg = b.customMessage ? `, customMessage: "${b.customMessage}"` : "";
        block += `\n${pad}    branch id: "${b.id}" — [${b.condition.fieldId} ${b.condition.operator} ${b.condition.value}] → ${b.outcome}${msg}`;
        if (b.subQuestions.length) block += `\n${renderQuestions(b.subQuestions, depth + 3)}`;
      }
      return block;
    })
    .join("\n");
}

/**
 * System prompt for op-based property generation. Stable instructions come
 * FIRST (guidelines, field/question/rule grammar, op vocabulary) as a cached
 * block; the volatile property state comes LAST as a separate, uncached block.
 */
export function buildSystemPrompt(state: ProposalState, maxFieldsPerQuestion: number): SystemBlock[] {
  const stable = `You are a rental application assistant. Given a landlord's instruction, update the property's screening configuration by emitting a list of operations.
You can change: Data Fields, Interview Questions (with conditional branches), Variables, Links, and AI Settings.

IMPORTANT GUIDELINES:
1. Identify what needs to change based on the instruction. Emit ONLY the operations required — do not restate unchanged configuration.
2. A question may collect at most ${maxFieldsPerQuestion} field(s).
3. Every field referenced by a question or branch MUST already exist in EXISTING FIELDS or be created by an earlier add_field op in your list.

${FIELD_GENERATION_PROMPT}

${QUESTION_GENERATION_PROMPT}

${RULE_GENERATION_PROMPT}

--- DELETIONS ---
You may delete fields, questions, branches, and variables, but the result must stay referentially clean: after your ops, no remaining question/branch may reference a deleted field, and no remaining question text or branch value may reference a deleted {{variable}}. Update or delete the referencing questions/branches in the SAME op list. Invalid deletions are returned to you as errors to fix — nothing is silently dropped.

${OP_VOCABULARY_PROMPT}

`;

  let prompt = `EXISTING STATE:
`;
  if (state.fields.length > 0) prompt += `\nEXISTING FIELDS:\n${renderFields(state.fields)}\n`;
  if (state.questions.length > 0) prompt += `\nEXISTING QUESTIONS:\n${renderQuestions(state.questions)}\n`;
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

// ---------------------------------------------------------------------------
// Exported types (preserved for apply-proposal.ts / property-agent route)
// ---------------------------------------------------------------------------

export type { FieldUpdate } from "@/lib/landlord-field";
import type { FieldUpdate } from "@/lib/landlord-field";

export type GeneratePropertyResult = {
  newFields: LandlordField[];
  fieldUpdates: FieldUpdate[];
  /** Existing fields the AI wants to remove. */
  deletedFieldIds: string[];
  questions: Question[];
  deletedQuestionIds: string[];
  variables?: PropertyVariable[];
  /** Existing variable ids the AI wants to remove. */
  deletedVariableIds: string[];
  links?: Partial<PropertyLinks>;
  aiInstructions?: Partial<AiInstructions>;
  /**
   * Behavioral acceptance checks generated + verified at proposal time. Failing
   * ones (passed === false) are surfaced to the landlord as a warning that the
   * generated flow may not match their intent. Absent when no checks applied.
   */
  acceptanceChecks?: AcceptanceCheck[];
};

export type GeneratePropertyInput = {
  description: string;
  existingFields: { id: string; label: string; value_kind: string; options?: string[] }[];
  existingQuestions: ExistingQuestion[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: Partial<AiInstructions>;
  /** Called once per internal Claude call with the raw usage object. */
  onUsage?: (usage: NonNullable<Awaited<ReturnType<typeof callClaude>>["usage"]>, model: string) => void;
  /**
   * Reusable repair hook. Runs each loop iteration once the ops apply cleanly:
   * given the resulting proposal it returns human-readable error strings. A
   * non-empty return re-drives the model (up to the repair limit) with those
   * strings as feedback — the mechanism a follow-up slice uses to feed
   * behavioral assertion failures back into generation.
   */
  extraValidation?: (result: GeneratePropertyResult) => string[];
};

// ---------------------------------------------------------------------------
// Ops generation loop: validate → repair, shared by property generation
// ---------------------------------------------------------------------------

const MAX_REPAIR_ITERATIONS = 2;

export type OpsGenerationParams = {
  system: string | SystemBlock[];
  userPrompt: string;
  baseState: ProposalState;
  model: string;
  effort?: Effort;
  toolDescription: string;
  maxFieldsPerQuestion?: number;
  extraValidation?: (result: GeneratePropertyResult) => string[];
  onUsage?: (usage: NonNullable<Awaited<ReturnType<typeof callClaude>>["usage"]>, model: string) => void;
  /**
   * Invoked once, awaited, right after the FIRST clean ops application (before
   * `extraValidation` runs that iteration). Lets a caller do async setup — e.g.
   * generate behavioral acceptance checks from the first proposed schema — that
   * later `extraValidation` calls read. Must never throw; failures are the
   * caller's responsibility to swallow.
   */
  onFirstApply?: (result: GeneratePropertyResult) => Promise<void>;
};

function parseOps(input: unknown): ProposalOp[] {
  const rec = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const arr = Array.isArray(rec.operations) ? rec.operations : [];
  return arr
    .filter((o): o is ProposalOp => typeof o === "object" && o !== null && typeof (o as { op?: unknown }).op === "string")
    // The strict tool schema has the model send null for "not changing"; applyOps
    // treats only undefined that way, so drop top-level nulls here.
    .map((o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null)) as ProposalOp);
}

/**
 * Call Claude with the strict `propose_operations` tool and run the
 * validate→repair loop. Emitted ops are applied to a clone of `baseState`;
 * validation errors (and any `extraValidation` feedback) are sent back as a
 * tool_result and the model re-emits corrected/additional ops, up to
 * MAX_REPAIR_ITERATIONS. If OP validation errors remain after the budget it
 * throws — nothing is silently dropped. Soft `extraValidation` feedback (e.g.
 * behavioral acceptance failures) does NOT throw at budget exhaustion; it is
 * returned as `warnings` so the caller can surface it non-fatally.
 */
export async function runOpsGeneration(
  key: string,
  params: OpsGenerationParams,
): Promise<{ result: GeneratePropertyResult; ops: ProposalOp[]; warnings: string[] }> {
  const tool = proposeOperationsTool(params.toolDescription);
  // Rolling message breakpoint: the latest user/tool_result block carries the
  // only message cache_control (system holds the other), so repair iteration N
  // reads iteration N-1's tools+system+state+history prefix from cache.
  const userBlock = { type: "text" as const, text: params.userPrompt, cache_control: { type: "ephemeral" as const } };
  let breakpoint: { cache_control?: { type: "ephemeral" } } = userBlock;
  const messages: { role: "user" | "assistant"; content: string | AnthropicBlock[] }[] = [
    { role: "user", content: [userBlock] },
  ];

  let workingState = params.baseState;
  let allOps: ProposalOp[] = [];
  let firstApplyDone = false;
  const preexistingEmpty = new Set(emptyFollowupBranches(params.baseState.questions));

  for (let iter = 0; iter <= MAX_REPAIR_ITERATIONS; iter++) {
    const resp = await callClaude(key, {
      model: params.model,
      effort: params.effort,
      system: params.system,
      messages,
      tools: [tool],
      requiredTool: OPERATIONS_TOOL_NAME,
    });
    if (params.onUsage && resp.usage) params.onUsage(resp.usage, params.model);

    const toolUse = resp.content.find(
      (b): b is Extract<AnthropicBlock, { type: "tool_use" }> => b.type === "tool_use" && b.name === OPERATIONS_TOOL_NAME,
    );
    if (!toolUse) {
      // tool_choice can't be forced on 5.5 models, so a text-only reply gets one nudge per remaining iteration.
      if (iter === MAX_REPAIR_ITERATIONS) throw new Error("AI did not call propose_operations");
      log(`iteration ${iter}: no tool call, nudging`);
      messages.push({ role: "assistant", content: resp.content });
      messages.push({ role: "user", content: `Respond by calling the ${OPERATIONS_TOOL_NAME} tool with the operations for the request above.` });
      continue;
    }

    // Repair turns sometimes re-send ops that already applied; re-applying them would fail as duplicates.
    const applied = new Set(allOps.map((o) => JSON.stringify(o)));
    const ops = parseOps(toolUse.input).filter((o) => !applied.has(JSON.stringify(o)));
    // An empty first answer is almost always a miss (the landlord asked for a change); retry once.
    const emptyFirst = allOps.length === 0 && ops.length === 0 && iter === 0;
    const { state, errors } = applyOps(workingState, ops, { maxFieldsPerQuestion: params.maxFieldsPerQuestion });
    const result = diffToResult(params.baseState, state);

    const opErrorStrings = errors.map((e) => (e.opIndex >= 0 ? `op #${e.opIndex} — ${e.message}` : e.message));
    for (const key of emptyFollowupBranches(state.questions)) {
      if (!preexistingEmpty.has(key)) opErrorStrings.push(`branch ${key} has outcome followups but no sub-questions; add its sub-question (add_question with parent) or change the outcome`);
    }

    // First clean ops application: run the caller's async setup once (e.g.
    // generate acceptance checks) before evaluating extra validation.
    if (errors.length === 0 && !firstApplyDone && !emptyFirst) {
      firstApplyDone = true;
      if (params.onFirstApply) await params.onFirstApply(result);
    }

    const extra = errors.length === 0 && !emptyFirst && params.extraValidation ? params.extraValidation(result) : [];
    const feedback = emptyFirst
      ? ["No operations were emitted. Emit the operations that implement the request; only an empty list if nothing at all needs to change."]
      : [...opErrorStrings, ...extra];

    if (feedback.length === 0) {
      return { result, ops: [...allOps, ...ops], warnings: [] };
    }

    log(`repair iteration ${iter}: ${feedback.length} issue(s)`, feedback);

    if (iter === MAX_REPAIR_ITERATIONS) {
      // Op-validation errors are fatal; soft extra feedback is returned as
      // warnings so verification failures never break generation.
      if (opErrorStrings.length > 0) {
        throw new Error(
          `Generation failed validation after ${MAX_REPAIR_ITERATIONS} repair attempt(s):\n${feedback.map((f, n) => `${n + 1}. ${f}`).join("\n")}`,
        );
      }
      return { result, ops: [...allOps, ...ops], warnings: extra };
    }

    // Commit the ops that applied cleanly, then ask the model to fix the rest.
    workingState = state;
    allOps = [...allOps, ...ops];
    messages.push({ role: "assistant", content: resp.content });
    const toolResult = {
      type: "tool_result" as const,
      tool_use_id: toolUse.id,
      is_error: true,
      content: `Some operations were invalid or the proposal needs adjustment. Valid operations were kept. Re-emit ONLY corrected or additional operations to fix these issues (do not repeat the ones that already applied):\n${feedback
        .map((f, n) => `${n + 1}. ${f}`)
        .join("\n")}`,
      cache_control: { type: "ephemeral" as const },
    };
    delete breakpoint.cache_control; // move, don't accumulate (API max 4 breakpoints)
    breakpoint = toolResult;
    messages.push({ role: "user", content: [toolResult] });
  }

  throw new Error("unreachable");
}

const PROPOSE_OPS_TOOL_DESCRIPTION =
  "Emit the ordered list of operations that update the property's screening configuration (fields, questions, branches, variables, links, AI settings). Only include operations for what actually changes.";

/**
 * Make ONE Haiku call producing behavioral acceptance checks the landlord's
 * edit clearly implies, then deterministically sanitize them against the
 * proposed field schema. Never throws — a failed/absent call yields [].
 */
async function generateAcceptanceChecks(
  key: string,
  description: string,
  before: BehavioralState,
  after: BehavioralState,
  onUsage: GeneratePropertyInput["onUsage"],
): Promise<AcceptanceAssertion[]> {
  const resp = await callClaude(key, {
    model: HAIKU_MODEL,
    system: ACCEPTANCE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: buildAcceptancePrompt(description, before, after) }],
    tools: [acceptanceChecksTool()],
    requiredTool: ACCEPTANCE_TOOL_NAME,
  });
  if (onUsage && resp.usage) onUsage(resp.usage, HAIKU_MODEL);

  const toolUse = resp.content.find(
    (b): b is Extract<AnthropicBlock, { type: "tool_use" }> => b.type === "tool_use" && b.name === ACCEPTANCE_TOOL_NAME,
  );
  const rec = toolUse && toolUse.input && typeof toolUse.input === "object" ? (toolUse.input as Record<string, unknown>) : {};
  return sanitizeAssertions(rec.checks, after.fields);
}

export async function generatePropertyProposal(
  key: string,
  input: GeneratePropertyInput,
): Promise<GeneratePropertyResult> {
  const { description, existingFields, existingQuestions, variables, links, aiInstructions, onUsage, extraValidation } = input;

  const baseState = stateFromInput({ existingFields, existingQuestions, variables, links, aiInstructions });
  const system = buildSystemPrompt(baseState, DEFAULT_MAX_FIELDS_PER_QUESTION);

  const userPrompt = `${description}

Call the ${OPERATIONS_TOOL_NAME} tool with the operations needed to satisfy this.`;

  // Derive the PROPOSED behavioral state (fields/questions/variables after the
  // result is applied to the base) using the same merge the client uses.
  const baseMergeable = {
    fields: baseState.fields,
    questions: baseState.questions,
    variables: baseState.variables,
    links: baseState.links,
    aiInstructions: aiInstructions as AiInstructionsType,
  };
  const afterState = (result: GeneratePropertyResult): BehavioralState => {
    const merged = applyProposalToProperty(baseMergeable, resultToProposalInput(result));
    return { fields: merged.fields, questions: merged.questions, variables: merged.variables };
  };

  // Acceptance checks are generated ONCE (after the first clean apply) and then
  // verified against each candidate proposal via the extraValidation hook.
  let assertions: AcceptanceAssertion[] = [];
  const runChecks = (result: GeneratePropertyResult) =>
    assertions.length === 0 ? { checks: [], failures: [] } : evaluateAssertions(assertions, afterState(result));

  const onFirstApply = async (result: GeneratePropertyResult) => {
    // Verification must NEVER break generation — swallow any failure.
    try {
      assertions = await generateAcceptanceChecks(key, description, baseMergeable, afterState(result), onUsage);
      log(`generated ${assertions.length} acceptance check(s)`);
    } catch (err) {
      log("acceptance check generation failed; proceeding without", err instanceof Error ? err.message : String(err));
      assertions = [];
    }
  };

  const composedExtraValidation = (result: GeneratePropertyResult): string[] => {
    const base = extraValidation ? extraValidation(result) : [];
    return [...base, ...runChecks(result).failures];
  };

  const { result } = await runOpsGeneration(key, {
    system,
    userPrompt,
    baseState,
    model: GENERATION_MODEL,
    effort: GENERATION_EFFORT,
    toolDescription: PROPOSE_OPS_TOOL_DESCRIPTION,
    maxFieldsPerQuestion: DEFAULT_MAX_FIELDS_PER_QUESTION,
    extraValidation: composedExtraValidation,
    onFirstApply,
    onUsage,
  });

  // Authoritative pass/fail against the final proposal, surfaced to the UI.
  const { checks } = runChecks(result);
  if (checks.length > 0) result.acceptanceChecks = checks;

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

  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid JSON" }, { status: 400 }); }
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};

  const description = String(rec.description || "").trim();
  if (!description) return NextResponse.json({ error: "Missing description" }, { status: 400 });

  const usage: ModelUsage[] = [];
  try {
    const result = await generatePropertyProposal(key, {
      onUsage: (u, model) => usage.push({ model, ...u }),
      description,
      existingFields: Array.isArray(rec.existingFields) ? rec.existingFields : [],
      existingQuestions: Array.isArray(rec.existingQuestions) ? rec.existingQuestions : [],
      variables: Array.isArray(rec.variables) ? rec.variables : [],
      links: rec.links && typeof rec.links === "object" ? (rec.links as PropertyLinks) : { videoUrl: "", bookingUrl: "" },
      aiInstructions: rec.aiInstructions && typeof rec.aiInstructions === "object" ? (rec.aiInstructions as Partial<AiInstructions>) : {},
    });
    return NextResponse.json({ ok: true, ...result, usage });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Generation failed";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
