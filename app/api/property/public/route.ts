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

  // The client can only preview if they are the owner, but we don't have auth context here 
  // because this is a public API. If the property is not published, we return a 403.
  // Previewing drafts will need to be handled by an authenticated route if necessary,
  // but for now, we strictly enforce published status for this public endpoint.
  if (prop.status !== "published") {
    return NextResponse.json({ error: "Property is not accepting applications" }, { status: 403 });
  }

  // Use the published_state snapshot to ensure they don't see work-in-progress edits
  const sourceData = prop.published_state ? { ...prop, ...prop.published_state } : prop;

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
