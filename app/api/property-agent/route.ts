import { NextResponse } from "next/server";
import { callClaude, ClaudeApiError, AGENT_MODEL, HAIKU_MODEL, extractText, type AnthropicBlock } from "@/lib/anthropic";
import { DOCS_FULL_TEXT } from "@/lib/docs-content";
import { generatePropertyProposal, type GeneratePropertyResult } from "@/app/api/generate-property/route";
import { applyProposalToProperty, mergeProposals, resultToProposalInput, type ProposalInput } from "@/lib/apply-proposal";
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
import { logSystemError } from "@/lib/error-logger";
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

  const propertyId = typeof rec.propertyId === "string" ? rec.propertyId : null;
  if (!propertyId) return NextResponse.json({ error: "Missing propertyId" }, { status: 400 });

  const landlordId = await resolveLandlordForProperty(propertyId);
  if (!landlordId || landlordId !== user.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  return runPropertyAgent(key, rec, propertyId, landlordId);
}

/**
 * The agent turn after auth and ownership checks. Exported so scripts can drive
 * the agent without a Next request scope; a null landlordId skips usage recording.
 */
export async function runPropertyAgent(
  key: string,
  rec: Record<string, unknown>,
  propertyId: string | null,
  landlordId: string | null,
): Promise<Response> {
  const property = validateProperty(rec.property);
  if (!property) return NextResponse.json({ error: "Missing or invalid property" }, { status: 400 });

  const incoming = normalizeMessages(rec.messages);
  if (incoming.length === 0) return NextResponse.json({ error: "No messages provided" }, { status: 400 });

  // Strip any prior docs blobs out of history so we don't pay full input price each turn.
  stripDocsFromHistory(incoming);

  // A draft proposal may be in progress. Apply it to the in-memory property so the
  // agent reasons and regenerates against the drafted state (it only needs to emit
  // the new change); we merge that increment back into the draft after generation.
  const pendingProposal: ProposalInput | null =
    rec.pendingProposal && typeof rec.pendingProposal === "object"
      ? (rec.pendingProposal as ProposalInput)
      : null;
  if (pendingProposal) {
    Object.assign(property, applyProposalToProperty(property, pendingProposal));
  }

  const workingMessages: Message[] = [...incoming];
  if (pendingProposal && workingMessages.length > 0) {
    const lastMsg = workingMessages[workingMessages.length - 1];
    if (lastMsg.role === "user" && typeof lastMsg.content === "string") {
      lastMsg.content = `${lastMsg.content}\n\n[System: The schema above already includes the landlord's IN-PROGRESS DRAFT changes, but that draft has NOT been applied or saved — it is waiting for the landlord to review and approve it in the proposal panel. You cannot apply or save it yourself. Make only the new change the landlord is now asking for; do not repeat the existing draft. If their request is already satisfied by the draft, tell them it is included in the pending draft and they can review and apply it in the proposal panel — do not claim it is already live.]`;
    }
  }

  const newMessages: Message[] = [];
  let proposal: GeneratePropertyResult | null = null;
  // Running draft (relative to the saved property) so multiple propose calls within
  // a single turn accumulate instead of overwriting one another.
  let accumulated: ProposalInput | null = pendingProposal;
  let memoryUpdated = false;

  // Debug trace surfaced to the landlord's Debug tab: routing, model choice, the
  // agent's text/tool calls each iteration, and what generation produced.
  type DebugIteration = {
    iter: number;
    stopReason: string | null;
    text: string;
    toolCalls: { name: string; input: unknown }[];
    toolResults: { name: string; isError: boolean; preview: string }[];
  };
  type DebugGeneration = {
    prompt: string;
    result: { newFields: number; questions: number; deletedQuestions: number; variablesChanged: boolean };
  };
  const debug = {
    startedAt: Date.now(),
    route: "",
    classification: "",
    model: "",
    modelReason: "",
    pendingProposalApplied: !!pendingProposal,
    iterations: [] as DebugIteration[],
    generations: [] as DebugGeneration[],
  };
  const previewText = (s: string, n = 800) => (s.length > n ? `${s.slice(0, n)}… (${s.length} chars total)` : s);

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

  // We stream NDJSON phase events so the client can show an accurate loading
  // state — in particular, the "Generating proposal" notice should appear only
  // when generation actually starts, not while the agent is deciding whether to
  // ask a clarifying question. The final payload arrives as a "done" event.
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
      try {
    const ROUTER_SYSTEM = `You are a router.
Classify the user's latest message into EXACTLY ONE of the following four states based on what the AI needs to read to answer it:

1. "EDIT" — The user wants the property configuration changed (add/edit/delete fields, questions, branches, variables, links, or AI instructions), including follow-up tweaks and confirmations of an offered edit. (e.g. "Reject smokers", "Actually make it 2.5x rent", "Also ask when they want to move in", "Yes, go ahead")
2. "PROPERTY" — The user is asking a question about their specific property flow, auditing it for gaps, or checking if a rule exists. (e.g. "Find gaps in my flow", "How is the income question worded?", "Do I ask about pets?")
3. "DOCS" — The user is asking how the software platform itself works, pricing, or how to use a feature. (e.g. "How do I share a link?", "What models do you support?")
4. "OTHER" — Pure pleasantries, simple conversational acknowledgments, or simple declarative memory updates. (e.g. "Hi", "Make a note that I don't allow smoking")

Reply with EXACTLY one token: EDIT, PROPERTY, DOCS, or OTHER.`;

    // Classify only the latest message (with the agent's previous reply as context).
    // Given the whole history, the router continued the conversation instead of
    // classifying, so every later turn fell through to the cheapest route.
    const textOf = (m?: Message) =>
      !m ? "" : typeof m.content === "string" ? m.content
        : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
    const lastUser = [...incoming].reverse().find((m) => m.role === "user" && typeof m.content === "string");
    const priorReply = [...incoming].reverse().find((m) => m.role === "assistant" && textOf(m).trim());
    const routerRes = await callClaude(key, {
      model: HAIKU_MODEL,
      system: ROUTER_SYSTEM,
      messages: [{
        role: "user",
        content: `${priorReply ? `Assistant's previous message (context only):\n${textOf(priorReply).slice(0, 1500)}\n\n` : ""}Latest landlord message to classify:\n${textOf(lastUser)}`,
      }],
      max_tokens: 10,
      thinking: { type: "disabled" },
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
      mainModel = AGENT_MODEL;
    } else if (route.includes("PROPERTY")) {
      mainModel = AGENT_MODEL;
    } else {
      mainModel = HAIKU_MODEL; // DOCS and OTHER use Haiku
    }
    
    log(`router decided: ${route} -> mainModel: ${mainModel}`);

    debug.route = route;
    debug.classification = route.includes("EDIT") ? "EDIT" : route.includes("PROPERTY") ? "PROPERTY" : route.includes("DOCS") ? "DOCS" : "OTHER";
    debug.model = mainModel;
    debug.modelReason =
      debug.classification === "EDIT" || debug.classification === "PROPERTY" ? `${debug.classification} → AGENT_MODEL`
      : `${debug.classification} → Haiku`;

    for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
      const resp = await callClaude(key, {
        model: mainModel,
        system: buildSystemBlocks(property, route),
        messages: workingMessages,
        tools: [PROPOSE_TOOL, LOOKUP_DOCS_TOOL, UPDATE_MEMORY_TOOL],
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

      const dbgIter: DebugIteration = {
        iter,
        stopReason: resp.stop_reason ?? null,
        text: extractText(resp),
        toolCalls: toolUses.map((u) => ({ name: u.name, input: u.input })),
        toolResults: [],
      };
      debug.iterations.push(dbgIter);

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
            send({ type: "phase", phase: "generating" });
            const generated = await generatePropertyProposal(key, {
              description: prompt,
              existingFields: property.fields.filter((f) => !f.archived).map((f) => ({ id: f.id, label: f.label, value_kind: f.value_kind, options: f.options })),
              existingQuestions: property.questions,
              variables: property.variables,
              links: property.links,
              aiInstructions: property.aiInstructions,
              onUsage: (usage, usedModel) => {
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
            // The increment was generated against the current (draft-applied)
            // baseline. Fold it into the running cumulative so the returned proposal
            // stays relative to the saved property and no earlier change is lost —
            // including a prior propose call within this same turn. Then advance the
            // in-memory baseline so any further propose call this turn builds on it.
            proposal = accumulated ? mergeProposals(accumulated, generated) : generated;
            accumulated = resultToProposalInput(proposal);
            Object.assign(property, applyProposalToProperty(property, resultToProposalInput(generated)));
            debug.generations.push({
              prompt,
              result: {
                newFields: generated.newFields.length,
                questions: generated.questions.length,
                deletedQuestions: generated.deletedQuestionIds.length,
                variablesChanged: !!generated.variables,
              },
            });
            const summary = [
              // The schema in the agent's instructions now includes this draft; without saying so the
              // agent reads its own new question as pre-existing and calls the draft a mistake.
              `Proposal drafted for the landlord to review (NOT applied yet). The property schema in your instructions now includes this draft, so the items below appear there because you just drafted them:`,
              generated.newFields.length ? `- ${generated.newFields.length} new field(s): ${generated.newFields.map((f) => f.id).join(", ")}` : "",
              generated.questions.length ? `- question(s) added or updated: ${generated.questions.map((q) => `"${q.text}"`).join("; ")}` : "",
              generated.deletedQuestionIds.length ? `- ${generated.deletedQuestionIds.length} question(s) to delete` : "",
              generated.variables ? `- variables updated` : "",
              generated.links ? `- links updated` : "",
              generated.aiInstructions ? `- AI instructions updated` : "",
              `Briefly tell the landlord what the draft does and that they can review and apply it in the proposal panel.`,
            ].filter(Boolean).join("\n");
            toolResults.push({ type: "tool_result", tool_use_id: use.id, content: summary });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            log(`propose_property_changes failed: ${msg}`);
            if (landlordId) {
              void logSystemError({
                userId: landlordId,
                propertyId,
                source: "generate_property",
                errorMessage: msg,
              });
            }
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

      // Record this iteration's tool results for the Debug tab (docs blobs truncated).
      const nameByUseId = new Map(toolUses.map((u) => [u.id, u.name]));
      for (const tr of toolResults) {
        dbgIter.toolResults.push({
          name: nameByUseId.get(tr.tool_use_id) ?? "unknown",
          isError: !!tr.is_error,
          preview: previewText(typeof tr.content === "string" ? tr.content : JSON.stringify(tr.content)),
        });
      }

      const userMsg: Message = { role: "user", content: toolResults };
      workingMessages.push(userMsg);
      newMessages.push(userMsg);
    }

        // Strip docs from the messages we return to the client too — saves bandwidth
        // and prevents the client from storing/re-sending the full blob next turn.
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

        send({
          type: "done",
          reply,
          newMessages,
          proposal,
          agentMemory: memoryUpdated ? property.agentMemory : undefined,
          usages,
          debug: { ...debug, usages, durationMs: Date.now() - debug.startedAt },
        });
      } catch (err) {
        const status = err instanceof ClaudeApiError ? err.status : 500;
        const message = err instanceof Error ? err.message : "Unknown error";
        // Surface whatever debug trace we gathered before the failure.
        send({ type: "error", error: message, status, debug: { ...debug, usages, durationMs: Date.now() - debug.startedAt } });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });
}
