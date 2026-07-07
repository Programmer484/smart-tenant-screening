import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { PropertyLinks, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions, DEFAULT_LINKS } from "@/lib/property";
import { createServiceClient } from "@/lib/supabase/service";
import { createClient } from "@/lib/supabase/server";
import { isValidExtraction, walkTree, buildSystemPrompt } from "@/lib/chat-engine";
import { callClaude, ClaudeApiError, MODEL, SONNET_MODEL, HAIKU_MODEL } from "@/lib/anthropic";
import { recordAnthropicUsage, resolveLandlordForProperty } from "@/lib/usage-recorder";
import { rateLimit } from "@/lib/rate-limit";

type IncomingMessage = { role: "user" | "assistant"; content: string };
type Extraction = { fieldId: string; value: string };

// ─── Abuse-protection limits ──────────────────────────────────────────────────
// This route makes paid Claude calls, so guard it before doing any model work.
const MAX_BODY_BYTES     = 512 * 1024; // reject oversized request bodies outright
const MAX_MESSAGES       = 60;         // a screening chat is short
const MAX_MESSAGE_CHARS  = 8000;       // a single applicant turn
const MAX_TOTAL_CHARS    = 60000;      // total conversation payload
// Fixed-window rate limits (see lib/rate-limit.ts for the single-instance caveat).
const IP_LIMIT           = 30;         // requests per window per IP
const SESSION_LIMIT      = 20;         // requests per window per session
const RATE_WINDOW_MS     = 60_000;

function cookieName(propertyId: string) {
  return `st_session_${propertyId}`;
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0]!.trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

function tooMany(retryAfter: number) {
  return NextResponse.json(
    { error: "Too many requests" },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}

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

  // ── Abuse protection (before any DB or Claude work) ──
  // Per-IP rate limit first; the per-session limit is applied once we've parsed
  // the body below. Single-instance limitation noted in lib/rate-limit.ts.
  const ipLimit = rateLimit(`chat:ip:${clientIp(req)}`, IP_LIMIT, RATE_WINDOW_MS);
  if (!ipLimit.ok) return tooMany(ipLimit.retryAfter);

  // Reject oversized bodies up front (cheap, before parsing/model work).
  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Request body too large" }, { status: 413 });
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

  // Per-session rate limit (per-IP already applied above).
  if (sessionId) {
    const sesLimit = rateLimit(`chat:session:${sessionId}`, SESSION_LIMIT, RATE_WINDOW_MS);
    if (!sesLimit.ok) return tooMany(sesLimit.retryAfter);
  }

  // Cap message count / length before invoking the model.
  if (messages.length > MAX_MESSAGES) {
    return NextResponse.json({ error: "Too many messages" }, { status: 413 });
  }
  let totalChars = 0;
  for (const m of messages) {
    const len = typeof m?.content === "string" ? m.content.length : 0;
    if (len > MAX_MESSAGE_CHARS) {
      return NextResponse.json({ error: "Message too long" }, { status: 413 });
    }
    totalChars += len;
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    return NextResponse.json({ error: "Conversation too long" }, { status: 413 });
  }

  // Fetch the actual property configuration from the database securely.
  const db = createServiceClient();
  const { data: prop, error: propErr } = await db
    .from("properties")
    .select("title, description, fields, questions, links, variables, ai_instructions, status, published_state, user_id")
    .eq("id", propertyId)
    .single();

  if (propErr || !prop) {
    return NextResponse.json({ error: "Property not found" }, { status: 404 });
  }

  // Only serve a property that is actually live (published). The one exception is
  // the authenticated owner exercising their own draft from the dashboard test lab;
  // published properties skip the auth round-trip entirely.
  const isPublished = prop.status === "published" && !!prop.published_state;
  if (!isPublished) {
    const supa = await createClient();
    const { data: { user } } = await supa.auth.getUser();
    if (!user || user.id !== prop.user_id) {
      return NextResponse.json({ error: "Property not available" }, { status: 403 });
    }
  }

  // ── Session ownership (takeover protection), mirrors /api/session DELETE ──
  // Only persisted sessions carry a sessionId; the in-memory test-lab/preview
  // path sends none and is already gated by the published/owner + rate-limit
  // checks above. The sessionId must match the caller's per-property cookie.
  let bindSessionCookie = false;
  if (sessionId) {
    const jar = await cookies();
    const cookieSid = jar.get(cookieName(propertyId))?.value ?? null;
    if (cookieSid) {
      if (cookieSid !== sessionId) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
    } else {
      // No cookie for this property: allow only if the session doesn't exist yet
      // (a genuinely new session this caller is creating). Reject attempts to post
      // into someone else's existing session without holding its cookie.
      const { data: existing } = await db
        .from("sessions").select("id").eq("id", sessionId).maybeSingle();
      if (existing) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 });
      }
      bindSessionCookie = true;
    }
  }

  // If the property isn't published (or being previewed by the owner), we fall back
  // to the draft config so landlords can test their properties from the dashboard.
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
        model: HAIKU_MODEL,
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
        model: HAIKU_MODEL,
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

  const res = NextResponse.json({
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

  // Bind a newly-created session to this client via the per-property cookie,
  // matching the client-side cookie the rest of the app sets (7d, Path=/, Lax).
  if (bindSessionCookie && sessionId) {
    res.cookies.set(cookieName(propertyId), sessionId, {
      maxAge: 7 * 24 * 60 * 60,
      path: "/",
      sameSite: "lax",
    });
  }

  return res;
}
