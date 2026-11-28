import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { evaluateOutput } from "@/lib/testing/evaluator";
import { questionScenarios } from "@/lib/testing/question-scenarios";

export async function POST(request: Request) {
  const client = await createClient();
  if (!(await client.auth.getUser()).data.user) return NextResponse.json({ error: "Sign in to grade a run." }, { status: 401 });
  const key = process.env.CLAUDE_API_KEY;
  if (!key) return NextResponse.json({ error: "Claude API key is missing." }, { status: 503 });
  const body = await request.json().catch(() => null);
  const scenario = questionScenarios.find(item => item.id === body?.scenario);
  const step = scenario?.steps[body.step];
  if (!scenario || !step || !Array.isArray(body.before?.questions) || !Array.isArray(body.after?.questions)
    || !Array.isArray(body.before.fields) || !Array.isArray(body.after.fields)) {
    return NextResponse.json({ error: "Invalid evaluation step." }, { status: 400 });
  }
  try {
    const result = await evaluateOutput(key, {
      id: scenario.id, name: scenario.name, prompt: step.prompt, requirements: step.requirements,
      description: "Evaluate the accepted edit using the complete before and after interviews and the proposed changes.",
      existingQuestions: body.before.questions, existingFields: body.before.fields,
    }, { ...body.proposal, before: body.before, after: body.after });
    return NextResponse.json(result);
  } catch {
    return NextResponse.json({ error: "The judge could not finish. You can retry this step." }, { status: 502 });
  }
}
