import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { respondToTenant } from "@/app/api/chat/route";
import { chatListing, chatScenarios, type ChatRun, type ChatScenario, type ChatStatus, type Extraction } from "@/lib/testing/chat-scenarios";

type TurnPayload = { reply: string; extracted: Extraction[]; invalidExtractions: { fieldId: string; attempted: string }[]; sessionStatus: ChatStatus; state: unknown };

/**
 * Plays one scenario through the real tenant chat logic, the way the chat page
 * does: a greeting turn (no extraction), then each scripted tenant message with
 * the answers and in-memory counters carried forward. Stops once the chat closes.
 */
export async function runChatScenario(key: string, scenario: ChatScenario): Promise<ChatRun> {
  const { aiInstructions: ai, ...listing } = chatListing;
  let answers = { ...scenario.answers };
  let state: unknown;
  type Message = { role: "user" | "assistant"; content: string };
  const call = async (messages: Message[], skipExtraction = false) => {
    const res = await respondToTenant(key, { ...listing, ai }, { answers, messages, state, skipExtraction },
      { sessionId: null, propertyId: null, bindSessionCookie: false });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `chat returned ${res.status}`);
    state = data.state;
    return data as TurnPayload;
  };
  // Same prompt the chat page sends for an unnamed applicant.
  const greeting = (await call([{ role: "user", content: `(new conversation — ${ai.greetingWithoutName || "very concisely introduce yourself and ask the next screening question"})` }], true)).reply;
  const history: Message[] = [{ role: "assistant", content: greeting }];
  const run: ChatRun = { greeting, turns: [], answers, status: "in_progress" };
  for (const tenant of scenario.say) {
    const messages: Message[] = [...history, { role: "user", content: tenant }];
    const r = await call(messages);
    answers = { ...answers, ...Object.fromEntries(r.extracted.map((e) => [e.fieldId, e.value])) };
    history.splice(0, history.length, ...messages, { role: "assistant", content: r.reply });
    run.turns.push({ tenant, reply: r.reply, extracted: r.extracted, invalid: r.invalidExtractions.map(({ fieldId, attempted }) => ({ fieldId, attempted })), status: r.sessionStatus });
    run.status = r.sessionStatus;
    if (r.sessionStatus === "rejected" || r.sessionStatus === "completed") break;
  }
  return { ...run, answers };
}

export async function POST(request: Request) {
  const client = await createClient();
  if (!(await client.auth.getUser()).data.user) return NextResponse.json({ error: "Sign in to run the chat evaluation." }, { status: 401 });
  const key = process.env.CLAUDE_API_KEY;
  if (!key) return NextResponse.json({ error: "Claude API key is missing." }, { status: 503 });
  const body = await request.json().catch(() => null);
  const scenario = chatScenarios.find((s) => s.id === body?.scenario);
  if (!scenario) return NextResponse.json({ error: "Unknown scenario." }, { status: 400 });
  try {
    return NextResponse.json(await runChatScenario(key, scenario));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "The chat run failed. Retry it." }, { status: 502 });
  }
}
