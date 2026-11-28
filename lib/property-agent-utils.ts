import type { AnthropicBlock } from "@/lib/anthropic";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import { computeLabel } from "@/lib/question";
import type { AiInstructions, PropertyLinks, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions } from "@/lib/property";

export type Property = {
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
  agentMemory: string;
};

export type Message = { role: "user" | "assistant"; content: string | AnthropicBlock[] };

export const PROPOSE_TOOL = {
  name: "propose_property_changes",
  description: "Draft changes to the property (fields, questions, branches, variables, links, AI instructions). Landlord approves the diff. Describe everything that should change in one call.",
  input_schema: {
    type: "object" as const,
    properties: {
      prompt: {
        type: "string",
        description: "Self-contained instruction with all specifics. Generator does not see chat history.",
      },
    },
    required: ["prompt"],
  },
};

export const LOOKUP_DOCS_TOOL = {
  name: "lookup_docs",
  description: "Fetch Smart Tenant Chat product docs. Call once per turn that needs them — docs are not persisted across turns, so call again on the next how-to question.",
  input_schema: { type: "object" as const, properties: {} },
};

export const UPDATE_MEMORY_TOOL = {
  name: "update_memory",
  description: "Append one short sentence to this property's persistent memory. Use only for durable facts (intentional decisions, hard rules, landlord preferences). Skip transient or schema-encoded info.",
  input_schema: {
    type: "object" as const,
    properties: {
      note: { type: "string", description: "One sentence; will be dated and bulleted." },
    },
    required: ["note"],
  },
};

export function buildSystemBlocks(property: Property, route?: string) {
  const fieldsBlock = property.fields
    .filter((f) => !f.archived)
    .map((f) => {
      const label = f.label ? ` "${f.label}"` : "";
      const opts = f.options?.length ? ` [${f.options.join("|")}]` : "";
      return `${f.id}:${f.value_kind}${label}${opts}`;
    })
    .join("\n");

  const variablesBlock = property.variables
    .map((v) => `${v.id}:${v.value_kind ?? "text"}=${v.value} "${v.label}"`)
    .join("\n");

  function summarizeQuestions(qs: Question[], parentIndices: number[] = [], startIdx = 0): string {
    const sorted = [...qs].sort((a, b) => a.sort_order - b.sort_order);
    return sorted
      .map((q, i) => {
        const myIndices = [...parentIndices, startIdx + i];
        const depth = myIndices.length - 1;
        const indent = "  ".repeat(depth);
        const recap = q.recapture ? " (recap)" : "";
        const label = computeLabel(myIndices);
        const head = `${indent}${label} (id: ${q.id}): "${q.text}" [${q.fieldIds.join(",")}]${recap}`;
        if (q.branches.length === 0) return head;
        const followupBranches = q.branches.filter((b) => b.outcome === "followups");
        let nextIdx = 0;
        const branchLines = q.branches.map((b) => {
          const msg = b.customMessage ? ` "${b.customMessage}"` : "";
          let subs = "";
          if (b.outcome === "followups" && b.subQuestions.length) {
            subs = "\n" + summarizeQuestions(b.subQuestions, myIndices, nextIdx);
            nextIdx += b.subQuestions.length;
          }
          return `${indent}  if ${b.condition.fieldId}${b.condition.operator}${b.condition.value} → ${b.outcome}${msg}${subs}`;
        });
        return [head, ...branchLines].join("\n");
      })
      .join("\n");
  }

  const questionsBlock = property.questions.length ? summarizeQuestions(property.questions) : "";

  const role = `You are the landlord's assistant for the Smart Tenant Chat screening platform. You serve the landlord, never the tenant. Three jobs:

1. EDIT — call propose_property_changes for any add/edit/delete to fields, questions, branches, variables, links, or AI instructions. Landlord approves the diff.
2. AUDIT — using the schema below, flag gaps, contradictions, redundant questions, missing rejections, ambiguous thresholds.
3. HELP — answer how-to questions about Smart Tenant Chat. Call lookup_docs if you don't have docs in context.

Rules:
- Draft as soon as the request is actionable. For details with a common-sense reading (gross monthly income, the applicant counting toward an occupancy cap, other pet types being allowed), draft with that reading and state the assumption in one short line so the landlord can correct it. Ask first only when you cannot draft at all, e.g. "add an income check" with no threshold.
- When the landlord's next message adds to or changes a request you asked about, treat it as the answer: draft everything requested so far in one propose_property_changes call.
- Mixed message (question + command in one turn): answer the question only — do NOT call propose_property_changes in the same turn. After your answer, briefly offer to make the edit ("Want me to add that?"). The landlord will confirm in their next message; only then call propose_property_changes.
- Be terse: ${route === "OTHER" ? "1-2 sentences MAXIMUM. Since this is casual chat or a simple fact update, do not be overly verbose or over-explain." : "2–4 sentences. Markdown only when it helps (**bold** key terms, numbered list for multi-finding audits). No header pileups."}
- Never invent fields, features, or behaviors not in the schema or docs.

MEMORY (load-bearing):
- MEMORY below is the landlord's affirmed decisions. Treat each entry as fact — don't re-flag or re-question it.
- Audit filter: drop findings that MEMORY already explains. Optionally list them at the end under "Acknowledged: …".
- Call update_memory when the landlord explains an *intentional* decision, hard rule, or durable preference ("that's fine because…", "we don't need…", "never…", "stop asking about…"). One sentence with rule + reason. Skip transient, schema-encoded, or doc-obvious things.`;

  const parts: string[] = [`PROPERTY: "${property.title}"`];

  if (property.agentMemory.trim()) {
    parts.push(`MEMORY (load-bearing):\n${property.agentMemory.trim()}`);
  }
  if (property.description.trim()) {
    parts.push(`DESCRIPTION:\n${property.description.trim()}`);
  }
  if (fieldsBlock) parts.push(`FIELDS:\n${fieldsBlock}`);
  if (questionsBlock) parts.push(`QUESTIONS:\n${questionsBlock}`);
  if (variablesBlock) parts.push(`VARIABLES:\n${variablesBlock}`);

  const links: string[] = [];
  if (property.links.videoUrl) links.push(`video=${property.links.videoUrl}`);
  if (property.links.bookingUrl) links.push(`booking=${property.links.bookingUrl}`);
  if (links.length) parts.push(`LINKS: ${links.join(", ")}`);

  const ai = property.aiInstructions;
  const aiBits: string[] = [];
  if (ai.style?.trim()) aiBits.push(`style="${ai.style.trim()}"`);
  if (ai.rejectionPrompt?.trim()) aiBits.push(`rejection="${ai.rejectionPrompt.trim()}"`);
  if (ai.offTopicLimit !== 3) aiBits.push(`off-topic=${ai.offTopicLimit}`);
  if (ai.qualifiedFollowUps !== 3) aiBits.push(`qual-followups=${ai.qualifiedFollowUps}`);
  if (aiBits.length) parts.push(`AI: ${aiBits.join(", ")}`);

  const context = parts.join("\n\n");

  return [
    { type: "text" as const, text: role },
    { type: "text" as const, text: context, cache_control: { type: "ephemeral" as const } },
  ];
}

export function normalizeMessages(raw: unknown): Message[] {
  if (!Array.isArray(raw)) return [];
  const out: Message[] = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const role = (m as { role?: unknown }).role;
    const content = (m as { content?: unknown }).content;
    if (role !== "user" && role !== "assistant") continue;
    if (typeof content === "string" || Array.isArray(content)) {
      out.push({ role, content: content as Message["content"] });
    }
  }
  return out;
}

export function validateProperty(raw: unknown): Property | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  return {
    title: typeof r.title === "string" ? r.title : "Rental Property",
    description: typeof r.description === "string" ? r.description : "",
    fields: Array.isArray(r.fields) ? (r.fields as LandlordField[]) : [],
    questions: Array.isArray(r.questions) ? (r.questions as Question[]) : [],
    variables: Array.isArray(r.variables) ? (r.variables as PropertyVariable[]) : [],
    links: (r.links as PropertyLinks) ?? { videoUrl: "", bookingUrl: "" },
    aiInstructions: resolveAiInstructions(r.aiInstructions as Partial<AiInstructions> | null | undefined),
    agentMemory: typeof r.agentMemory === "string" ? r.agentMemory : "",
  };
}

export const DOCS_STUB = "[docs were loaded earlier in this conversation and used to answer; call lookup_docs again if you need them]";

/**
 * Walk message history and replace any lookup_docs tool_result content with a short stub,
 * so the full docs blob isn't re-sent on every turn. Mutates content in place.
 */
export function stripDocsFromHistory(messages: Message[]): void {
  const docsToolUseIds = new Set<string>();
  // First pass: find tool_use ids that called lookup_docs.
  for (const m of messages) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === "tool_use" && b.name === "lookup_docs") {
        docsToolUseIds.add(b.id);
      }
    }
  }
  if (docsToolUseIds.size === 0) return;
  // Second pass: replace matching tool_result content.
  for (const m of messages) {
    if (m.role !== "user" || !Array.isArray(m.content)) continue;
    m.content = m.content.map((b) =>
      b.type === "tool_result" && docsToolUseIds.has(b.tool_use_id) && typeof b.content === "string" && b.content.length > DOCS_STUB.length
        ? { ...b, content: DOCS_STUB }
        : b,
    );
  }
}

export function appendMemoryNote(existing: string, note: string): string {
  const trimmedNote = note.trim();
  if (!trimmedNote) return existing;
  const date = new Date().toISOString().slice(0, 10);
  const line = `- (${date}) ${trimmedNote}`;
  return existing.trim() ? `${existing.trim()}\n${line}` : line;
}
