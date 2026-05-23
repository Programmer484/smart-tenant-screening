import { NextResponse } from "next/server";
import { callClaude, ClaudeApiError, MODEL, HAIKU_MODEL, SONNET_MODEL, extractText, type AnthropicBlock } from "@/lib/anthropic";
import { DOCS_FULL_TEXT } from "@/lib/docs-content";
import { generatePropertyProposal, type GeneratePropertyResult } from "@/app/api/generate-property/route";
import { recordAnthropicUsage, resolveLandlordForProperty } from "@/lib/usage-recorder";
import {
  type Message,
  PROPOSE_TOOL,
  LOOKUP_DOCS_TOOL,
  UPDATE_MEMORY_TOOL,
  buildSystemBlocks,
  normalizeMessages,
  validateProperty,
  stripDocsFromHistory,
  appendMemoryNote
} from "@/lib/property-agent-utils";
import { createClient } from "@/lib/supabase/server";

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

const MAX_TOOL_ITERATIONS = 6;

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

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
  if (!propertyId) return NextResponse.json({ error: "Missing propertyId" }, { status: 400 });

  const landlordId = await resolveLandlordForProperty(propertyId);
  if (!landlordId || landlordId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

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
    const ROUTER_SYSTEM = `You are a router.
Classify the user's latest message into EXACTLY ONE of the following four states based on what the AI needs to read to answer it:

1. "EDIT" — The user is issuing a direct command to modify the property configuration (add/edit/delete fields, questions, branches, variables, links, or AI instructions).
2. "PROPERTY" — The user is asking a question about their specific property flow, auditing it for gaps, or checking if a rule exists. (e.g. "Find gaps in my flow", "How is the income question worded?", "Do I ask about pets?")
3. "DOCS" — The user is asking how the software platform itself works, pricing, or how to use a feature. (e.g. "How do I share a link?", "What models do you support?")
4. "OTHER" — Pure pleasantries, simple conversational acknowledgments, or simple declarative memory updates. (e.g. "Hi", "Make a note that I don't allow smoking")

Reply with EXACTLY one token: EDIT, PROPERTY, DOCS, or OTHER.`;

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
      mainModel = property.aiInstructions.generationModel === "high" ? MODEL : SONNET_MODEL;
    } else if (route.includes("PROPERTY")) {
      mainModel = property.aiInstructions.auditModel === "high" ? MODEL : SONNET_MODEL;
    } else {
      mainModel = HAIKU_MODEL; // DOCS and OTHER use Haiku
    }
    
    log(`router decided: ${route} -> mainModel: ${mainModel}`);

    for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
      const resp = await callClaude(key, {
        model: mainModel,
        system: buildSystemBlocks(property, route),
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
