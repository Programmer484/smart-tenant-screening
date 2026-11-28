/**
 * Live smoke test: callClaudeStream + eager_input_streaming + createReplyExtractor,
 * plus a prompt-cache check across two sequential calls with the same stable system.
 * Run: CLAUDE_API_KEY=... npx tsx scripts/smoke-live-stream.ts
 */
import { callClaudeStream, cacheableSystem, TENANT_CHAT_EFFORT, TENANT_CHAT_MODEL } from "../lib/anthropic";
import { createReplyExtractor } from "../lib/stream-reply";
import { buildStableSystemPrompt } from "../lib/chat-engine";
import { resolveAiInstructions } from "../lib/property";
import type { LandlordField } from "../lib/landlord-field";
import type { Question } from "../lib/question";

const key = process.env.CLAUDE_API_KEY;
if (!key) { console.error("CLAUDE_API_KEY not set"); process.exit(1); }

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) console.log(`  ok  - ${name}`);
  else { failures++; console.error(`  FAIL - ${name}`, detail ?? ""); }
}

const RESPOND_TOOL = {
  name: "screen_response",
  description: "Write a conversational reply to the applicant. Emit the reply field first.",
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      reply: { type: "string", description: "Your conversational message to the applicant." },
      end_conversation: { type: "boolean" },
    },
    required: ["reply", "end_conversation"],
  },
} as const;

// A schema big enough that the stable system prefix clears Sonnet's 2048-token
// cache minimum.
const fields: LandlordField[] = Array.from({ length: 30 }, (_, i) => ({
  id: `detail_${i}`,
  label: `Applicant detail number ${i} covering household composition, employment history, and rental background information`,
  value_kind: (["text", "number", "boolean", "date"] as const)[i % 4],
}));
const questions: Question[] = fields.map((f, i) => ({
  id: `q_${i}`,
  text: `Could you tell me about ${f.label.toLowerCase()}? Please be as specific as possible so we can process your application quickly.`,
  fieldIds: [f.id],
  sort_order: i,
  recapture: false,
  branches: [],
}));

async function oneTurn(label: string) {
  const system = buildStableSystemPrompt(
    "Maple Court Apartments",
    "A quiet two-bedroom near the park.",
    fields, questions,
    resolveAiInstructions(null),
    [],
    undefined,
    "respond",
  );
  const extractor = createReplyExtractor();
  let deltas = 0;
  let streamed = "";
  const resp = await callClaudeStream(key!, {
    model: TENANT_CHAT_MODEL,
    effort: TENANT_CHAT_EFFORT,
    system: cacheableSystem(typeof system === "string" ? system : (system as unknown as string)),
    messages: [{
      role: "user",
      content: [{
        type: "text",
        text: "(start of conversation — greet briefly and ask the first screening question.)\n\n<screening_state>\nNEXT QUESTION: ask q_0.\n</screening_state>",
        cache_control: { type: "ephemeral" },
      }],
    }],
    tools: [RESPOND_TOOL as never],
    requiredTool: "screen_response",
  }, {
    onInputJsonDelta: (pj: string) => { deltas++; streamed += extractor.push(pj); },
  });

  const toolUse = resp.content?.find((b) => b.type === "tool_use") as { input?: { reply?: string } } | undefined;
  const finalReply = toolUse?.input?.reply ?? "";
  const u = resp.usage as Record<string, number> | undefined;
  console.log(`  [${label}] deltas=${deltas} streamedChars=${streamed.length} cache_read=${u?.cache_read_input_tokens ?? 0} cache_write=${u?.cache_creation_input_tokens ?? 0}`);
  check(`${label}: received multiple input_json deltas`, deltas > 1, deltas);
  check(`${label}: extractor streamed a non-empty reply`, streamed.length > 0);
  check(`${label}: streamed text is a prefix of final reply`, finalReply.startsWith(streamed.slice(0, 40)), { streamed: streamed.slice(0, 60), finalReply: finalReply.slice(0, 60) });
  check(`${label}: final reply non-empty`, finalReply.length > 0);
  return u;
}

async function main() {
  console.log("[1] streaming turn (cold cache)");
  const u1 = await oneTurn("cold");
  console.log("[2] identical-prefix turn (expect cache read)");
  const u2 = await oneTurn("warm");
  check("second call read from cache", (u2?.cache_read_input_tokens ?? 0) > 0, u2);
  check("first call wrote cache", (u1?.cache_creation_input_tokens ?? 0) > 0, u1);
  console.log(failures === 0 ? "\nALL LIVE STREAM CHECKS PASSED" : `\n${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("UNCAUGHT:", e); process.exit(1); });
