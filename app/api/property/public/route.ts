import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/service";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { PropertyLinks, PropertyVariable } from "@/lib/property";
import { DEFAULT_LINKS, resolveAiInstructions } from "@/lib/property";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const slug = url.searchParams.get("slug");
  if (!slug) {
    return NextResponse.json({ error: "slug is required" }, { status: 400 });
  }

  const db = createServiceClient();
  const { data: prop, error } = await db
    .from("properties")
    .select("id, title, description, fields, questions, links, variables, ai_instructions, status, published_state, user_id")
    .eq("slug", slug)
    .single();

  if (error || !prop) {
    return NextResponse.json({ error: "Property not found" }, { status: 404 });
  }

  // This is an unauthenticated public endpoint. We ONLY ever serve the published
  // snapshot, and never fall back to the live draft config (which can contain
  // work-in-progress fields, questions, AI/rejection logic). If there is no
  // published_state snapshot, the property is not live — return 404.
  // Owner draft previews are handled elsewhere via an authenticated route.
  if (prop.status !== "published" || !prop.published_state) {
    return NextResponse.json({ error: "Property not found" }, { status: 404 });
  }

  // Serve strictly from the published snapshot (never the draft columns).
  const sourceData = { ...prop, ...prop.published_state };

  // Sanitize the AI instructions to only include public information (greetings)
  // We explicitly strip out rejectionPrompt, style, and examples to prevent data leaks.
  const fullAi = resolveAiInstructions(sourceData.ai_instructions);
  const safeAi = {
    greetingWithName: fullAi.greetingWithName,
    greetingWithoutName: fullAi.greetingWithoutName,
  };

  return NextResponse.json({
    id: prop.id, // the true ID, never changes between drafts
    user_id: prop.user_id, // useful for checking preview ownership if needed
    title: sourceData.title,
    description: sourceData.description,
    fields: (sourceData.fields as LandlordField[]) ?? [],
    questions: (sourceData.questions as Question[]) ?? [],
    variables: (sourceData.variables as PropertyVariable[]) ?? [],
    links: { ...DEFAULT_LINKS, ...(sourceData.links as Partial<PropertyLinks>) },
    aiInstructions: safeAi,
  });
}
