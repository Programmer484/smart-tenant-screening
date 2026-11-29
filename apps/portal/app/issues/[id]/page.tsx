import { notFound } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import Thread from "./thread";

export default async function IssuePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = (await createClient()).schema("portal");
  const { data: issue } = await db.from("issues").select("*").eq("id", id).maybeSingle();
  if (!issue) notFound();
  const [{ data: isStaff }, { data: prop }] = await Promise.all([
    db.rpc("is_staff", { p_property: issue.property_id }),
    db.from("properties").select("urgent_contact").eq("id", issue.property_id).single(),
  ]);
  return <Thread initialIssue={issue} isStaff={!!isStaff} urgentContact={prop?.urgent_contact ?? ""} />;
}
