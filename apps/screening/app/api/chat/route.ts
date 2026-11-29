import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { PropertyLinks, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions, DEFAULT_LINKS } from "@/lib/property";
import { createServiceClient } from "@/lib/supabase/service";
import { createClient } from "@/lib/supabase/server";
import {
  isValidExtraction,
  normalizeExtraction,
  walkTree,
  buildStableSystemPrompt,
  buildTurnContext,
  buildExtractTurnContext,
  interpolateVars,
  type InvalidExtractionNote,
} from "@/lib/chat-engine";
import type { FieldValueKind } from "@/lib/landlord-field";
import {
  callClaude,
  callClaudeStream,
  ClaudeApiError,
  cacheableSystem,
  extractText,
  HAIKU_MODEL,
  TENANT_CHAT_MODEL,
  TENANT_CHAT_EFFORT,
  EXTRACT_EFFORT,
  type AnthropicMessage,
  type AnthropicResponse,
} from "@/lib/anthropic";
import { createReplyExtractor } from "@/lib/stream-reply";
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

/**
 * Append a per-turn context block to the LAST user message, converting its
 * content to text blocks: original text first, then the <screening_state> block.
 * A cache_control breakpoint is placed on that trailing block — the standard
 * multi-turn incremental caching pattern (system prefix is the other breakpoint).
 */
function withTurnContext(messages: IncomingMessage[], turnContext: string): AnthropicMessage[] {
  const out: AnthropicMessage[] = messages.map((m) => ({ role: m.role, content: m.content }));
  const last = out[out.length - 1];
  if (last) {
    const original = typeof last.content === "string" ? last.content : "";
    last.content = [
      { type: "text", text: original },
      { type: "text", text: turnContext, cache_control: { type: "ephemeral" } },
    ];
  }
  return out;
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
    "Write a conversational reply to the applicant based on the current screening state. Emit the `reply` field FIRST, before `end_conversation`.",
  // Fine-grained tool streaming: the `reply` text arrives incrementally as
  // `input_json_delta` events so the tenant sees it render live. This is a
  // sibling field on the tool object (no beta header). It is inert on the
  // non-streaming path, so the tools prefix stays byte-identical across both
  // paths and prompt caching is unaffected.
  eager_input_streaming: true,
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
  let isOwner = false;
  if (!isPublished) {
    const supa = await createClient();
    const { data: { user } } = await supa.auth.getUser();
    if (!user || user.id !== prop.user_id) {
      return NextResponse.json({ error: "Property not available" }, { status: 403 });
    }
    isOwner = true;
  } else if (rec.preview === true && !sessionId) {
    const supa = await createClient();
    const { data: { user } } = await supa.auth.getUser();
    isOwner = !!user && user.id === prop.user_id;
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

  // Applicants chat with the published snapshot. The owner previewing from the
  // Test Lab (no session) gets the saved draft they are editing, so the chat and
  // the Test Lab's tree agree after an edit.
  const ownerPreview = isOwner && !sessionId;
  const sourceData = prop.published_state && !ownerPreview ? { ...prop, ...prop.published_state } : prop;

  const title       = sourceData.title;
  const description = sourceData.description;
  const fields      = (sourceData.fields as LandlordField[]) ?? [];
  const questions   = ((sourceData.questions as Question[]) ?? []).map((q) => ({ ...q, branches: q.branches ?? [] }));
  const links: PropertyLinks = { ...DEFAULT_LINKS, ...(sourceData.links as Partial<PropertyLinks>) };
  const ai          = resolveAiInstructions(sourceData.ai_instructions);
  const variables   = (sourceData.variables as PropertyVariable[]) ?? [];

  return respondToTenant(key, { title, description, fields, questions, links, ai, variables }, rec, { sessionId, propertyId, bindSessionCookie });
}

export type TenantChatConfig = {
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  links: PropertyLinks;
  ai: ReturnType<typeof resolveAiInstructions>;
  variables: PropertyVariable[];
};

/**
 * One tenant chat turn against a resolved property config. POST checks access and
 * resolves the config (published snapshot, or the owner's draft in preview);
 * exported so evals can run a fixed flow without the database.
 */
export async function respondToTenant(
  key: string,
  { title, description, fields, questions, links, ai, variables }: TenantChatConfig,
  rec: Record<string, unknown>,
  { sessionId, propertyId, bindSessionCookie }: { sessionId: string | null; propertyId: string | null; bindSessionCookie: boolean },
): Promise<Response> {
  const answers    = rec.answers && typeof rec.answers === "object" ? (rec.answers as Record<string, string>) : {};
  const messages   = Array.isArray(rec.messages) ? (rec.messages as IncomingMessage[]) : [];
  const wantStream = rec.stream === true;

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
  } else if (rec.state && typeof rec.state === "object") {
    // In-memory chats (Test Lab, evals) have no session row, so they carry the
    // counters themselves; without this the off-topic limit, qualified follow-ups
    // and recapture never advance past one message. Nothing is persisted.
    const st = rec.state as Record<string, unknown>;
    offTopicCount          = Math.max(0, Number(st.offTopicCount) || 0);
    qualifiedFollowUpCount = Math.max(0, Number(st.qualifiedFollowUpCount) || 0);
    isQualified            = st.isQualified === true;
    completedQIds          = new Set<string>(Array.isArray(st.completedQIds) ? st.completedQIds.filter((x): x is string => typeof x === "string") : []);
  }

  if (messages.length === 0) {
    return NextResponse.json({ error: "No messages provided" }, { status: 400 });
  }

  // Landlord attribution for usage tracking. propertyId is the only path to user_id.
  const landlordId = propertyId ? await resolveLandlordForProperty(propertyId) : null;

  const skipExtraction = rec.skipExtraction === true;

  // ── PHASE 1: Extract fields ──
  // Stable system (schema + extraction rules) is byte-identical across turns so
  // its prefix caches; the per-turn capture state rides in a trailing block on
  // the last user message.

  const extractStableSystem = buildStableSystemPrompt(title, description, fields, questions, ai, variables, links, "extract");

  let rawExtracted: { fieldId: string; value: string }[] = [];
  let messageRelevant = true;

  if (!skipExtraction) {
    let extractData;
    try {
      extractData = await callClaude(key, {
        model: HAIKU_MODEL,
        system: cacheableSystem(extractStableSystem),
        messages: withTurnContext(messages, buildExtractTurnContext(fields, answers)),
        tools: [EXTRACT_TOOL],
        requiredTool: "extract_fields",
        effort: EXTRACT_EFFORT,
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
  const invalidExtractions: (InvalidExtractionNote & { fieldId: string })[] = [];
  for (const ex of rawExtracted) {
    const field = fields.find((f) => f.id === ex.fieldId);
    if (!field) { console.warn(`[chat] Dropped unknown field: ${ex.fieldId}`); continue; }
    const attempted = ex.value;
    const normalized = normalizeExtraction(ex.value, field.value_kind, field.options);
    if (!isValidExtraction(normalized, field.value_kind, field.options)) {
      console.warn(`[chat] Invalid extraction: ${ex.fieldId}="${attempted}" (expected ${field.value_kind})`);
      invalidExtractions.push({
        fieldId: field.id,
        label: field.label || field.id,
        attempted,
        kind: field.value_kind as FieldValueKind,
      });
      continue;
    }
    ex.value = normalized;
    // A bare YYYY-MM-DD is already canonical. Date.parse reads it as UTC midnight,
    // so the local getters below would shift it a day back west of UTC.
    if (field.value_kind === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(ex.value)) {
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
  // Not on a skipExtraction (greeting) turn: the applicant hasn't replied, so this turn
  // is the one ASKING it — its fields may already be filled from the earlier question.
  if (
    !skipExtraction &&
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
    // The custom message is the reason, not an instruction; keep the landlord's prompt alongside it.
    const reason = triggerBranch?.customMessage ? `\nReason: ${interpolateVars(triggerBranch.customMessage, variables)}` : "";
    responseContext = `\n\nIMPORTANT — REJECTION (BRANCH RULE):\n${ai.rejectionPrompt}${reason}`;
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
  // Stable persona/style system caches across turns; per-turn progress, the
  // next-action instruction, responseContext and any invalid-extraction
  // clarification ride in a <screening_state> block on the last user message.

  const respondStableSystem = buildStableSystemPrompt(title, description, fields, questions, ai, variables, links, "respond");
  // The question the applicant was answering is still open and some of its fields
  // got nothing (invalid values already get their own clarification note).
  const unrecorded = !skipExtraction && messageRelevant && questionBeforeExtraction && nextQuestion?.id === questionBeforeExtraction.id
    ? questionBeforeExtraction.fieldIds
        .filter((fid) => mergedAnswers[fid] === undefined && !invalidExtractions.some((iv) => iv.fieldId === fid))
        .map((fid) => fields.find((f) => f.id === fid)?.label || fid)
    : [];
  const respondTurnContext = buildTurnContext(fields, questions, mergedAnswers, variables, {
    overrideBranchOutcome: sessionStatus === "rejected" ? "reject" : branchOutcome,
    responseContext,
    invalidExtractions,
    unrecorded,
  });

  // The respond model runs Sonnet by default and Opus only when the landlord
  // opted into "high". Passing it explicitly makes the runtime model agree with
  // what recordAnthropicUsage attributes below (previously the call omitted the
  // model and silently ran the default Opus regardless of the setting).
  const respondModel = TENANT_CHAT_MODEL;
  const respondCallOpts = {
    model: respondModel,
    system: cacheableSystem(respondStableSystem),
    messages: withTurnContext(messages, respondTurnContext),
    tools: [RESPOND_TOOL],
    requiredTool: "screen_response",
    effort: TENANT_CHAT_EFFORT,
  };

  // Shared post-respond processing: usage recording, end_conversation handling,
  // Supabase persistence, and building the exact JSON payload both the streaming
  // and non-streaming paths return. Runs identically in both.
  async function finalizeRespond(respondData: AnthropicResponse) {
    if (landlordId && respondData.usage) {
      void recordAnthropicUsage({
        userId: landlordId,
        propertyId: propertyId!,
        source: "tenant_chat",
        model: respondModel,
        usage: respondData.usage,
        metadata: { phase: "respond", sessionId },
      });
    }

    const respondBlock = respondData.content?.find((b) => b.type === "tool_use");
    const respondInput = (respondBlock && respondBlock.type === "tool_use" ? respondBlock.input : undefined) as { reply?: string; end_conversation?: boolean } | undefined;

    // Without a forced tool_choice the model can occasionally answer in plain text.
    const reply           = respondInput?.reply ?? (extractText(respondData) || "I'm sorry, something went wrong. Could you try again?");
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

    return {
      reply,
      extracted,
      invalidExtractions,
      sessionStatus,
      pendingFields: nextQuestion ? nextQuestion.fieldIds.filter((fid) => mergedAnswers[fid] === undefined).map((fid) => fields.find((f) => f.id === fid)).filter(Boolean) : [],
      pendingQuestionText: nextQuestion ? nextQuestion.text : null,
      debugInfo: {
        sessionStatus,
        offTopicCount,
        branchOutcome,
      },
      /** Counters for in-memory chats to send back as `state` next turn. */
      state: {
        offTopicCount,
        qualifiedFollowUpCount,
        isQualified: sessionStatus === "qualified" || sessionStatus === "completed",
        completedQIds: [...completedQIds],
      },
    };
  }

  // Bind a newly-created session to this client via the per-property cookie,
  // matching the client-side cookie the rest of the app sets (7d, Path=/, Lax).
  const cookieValue =
    bindSessionCookie && sessionId && propertyId
      ? `${cookieName(propertyId)}=${sessionId}; Max-Age=${7 * 24 * 60 * 60}; Path=/; SameSite=Lax`
      : null;

  // ── Streaming path (NDJSON): stream the reply text as it's generated, then a
  // single terminal "done" line carrying the same payload the JSON path returns.
  if (wantStream) {
    const encoder = new TextEncoder();
    const extractor = createReplyExtractor();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        try {
          const respondData = await callClaudeStream(key, respondCallOpts, {
            onInputJsonDelta: (fragment) => {
              const text = extractor.push(fragment);
              if (text) emit({ type: "delta", text });
            },
          });
          const payload = await finalizeRespond(respondData);
          emit({ type: "done", ...payload });
        } catch (err) {
          const error = err instanceof ClaudeApiError ? err.message : "Something went wrong. Please try again.";
          try {
            emit({ type: "error", error });
          } catch {
            // controller may already be closed
          }
        } finally {
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      },
    });

    const headers: Record<string, string> = { "Content-Type": "application/x-ndjson" };
    if (cookieValue) headers["Set-Cookie"] = cookieValue;
    return new Response(stream, { headers });
  }

  // ── Non-streaming path: byte-for-byte identical to the prior behavior. ──
  let respondData;
  try {
    respondData = await callClaude(key, respondCallOpts);
  } catch (err) {
    if (err instanceof ClaudeApiError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }

  const payload = await finalizeRespond(respondData);

  const res = NextResponse.json(payload);
  if (bindSessionCookie && sessionId && propertyId) {
    res.cookies.set(cookieName(propertyId), sessionId, {
      maxAge: 7 * 24 * 60 * 60,
      path: "/",
      sameSite: "lax",
    });
  }

  return res;
}
