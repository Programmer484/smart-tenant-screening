import { NextResponse } from "next/server";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { PropertyLinks, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions, DEFAULT_LINKS } from "@/lib/property";
import { createServiceClient } from "@/lib/supabase/service";
import { isValidExtraction, walkTree, buildSystemPrompt } from "@/lib/chat-engine";
import { callClaude, ClaudeApiError, MODEL, SONNET_MODEL } from "@/lib/anthropic";
import { recordAnthropicUsage, resolveLandlordForProperty } from "@/lib/usage-recorder";

type IncomingMessage = { role: "user" | "assistant"; content: string };
type Extraction = { fieldId: string; value: string };

// ─── Tool definitions ────────────────────────────────────────────────────────

const EXTRACT_TOOL = {
  name: "extract_fields",
  description:
    "Extract screening field values from the applicant's message. Only extract into known field IDs.",
  input_schema: {
    type: "object" as const,
    properties: {
      extracted: {
        type: "array",
        description:
          "Field values found in the applicant's message. Empty array if none.",
        items: {
          type: "object",
          properties: {
            fieldId: { type: "string" },
            value: { type: "string" },
          },
          required: ["fieldId", "value"],
        },
      },
      message_relevant: {
        type: "boolean",
        description:
          "true if the applicant's latest message is related to this rental application or property. false if the latest message is off-topic, irrelevant chit-chat, or has nothing to do with renting or this application. When in doubt, lean false.",
      },
    },
    required: ["extracted", "message_relevant"],
  },
};

const RESPOND_TOOL = {
  name: "screen_response",
  description:
    "Write a conversational reply to the applicant based on the current screening state.",
  input_schema: {
    type: "object" as const,
    properties: {
      reply: {
        type: "string",
        description: "Your conversational message to the applicant.",
      },
      end_conversation: {
        type: "boolean",
        description:
          "true ONLY if the applicant is explicitly hostile, refuses to answer after multiple attempts, or spamming. NEVER set this to true simply because you finished collecting all questions. If the interview is complete, set this to false.",
      },
    },
    required: ["reply", "end_conversation"],
  },
};



// ─── POST handler ─────────────────────────────────────────────────────────────

export async function POST(req: Request) {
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

  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  }
  const rec = body as Record<string, unknown>;

  const answers     = rec.answers && typeof rec.answers === "object" ? (rec.answers as Record<string, string>) : {};
  const messages    = Array.isArray(rec.messages)  ? (rec.messages as IncomingMessage[]) : [];
  const sessionId   = typeof rec.sessionId === "string" ? rec.sessionId : null;
  const propertyId  = typeof rec.propertyId === "string" ? rec.propertyId : null;

  if (!propertyId) {
    return NextResponse.json({ error: "Missing propertyId" }, { status: 400 });
  }

  // Fetch the actual property configuration from the database securely.
  const db = createServiceClient();
  const { data: prop, error: propErr } = await db
    .from("properties")
    .select("title, description, fields, questions, links, variables, ai_instructions, status, published_state")
    .eq("id", propertyId)
    .single();

  if (propErr || !prop) {
    return NextResponse.json({ error: "Property not found" }, { status: 404 });
  }

  // If the property isn't published (or being previewed by the owner), we block.
  // Actually, wait, preview chats also hit this. But preview chats aren't real sessions.
  // For safety, we will just use the published_state if it exists, otherwise the draft state.
  // We don't block drafts here because landlords use this route to test their properties in the dashboard.
  const sourceData = prop.published_state ? { ...prop, ...prop.published_state } : prop;

  const title       = sourceData.title;
  const description = sourceData.description;
  const fields      = (sourceData.fields as LandlordField[]) ?? [];
  const questions   = ((sourceData.questions as Question[]) ?? []).map((q) => ({ ...q, branches: q.branches ?? [] }));
  const links: PropertyLinks = { ...DEFAULT_LINKS, ...(sourceData.links as Partial<PropertyLinks>) };
  const ai          = resolveAiInstructions(sourceData.ai_instructions);
  const variables   = (sourceData.variables as PropertyVariable[]) ?? [];

  // ── Load server-authoritative session state ──

  let offTopicCount           = 0;
  let qualifiedFollowUpCount  = 0;
  let isQualified             = false;
  let completedQIds           = new Set<string>();

  if (sessionId) {
    const db = createServiceClient();
    const { data: ses } = await db
      .from("sessions")
      .select("status, off_topic_count, qualified_follow_up_count, answered_question_ids")
      .eq("id", sessionId)
      .maybeSingle();
    if (ses) {
      offTopicCount          = ses.off_topic_count ?? 0;
      qualifiedFollowUpCount = ses.qualified_follow_up_count ?? 0;
      isQualified            = ses.status === "qualified";
      completedQIds          = new Set<string>(Array.isArray(ses.answered_question_ids) ? ses.answered_question_ids : []);
    }
  }

  if (messages.length === 0) {
    return NextResponse.json({ error: "No messages provided" }, { status: 400 });
  }

  // Landlord attribution for usage tracking. propertyId is the only path to user_id.
  const landlordId = propertyId ? await resolveLandlordForProperty(propertyId) : null;

  const skipExtraction = rec.skipExtraction === true;

  // ── PHASE 1: Extract fields ──

  const extractSystem = buildSystemPrompt(title, description, fields, questions, answers, ai, variables);

  let rawExtracted: { fieldId: string; value: string }[] = [];
  let messageRelevant = true;

  if (!skipExtraction) {
    let extractData;
    try {
      extractData = await callClaude(key, {
        system: extractSystem + "\n\nYour only job right now is to extract field values from the applicant's LATEST message into the FIELD SCHEMA. Only use field IDs from the schema. If a value was implied earlier but not yet extracted, extract it now. Set message_relevant based on whether the latest user message (not earlier ones) is related to this rental application. Do not write a reply.",
        messages,
        tools: [EXTRACT_TOOL],
        tool_choice: { type: "tool", name: "extract_fields" },
      });
    } catch (err) {
      if (err instanceof ClaudeApiError) {
        return NextResponse.json({ error: err.message }, { status: err.status });
      }
      throw err;
    }

    if (landlordId && extractData.usage) {
      void recordAnthropicUsage({
        userId: landlordId,
        propertyId,
        source: "tenant_chat",
        model: ai.tenantChatModel === "high" ? MODEL : SONNET_MODEL,
        usage: extractData.usage,
        metadata: { phase: "extract", sessionId },
      });
    }

    const extractBlock = extractData.content?.find((b) => b.type === "tool_use");
    const extractInput = (extractBlock && extractBlock.type === "tool_use" ? extractBlock.input : undefined) as { extracted?: Extraction[]; message_relevant?: boolean } | undefined;

    rawExtracted    = Array.isArray(extractInput?.extracted) ? extractInput.extracted : [];
    messageRelevant = extractInput?.message_relevant !== false;
  }

  // ── Validate extractions ──

  const extracted: Extraction[] = [];
  for (const ex of rawExtracted) {
    const field = fields.find((f) => f.id === ex.fieldId);
    if (!field) { console.warn(`[chat] Dropped unknown field: ${ex.fieldId}`); continue; }
    if (!isValidExtraction(ex.value, field.value_kind, field.options)) {
      console.warn(`[chat] Dropped invalid extraction: ${ex.fieldId}="${ex.value}" (expected ${field.value_kind})`);
      continue;
    }
    if (field.value_kind === "date") {
      const parsed = Date.parse(ex.value);
      if (!isNaN(parsed)) {
        const date = new Date(parsed);
        const isISO = ex.value.includes("T") || ex.value.includes("Z");
        if (!isISO) {
          const yyyy = date.getFullYear();
          const mm = String(date.getMonth() + 1).padStart(2, "0");
          const dd = String(date.getDate()).padStart(2, "0");
          ex.value = `${yyyy}-${mm}-${dd}`;
        } else {
          const yyyy = date.getUTCFullYear();
          const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
          const dd = String(date.getUTCDate()).padStart(2, "0");
          ex.value = `${yyyy}-${mm}-${dd}`;
        }
      }
    }
    extracted.push(ex);
  }

  // ── Merge answers and walk question tree ──

  // Determine which question was being asked before extraction (needed for recapture tracking).
  const { nextQuestion: questionBeforeExtraction } = walkTree(questions, fields, answers, variables, completedQIds);

  const mergedAnswers = { ...answers };
  for (const { fieldId, value } of extracted) {
    mergedAnswers[fieldId] = value;
  }

  // If the current question is a recapture question and all its fields are now filled,
  // mark it as completed so walkTree advances past it on the next call.
  if (
    questionBeforeExtraction?.recapture &&
    !completedQIds.has(questionBeforeExtraction.id) &&
    questionBeforeExtraction.fieldIds.every((fid) => mergedAnswers[fid] !== undefined)
  ) {
    completedQIds = new Set(completedQIds);
    completedQIds.add(questionBeforeExtraction.id);
  }

  const { nextQuestion, branchOutcome, triggerBranch } = walkTree(questions, fields, mergedAnswers, variables, completedQIds);
  const interviewDone = !nextQuestion && branchOutcome === null;

  // ── Update counters ──

  if (!messageRelevant) {
    offTopicCount += 1;
  }

  if (isQualified) {
    qualifiedFollowUpCount += 1;
  }

  // ── Determine session status ──

  type SessionStatus = "in_progress" | "rejected" | "qualified" | "completed";
  let sessionStatus: SessionStatus = "in_progress";
  let responseContext = "";

  if (ai.offTopicLimit > 0 && offTopicCount >= ai.offTopicLimit) {
    sessionStatus = "rejected";
    responseContext = `\n\nIMPORTANT — OFF-TOPIC REJECTION:\nThe applicant has sent ${offTopicCount} consecutive off-topic messages (limit: ${ai.offTopicLimit}). Close the conversation and state the reason.`;
  } else if (branchOutcome === "reject") {
    sessionStatus = "rejected";
    const msg = triggerBranch?.customMessage || ai.rejectionPrompt;
    responseContext = `\n\nIMPORTANT — REJECTION (BRANCH RULE):\n${msg}`;
  } else if (isQualified || interviewDone) {
    const limit = ai.qualifiedFollowUps;

    if (
      (limit === 0 && isQualified) ||
      (limit > 0 && qualifiedFollowUpCount >= limit) ||
      (!messageRelevant && isQualified)
    ) {
      sessionStatus = "completed";
    } else {
      sessionStatus = "qualified";
    }

    const linkLines: string[] = [];
    if (links.videoUrl)  linkLines.push(`- Video tour: ${links.videoUrl}`);
    if (links.bookingUrl) linkLines.push(`- Book a viewing: ${links.bookingUrl}`);

    if (linkLines.length > 0) {
      responseContext = `\n\nIMPORTANT — QUALIFIED:\nThe applicant meets all requirements. Share these links explicitly in your response:\n${linkLines.join("\n")}\nInclude the full URLs.`;
      if (sessionStatus === "completed") responseContext += `\nThis is the final message.`;
    } else if (sessionStatus === "completed") {
      responseContext = `\n\nIMPORTANT — QUALIFIED (FINAL MESSAGE):\nThe applicant meets all requirements. This is the final message.`;
    } else {
      responseContext = `\n\nNOTE: The applicant is qualified and meets all requirements.`;
    }

    if (sessionStatus === "qualified" && limit > 0) {
      responseContext += `\nThey have ${limit - qualifiedFollowUpCount} follow-up questions remaining. Please mention this casually to them.`;
    }
  } else if (!messageRelevant && offTopicCount > 0) {
    responseContext = `\n\nNOTE: Off-topic message (${offTopicCount}/${ai.offTopicLimit || "∞"}). Redirect to screening questions.`;
  }

  // ── PHASE 2: Generate response ──

  const respondSystem = buildSystemPrompt(title, description, fields, questions, mergedAnswers, ai, variables, branchOutcome) + responseContext;

  let respondData;
  try {
    respondData = await callClaude(key, {
      system: respondSystem,
      messages,
      tools: [RESPOND_TOOL],
      tool_choice: { type: "tool", name: "screen_response" },
    });
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  if (landlordId && respondData.usage) {
    void recordAnthropicUsage({
      userId: landlordId,
      propertyId,
      source: "tenant_chat",
      model: ai.tenantChatModel === "high" ? MODEL : SONNET_MODEL,
      usage: respondData.usage,
      metadata: { phase: "respond", sessionId },
    });
  }

  const respondBlock = respondData.content?.find((b) => b.type === "tool_use");
  const respondInput = (respondBlock && respondBlock.type === "tool_use" ? respondBlock.input : undefined) as { reply?: string; end_conversation?: boolean } | undefined;

  const reply           = respondInput?.reply ?? "I'm sorry, something went wrong. Could you try again?";
  const endConversation = respondInput?.end_conversation === true;

  if (endConversation && sessionStatus === "in_progress") {
    sessionStatus = "rejected";
  }

  // ── Persist to Supabase ──

  const dbStatus =
    sessionStatus === "rejected"                                    ? "rejected" :
    sessionStatus === "qualified" || sessionStatus === "completed"  ? "qualified" :
    "in_progress";

  if (sessionId) {
    try {
      const db = createServiceClient();
      const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");

      await db.from("sessions").upsert(
        {
          id: sessionId,
          listing_title: title,
          status: dbStatus,
          answers: mergedAnswers,
          message_count: messages.length + 1,
          property_id: propertyId,
          off_topic_count: offTopicCount,
          qualified_follow_up_count: qualifiedFollowUpCount,
          answered_question_ids: [...completedQIds],
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      );

      const toInsert = [];
      if (lastUserMsg) {
        toInsert.push({ session_id: sessionId, role: "user", content: lastUserMsg.content });
      }
      toInsert.push({
        session_id: sessionId,
        role: "assistant",
        content: reply,
        extracted: extracted.length ? extracted : null,
      });
      await db.from("messages").insert(toInsert);
    } catch (err) {
      console.error("[chat] Supabase write failed:", err);
    }
  }

  return NextResponse.json({
    reply,
    extracted,
    sessionStatus,
    pendingFields: nextQuestion ? nextQuestion.fieldIds.filter((fid) => mergedAnswers[fid] === undefined).map((fid) => fields.find((f) => f.id === fid)).filter(Boolean) : [],
    pendingQuestionText: nextQuestion ? nextQuestion.text : null,
    debugInfo: {
      sessionStatus,
      offTopicCount,
      branchOutcome,
    },
  });
}
