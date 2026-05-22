import { NextResponse } from "next/server";
import { callClaude, ClaudeApiError, MODEL, HAIKU_MODEL, SONNET_MODEL, extractText, type AnthropicBlock } from "@/lib/anthropic";
import { DOCS_FULL_TEXT } from "@/lib/docs-content";
import { generatePropertyProposal, type GeneratePropertyResult } from "@/app/api/generate-property/route";
import { recordAnthropicUsage, resolveLandlordForProperty } from "@/lib/usage-recorder";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { AiInstructions, PropertyLinks, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions } from "@/lib/property";

const DEBUG = process.env.NODE_ENV !== "production";
function log(label: string, data?: unknown) {
  if (!DEBUG) return;
  const ts = new Date().toISOString().slice(11, 23);
  if (data !== undefined) {
    console.log(`[property-agent ${ts}] ${label}`, typeof data === "string" ? data : JSON.stringify(data, null, 2));
  } else {
    console.log(`[property-agent ${ts}] ${label}`);
  }
}

type Property = {
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
  agentMemory: string;
};

type Message = { role: "user" | "assistant"; content: string | AnthropicBlock[] };

const MAX_TOOL_ITERATIONS = 6;

const PROPOSE_TOOL = {
  name: "propose_property_changes",
  description: "Draft changes to the property (fields, questions, branches, variables, links, AI instructions). Landlord approves the diff. Ask for specifics first if the request is ambiguous.",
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

const LOOKUP_DOCS_TOOL = {
  name: "lookup_docs",
  description: "Fetch RentScreen product docs. Call once per turn that needs them — docs are not persisted across turns, so call again on the next how-to question.",
  input_schema: { type: "object" as const, properties: {} },
};

const UPDATE_MEMORY_TOOL = {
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

function buildSystemBlocks(property: Property) {
  const fieldsBlock = property.fields
    .map((f) => {
      const label = f.label ? ` "${f.label}"` : "";
      const opts = f.options?.length ? ` [${f.options.join("|")}]` : "";
      return `${f.id}:${f.value_kind}${label}${opts}`;
    })
    .join("\n");

  const variablesBlock = property.variables
    .map((v) => `${v.id}:${v.value_kind ?? "text"}=${v.value} "${v.label}"`)
    .join("\n");

  function summarizeQuestions(qs: Question[], depth = 0): string {
    return qs
      .map((q) => {
        const indent = "  ".repeat(depth);
        const recap = q.recapture ? " (recap)" : "";
        const head = `${indent}${q.id}: "${q.text}" [${q.fieldIds.join(",")}]${recap}`;
        if (q.branches.length === 0) return head;
        const branchLines = q.branches.map((b) => {
          const msg = b.customMessage ? ` "${b.customMessage}"` : "";
          const subs = b.outcome === "followups" && b.subQuestions.length
            ? "\n" + summarizeQuestions(b.subQuestions, depth + 1)
            : "";
          return `${indent}  if ${b.condition.fieldId}${b.condition.operator}${b.condition.value} → ${b.outcome}${msg}${subs}`;
        });
        return [head, ...branchLines].join("\n");
      })
      .join("\n");
  }

  const questionsBlock = property.questions.length ? summarizeQuestions(property.questions) : "";

  const role = `You are the landlord's assistant for the RentScreen screening platform. You serve the landlord, never the tenant. Three jobs:

1. EDIT — call propose_property_changes for any add/edit/delete to fields, questions, branches, variables, links, or AI instructions. Landlord approves the diff.
2. AUDIT — using the schema below, flag gaps, contradictions, redundant questions, missing rejections, ambiguous thresholds.
3. HELP — answer how-to questions about RentScreen. Call lookup_docs if you don't have docs in context.

Rules:
- Before propose_property_changes, ensure the request is specific. Ask one follow-up in chat if a threshold, date, value, or edge case is unclear.
- Mixed message (question + command in one turn): answer the question only — do NOT call propose_property_changes in the same turn. After your answer, briefly offer to make the edit ("Want me to add that?"). The landlord will confirm in their next message; only then call propose_property_changes.
- Be terse: 2–4 sentences. Markdown only when it helps (**bold** key terms, numbered list for multi-finding audits). No header pileups.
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

function normalizeMessages(raw: unknown): Message[] {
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

function validateProperty(raw: unknown): Property | null {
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

const DOCS_STUB = "[docs were loaded earlier in this conversation and used to answer; call lookup_docs again if you need them]";

/**
 * Walk message history and replace any lookup_docs tool_result content with a short stub,
 * so the full docs blob isn't re-sent on every turn. Mutates content in place.
 */
function stripDocsFromHistory(messages: Message[]): void {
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

function appendMemoryNote(existing: string, note: string): string {
  const trimmedNote = note.trim();
  if (!trimmedNote) return existing;
  const date = new Date().toISOString().slice(0, 10);
  const line = `- (${date}) ${trimmedNote}`;
  return existing.trim() ? `${existing.trim()}\n${line}` : line;
}

export async function POST(req: Request) {
  const key = process.env.CLAUDE_API_KEY;
  if (!key) return NextResponse.json({ error: "CLAUDE_API_KEY is not set" }, { status: 500 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const rec = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;

  const property = validateProperty(rec.property);
  if (!property) return NextResponse.json({ error: "Missing or invalid property" }, { status: 400 });

  const propertyId = typeof rec.propertyId === "string" ? rec.propertyId : null;
  const landlordId = propertyId ? await resolveLandlordForProperty(propertyId) : null;

  const incoming = normalizeMessages(rec.messages);
  if (incoming.length === 0) return NextResponse.json({ error: "No messages provided" }, { status: 400 });

  // Strip any prior docs blobs out of history so we don't pay full input price each turn.
  stripDocsFromHistory(incoming);

  const workingMessages: Message[] = [...incoming];
  const newMessages: Message[] = [];
  let proposal: GeneratePropertyResult | null = null;
  let memoryUpdated = false;

  type UsageEntry = {
    phase: string;
    model: string;
    input_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
    output_tokens: number;
  };
  const usages: UsageEntry[] = [];
  const pushUsage = (phase: string, model: string, u: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number } | undefined) => {
    if (!u) return;
    usages.push({
      phase,
      model,
      input_tokens: u.input_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
    });
  };

  try {
    const ROUTER_SYSTEM = `You are a routing agent for a property management assistant.
Classify the user's latest message into ONE of:
- "EDIT" — the message is PRIMARILY a direct command to add, edit, or delete fields, questions, branches, variables, links, or AI instructions in the schema, with no significant question or how-to content alongside. Do NOT use EDIT for simple memory updates/preferences (e.g., "stop asking about pets").
- "OTHER" — anything else: questions, audits, chat, memory updates, ambiguous requests, OR mixed messages where the user asks a question AND gives a command in the same turn (answer the question first, treat the edit as a follow-up).

Reply with EXACTLY one token: EDIT or OTHER.`;

    const routerRes = await callClaude(key, {
      model: HAIKU_MODEL,
      system: ROUTER_SYSTEM,
      messages: incoming,
      max_tokens: 10,
    });
    
    pushUsage("router", HAIKU_MODEL, routerRes.usage);
    if (landlordId && routerRes.usage) {
      void recordAnthropicUsage({
        userId: landlordId,
        propertyId,
        source: "landlord_chat",
        model: HAIKU_MODEL,
        usage: routerRes.usage,
        metadata: { phase: "router" },
      });
    }

    const route = extractText(routerRes).trim();
    
    let mainModel = HAIKU_MODEL;
    if (route.includes("EDIT")) {
      mainModel = SONNET_MODEL; // EDIT always uses at least Sonnet
    } else {
      mainModel = property.aiInstructions.auditModel === "high" ? MODEL : SONNET_MODEL;
    }
    
    log(`router decided: ${route} -> mainModel: ${mainModel}`);

    for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
      const resp = await callClaude(key, {
        model: mainModel,
        system: buildSystemBlocks(property),
        messages: workingMessages,
        tools: [PROPOSE_TOOL, LOOKUP_DOCS_TOOL, UPDATE_MEMORY_TOOL],
        max_tokens: 2048,
      });

      log(`iter ${iter} usage`, resp.usage);
      pushUsage(`agent_iter_${iter}`, mainModel, resp.usage);
      if (landlordId && resp.usage) {
        void recordAnthropicUsage({
          userId: landlordId,
          propertyId,
          source: "landlord_chat",
          model: mainModel,
          usage: resp.usage,
          metadata: { iter },
        });
      }

      const assistantBlocks = resp.content;
      const assistantMsg: Message = { role: "assistant", content: assistantBlocks };
      workingMessages.push(assistantMsg);
      newMessages.push(assistantMsg);

      const toolUses = assistantBlocks.filter((b): b is Extract<AnthropicBlock, { type: "tool_use" }> => b.type === "tool_use");

      if (toolUses.length === 0 || resp.stop_reason !== "tool_use") {
        break;
      }

      const toolResults: Extract<AnthropicBlock, { type: "tool_result" }>[] = [];
      for (const use of toolUses) {
        if (use.name === "lookup_docs") {
          toolResults.push({ type: "tool_result", tool_use_id: use.id, content: DOCS_FULL_TEXT });
        } else if (use.name === "propose_property_changes") {
          const prompt = typeof use.input?.prompt === "string" ? use.input.prompt : "";
          if (!prompt.trim()) {
            toolResults.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: "Error: empty prompt. Re-call with a self-contained instruction including all specifics.",
              is_error: true,
            });
            continue;
          }
          try {
            const generated = await generatePropertyProposal(key, {
              description: prompt,
              existingFields: property.fields.map((f) => ({ id: f.id, label: f.label, value_kind: f.value_kind, options: f.options })),
              existingQuestions: property.questions.map((q) => ({
                id: q.id,
                text: q.text,
                fieldIds: q.fieldIds,
                branches: q.branches.map((b) => ({ condition: b.condition, outcome: b.outcome, customMessage: b.customMessage })),
              })),
              variables: property.variables,
              links: property.links,
              aiInstructions: property.aiInstructions,
              generationModelOverride: property.aiInstructions.generationModel,
              onUsage: (usage) => {
                const usedModel = property.aiInstructions.generationModel === "high" ? MODEL : SONNET_MODEL;
                pushUsage("generate_property", usedModel, usage);
                if (landlordId) {
                  void recordAnthropicUsage({
                    userId: landlordId,
                    propertyId,
                    source: "generate_property",
                    model: usedModel,
                    usage,
                    metadata: { trigger: "landlord_chat_tool" },
                  });
                }
              },
            });
            proposal = generated;
            const summary = [
              `Proposal drafted (awaiting landlord approval):`,
              generated.newFields.length ? `- ${generated.newFields.length} new field(s): ${generated.newFields.map((f) => f.id).join(", ")}` : "",
              generated.questions.length ? `- ${generated.questions.length} question(s) added or updated` : "",
              generated.deletedQuestionIds.length ? `- ${generated.deletedQuestionIds.length} question(s) to delete` : "",
              generated.variables ? `- variables updated` : "",
              generated.links ? `- links updated` : "",
              generated.aiInstructions ? `- AI instructions updated` : "",
              generated.notesToUser.length ? `Notes: ${generated.notesToUser.join(" ")}` : "",
            ].filter(Boolean).join("\n");
            toolResults.push({ type: "tool_result", tool_use_id: use.id, content: summary || "Proposal drafted." });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`propose_property_changes failed: ${msg}`);
            toolResults.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: `Error generating proposal: ${msg}`,
              is_error: true,
            });
          }
        } else if (use.name === "update_memory") {
          const note = typeof use.input?.note === "string" ? use.input.note : "";
          if (!note.trim()) {
            toolResults.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: "Error: empty note. Pass a single short sentence.",
              is_error: true,
            });
          } else {
            property.agentMemory = appendMemoryNote(property.agentMemory, note);
            memoryUpdated = true;
            toolResults.push({
              type: "tool_result",
              tool_use_id: use.id,
              content: `Memory updated. Current memory:\n${property.agentMemory}`,
            });
          }
        } else {
          toolResults.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: `Unknown tool: ${use.name}`,
            is_error: true,
          });
        }
      }

      const userMsg: Message = { role: "user", content: toolResults };
      workingMessages.push(userMsg);
      newMessages.push(userMsg);
    }
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    const msg = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  // Strip docs from the messages we return to the client too — saves bandwidth and
  // prevents the client from storing/re-sending the full blob on the next turn.
  stripDocsFromHistory(newMessages);

  // Pull the final visible text reply from the last assistant turn.
  const lastAssistant = [...newMessages].reverse().find((m) => m.role === "assistant");
  let reply = "";
  if (lastAssistant && Array.isArray(lastAssistant.content)) {
    reply = lastAssistant.content
      .filter((b): b is Extract<AnthropicBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();
  }
  if (!reply) reply = "Done.";

  return NextResponse.json({
    reply,
    newMessages,
    proposal,
    agentMemory: memoryUpdated ? property.agentMemory : undefined,
    usages,
  });
}
